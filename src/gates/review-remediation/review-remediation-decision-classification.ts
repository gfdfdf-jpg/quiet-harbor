import { sha256RedactedJsonPayload } from '../../core/redaction';
import { reviewDependenciesInvalidateDownstream, resolveReviewDependencyDownstreamReachability } from '../../core/review-dependency-graph';
import { isPlainRecord } from '../../core/records';
import { validateTaskProfilePolicySnapshot } from '../../policy/task-profile-policy-snapshot';
import {
    resolveReviewRemediationRerunLanes,
    resolveReviewRemediationRerunPolicyFromSnapshot,
    type ReviewRemediationRerunPolicy
} from '../../policy/review-remediation-rerun-policy';
import {
    evaluateReviewRemediationMode,
    getReviewRemediationModeAssessmentViolations,
    hasOnlyLaneOwnFullReviewReasons,
    resolveReviewRemediationModePolicyFromSnapshot,
    resolveReviewRemediationScopeReviewTypes,
    type ReviewRemediationModeAssessment,
    type ReviewRemediationModePolicyResolution
} from '../../policy/review-remediation-mode-policy';
import type { ReviewRemediationDeltaClassification } from './review-remediation-delta';
import {
    normalizeReviewType,
    normalizeSha256,
    type ResolveAuthoritativeReviewRemediationDecisionOptions,
    type ReviewRemediationDecisionClassification,
    type ReviewRemediationModePolicyValidationInputs,
    type ReviewRemediationRuntimeFixClassification
} from './review-remediation-decision-contract';
import { collectReviewRemediationDeltaBoundarySignals } from './review-remediation-scope-boundary';
import { getReviewRemediationDeltaClassificationViolations } from './review-remediation-delta-classification-validation';

/** The required reviews in their execution order, and those that repeat whatever the fix reaches. */
export interface RequiredReviewLanes {
    current: string;
    required: readonly string[];
    carried: readonly string[];
    lostEvidence: readonly string[];
}

/** Which required reviews one fix invalidates, and why they cannot repeat in DELTA. */
interface ReviewRemediationLaneImpact {
    invalidatedReviewTypes: string[];
    deltaEligibleReviewTypes: ReadonlySet<string>;
    /** The delta itself needs FULL, so no invalidated review may repeat in DELTA. */
    fullFallbackFromDelta: boolean;
    fullFallbackReason: string;
    /** FULL reasons that belong only to the review that started the restart. */
    originOwnFullReason: string;
}

export interface ClassifiedReviewRemediation {
    category: string;
    classificationSha256: string;
    profilePolicySnapshotSha256: string | null;
    policyId: string;
    policyLegacyFallback: boolean;
    impact: ReviewRemediationLaneImpact;
}

const RUNTIME_FIX_POLICY_ID = 'runtime_fix_full_fallback_v1';

export function resolveProfilePolicySnapshotSha256(snapshot: unknown): string {
    if (isPlainRecord(snapshot) && snapshot.snapshot_hash !== undefined) {
        const validation = validateTaskProfilePolicySnapshot(snapshot);
        if (validation.status !== 'PASS' || !validation.snapshot) {
            throw new Error(
                `Review remediation recovery policy snapshot is invalid: ${validation.violations.join(' ')}`
            );
        }
        return validation.snapshot.snapshot_hash;
    }
    return sha256RedactedJsonPayload(snapshot ?? null);
}

function getFrozenModeAssessmentViolations(
    delta: ReviewRemediationDeltaClassification,
    modePolicy: ReviewRemediationModePolicyResolution
): string[] {
    return getReviewRemediationModeAssessmentViolations({
        assessment: delta.mode_policy_assessment,
        policy: modePolicy.policy,
        legacyFallback: modePolicy.legacy_fallback,
        expectedProtectedBoundarySignals: collectReviewRemediationDeltaBoundarySignals({
            changedFiles: delta.documents_only ? [] : delta.changed_files,
            fileDeltas: delta.file_deltas
        }),
        reviewType: delta.review_type,
        category: delta.category,
        changedFilesCount: delta.changed_files.length,
        changedLinesTotal: delta.changed_lines_total
    });
}

function getModeAssessmentInputViolations(
    delta: ReviewRemediationDeltaClassification,
    assessment: ReviewRemediationModeAssessment,
    modePolicy: ReviewRemediationModePolicyResolution,
    validationInputs: ReviewRemediationModePolicyValidationInputs | null | undefined
): string[] {
    if (!validationInputs) {
        return ['authenticated remediation mode assessment is missing timeline and preflight validation inputs.'];
    }
    const expectedAssessment = evaluateReviewRemediationMode({
        policy: modePolicy.policy,
        legacyFallback: modePolicy.legacy_fallback,
        reviewType: delta.review_type,
        category: delta.category,
        changedFilesCount: delta.changed_files.length,
        changedLinesTotal: delta.changed_lines_total,
        consecutiveDeltaReviews: validationInputs.consecutiveDeltaReviews,
        protectedBoundarySignals: validationInputs.protectedBoundarySignals,
        scopeReviewTypes: validationInputs.scopeReviewTypes,
        taskCriteriaChanged: validationInputs.taskCriteriaChanged,
        policyChanged: validationInputs.policyChanged,
        scopeMembershipChanged: !delta.scope.membership_unchanged,
        uncertainCrossFileImpact: validationInputs.uncertainCrossFileImpact,
        existingFullReviewReasons: delta.full_review_reasons
    });
    return assessment.assessment_sha256 === expectedAssessment.assessment_sha256 ? []
        : ['remediation mode assessment does not match authenticated timeline and preflight mode-policy inputs.'];
}

type ReviewExecutionOptions = Pick<ResolveAuthoritativeReviewRemediationDecisionOptions,
    'requiredReviews' | 'reviewExecutionPolicyMode' | 'reviewDependencyGraph' | 'modePolicyValidationInputs'>;

function resolveDeltaInvalidatedReviewTypes(
    delta: ReviewRemediationDeltaClassification,
    lanes: RequiredReviewLanes,
    options: ReviewExecutionOptions,
    rerunPolicy: ReviewRemediationRerunPolicy,
    forceFullCategories: readonly string[]
): string[] {
    const { reviewDependencyGraph, modePolicyValidationInputs: validationInputs } = options;
    const selection = resolveReviewRemediationRerunLanes({
        policy: rerunPolicy,
        category: delta.category,
        fileDeltaCategories: delta.file_deltas.map(file => file.category),
        constituentCategories: delta.file_deltas.every(entry => entry.category === 'leaf_test'
            || entry.category === 'structural_test' || entry.category === 'shared_test_helper_or_harness')
            ? delta.file_deltas.map(entry => entry.category) : undefined,
        currentReviewType: lanes.current,
        requiredReviews: options.requiredReviews,
        reviewExecutionPolicyMode: options.reviewExecutionPolicyMode,
        reviewDependencyGraph,
        originReviewPassed: validationInputs?.originReviewPassed === true
    });
    const scopeReviewTypes = resolveReviewRemediationScopeReviewTypes(delta.mode_policy_assessment);
    let invalidated = lanes.required.filter((reviewType) => (
        selection.ordered_rerun_lanes.includes(reviewType) || scopeReviewTypes === null || scopeReviewTypes.includes(reviewType)
        || lanes.carried.includes(reviewType)
    ));
    if (reviewDependencyGraph && reviewDependenciesInvalidateDownstream(reviewDependencyGraph)) {
        const reached = resolveReviewDependencyDownstreamReachability(reviewDependencyGraph, invalidated);
        invalidated = lanes.required.filter((reviewType) => reached.affected_review_ids.includes(reviewType));
    }
    if (forceFullCategories.includes(delta.category)
        || scopeReviewTypes === null
        || !delta.scope.membership_unchanged || validationInputs?.taskCriteriaChanged
        || validationInputs?.policyChanged || validationInputs?.uncertainCrossFileImpact) {
        return [...lanes.required];
    }
    // Added after the downstream reach: the loss repeats only the review it belongs to.
    return lanes.required.filter((reviewType) => invalidated.includes(reviewType) || lanes.lostEvidence.includes(reviewType));
}

function describeDeltaFullFallback(delta: ReviewRemediationDeltaClassification, forceFullCategories: readonly string[]): string {
    if (delta.mode_policy_assessment === undefined) {
        return 'legacy remediation evidence has no immutable mode-policy assessment';
    }
    // A category that forces FULL names the files that put the fix into it.
    const forcingFiles = delta.file_deltas
        .filter((entry) => forceFullCategories.includes(entry.category))
        .map((entry) => `${entry.path} (${entry.reason})`).join(', ');
    return delta.full_review_reasons.map((reason) => (
        forcingFiles && reason === `remediation category '${delta.category}' requires FULL mode`
            ? `${reason}: ${forcingFiles}` : reason
    )).join('; ')
        || 'authenticated remediation snapshot requires FULL review';
}

function resolveDeltaLaneImpact(
    delta: ReviewRemediationDeltaClassification,
    lanes: RequiredReviewLanes,
    options: ReviewExecutionOptions,
    rerunPolicy: ReviewRemediationRerunPolicy,
    modePolicy: ReviewRemediationModePolicyResolution
): ReviewRemediationLaneImpact {
    const assessment = delta.mode_policy_assessment;
    const invalidatedReviewTypes = resolveDeltaInvalidatedReviewTypes(
        delta, lanes, options, rerunPolicy, modePolicy.policy.force_full_categories);
    // FULL reasons that belong only to the review that started the restart keep that review FULL;
    // every other review is measured from its own last review.
    const originOwnFull = !modePolicy.legacy_fallback && hasOnlyLaneOwnFullReviewReasons(delta);
    if (!originOwnFull && (delta.full_review_required || resolveReviewRemediationScopeReviewTypes(assessment) === null)) {
        return {
            invalidatedReviewTypes,
            deltaEligibleReviewTypes: new Set(),
            fullFallbackFromDelta: true,
            fullFallbackReason: describeDeltaFullFallback(delta, modePolicy.policy.force_full_categories),
            originOwnFullReason: ''
        };
    }
    const deltaReadyReviewTypes = options.modePolicyValidationInputs?.deltaReadyReviewTypes ?? [];
    // A kept review whose reuse is rejected repeats in DELTA under the same conditions as an invalidated one.
    const deltaEligibleReviewTypes = new Set(lanes.required.filter((reviewType) => (
        (originOwnFull
            ? reviewType !== lanes.current && deltaReadyReviewTypes.includes(reviewType)
                && modePolicy.policy.delta_eligible_review_types.includes(reviewType)
                && !assessment?.full_review_types?.includes(reviewType)
            : (reviewType === lanes.current || deltaReadyReviewTypes.includes(reviewType))
                && assessment?.delta_eligible_review_types.includes(reviewType))
        && !lanes.lostEvidence.includes(reviewType)
    )));
    return {
        invalidatedReviewTypes,
        deltaEligibleReviewTypes,
        fullFallbackFromDelta: false,
        fullFallbackReason: '',
        originOwnFullReason: originOwnFull ? delta.full_review_reasons.join('; ') : ''
    };
}

/** A violation found on the way is added to blockedReasons; what was read before it still describes the blocked decision. */
export function classifyDeltaRemediation(
    taskId: string,
    classification: Extract<ReviewRemediationDecisionClassification, { source: 'delta' }>,
    lanes: RequiredReviewLanes,
    options: ReviewExecutionOptions,
    blockedReasons: string[]
): ClassifiedReviewRemediation {
    const { delta, profilePolicySnapshot } = classification;
    blockedReasons.push(...getReviewRemediationDeltaClassificationViolations(delta));
    const classified: ClassifiedReviewRemediation = {
        category: String(delta?.category || '').trim() || 'unknown',
        classificationSha256: String(delta?.classification_sha256 || '').trim().toLowerCase(),
        profilePolicySnapshotSha256: null,
        policyId: RUNTIME_FIX_POLICY_ID,
        policyLegacyFallback: false,
        impact: {
            invalidatedReviewTypes: [], deltaEligibleReviewTypes: new Set(),
            fullFallbackFromDelta: false, fullFallbackReason: '', originOwnFullReason: ''
        }
    };
    if (delta?.task_id !== taskId || delta?.review_type !== lanes.current) {
        blockedReasons.push('remediation delta belongs to a foreign task or review type.');
    }
    try {
        classified.profilePolicySnapshotSha256 = resolveProfilePolicySnapshotSha256(profilePolicySnapshot);
        if (classified.profilePolicySnapshotSha256 !== normalizeSha256(
            classification.baselineProfilePolicySnapshotSha256, 'baseline profile policy snapshot hash')) {
            blockedReasons.push('review remediation policy snapshot does not match the authenticated baseline.');
        }
        const rerunPolicy = resolveReviewRemediationRerunPolicyFromSnapshot(profilePolicySnapshot);
        const modePolicy = resolveReviewRemediationModePolicyFromSnapshot(profilePolicySnapshot);
        classified.policyId = rerunPolicy.policy.policy_id;
        classified.policyLegacyFallback = rerunPolicy.legacy_fallback;
        if (delta.mode_policy_assessment !== undefined) {
            blockedReasons.push(...getFrozenModeAssessmentViolations(delta, modePolicy));
            blockedReasons.push(...getModeAssessmentInputViolations(
                delta, delta.mode_policy_assessment, modePolicy, options.modePolicyValidationInputs));
        } else if (!modePolicy.legacy_fallback) {
            blockedReasons.push('authenticated remediation delta is missing its frozen mode-policy assessment.');
        }
        if (blockedReasons.length === 0) {
            classified.impact = resolveDeltaLaneImpact(delta, lanes, options, rerunPolicy.policy, modePolicy);
        }
    } catch (error: unknown) {
        blockedReasons.push(error instanceof Error ? error.message : String(error));
    }
    return classified;
}

function resolveRuntimeFixInvalidatedReviewTypes(
    classification: ReviewRemediationRuntimeFixClassification,
    requiredReviewTypes: readonly string[],
    blockedReasons: string[]
): string[] {
    const rawInvalidated = Array.isArray(classification?.invalidated_review_types)
        ? classification.invalidated_review_types
        : [];
    const invalidatedReviewTypes: string[] = [];
    for (const rawReviewType of rawInvalidated) {
        try {
            const reviewType = normalizeReviewType(rawReviewType, 'runtime fix invalidated review type');
            if (!requiredReviewTypes.includes(reviewType)) {
                blockedReasons.push(`runtime fix invalidated review type '${reviewType}' is not currently required.`);
            } else if (invalidatedReviewTypes.includes(reviewType)) {
                blockedReasons.push(`runtime fix invalidated review type '${reviewType}' is duplicated.`);
            } else {
                invalidatedReviewTypes.push(reviewType);
            }
        } catch (error: unknown) {
            blockedReasons.push(error instanceof Error ? error.message : String(error));
        }
    }
    return invalidatedReviewTypes;
}

export function classifyRuntimeFixRemediation(
    classification: ReviewRemediationRuntimeFixClassification,
    lanes: RequiredReviewLanes,
    blockedReasons: string[]
): ClassifiedReviewRemediation {
    const category = String(classification?.category || '').trim();
    const reason = String(classification?.reason || '').trim();
    if (!category || classification.category !== category) {
        blockedReasons.push('runtime fix classification category must be canonical and non-empty.');
    }
    if (!reason || classification.reason !== reason) {
        blockedReasons.push('runtime fix classification reason must be canonical and non-empty.');
    }
    const invalidated = resolveRuntimeFixInvalidatedReviewTypes(classification, lanes.required, blockedReasons);
    if (classification?.blocked_before_reuse === true) {
        blockedReasons.push(reason || 'runtime remediation classification blocked reuse.');
    }
    return {
        category: category || 'unknown',
        classificationSha256: sha256RedactedJsonPayload(classification as unknown as Record<string, unknown>),
        profilePolicySnapshotSha256: null,
        policyId: RUNTIME_FIX_POLICY_ID,
        policyLegacyFallback: false,
        impact: {
            invalidatedReviewTypes: lanes.required.filter((reviewType) => (
                invalidated.includes(reviewType) || lanes.carried.includes(reviewType)
            )),
            deltaEligibleReviewTypes: new Set(),
            fullFallbackFromDelta: false,
            fullFallbackReason: reason,
            originOwnFullReason: ''
        }
    };
}
