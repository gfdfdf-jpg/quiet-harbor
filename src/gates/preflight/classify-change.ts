import { buildReviewExecutionPolicySummaryLine } from '../../core/review-execution-policy';
import { readOperatorTaskIntent } from '../review-context/review-context-task-intent';
import { declaredFileRole, hasReviewTestFileName, isTestScopePath } from '../../core/file-role-bindings';
import { matchAnyRegex } from '../../gate-runtime/text-utils';
import {
    buildGeneratedRuntimeArtifactHygieneWarnings,
    splitGeneratedRuntimeControlPlaneArtifacts
} from '../shared/generated-runtime-artifacts';
import type { ClassifyChangeOptions, ResolvedClassificationConfig } from './classify-change-config';
import {
    hasApiReviewIntent,
    hasPerformanceReviewIntent,
    hasRefactorIntent
} from './classify-change-intent';
import { detectPathTriggers, type PathDetectionCallbacks, type PathDetectionResult } from './classify-change-path-detection';
import { buildRequiredReviews } from './classify-change-required-reviews';
import {
    buildClassificationMetrics,
    buildClassificationTriggers,
    buildZeroDiffGuard,
    type ClassificationLimits,
    type ClassifyChangeResult
} from './classify-change-result';
import {
    decidePerformanceReview,
    decideRefactorReview,
    decideSecurityReview,
    selectRefactorReviewFiles,
    type ChangeChurn
} from './classify-change-review-decisions';
import { isSafeOrdinaryDocumentationPath as ordinaryDoc } from './classify-change-doc-safety';
import { collectReviewSuggestions } from './classify-change-suggestions';
import { createScopeCategorizer } from './classify-change-scope-category';
import { analyzeUiI18nCompanionScope, type UiI18nCompanionScope } from './classify-change-i18n-companion';

export type {
    ClassificationConfig,
    ClassifyChangeOptions,
    ResolvedClassificationConfig
} from './classify-change-config';
export {
    getClassificationConfig,
    getDefaultClassificationConfig,
    getReviewCapabilities,
    matchesConfiguredRoot
} from './classify-change-config';
export {
    isConfigLikePath,
    isDocumentationLikePath,
    isRuntimeCodeLikePath,
    isSafeOrdinaryDocumentationPath
} from './classify-change-doc-safety';
export type {
    ClassifyChangeMetrics,
    ClassifyChangeResult,
    ClassifyChangeTriggers
} from './classify-change-result';
export type { ScopeCategory } from './classify-change-scope-category';
export { classifyScopeCategory } from './classify-change-scope-category';

/** An explicitly declared test or role file keeps its own review triggers, so the companion allowance ends there. */
function resolveCompanionScope(
    options: ClassifyChangeOptions,
    normalizedFiles: string[],
    limits: ClassificationLimits
): UiI18nCompanionScope {
    const detected = analyzeUiI18nCompanionScope({
        normalizedFiles,
        classificationConfig: options.classificationConfig,
        changedFileStats: options.changedFileStats,
        maxDriverFiles: limits.fastPathMaxFiles,
        maxDriverChangedLines: limits.fastPathMaxChangedLines
    });
    return normalizedFiles.some(file => options.declaredTestPaths?.includes(file)
        || declaredFileRole(file, options.classificationConfig.file_roles))
        ? { ...detected, eligible: false, reviewTriggerSuppressionEligible: false, reason: 'explicit_test_scope' }
        : detected;
}

type ScopeCategorizer = ReturnType<typeof createScopeCategorizer>;

function createPathCallbacks(
    config: ResolvedClassificationConfig,
    declaredTestPaths: readonly string[] | undefined,
    categorize: ScopeCategorizer
): PathDetectionCallbacks {
    const isTestFile = (file: string) => categorize([file]).category === 'test-only';
    return {
        testMatch: (file, regexes) => matchAnyRegex(file, regexes, { skipInvalidRegex: true, caseInsensitive: true }),
        isTestFile,
        hasIndependentTestEvidence: file => isTestFile(file) && (declaredTestPaths?.includes(file)
            || declaredFileRole(file, config.file_roles) === 'test'
            || hasReviewTestFileName(file, config.test_trigger_regexes))
    };
}

/** Classify each independently: explanatory wording cannot suppress an operator's obligation. */
function collectTaskIntents({ repoRoot, taskId, taskIntent }: ClassifyChangeOptions): string[] {
    const operatorIntent = repoRoot && taskId ? readOperatorTaskIntent(repoRoot, taskId)?.task_intent : null;
    return [...new Set([taskIntent, operatorIntent].filter((intent): intent is string => !!intent))];
}

/** The files and the size that decide reviews: an eligible companion scope leaves its translation files out. */
function selectReviewTriggerScope(companionScope: UiI18nCompanionScope, normalizedFiles: string[], changedLinesTotal: number) {
    return companionScope.reviewTriggerSuppressionEligible
        ? {
            files: companionScope.reviewTriggerFiles,
            changedFilesCount: companionScope.effectiveChangedFilesCount,
            changedLinesTotal: companionScope.effectiveChangedLinesTotal ?? changedLinesTotal
        }
        : { files: normalizedFiles, changedFilesCount: normalizedFiles.length, changedLinesTotal };
}

/** A companion scope counts as code, whatever share of its files is translations. */
function selectScopeClassification(
    companionScope: UiI18nCompanionScope, ordinary: ReturnType<ScopeCategorizer>
): ReturnType<ScopeCategorizer> {
    return companionScope.eligible
        ? {
            category: 'code',
            reasons: [
                `ui_i18n_driver_files=${companionScope.driverFiles.length}`,
                `ui_i18n_companion_files=${companionScope.i18nFiles.length}`
            ]
        }
        : ordinary;
}

/** A small runtime change in known roots and file types; a companion scope has already checked its own drivers. */
function isFastPathEligible(
    pathTriggers: PathDetectionResult,
    companionEligible: boolean,
    size: { changedFilesCount: number; changedLinesTotal: number },
    limits: ClassificationLimits
): boolean {
    return pathTriggers.runtimeChanged
        && (pathTriggers.allUnderFastRoots || companionEligible)
        && (pathTriggers.allFastAllowedTypes || companionEligible)
        && !pathTriggers.hasFastSensitiveMatch
        && size.changedFilesCount <= limits.fastPathMaxFiles
        && size.changedLinesTotal <= limits.fastPathMaxChangedLines;
}

/** Keep the complete inventory for audit and Git. Only review inputs contribute to routing. */
function reviewInputs(options: ClassifyChangeOptions, files: string[], churn: ChangeChurn) {
    const documents: string[] = [], inputs: string[] = [], paths: string[] = [];
    for (const file of files) {
        const previous = options.previousPathsByFile?.get(file);
        const document = !options.declaredTestPaths?.includes(file) && ordinaryDoc(file, options.classificationConfig);
        if (document && (!previous || ordinaryDoc(previous, options.classificationConfig))) documents.push(file);
        else {
            inputs.push(file);
            // Moving a source into documentation removes it from the original domain.
            paths.push(document && previous ? previous : file);
        }
    }
    if (!documents.length) return { files: paths, documents, churn };
    const stats = inputs.map(file => options.changedFileStats?.[file]);
    const measured = stats.every(stat => stat !== undefined);
    const size = { ...churn };
    if (measured) {
        size.additionsTotal = stats.reduce((sum, stat) => sum + stat.additions, 0);
        size.deletionsTotal = stats.reduce((sum, stat) => sum + stat.deletions, 0);
        size.changedLinesTotal = size.additionsTotal + size.deletionsTotal;
    }
    const docRenames = documents.filter(file => options.previousPathsByFile?.has(file)).length;
    size.renameCount = Math.max(0, churn.renameCount - docRenames);
    return { files: paths, documents, churn: size };
}

/** What the changed files say: the category of the scope, the files that decide reviews and the path triggers. */
function analyzeChangedScope(
    options: ClassifyChangeOptions, input: ReturnType<typeof reviewInputs>, taskIntents: string[], limits: ClassificationLimits
) {
    const { classificationConfig, declaredTestPaths } = options;
    const { files: normalizedFiles, documents, churn: { changedLinesTotal } } = input;
    const companionScope = resolveCompanionScope(options, normalizedFiles, limits);
    const reviewTriggerScope = selectReviewTriggerScope(companionScope, normalizedFiles, changedLinesTotal);
    const reviewTriggerFiles = reviewTriggerScope.files;
    const categorize = createScopeCategorizer(classificationConfig, declaredTestPaths);
    const pathCallbacks = createPathCallbacks(classificationConfig, declaredTestPaths, categorize);
    const pathTriggers = detectPathTriggers({
        normalizedFiles: reviewTriggerFiles, documents,
        descriptionOnly: options.descriptionOnly,
        changedLinesByFile: options.changedLinesByFile,
        previousPathsByFile: options.previousPathsByFile,
        newFiles: options.newFiles,
        repoRoot: options.repoRoot,
        taskIntents,
        classificationConfig,
        callbacks: pathCallbacks
    });

    const scopeClassification = selectScopeClassification(companionScope, categorize([...normalizedFiles, ...documents]));
    const testTriggered = pathTriggers.testTriggered || reviewTriggerFiles.some((file) => (
        (declaredTestPaths?.includes(file)
            || isTestScopePath(file, [], classificationConfig.file_roles))
        && pathCallbacks.isTestFile(file)
    ));
    const reviewableCodeChanged = reviewTriggerFiles.some((file) => categorize([file]).category === 'code');
    return {
        companionScope, reviewTriggerScope, categorize, pathCallbacks, pathTriggers, scopeClassification, testTriggered,
        codeChanged: pathTriggers.runtimeCodeChanged || reviewableCodeChanged,
        testOnlyScope: scopeClassification.category === 'test-only'
    };
}

type ChangedScope = ReturnType<typeof analyzeChangedScope>;

/** The reviews that the task wording can ask for as well as the changed files. */
function decideIntentReviews(
    { classificationConfig, declaredTestPaths, repoRoot }: ClassifyChangeOptions,
    { reviewTriggerScope, categorize, pathCallbacks, pathTriggers, codeChanged, testOnlyScope }: ChangedScope,
    taskIntents: string[],
    change: { filesCount: number; churn: ChangeChurn },
    performanceHeuristicMinLines: number
) {
    const reviewTriggerFiles = reviewTriggerScope.files;
    const runtimeIntentReviewEligible = codeChanged && !testOnlyScope;
    const runtimeIntents = runtimeIntentReviewEligible ? taskIntents : [];

    const security = decideSecurityReview(pathTriggers.securityTriggered, runtimeIntents);
    const refactorFiles = selectRefactorReviewFiles({
        reviewTriggerFiles,
        protectedControlPlaneFiles: pathTriggers.protectedControlPlaneFiles,
        classificationConfig,
        declaredTestPaths,
        repoRoot,
        callbacks: pathCallbacks
    });
    // The changed files show only the new side of a rename, so a rename never counts as a data-only change.
    const testDataOnly = reviewTriggerFiles.length > 0 && refactorFiles.length === 0 && change.churn.renameCount === 0;
    const refactorIntentReviewEligible = !testDataOnly && (runtimeIntentReviewEligible || testOnlyScope
        || refactorFiles.length < reviewTriggerFiles.length && categorize(refactorFiles).category === 'test-only');
    const refactor = decideRefactorReview({
        pathTriggers,
        intentTriggered: refactorIntentReviewEligible && taskIntents.some(hasRefactorIntent),
        testDataOnly,
        testOnlyScope,
        securityTriggered: security.triggered,
        changedFilesCount: change.filesCount,
        churn: change.churn
    });
    const performance = decidePerformanceReview({
        pathTriggers,
        intentTriggered: runtimeIntents.some(hasPerformanceReviewIntent),
        testOnlyScope,
        changedLinesTotal: reviewTriggerScope.changedLinesTotal,
        minChangedLines: performanceHeuristicMinLines
    });
    const apiIntentTriggered = runtimeIntents.some(hasApiReviewIntent);
    const api = {
        triggered: (pathTriggers.apiTriggered || apiIntentTriggered) && !testOnlyScope,
        intentTriggered: apiIntentTriggered
    };
    return { security, refactor, performance, api };
}

/** The mode and the review lanes that follow from every trigger. */
function selectModeAndReviews(
    { companionScope, reviewTriggerScope, pathTriggers, codeChanged, testTriggered }: ChangedScope,
    { security, refactor, performance, api }: ReturnType<typeof decideIntentReviews>,
    limits: ClassificationLimits,
    reviewCapabilities: NonNullable<ClassifyChangeOptions['reviewCapabilities']>
) {
    const fastPathEligible = isFastPathEligible(pathTriggers, companionScope.eligible, reviewTriggerScope, limits);
    const mode = fastPathEligible && !pathTriggers.dbTriggered && !security.triggered && !refactor.triggered
        && !api.triggered && !pathTriggers.dependencyTriggered && !pathTriggers.infraTriggered && !performance.triggered
        ? 'FAST_PATH'
        : 'FULL_PATH';
    const requiredReviews = buildRequiredReviews({
        runtimeCodeChanged: codeChanged,
        mode,
        dbTriggered: pathTriggers.dbTriggered,
        securityTriggered: security.triggered,
        refactorTriggered: refactor.triggered,
        apiTriggered: api.triggered,
        testTriggered,
        performanceTriggered: performance.triggered,
        infraTriggered: pathTriggers.infraTriggered,
        dependencyTriggered: pathTriggers.dependencyTriggered,
        reviewCapabilities
    });
    return { fastPathEligible, mode, requiredReviews };
}

/**
 * Pure-logic classification of changed files.
 * Produces the canonical classify-change output shape.
 */
export function classifyChange(options: ClassifyChangeOptions): ClassifyChangeResult {
    const { reviewableFiles: normalizedFiles, ignoredGeneratedRuntimeFiles } = splitGeneratedRuntimeControlPlaneArtifacts(
        options.normalizedFiles || [], { isSourceCheckout: options.isSourceCheckout === true });
    const taskIntents = collectTaskIntents(options);
    const limits: ClassificationLimits = {
        fastPathMaxFiles: options.fastPathMaxFiles || 2,
        fastPathMaxChangedLines: options.fastPathMaxChangedLines || 40,
        performanceHeuristicMinLines: options.performanceHeuristicMinLines || 120
    };
    const churn: ChangeChurn = {
        changedLinesTotal: options.changedLinesTotal || 0,
        additionsTotal: options.additionsTotal || 0,
        deletionsTotal: options.deletionsTotal || 0,
        renameCount: options.renameCount || 0
    };
    const { classificationConfig, declaredTestPaths, reviewExecutionPolicyMode } = options;
    const reviewCapabilities = options.reviewCapabilities || {};

    const input = reviewInputs(options, normalizedFiles, churn);
    const scope = analyzeChangedScope(options, input, taskIntents, limits);
    const { companionScope, pathTriggers, scopeClassification, testTriggered, testOnlyScope } = scope;
    const reviews = decideIntentReviews(options, scope, taskIntents, { filesCount: input.files.length, churn: input.churn },
        limits.performanceHeuristicMinLines);
    const { fastPathEligible, mode, requiredReviews } = selectModeAndReviews(scope, reviews, limits, reviewCapabilities);

    const suggestions = collectReviewSuggestions(options, input, taskIntents, pathTriggers, reviews)
        .filter(item => !requiredReviews[item.lane]);
    return {
        detection_source: options.detectionSource || 'explicit_changed_files',
        review_coverage_contract_required: true,
        mode,
        scope_category: scopeClassification.category,
        scope_category_reasons: scopeClassification.reasons,
        metrics: buildClassificationMetrics({
            classificationConfig,
            changedFilesCount: normalizedFiles.length,
            ignoredGeneratedRuntimeFilesCount: ignoredGeneratedRuntimeFiles.length,
            churn,
            limits,
            pathTriggers,
            companionScope,
            reviewCapabilities
        }),
        scope_review_requirements: {
            security: pathTriggers.securityTriggered,
            api: pathTriggers.apiTriggered && !testOnlyScope,
            performance: reviews.performance.requiredByScope,
            refactor: reviews.refactor.requiredByScope
        },
        triggers: {
            ...buildClassificationTriggers({
                pathTriggers,
                ordinaryDocPathPatterns: classificationConfig.ordinary_doc_paths,
                companionScope,
                reviewTriggerFiles: scope.reviewTriggerScope.files,
                ignoredGeneratedRuntimeFiles,
                testOnlyScope,
                fastPathEligible,
                testTriggered,
                ...reviews
            }),
            ...(suggestions.length ? { review_suggestions: suggestions } : {})
        },
        required_reviews: requiredReviews,
        ...(declaredTestPaths?.length ? { declared_test_paths: [...declaredTestPaths] } : {}),
        review_execution_policy: reviewExecutionPolicyMode
            ? {
                mode: reviewExecutionPolicyMode,
                visible_summary_line: buildReviewExecutionPolicySummaryLine(reviewExecutionPolicyMode)
            }
            : undefined,
        zero_diff_guard: buildZeroDiffGuard(normalizedFiles.length === 0 && churn.changedLinesTotal === 0),
        workspace_hygiene_warnings: buildGeneratedRuntimeArtifactHygieneWarnings(ignoredGeneratedRuntimeFiles),
        changed_files: normalizedFiles
    };
}
