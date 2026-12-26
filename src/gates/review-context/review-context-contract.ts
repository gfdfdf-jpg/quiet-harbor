import { resolveTaskAcceptanceCriteria } from './review-context-coverage';
import { getReviewContextTaskCriteriaViolation } from './review-context-task-criteria-binding';
import { countNextStepWork, describeProcessInputs } from '../../core/next-step-measurement';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { cloneFrozenJson, cloneJson } from '../../core/immutable-json';
import { normalizePath, parseBool } from '../shared/helpers';
import { isPlainRecord } from '../../core/records';
import { hasSameBoundPath } from '../../core/paths';
import { getReviewCoverageContractViolations } from '../review/review-coverage-ledger';
import { resolveReviewCoverageChangedFiles } from './review-coverage-scope';
import { resolveAuthoritativeReviewValidationObligations } from './review-context-coverage';
import { readFinishedReviewObligations } from './review-context-finished-review';
import {
    formatChangedFilesForDiagnostic,
    normalizeOptionalHash,
    normalizeOptionalReviewType,
    normalizeOptionalString,
    normalizePathList
} from './review-context-contract-values';
import { getRecordedReviewExecutionViolations } from './review-context-execution';
import {
    isCustomReviewLaneInSnapshot,
    resolveReviewContextLaneBinding,
    type ReviewContextLaneBinding
} from './review-context-lane';
import { getReviewLaneContractViolations } from './review-context-lane-contract';
import { getScopedDiffExpectedViolations } from './review-context-scoped-diff-contract';
import type {
    ReviewRemediationReviewContract,
    ReviewRemediationReviewContractValidationAuthority
} from '../review-remediation/review-remediation-review-contract';
import { validateReviewTriggerPolicy } from '../../policy/review-trigger-policy';

export { getScopedDiffMetadataContractViolations } from './review-context-scoped-diff-contract';

const NON_CODE_SCOPE_CATEGORIES = new Set(['docs-only', 'config-only', 'audit-only', 'empty']);
const CODE_SCOPE_CATEGORIES = new Set(['code', 'mixed']);
const SCOPED_DIFF_REVIEW_TYPES = new Set(['db', 'security', 'refactor']);

function useStagedExpectedByPreflight(preflight: Record<string, unknown> | null | undefined): boolean {
    const detectionSource = normalizeOptionalString(preflight?.detection_source)?.toLowerCase() || '';
    return detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked';
}

export function buildReviewContextPreflightDiffExpectations(
    preflight: Record<string, unknown> | null | undefined,
    reviewType: string
): {
    expectedRequiredReview: boolean;
    expectedChangedFiles: string[];
    expectedScopeCategory: string | null;
    expectedChangedFilesSha256: string | null;
    expectedScopeContentSha256: string | null;
    expectedScopeSha256: string | null;
    expectedScopedDiff: boolean;
    expectedScopedDiffUseStaged: boolean;
} {
    const requiredReviews = isPlainRecord(preflight?.required_reviews)
        ? preflight.required_reviews
        : {};
    const metrics = isPlainRecord(preflight?.metrics)
        ? preflight.metrics
        : {};
    const normalizedReviewType = String(reviewType || '').trim().toLowerCase();
    const customReviewLane = isCustomReviewLaneInSnapshot(preflight, normalizedReviewType);
    const expectedRequiredReview = requiredReviews[normalizedReviewType] === true || customReviewLane;
    const expectedChangedFiles = normalizePathList(preflight?.changed_files);
    const expectedScopeCategory = normalizeOptionalString(preflight?.scope_category)?.toLowerCase() || null;
    return {
        expectedRequiredReview,
        expectedChangedFiles,
        expectedScopeCategory,
        expectedChangedFilesSha256: normalizeOptionalHash(metrics.changed_files_sha256),
        expectedScopeContentSha256: normalizeOptionalHash(metrics.scope_content_sha256),
        expectedScopeSha256: normalizeOptionalHash(metrics.scope_sha256),
        expectedScopedDiffUseStaged: useStagedExpectedByPreflight(preflight),
        expectedScopedDiff: scopedDiffRequiredByPreflight({
            preflight,
            reviewType: normalizedReviewType,
            expectedRequiredReview,
            expectedChangedFiles,
            expectedScopeCategory
        })
    };
}

export function reviewContextTaskDiffRequired(options: {
    expectedRequiredReview?: boolean | null;
    expectedChangedFiles?: readonly unknown[] | null;
    expectedScopeCategory?: string | null;
}): boolean {
    if (options.expectedRequiredReview !== true) {
        return false;
    }
    const changedFiles = normalizePathList(options.expectedChangedFiles);
    if (changedFiles.length === 0) {
        return false;
    }
    const scopeCategory = normalizeOptionalString(options.expectedScopeCategory)?.toLowerCase() || '';
    if (NON_CODE_SCOPE_CATEGORIES.has(scopeCategory)) {
        return false;
    }
    if (CODE_SCOPE_CATEGORIES.has(scopeCategory)) {
        return true;
    }
    return true;
}

export function reviewContextScopedDiffRequired(options: {
    reviewType: string;
    expectedRequiredReview?: boolean | null;
    expectedChangedFiles?: readonly unknown[] | null;
    expectedScopeCategory?: string | null;
    tokenEconomyActiveForDepth?: boolean | null;
    scopedDiffsEnabled?: boolean | null;
    customReviewLane?: boolean | null;
}): boolean {
    const reviewType = normalizeOptionalReviewType(options.reviewType) || '';
    if (!SCOPED_DIFF_REVIEW_TYPES.has(reviewType) && options.customReviewLane !== true) {
        return false;
    }
    if (!reviewContextTaskDiffRequired({
        expectedRequiredReview: options.expectedRequiredReview,
        expectedChangedFiles: options.expectedChangedFiles,
        expectedScopeCategory: options.expectedScopeCategory
    })) {
        return false;
    }
    return options.tokenEconomyActiveForDepth === true
        && options.scopedDiffsEnabled === true;
}

function getRequiredDiffMaterialViolations(options: {
    contextPath: string;
    reviewContext: Record<string, unknown>;
    expectedReviewType: string;
    expectedRequiredReview?: boolean | null;
    expectedChangedFiles?: readonly unknown[] | null;
    expectedScopeCategory?: string | null;
    requireDiffMaterialForRequiredReview?: boolean;
}): string[] {
    if (options.requireDiffMaterialForRequiredReview === false) {
        return [];
    }
    const expectedChangedFiles = normalizePathList(options.expectedChangedFiles);
    const diffRequired = reviewContextTaskDiffRequired({
        expectedRequiredReview: options.expectedRequiredReview,
        expectedChangedFiles,
        expectedScopeCategory: options.expectedScopeCategory
    });
    if (!diffRequired) {
        return [];
    }

    const violations: string[] = [];
    const normalizedContextPath = normalizePath(options.contextPath);
    const taskScope = isPlainRecord(options.reviewContext.task_scope)
        ? options.reviewContext.task_scope
        : null;
    const actualChangedFiles = normalizePathList(taskScope?.changed_files);
    const missingFiles = expectedChangedFiles.filter((changedFile) => !actualChangedFiles.includes(changedFile));
    const unexpectedFiles = actualChangedFiles.filter((changedFile) => !expectedChangedFiles.includes(changedFile));
    const changedFilesText = formatChangedFilesForDiagnostic(expectedChangedFiles);

    if (!taskScope) {
        violations.push(
            `Review context '${normalizedContextPath}' is missing task_scope for required '${options.expectedReviewType}' review. ` +
            `Changed files: ${changedFilesText}.`
        );
    } else if (missingFiles.length > 0 || unexpectedFiles.length > 0) {
        violations.push(
            `Review context '${normalizedContextPath}' task_scope.changed_files does not match the current preflight for required ` +
            `'${options.expectedReviewType}' review. Expected: ${changedFilesText}. ` +
            `Missing: ${formatChangedFilesForDiagnostic(missingFiles)}. ` +
            `Unexpected: ${formatChangedFilesForDiagnostic(unexpectedFiles)}.`
        );
    }

    const diff = isPlainRecord(taskScope?.diff) ? taskScope.diff : null;
    if (diff?.available !== true) {
        const errorText = normalizeOptionalString(diff?.error);
        violations.push(
            `Review context '${normalizedContextPath}' has no task diff material for required '${options.expectedReviewType}' review. ` +
            `Changed files: ${changedFilesText}. task_scope.diff.available must be true before reviewer routing or result recording` +
            `${errorText ? ` (diff error: ${errorText})` : ''}.`
        );
    }

    return violations;
}

export interface ReviewContextContractValidationOptions {
    inspection?: ValidationEvidenceInspection;
    contextPath: string;
    reviewContext: Record<string, unknown> | null;
    expectedTaskId?: string | null;
    expectedReviewType: string;
    expectedPreflightPath?: string | null;
    expectedPreflightSha256?: string | null;
    requireReviewType?: boolean;
    requireTaskId?: boolean;
    requirePreflightPath?: boolean;
    requirePreflightSha256?: boolean;
    expectedRequiredReview?: boolean | null;
    expectedChangedFiles?: readonly unknown[] | null;
    expectedCoverageChangedFiles?: readonly unknown[] | null;
    expectedPreflightPayload?: Record<string, unknown> | null;
    repoRoot?: string | null;
    expectedScopeCategory?: string | null;
    expectedChangedFilesSha256?: string | null;
    expectedScopeContentSha256?: string | null;
    expectedScopeSha256?: string | null;
    expectedScopedDiff?: boolean | null;
    expectedScopedDiffUseStaged?: boolean | null;
    validateScopedDiffOutputFile?: boolean;
    requireDiffMaterialForRequiredReview?: boolean;
    expectedReviewExecutionValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
    /** Only to record a finished review; accepting it later still needs current validation evidence. */
    allowFinishedReviewOfChangedFiles?: boolean;
}

type ValidationObservation =
    | { obligations: ReturnType<typeof resolveAuthoritativeReviewValidationObligations> }
    | { error: string };
interface ContractObservation { violations: string[]; validation: ValidationObservation | null }
const CONTRACT_OBSERVATIONS = createInvocationReadMemoKey<ContractObservation>('review-context-contract-violations');

function observeValidationObligations(options: ReviewContextContractValidationOptions): ValidationObservation {
    try {
        return { obligations: resolveAuthoritativeReviewValidationObligations({
            repoRoot: options.repoRoot!, preflight: options.expectedPreflightPayload!,
            reviewType: normalizeOptionalReviewType(options.expectedReviewType) || '',
            preflightPath: normalizeOptionalString(options.expectedPreflightPath) ?? undefined,
            inspection: options.inspection
        }) };
    } catch (error) {
        const obligations = options.allowFinishedReviewOfChangedFiles && options.expectedTaskId && options.reviewContext
            ? readFinishedReviewObligations({ repoRoot: options.repoRoot!, taskId: options.expectedTaskId,
                reviewType: options.expectedReviewType, contextPath: options.contextPath, reviewContext: options.reviewContext })
            : null;
        return obligations ? { obligations } : { error: String(error instanceof Error ? error.message : error) };
    }
}

export function getReviewContextContractViolations(options: ReviewContextContractValidationOptions): string[] {
    if (!isInvocationReadObservationActive()) return deriveReviewContextContractViolations(options);
    const key = describeProcessInputs(options);
    if (key.opaque) return deriveReviewContextContractViolations(options);
    let built = false;
    const retained = memoizeInvocationRead(CONTRACT_OBSERVATIONS, key.text, () => {
        built = true;
        let validation: ValidationObservation | null = null;
        const violations = deriveReviewContextContractViolations(options, value => { validation = value; });
        return cloneFrozenJson({ violations, validation });
    }).value;
    if (!built && retained.validation) {
        // This facade also synchronizes the live REVIEW_CONTRACTS registry. Keep its
        // per-consumer effect while sharing the pure reduction and captured inputs.
        const current = observeValidationObligations(options);
        const before = describeProcessInputs(retained.validation), after = describeProcessInputs(current);
        if (before.opaque || after.opaque || after.text !== before.text)
            return deriveReviewContextContractViolations(options, undefined, current);
    }
    return cloneJson(retained.violations);
}

/** What the caller requires of the context, normalized once for every check. */
interface ExpectedContextIdentity {
    reviewType: string;
    taskId: string | null;
    preflightPath: string | null;
    preflightSha256: string | null;
}

function getContextIdentityViolations(
    options: ReviewContextContractValidationOptions,
    reviewContext: Record<string, unknown>,
    expected: ExpectedContextIdentity
): string[] {
    const violations: string[] = [];
    const normalizedContextPath = normalizePath(options.contextPath);
    const actualReviewType = normalizeOptionalReviewType(reviewContext.review_type);
    const actualTaskId = normalizeOptionalString(reviewContext.task_id);
    const actualPreflightPath = normalizeOptionalString(reviewContext.preflight_path);
    const actualPreflightSha256 = normalizeOptionalHash(reviewContext.preflight_sha256);

    if (actualReviewType) {
        if (actualReviewType !== expected.reviewType) {
            violations.push(
                `Review context '${normalizedContextPath}' declares review_type '${actualReviewType}', ` +
                `but '${expected.reviewType}' was required.`
            );
        }
    } else if (options.requireReviewType !== false) {
        violations.push(
            `Review context '${normalizedContextPath}' is missing review_type. ` +
            `Expected '${expected.reviewType}'.`
        );
    }

    if (expected.taskId) {
        if (actualTaskId) {
            if (actualTaskId !== expected.taskId) {
                violations.push(
                    `Review context '${normalizedContextPath}' belongs to task '${actualTaskId}', ` +
                    `but '${expected.taskId}' was required.`
                );
            }
        } else if (options.requireTaskId === true) {
            violations.push(
                `Review context '${normalizedContextPath}' is missing task_id. ` +
                `Expected '${expected.taskId}'.`
            );
        }
    }

    if (expected.preflightPath) {
        if (actualPreflightPath) {
            const normalizedActualPreflightPath = normalizePath(actualPreflightPath);
            const normalizedExpectedPreflightPath = normalizePath(expected.preflightPath);
            if (!hasSameBoundPath(normalizedActualPreflightPath, normalizedExpectedPreflightPath)) {
                violations.push(
                    `Review context '${normalizedContextPath}' points to preflight '${normalizedActualPreflightPath}', ` +
                    `but '${normalizedExpectedPreflightPath}' was required.`
                );
            }
        } else if (options.requirePreflightPath === true) {
            violations.push(
                `Review context '${normalizedContextPath}' is missing preflight_path. ` +
                `Expected '${normalizePath(expected.preflightPath)}'.`
            );
        }
    }

    if (expected.preflightSha256) {
        if (actualPreflightSha256) {
            if (actualPreflightSha256 !== expected.preflightSha256) {
                violations.push(
                    `Review context '${normalizedContextPath}' declares preflight_sha256 '${actualPreflightSha256}', ` +
                    `but '${expected.preflightSha256}' was required.`
                );
            }
        } else if (options.requirePreflightSha256 === true) {
            violations.push(
                `Review context '${normalizedContextPath}' is missing preflight_sha256. ` +
                `Expected '${expected.preflightSha256}'.`
            );
        }
    }
    return violations;
}

function getTriggerPolicyViolations(
    reviewContext: Record<string, unknown>,
    preflight: Record<string, unknown> | null | undefined
): string[] {
    const treeState = isPlainRecord(reviewContext.tree_state) ? reviewContext.tree_state : null;
    if (treeState?.review_trigger_policy === undefined) {
        return [];
    }
    try {
        const profileSnapshot = isPlainRecord(preflight?.profile_policy_snapshot) ? preflight.profile_policy_snapshot : null;
        const actualPolicy = validateReviewTriggerPolicy(treeState.review_trigger_policy);
        const expectedPolicy = validateReviewTriggerPolicy(profileSnapshot?.review_trigger_policy);
        return JSON.stringify(actualPolicy) === JSON.stringify(expectedPolicy)
            ? []
            : ['tree_state.review_trigger_policy does not match the authoritative frozen preflight policy.'];
    } catch (error) {
        return [`tree_state.review_trigger_policy binding is invalid: ${error instanceof Error ? error.message : String(error)}`];
    }
}

/** The files the current preflight requires this review to cover, or null when the caller supplied no preflight. */
function resolveCurrentCoverageFiles(options: ReviewContextContractValidationOptions, reviewType: string): string[] | null {
    return options.repoRoot && options.expectedPreflightPayload
        ? resolveReviewCoverageChangedFiles({
            reviewType,
            preflight: options.expectedPreflightPayload,
            repoRoot: options.repoRoot
        })
        : null;
}

/**
 * The review execution decides which files must be covered: only an authenticated DELTA may narrow them below the
 * scope of the current preflight.
 */
function getExecutionAndCoverageViolations(
    options: ReviewContextContractValidationOptions,
    reviewContext: Record<string, unknown>,
    expected: ExpectedContextIdentity,
    expectedLaneBinding: ReviewContextLaneBinding | null,
    takeValidation: () => ValidationObservation
): string[] {
    const violations: string[] = [];
    const reviewExecution = isPlainRecord(reviewContext.review_execution)
        ? reviewContext.review_execution as unknown as ReviewRemediationReviewContract
        : null;
    let reviewExecutionIsAuthenticated = false;
    if (Number(reviewContext.schema_version) >= 4) {
        if (!reviewExecution) {
            violations.push('Generated review context is missing the required review_execution contract.');
        } else {
            const executionViolations = getRecordedReviewExecutionViolations({
                reviewContext,
                reviewExecution,
                expectedTaskId: expected.taskId,
                expectedReviewType: expected.reviewType,
                expectedPreflightSha256: expected.preflightSha256,
                fullReviewScope: resolveCurrentCoverageFiles(options, expected.reviewType)
                    ?? normalizePathList(options.expectedChangedFiles),
                remediationValidationAuthority: options.expectedReviewExecutionValidationAuthority
            });
            violations.push(...executionViolations);
            reviewExecutionIsAuthenticated = executionViolations.length === 0;
        }
    }
    const coverageScope = isPlainRecord(reviewContext.coverage_scope) ? reviewContext.coverage_scope : null;
    const declaredCoverageChangedFiles = normalizePathList(coverageScope?.changed_files);
    const independentlyResolvedCoverageChangedFiles = reviewExecution?.mode === 'DELTA'
        && reviewExecutionIsAuthenticated
        ? reviewExecution.delta?.required_delta_targets ?? []
        : resolveCurrentCoverageFiles(options, expected.reviewType);
    const expectedCoverageChangedFiles = independentlyResolvedCoverageChangedFiles
        || (options.expectedCoverageChangedFiles == null
            ? declaredCoverageChangedFiles
            : normalizePathList(options.expectedCoverageChangedFiles));
    if (independentlyResolvedCoverageChangedFiles
        && JSON.stringify(declaredCoverageChangedFiles) !== JSON.stringify(independentlyResolvedCoverageChangedFiles)) {
        violations.push(
            `Review coverage scope does not match the independently resolved current preflight scope. ` +
            `Expected ${independentlyResolvedCoverageChangedFiles.join(', ') || 'none'}; ` +
            `actual ${declaredCoverageChangedFiles.join(', ') || 'none'}.`
        );
    }
    const expectedChangedFiles = normalizePathList(options.expectedChangedFiles);
    const unexpectedCoverageFiles = expectedCoverageChangedFiles.filter((filePath) => !expectedChangedFiles.includes(filePath));
    if (unexpectedCoverageFiles.length > 0) {
        violations.push(`Review coverage scope contains files outside the current preflight: ${unexpectedCoverageFiles.join(', ')}.`);
    }
    let validationObligations;
    if (options.repoRoot && options.expectedPreflightPayload) {
        const validation = takeValidation();
        if ('error' in validation) violations.push(`Declared review coverage rejected: ${validation.error}`);
        else validationObligations = validation.obligations;
    }
    violations.push(...getReviewCoverageContractViolations(reviewContext.coverage_contract, {
        reviewType: expected.reviewType,
        changedFiles: expectedCoverageChangedFiles,
        acceptanceCriteria: options.repoRoot ? resolveTaskAcceptanceCriteria(options.repoRoot, expected.taskId || '') : undefined,
        categoryIds: expectedLaneBinding && !expectedLaneBinding.built_in
            ? expectedLaneBinding.coverage_category_ids
            : undefined,
        validationObligations
    }));
    return violations;
}

function deriveReviewContextContractViolations(
    options: ReviewContextContractValidationOptions,
    captureValidation?: (value: ValidationObservation) => void,
    suppliedValidation?: ValidationObservation
): string[] {
    countNextStepWork('derive:getReviewContextContractViolations');
    const reviewContext = options.reviewContext;
    if (!reviewContext || typeof reviewContext !== 'object' || Array.isArray(reviewContext)) {
        return [];
    }

    const violations: string[] = [];
    const expected: ExpectedContextIdentity = {
        reviewType: normalizeOptionalReviewType(options.expectedReviewType) || '',
        taskId: normalizeOptionalString(options.expectedTaskId),
        preflightPath: normalizeOptionalString(options.expectedPreflightPath),
        preflightSha256: normalizeOptionalHash(options.expectedPreflightSha256)
    };
    let expectedLaneBinding: ReviewContextLaneBinding | null = null;
    if (options.expectedPreflightPayload?.effective_review_snapshot !== undefined) {
        try {
            expectedLaneBinding = resolveReviewContextLaneBinding(options.expectedPreflightPayload, expected.reviewType);
        } catch (error: unknown) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
    }
    violations.push(...getContextIdentityViolations(options, reviewContext, expected));

    const reviewContextSchemaVersion = Number(reviewContext.schema_version);
    if (expectedLaneBinding && (!expectedLaneBinding.built_in || reviewContextSchemaVersion >= 4)) {
        violations.push(...getReviewLaneContractViolations({
            contextPath: options.contextPath,
            reviewContext,
            expectedReviewType: expected.reviewType,
            expectedLaneBinding,
            repoRoot: options.repoRoot
        }));
    }
    violations.push(...getRequiredDiffMaterialViolations({
        contextPath: options.contextPath,
        reviewContext,
        expectedReviewType: expected.reviewType,
        expectedRequiredReview: options.expectedRequiredReview,
        expectedChangedFiles: options.expectedChangedFiles,
        expectedScopeCategory: options.expectedScopeCategory,
        requireDiffMaterialForRequiredReview: options.requireDiffMaterialForRequiredReview
    }));
    violations.push(...getScopedDiffExpectedViolations({
        contextPath: options.contextPath,
        reviewContext,
        expectedReviewType: expected.reviewType,
        expectedPreflightPath: options.expectedPreflightPath,
        expectedPreflightSha256: options.expectedPreflightSha256,
        expectedChangedFiles: options.expectedChangedFiles,
        expectedChangedFilesSha256: options.expectedChangedFilesSha256,
        expectedScopeContentSha256: options.expectedScopeContentSha256,
        expectedScopeSha256: options.expectedScopeSha256,
        expectedScopedDiff: options.expectedScopedDiff,
        expectedScopedDiffUseStaged: options.expectedScopedDiffUseStaged,
        validateScopedDiffOutputFile: options.validateScopedDiffOutputFile
    }));
    violations.push(...getTriggerPolicyViolations(reviewContext, options.expectedPreflightPayload));
    if (options.expectedPreflightPayload?.review_coverage_contract_required === true
        && (!Number.isInteger(reviewContextSchemaVersion) || reviewContextSchemaVersion < 4)) {
        violations.push(
            'Generated review coverage context cannot downgrade below schema_version 4; legacy contexts are read-only historical evidence.'
        );
    }
    if (reviewContextSchemaVersion >= 3) {
        const takeValidation = (): ValidationObservation => {
            const validation = suppliedValidation ?? observeValidationObligations(options);
            captureValidation?.(validation);
            return validation;
        };
        violations.push(...getExecutionAndCoverageViolations(options, reviewContext, expected, expectedLaneBinding, takeValidation));
    }
    if (options.repoRoot && expected.taskId && options.expectedPreflightPayload) {
        const criteriaViolation = getReviewContextTaskCriteriaViolation({ reviewContext, repoRoot: options.repoRoot,
            taskId: expected.taskId, preflight: options.expectedPreflightPayload });
        if (criteriaViolation) violations.push(criteriaViolation);
    }

    return violations;
}

function scopedDiffRequiredByPreflight(options: {
    preflight: Record<string, unknown> | null | undefined;
    reviewType: string;
    expectedRequiredReview: boolean;
    expectedChangedFiles: readonly unknown[];
    expectedScopeCategory: string | null;
}): boolean {
    return reviewContextScopedDiffRequired({
        reviewType: options.reviewType,
        expectedRequiredReview: options.expectedRequiredReview,
        expectedChangedFiles: options.expectedChangedFiles,
        expectedScopeCategory: options.expectedScopeCategory,
        tokenEconomyActiveForDepth: preflightTokenEconomyActiveForDepth(options.preflight),
        scopedDiffsEnabled: preflightScopedDiffsEnabled(options.preflight),
        customReviewLane: isCustomReviewLaneInSnapshot(options.preflight, options.reviewType)
    });
}

function preflightTokenEconomyActiveForDepth(preflight: Record<string, unknown> | null | undefined): boolean {
    const budgetForecast = isPlainRecord(preflight?.budget_forecast)
        ? preflight.budget_forecast
        : null;
    if (!budgetForecast) {
        return false;
    }
    if ('token_economy_active_for_depth' in budgetForecast) {
        return parseBool(budgetForecast.token_economy_active_for_depth);
    }
    if ('token_economy_active' in budgetForecast) {
        return parseBool(budgetForecast.token_economy_active);
    }
    return false;
}

function preflightScopedDiffsEnabled(preflight: Record<string, unknown> | null | undefined): boolean {
    const riskAwareDepth = isPlainRecord(preflight?.risk_aware_depth)
        ? preflight.risk_aware_depth
        : null;
    const compression = isPlainRecord(riskAwareDepth?.compression)
        ? riskAwareDepth.compression
        : null;
    return compression
        ? parseBool(compression.scoped_diffs)
        : false;
}
