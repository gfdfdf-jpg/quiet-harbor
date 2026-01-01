import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import { validateReviewRemediationBaselineArtifact } from '../../../../gates/review-remediation/review-remediation-baseline';
import {
    getAuthoritativeReviewRemediationDecisionViolations,
    type ReviewRemediationLaneDecision,
    type AuthoritativeReviewRemediationDecision,
    type ReviewRemediationDecisionClassification
} from '../../../../gates/review-remediation/review-remediation-recovery-routing';
import {
    buildReviewRemediationReviewContract,
    getReviewRemediationReviewContractViolations,
    type ReviewRemediationAuthoritativeDecisionBinding,
    type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractValidationAuthority
} from '../../../../gates/review-remediation/review-remediation-review-contract';

export function bindAuthoritativeRemediationDecisionToPreflight(
    decision: AuthoritativeReviewRemediationDecision,
    preflightSha256: string
): ReviewRemediationAuthoritativeDecisionBinding {
    const normalizedPreflightSha256 = String(preflightSha256 || '').trim().toLowerCase();
    if ('preflight_sha256' in decision) {
        const existingBinding = decision as ReviewRemediationAuthoritativeDecisionBinding;
        const violations = getAuthoritativeReviewRemediationDecisionViolations(existingBinding);
        if (existingBinding.preflight_sha256 !== normalizedPreflightSha256) {
            violations.push('authoritative remediation decision preflight_sha256 is stale.');
        }
        if (violations.length > 0) {
            throw new Error(`Persisted authoritative remediation decision is invalid: ${violations.join(' ')}`);
        }
        return existingBinding;
    }
    const decisionWithoutHash = {
        ...decision,
        preflight_sha256: normalizedPreflightSha256
    } as Record<string, unknown>;
    delete decisionWithoutHash.decision_sha256;
    return {
        ...decisionWithoutHash,
        decision_sha256: sha256RedactedJsonPayload(decisionWithoutHash)
    } as unknown as ReviewRemediationAuthoritativeDecisionBinding;
}

export function buildAuthenticatedRemediationReviewExecution(options: {
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    fullReviewScope: readonly string[];
    authoritativeDecision: AuthoritativeReviewRemediationDecision;
    authoritativeClassification: ReviewRemediationDecisionClassification;
    persistedDecisionSha256?: string | null;
}): {
    contract: ReviewRemediationReviewContract;
    validationAuthority: ReviewRemediationReviewContractValidationAuthority;
} {
    const authoritativeDecision = bindAuthoritativeRemediationDecisionToPreflight(
        options.authoritativeDecision,
        options.preflightSha256
    );
    const contract = buildReviewRemediationReviewContract({
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256: options.preflightSha256,
        fullReviewScope: options.fullReviewScope,
        authoritativeDecision,
        classification: options.authoritativeClassification
    });
    const validationAuthority: ReviewRemediationReviewContractValidationAuthority = {
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256: options.preflightSha256,
        mode: contract.mode,
        fullReviewScope: options.fullReviewScope,
        persistedDecisionSha256: options.persistedDecisionSha256
            ?? options.authoritativeDecision.decision_sha256,
        authoritativeDecisionSha256: options.authoritativeDecision.decision_sha256,
        authoritativeClassificationSha256: options.authoritativeDecision.classification_sha256,
        authoritativeDecision,
        authoritativeClassification: options.authoritativeClassification
    };
    const violations = getReviewRemediationReviewContractViolations(contract, validationAuthority);
    if (violations.length > 0) {
        throw new Error(`Authenticated remediation review execution is invalid: ${violations.join(' ')}`);
    }
    return { contract, validationAuthority };
}

/**
 * A failed baseline review always repeats, so its lane is executable. A passed baseline review (authenticated
 * baseline without fix-now items) is kept when the change does not reach its scope; it then authorizes the kept
 * lanes without an execution contract of its own.
 */
export function isKeptPassedRemediationOrigin(
    classification: ReviewRemediationDecisionClassification,
    lane: ReviewRemediationLaneDecision
): boolean {
    if (lane.mode !== 'REUSE' || lane.invalidated || classification.source !== 'delta') return false;
    const validation = validateReviewRemediationBaselineArtifact({
        artifactPath: classification.delta.baseline.artifact_path,
        expectedArtifactSha256: classification.delta.baseline.artifact_sha256,
        expectedTaskId: classification.delta.task_id,
        expectedReviewType: classification.delta.review_type,
        expectedReviewTreeStateSha256: classification.delta.baseline.review_tree_state_sha256
    });
    return validation.valid && validation.artifact?.fix_now_items.length === 0;
}

export function buildKeptPassedOriginAuthority(options: {
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    fullReviewScope: readonly string[];
    authoritativeDecision: AuthoritativeReviewRemediationDecision;
    authoritativeClassification: ReviewRemediationDecisionClassification;
}): ReviewRemediationReviewContractValidationAuthority {
    const authoritativeDecision = bindAuthoritativeRemediationDecisionToPreflight(
        options.authoritativeDecision,
        options.preflightSha256
    );
    return {
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256: options.preflightSha256,
        // The kept origin is not reviewed again; this authority only names the decision that kept the other lanes.
        mode: 'FULL',
        fullReviewScope: options.fullReviewScope,
        persistedDecisionSha256: options.authoritativeDecision.decision_sha256,
        authoritativeDecisionSha256: options.authoritativeDecision.decision_sha256,
        authoritativeClassificationSha256: options.authoritativeDecision.classification_sha256,
        authoritativeDecision,
        authoritativeClassification: options.authoritativeClassification
    };
}
