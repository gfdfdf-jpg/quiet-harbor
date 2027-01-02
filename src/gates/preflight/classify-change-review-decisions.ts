import { bindTaskTestFileRoles } from '../../core/file-role-bindings';
import { DEFAULT_REFACTOR_PATH_REGEXES, DEFAULT_TEST_REFACTOR_STRUCTURAL_PATH_REGEXES } from '../../policy/default-path-regexes';
import { isWorktreeTestDataPath } from '../review-remediation/review-remediation-scope-boundary';
import type { ResolvedClassificationConfig } from './classify-change-config';
import { buildRefactorHeuristicReasons, isPerformanceHeuristicTriggered } from './classify-change-heuristics';
import { classifySecurityReviewIntent, type SecurityReviewIntentReason } from './classify-change-intent';
import type { PathDetectionCallbacks, PathDetectionResult } from './classify-change-path-detection';

export interface ChangeChurn {
    changedLinesTotal: number;
    additionsTotal: number;
    deletionsTotal: number;
    renameCount: number;
}

export interface SecurityReviewDecision {
    triggered: boolean;
    intentTriggered: boolean;
    intentReasons: SecurityReviewIntentReason[];
}

export interface PerformanceReviewDecision {
    triggered: boolean;
    intentTriggered: boolean;
    heuristicTriggered: boolean;
    /** Holds for the changed scope alone, whatever the task wording says. */
    requiredByScope: boolean;
}

export interface RefactorReviewDecision {
    triggered: boolean;
    pathFiles: string[];
    intentTriggered: boolean;
    heuristicReasons: string[];
    /** Holds for the changed scope alone, whatever the task wording says. */
    requiredByScope: boolean;
}

export function decideSecurityReview(pathTriggered: boolean, runtimeIntents: string[]): SecurityReviewDecision {
    const intents = runtimeIntents.map(classifySecurityReviewIntent);
    const intentTriggered = intents.some(intent => intent.triggered);
    return {
        triggered: pathTriggered || intentTriggered,
        intentTriggered,
        intentReasons: [...new Set(intents.flatMap(intent => intent.reasons))]
    };
}

export function decidePerformanceReview(input: {
    pathTriggers: PathDetectionResult;
    intentTriggered: boolean;
    testOnlyScope: boolean;
    changedLinesTotal: number;
    minChangedLines: number;
}): PerformanceReviewDecision {
    const { pathTriggers, intentTriggered, testOnlyScope } = input;
    const isHeuristicTriggered = (performancePathTriggered: boolean) => isPerformanceHeuristicTriggered({
        performancePathTriggered,
        apiTriggered: pathTriggers.apiHandlingTriggered,
        dbTriggered: pathTriggers.dbTriggered,
        runtimeCodeChanged: pathTriggers.runtimeCodeChanged,
        onlySqlOrMigration: pathTriggers.onlySqlOrMigration,
        changedLinesTotal: input.changedLinesTotal,
        performanceHeuristicMinLines: input.minChangedLines
    });
    const heuristicTriggered = isHeuristicTriggered(pathTriggers.performancePathTriggered);
    const scopePathTriggered = pathTriggers.performancePathTriggeredFiles.some(file =>
        !pathTriggers.ordinaryCacheMaintenanceFiles.includes(file));
    return {
        triggered: (pathTriggers.performancePathTriggered || intentTriggered) && !testOnlyScope,
        intentTriggered,
        heuristicTriggered,
        requiredByScope: !testOnlyScope && scopePathTriggered
    };
}

/** Everything that can need the refactor review: only plain data files of the tests are left out. */
export function selectRefactorReviewFiles(input: {
    reviewTriggerFiles: string[];
    protectedControlPlaneFiles: string[];
    classificationConfig: ResolvedClassificationConfig;
    declaredTestPaths?: readonly string[];
    repoRoot?: string;
    callbacks: Pick<PathDetectionCallbacks, 'testMatch' | 'isTestFile'>;
}): string[] {
    const { reviewTriggerFiles, classificationConfig, declaredTestPaths } = input;
    const { testMatch, isTestFile } = input.callbacks;
    const dataFileRoles = bindTaskTestFileRoles(classificationConfig.file_roles,
        reviewTriggerFiles.filter(file => declaredTestPaths?.includes(file) && isTestFile(file)));
    // A project's own structural or refactor pattern still marks its data files for the refactor review.
    const projectStructuralRegexes = classificationConfig.test_refactor_structural_trigger_regexes
        .filter(pattern => !DEFAULT_TEST_REFACTOR_STRUCTURAL_PATH_REGEXES.includes(pattern));
    const projectRefactorRegexes = classificationConfig.refactor_trigger_regexes
        .filter(pattern => !DEFAULT_REFACTOR_PATH_REGEXES.includes(pattern));
    return reviewTriggerFiles.filter(file => input.protectedControlPlaneFiles.includes(file)
        || testMatch(file, classificationConfig.code_like_regexes)
        || testMatch(file, projectStructuralRegexes) || testMatch(file, projectRefactorRegexes)
        || !isWorktreeTestDataPath(file, classificationConfig.test_trigger_regexes, dataFileRoles, input.repoRoot));
}

export function decideRefactorReview(input: {
    pathTriggers: PathDetectionResult;
    intentTriggered: boolean;
    testDataOnly: boolean;
    testOnlyScope: boolean;
    securityTriggered: boolean;
    changedFilesCount: number;
    churn: ChangeChurn;
}): RefactorReviewDecision {
    const { pathTriggers, intentTriggered, testDataOnly, churn } = input;
    const pathFiles = testDataOnly || input.testOnlyScope ? [] : pathTriggers.refactorPathTriggeredFiles;
    const buildHeuristicReasons = (securityTriggered: boolean) => buildRefactorHeuristicReasons({
        runtimeChanged: !testDataOnly && pathTriggers.runtimeChanged,
        normalizedFilesCount: input.changedFilesCount,
        renameCount: churn.renameCount,
        additionsTotal: churn.additionsTotal,
        deletionsTotal: churn.deletionsTotal,
        runtimeCodeLikeCount: pathTriggers.runtimeCodeLikeCount,
        dbTriggered: pathTriggers.dbTriggered,
        securityTriggered
    });
    const heuristicReasons = buildHeuristicReasons(input.securityTriggered);
    const structural = (reasons: string[]) => reasons.includes('rename_ratio_high') && churn.renameCount >= 2 && pathTriggers.runtimeCodeLikeCount >= 2;
    return {
        triggered: pathFiles.length > 0 || intentTriggered || structural(heuristicReasons),
        pathFiles,
        intentTriggered,
        heuristicReasons,
        requiredByScope: pathFiles.length > 0 || structural(buildHeuristicReasons(pathTriggers.securityTriggered))
    };
}
