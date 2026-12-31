import * as fs from 'node:fs';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { isPlainRecord } from '../../core/records';
import { collectReviewRemediationProtectedBoundarySignals, hasOnlyLaneOwnFullReviewReasons, getReviewRemediationModeAssessmentViolations,
    hasReviewRemediationPolicySourceChange, PROTECTED_BOUNDARY_SIGNAL_OWNERS,
    resolveReviewRemediationModePolicyFromSnapshot, resolveReviewRemediationScopeReviewTypes } from '../../policy/review-remediation-mode-policy';
import { normalizePath } from '../shared/helpers';
import { validateReviewRemediationBaselineArtifact, type ReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import { resolveProfilePolicySnapshotSha256 } from './review-remediation-decision-classification';
import { resolvePersistedReviewRemediationLaneDecision, type AuthoritativeReviewRemediationDecision,
    type ReviewRemediationDecisionClassification } from './review-remediation-decision-contract';
import type { ReviewRemediationDeltaClassification } from './review-remediation-delta';
import { buildReviewRemediationFindingScope } from './review-remediation-finding-scope';
import { hashList, normalizeCanonicalPaths, type ReviewRemediationAuthoritativeDecisionBinding, type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractBase, type ReviewRemediationReviewMode } from './review-remediation-review-contract-model';
import { getReviewRemediationDeltaHistoryViolations, getReviewRemediationScopeReviewTypesViolations, resolveRemediationRepositoryRoot } from './review-remediation-scope-review-types';
import { getReviewRemediationDeltaClassificationViolations } from './review-remediation-delta-classification-validation';

export function readAuthenticatedBaseline(
    delta: ReviewRemediationDeltaClassification
): ReviewRemediationBaselineArtifact {
    const validation = validateReviewRemediationBaselineArtifact({
        artifactPath: delta.baseline.artifact_path,
        expectedArtifactSha256: delta.baseline.artifact_sha256,
        expectedTaskId: delta.task_id,
        expectedReviewType: delta.review_type,
        expectedReviewTreeStateSha256: delta.baseline.review_tree_state_sha256
    });
    if (!validation.valid || !validation.artifact) {
        throw new Error(
            `Review remediation DELTA baseline is invalid: ${validation.violations.join(' ')}`
        );
    }
    return validation.artifact;
}

export function getScopeBindingViolations(classification: ReviewRemediationDecisionClassification,
    decision?: AuthoritativeReviewRemediationDecision, verifyCurrentLineLimit = false): string[] {
    if (classification.source !== 'delta') return [];
    if (!classification.delta.mode_policy_assessment) return [];
    if (!fs.existsSync(classification.delta.baseline.artifact_path)) {
        return ['authenticated remediation baseline is unavailable.'];
    }
    const baseline = readAuthenticatedBaseline(classification.delta);
    if (resolveProfilePolicySnapshotSha256(classification.profilePolicySnapshot)
        !== baseline.bindings.policy.profile_policy_snapshot_sha256) {
        return ['remediation scope policy snapshot differs from the authenticated baseline.'];
    }
    const resolution = resolveReviewRemediationModePolicyFromSnapshot(classification.profilePolicySnapshot);
    const assessment = classification.delta.mode_policy_assessment;
    const repoRoot = resolveRemediationRepositoryRoot(classification.delta.baseline.artifact_path);
    const globalSignals = [...assessment.protected_boundary_signals, ...collectReviewRemediationProtectedBoundarySignals({
        changedFiles: classification.delta.documents_only ? [] : classification.delta.changed_files
    })].some((signal) => !(signal in PROTECTED_BOUNDARY_SIGNAL_OWNERS));
    const requiresEveryLaneFull = resolveReviewRemediationScopeReviewTypes(assessment) === null || !classification.delta.scope.membership_unchanged
        || resolution.policy.force_full_categories.includes(classification.delta.category)
        || hasReviewRemediationPolicySourceChange(classification.delta.changed_files, repoRoot) || globalSignals
        || assessment.full_review_reasons.some((reason) => reason === 'task criteria changed after the authenticated review baseline'
            || reason === 'review policy changed after the authenticated review baseline');
    const globalScopeViolations = requiresEveryLaneFull
        && (!decision || decision.lane_decisions.some((recordedLane) => {
            const lane = resolvePersistedReviewRemediationLaneDecision(classification, recordedLane);
            return !lane.invalidated || lane.mode !== 'FULL' || lane.reuse_eligible;
        }))
        ? ['remediation requires every lane to be invalidated in FULL.'] : [];
    return [...globalScopeViolations, ...getReviewRemediationModeAssessmentViolations({
        assessment: classification.delta.mode_policy_assessment, allowLegacyScope: true,
        policy: resolution.policy, legacyFallback: resolution.legacy_fallback,
        reviewType: classification.delta.review_type, category: classification.delta.category,
        changedFilesCount: classification.delta.changed_files.length, changedLinesTotal: classification.delta.changed_lines_total
    }), ...getReviewRemediationScopeReviewTypesViolations({
        repoRoot,
        delta: classification.delta, profilePolicySnapshot: classification.profilePolicySnapshot,
        verifyCurrentLineLimit,
        authenticatedPreflightSha256: decision && 'preflight_sha256' in decision
            && typeof decision.preflight_sha256 === 'string' ? decision.preflight_sha256 : undefined
    })];
}

/** The timeline records the parent decision only, so a lane's own delta ends its history at the parent. */
function getLaneHistoryViolations(delta: ReviewRemediationDeltaClassification, parentDelta: ReviewRemediationDeltaClassification,
    reviewType: string, profilePolicySnapshot: unknown): string[] {
    return getReviewRemediationDeltaHistoryViolations({
        repoRoot: resolveRemediationRepositoryRoot(delta.baseline.artifact_path), delta, reviewType, profilePolicySnapshot,
        ...(delta !== parentDelta ? { timelineBoundaryClassificationSha256: parentDelta.classification_sha256 } : {})
    });
}

/**
 * Authenticate a lane's cumulative fix against that lane's own last review, passed or failed. A failed review's
 * fix-now findings are reconciled from that lane's own baseline, as for the review that started the restart.
 */
function getLaneDelta(classification: Extract<ReviewRemediationDecisionClassification, { source: 'delta' }>,
    decision: AuthoritativeReviewRemediationDecision, reviewType: string): ReviewRemediationDeltaClassification {
    const parent = classification.delta;
    const candidate = parent.lane_deltas?.[reviewType];
    if (!candidate) return parent;
    const lane = decision.lane_decisions.find((entry) => entry.review_type === reviewType);
    const candidateScope = resolveReviewRemediationScopeReviewTypes(candidate.mode_policy_assessment);
    // FULL reasons that belong only to the review that started the restart leave the other reviews to their own measure.
    const parentAllowsLane = parent.full_review_required
        ? hasOnlyLaneOwnFullReviewReasons(parent) && reviewType !== parent.review_type
            && !parent.mode_policy_assessment?.full_review_types?.includes(reviewType)
        : parent.mode_policy_assessment?.delta_eligible_review_types.includes(reviewType) === true;
    if (!parentAllowsLane || candidate.full_review_required || lane?.mode !== 'DELTA'
        || candidate.task_id !== parent.task_id || candidate.review_type !== reviewType
        || !candidate.mode_policy_assessment?.delta_eligible_review_types.includes(reviewType)
        || !candidateScope?.includes(reviewType)
        || JSON.stringify(candidate.scope.full_review_scope) !== JSON.stringify(parent.scope.full_review_scope)
        || getReviewRemediationDeltaClassificationViolations(candidate).length) {
        throw new Error(`Carried DELTA for '${reviewType}' has invalid classification or scope.`);
    }
    readAuthenticatedBaseline(candidate);
    const childClassification = { ...classification, delta: candidate };
    const scopeViolations = getScopeBindingViolations(childClassification, decision);
    const historyViolations = getLaneHistoryViolations(candidate, parent, reviewType, classification.profilePolicySnapshot);
    if (scopeViolations.length || historyViolations.length) {
        throw new Error(`Carried DELTA for '${reviewType}' is not authenticated: ${[...scopeViolations, ...historyViolations].join(' ')}`);
    }
    return candidate;
}

/** The delta a contract may carry: the restart's own, or in DELTA mode this lane's measure of the same fix. */
export function authenticateContractDelta(
    taskId: string,
    reviewType: string,
    mode: ReviewRemediationReviewMode,
    decision: ReviewRemediationAuthoritativeDecisionBinding | null,
    classification: ReviewRemediationDecisionClassification | null
): ReviewRemediationDeltaClassification | null {
    if (classification?.source !== 'delta') {
        if (mode === 'DELTA') {
            throw new Error('DELTA review mode requires an authenticated non-FULL remediation delta classification.');
        }
        return null;
    }
    const parentDelta = classification.delta;
    if (parentDelta.task_id !== taskId || !decision || parentDelta.review_type !== decision.current_review_type
        || decision.classification_sha256 !== parentDelta.classification_sha256) {
        throw new Error('Remediation delta does not match the current task, review lane, or authoritative decision.');
    }
    const delta = mode === 'DELTA' ? getLaneDelta(classification, decision, reviewType) : parentDelta;
    if (mode === 'DELTA' && delta.full_review_required) {
        throw new Error('DELTA review mode requires an authenticated non-FULL remediation delta classification.');
    }
    if (mode === 'DELTA' && delta.mode_policy_assessment
        && !delta.mode_policy_assessment.delta_eligible_review_types.includes(reviewType)) {
        throw new Error('DELTA review lane is not eligible under the authenticated mode assessment.');
    }
    const deltaViolations = getReviewRemediationDeltaClassificationViolations(parentDelta);
    if (deltaViolations.length > 0) {
        throw new Error(`Remediation delta classification is invalid: ${deltaViolations.join(' ')}`);
    }
    const scopeViolations = getScopeBindingViolations(classification, decision);
    if (scopeViolations.length) throw new Error(scopeViolations.join(' '));
    if (mode === 'DELTA') {
        const historyViolations = getLaneHistoryViolations(delta, parentDelta, reviewType, classification.profilePolicySnapshot);
        if (historyViolations.length) throw new Error(historyViolations.join(' '));
    }
    return delta;
}

function getClassificationBaselineBindingViolation(
    base: ReviewRemediationReviewContractBase | null,
    baseline: unknown
): string | null {
    if (!isPlainRecord(base) || !isPlainRecord(baseline)) {
        return 'DELTA review_execution base does not match the authenticated classification baseline identity.';
    }
    const expected = {
        baseline_artifact_path: normalizePath(String(baseline.artifact_path || '')),
        baseline_artifact_sha256: String(baseline.artifact_sha256 || '').trim().toLowerCase(),
        review_tree_state_sha256: String(baseline.review_tree_state_sha256 || '').trim().toLowerCase(),
        delta_base_snapshot_sha256: String(baseline.delta_base_snapshot_sha256 || '').trim().toLowerCase()
    };
    const actual = {
        baseline_artifact_path: normalizePath(String(base.baseline_artifact_path || '')),
        baseline_artifact_sha256: String(base.baseline_artifact_sha256 || ''),
        review_tree_state_sha256: String(base.review_tree_state_sha256 || ''),
        delta_base_snapshot_sha256: String(base.delta_base_snapshot_sha256 || '')
    };
    return JSON.stringify(actual) === JSON.stringify(expected)
        ? null
        : 'DELTA review_execution base does not match the authenticated classification baseline identity.';
}

/**
 * A DELTA review reads targets inside the classification's scope, so its contract carries that scope.
 * A lane in FULL reviews its own current preflight scope, which the caller checks against the
 * authenticated preflight; the origin lane's DELTA union (the baseline files too) does not bound it.
 */
function getDeltaScopeBindingViolations(contract: ReviewRemediationReviewContract, delta: ReviewRemediationDeltaClassification,
    allowSupersededBaseline: boolean): string[] {
    const deltaScope = isPlainRecord(delta.scope)
        && Array.isArray(delta.scope.full_review_scope)
        && Array.isArray(delta.scope.required_delta_targets)
        && Array.isArray(delta.scope.optional_context_files)
        ? delta.scope
        : null;
    if (!deltaScope) return ['persisted authoritative DELTA classification scope is missing.'];
    const violations: string[] = [];
    if (JSON.stringify(contract.full_review_scope) !== JSON.stringify(normalizeCanonicalPaths(deltaScope.full_review_scope))) {
        violations.push(
            'review_execution full scope does not match the authenticated DELTA classification.'
        );
    }
    const baselineBindingViolation = getClassificationBaselineBindingViolation(
        contract.base,
        delta.baseline
    );
    if (baselineBindingViolation) {
        violations.push(baselineBindingViolation);
    }
    let expectedTargets = normalizeCanonicalPaths(deltaScope.required_delta_targets);
    let expectedContextFiles = normalizeCanonicalPaths(deltaScope.optional_context_files);
    if (allowSupersededBaseline && contract.delta) {
        expectedTargets = normalizeCanonicalPaths(contract.delta.required_delta_targets);
        expectedContextFiles = normalizeCanonicalPaths(contract.delta.context_files);
    } else if (delta.review_type === contract.review_type) {
        let findingScope;
        try {
            findingScope = buildReviewRemediationFindingScope(
                readAuthenticatedBaseline(delta),
                deltaScope.required_delta_targets,
                deltaScope.full_review_scope
            );
        } catch (error: unknown) {
            violations.push(error instanceof Error ? error.message : String(error));
            return violations;
        }
        violations.push(...findingScope.fullReviewReasons);
        expectedTargets = normalizeCanonicalPaths(findingScope.requiredTargets);
        expectedContextFiles = normalizeCanonicalPaths(findingScope.contextFiles);
    }
    const expectedDelta = {
        origin_review_type: delta.review_type,
        classification_sha256: delta.classification_sha256,
        current_snapshot_sha256: delta.current_snapshot_sha256,
        required_delta_targets: expectedTargets,
        required_delta_targets_sha256: hashList(expectedTargets),
        context_files: expectedContextFiles,
        context_files_sha256: hashList(expectedContextFiles)
    };
    if (JSON.stringify(contract.delta) !== JSON.stringify(expectedDelta)) {
        violations.push(
            'DELTA review_execution targets, context files, or snapshot do not match the authenticated classification.'
        );
    }
    return violations;
}

function getDeltaClassificationBindingViolations(contract: ReviewRemediationReviewContract,
    decision: AuthoritativeReviewRemediationDecision, classification: Record<string, unknown>,
    allowSupersededBaseline: boolean): string[] {
    if (!isPlainRecord(classification.delta)) {
        return ['persisted authoritative DELTA classification payload is missing.'];
    }
    const violations: string[] = [];
    const typedClassification = classification as unknown as Extract<ReviewRemediationDecisionClassification, { source: 'delta' }>;
    const parentDelta = typedClassification.delta;
    const deltaViolations = getReviewRemediationDeltaClassificationViolations(parentDelta);
    if (deltaViolations.length > 0) {
        violations.push(
            `persisted authoritative DELTA classification is invalid: ${deltaViolations.join(' ')}`
        );
    }
    if (parentDelta.classification_sha256 !== decision.classification_sha256) {
        violations.push('persisted DELTA classification hash does not match the authoritative decision.');
    }
    let delta = parentDelta;
    try {
        // A recorded FULL replacement is checked against the current preflight and its own receipt.
        // Only a new execution or a DELTA still depends on the earlier review's snapshots.
        if (contract.mode !== 'FULL' || !allowSupersededBaseline)
            violations.push(...getScopeBindingViolations(typedClassification, decision));
        if (contract.mode === 'DELTA') {
            delta = getLaneDelta(typedClassification, decision, contract.review_type);
            if (delta.mode_policy_assessment
                && resolveReviewRemediationScopeReviewTypes(delta.mode_policy_assessment) === null) {
                violations.push('unclassified remediation review scopes require FULL mode.');
            }
            violations.push(...getLaneHistoryViolations(
                delta, parentDelta, contract.review_type, typedClassification.profilePolicySnapshot));
            if (delta.mode_policy_assessment && !delta.mode_policy_assessment.delta_eligible_review_types.includes(contract.review_type)) {
                violations.push('DELTA review lane is not eligible under the authenticated mode assessment.');
            }
        }
    } catch (error) {
        violations.push(error instanceof Error ? error.message : String(error));
    }
    if (parentDelta.task_id !== decision.task_id || parentDelta.review_type !== decision.current_review_type) {
        violations.push(
            'persisted DELTA classification does not match the authoritative task and review lane (failed review origin).'
        );
    }
    if (contract.mode === 'DELTA') {
        violations.push(...getDeltaScopeBindingViolations(contract, delta, allowSupersededBaseline));
    }
    return violations;
}

export function getRemediationContractClassificationBindingViolations(
    contract: ReviewRemediationReviewContract,
    decision: AuthoritativeReviewRemediationDecision,
    classification: unknown,
    options: { allowSupersededBaseline?: boolean } = {}
): string[] {
    if (!isPlainRecord(classification)) {
        return ['persisted remediation review execution classification is missing.'];
    }
    const violations: string[] = [];
    const source = String(classification.source || '');
    if (source !== decision.classification_source) {
        violations.push('persisted remediation classification source does not match the authoritative decision.');
    }
    if (contract.classification_sha256 !== decision.classification_sha256) {
        violations.push('review_execution classification_sha256 does not match the authoritative decision.');
    }
    if (source === 'delta') {
        violations.push(...getDeltaClassificationBindingViolations(
            contract, decision, classification, options.allowSupersededBaseline === true));
    } else if (source === 'runtime_fix') {
        if (!isPlainRecord(classification.classification)) {
            violations.push('persisted authoritative runtime-fix classification payload is missing.');
            return violations;
        }
        const classificationSha256 = sha256RedactedJsonPayload(
            classification.classification
        );
        if (classificationSha256 !== decision.classification_sha256) {
            violations.push('persisted runtime-fix classification hash does not match the authoritative decision.');
        }
    } else {
        violations.push(`persisted remediation classification source '${source || 'missing'}' is invalid.`);
    }
    return violations;
}
