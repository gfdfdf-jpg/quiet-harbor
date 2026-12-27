import { countNextStepWork } from '../../core/next-step-measurement';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { isPlainRecord } from '../../core/records';
import { validateReviewRemediationBaselineArtifact, type ReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import { getRemediationContractClassificationBindingViolations } from './review-remediation-classification-authority';
import { getAuthoritativeReviewRemediationDecisionViolations,
    resolvePersistedReviewRemediationLaneDecision } from './review-remediation-decision-contract';
import {
    buildCompleteScopeLineageSha256,
    getReviewRemediationFindingReconciliationViolations,
    hasExactKeys,
    hashList,
    normalizeCanonicalIds,
    normalizeCanonicalPaths,
    REVIEW_REMEDIATION_REVIEW_CONTRACT_SCHEMA_VERSION,
    SHA256_PATTERN,
    stringList,
    type ReviewRemediationAuthoritativeDecisionBinding,
    type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractBase,
    type ReviewRemediationReviewContractDelta,
    type ReviewRemediationReviewContractValidationAuthority
} from './review-remediation-review-contract-model';

const REVIEW_CONTRACT_KEYS = [
    'authoritative_decision_sha256',
    'base',
    'classification_sha256',
    'complete_scope_lineage_sha256',
    'contract_sha256',
    'delta',
    'finding_reconciliation',
    'full_review_scope',
    'full_review_scope_sha256',
    'mode',
    'preflight_sha256',
    'review_type',
    'schema_version',
    'source',
    'task_id'
] as const;
const REVIEW_CONTRACT_BASE_KEYS = [
    'baseline_artifact_path',
    'baseline_artifact_sha256',
    'delta_base_snapshot_sha256',
    'review_context_sha256',
    'review_receipt_sha256',
    'review_receipt_snapshot_sha256',
    'review_scope_sha256',
    'review_tree_state_sha256',
    'scope_sha256'
] as const;
const REVIEW_CONTRACT_DELTA_KEYS = [
    'classification_sha256',
    'context_files',
    'context_files_sha256',
    'current_snapshot_sha256',
    'origin_review_type',
    'required_delta_targets',
    'required_delta_targets_sha256'
] as const;
const REVIEW_CONTRACT_RECONCILIATION_KEYS = [
    'baseline_finding_ids',
    'baseline_finding_ids_sha256',
    'protected_fix_now_finding_ids',
    'protected_fix_now_finding_ids_sha256',
    'protected_open_finding_ids',
    'protected_open_finding_ids_sha256',
    'resolvable_finding_ids',
    'resolvable_finding_ids_sha256'
] as const;

export function getAuthenticatedBaselineReviewScopeViolation(
    base: ReviewRemediationReviewContractBase,
    baseline: ReviewRemediationBaselineArtifact
): string | null {
    return base.review_scope_sha256 === baseline.bindings.scope.review_scope_sha256
        ? null
        : 'DELTA review_execution base review_scope_sha256 does not match the authenticated baseline.';
}

export function getRemediationContractDecisionBindingViolation(
    contract: Pick<ReviewRemediationReviewContract,
        'authoritative_decision_sha256' | 'classification_sha256'>,
    persistedDecisionSha256: unknown,
    authoritativeDecisionSha256: unknown,
    authoritativeClassificationSha256: string
): string | null {
    const persisted = String(persistedDecisionSha256 || '').trim().toLowerCase();
    const authoritative = String(authoritativeDecisionSha256 || '').trim().toLowerCase();
    const classification = String(authoritativeClassificationSha256 || '').trim().toLowerCase();
    return SHA256_PATTERN.test(persisted)
        && SHA256_PATTERN.test(authoritative)
        && SHA256_PATTERN.test(classification)
        && persisted === authoritative
        && contract.authoritative_decision_sha256 === authoritative
        && contract.classification_sha256 === classification
        ? null
        : 'persisted remediation review execution contract is not bound to the final authoritative lane decision and classification';
}

/** Validation needs either the complete remediation authority or none of it, for an initial FULL review. */
function hasCompleteValidationAuthority(expected: ReviewRemediationReviewContractValidationAuthority): boolean {
    if (
        !isPlainRecord(expected)
        || !String(expected.taskId || '').trim()
        || expected.taskId !== String(expected.taskId).trim()
        || !/^[a-z][a-z0-9-]*$/u.test(String(expected.reviewType || ''))
        || !SHA256_PATTERN.test(String(expected.preflightSha256 || ''))
        || !['FULL', 'DELTA'].includes(String(expected.mode || ''))
        || !Array.isArray(expected.fullReviewScope)
        || expected.fullReviewScope.some((entry) => typeof entry !== 'string')
        || ![
            'persistedDecisionSha256',
            'authoritativeDecisionSha256',
            'authoritativeClassificationSha256',
            'authoritativeDecision',
            'authoritativeClassification'
        ]
            .every((key) => Object.prototype.hasOwnProperty.call(expected, key))
    ) {
        return false;
    }
    const expectsInitialFull = expected.mode === 'FULL'
        && expected.persistedDecisionSha256 === null
        && expected.authoritativeDecisionSha256 === null
        && expected.authoritativeClassificationSha256 === null
        && expected.authoritativeDecision === null
        && expected.authoritativeClassification === null;
    const expectsRemediation = SHA256_PATTERN.test(String(expected.persistedDecisionSha256 || ''))
        && SHA256_PATTERN.test(String(expected.authoritativeDecisionSha256 || ''))
        && SHA256_PATTERN.test(String(expected.authoritativeClassificationSha256 || ''))
        && isPlainRecord(expected.authoritativeDecision)
        && isPlainRecord(expected.authoritativeClassification);
    return expectsInitialFull || expectsRemediation;
}

function getContractFieldViolations(
    contract: ReviewRemediationReviewContract,
    expected: ReviewRemediationReviewContractValidationAuthority
): string[] {
    const violations: string[] = [];
    if (!hasExactKeys(contract as unknown as Record<string, unknown>, REVIEW_CONTRACT_KEYS)) {
        violations.push('review_execution contract must contain exactly the canonical top-level fields.');
    }
    if (contract.schema_version !== REVIEW_REMEDIATION_REVIEW_CONTRACT_SCHEMA_VERSION) {
        violations.push('review_execution schema_version must be 1.');
    }
    if (!String(contract.task_id || '').trim() || contract.task_id !== String(contract.task_id).trim()) {
        violations.push('review_execution task_id must be non-empty canonical text.');
    }
    if (!/^[a-z][a-z0-9-]*$/u.test(String(contract.review_type || ''))) {
        violations.push('review_execution review_type must be non-empty canonical text.');
    }
    if (!['FULL', 'DELTA'].includes(contract.mode)) {
        violations.push('review_execution mode must be FULL or DELTA.');
    }
    const expectedSource = expected.mode === 'DELTA'
        ? 'remediation_delta'
        : expected.authoritativeDecision
            ? 'remediation_full'
            : 'initial_full';
    if (contract.source !== expectedSource) {
        violations.push(`review_execution source must be '${expectedSource}'.`);
    }
    if (!SHA256_PATTERN.test(String(contract.preflight_sha256 || ''))) {
        violations.push('review_execution preflight_sha256 is invalid.');
    }
    if (
        contract.authoritative_decision_sha256 !== null
        && !SHA256_PATTERN.test(String(contract.authoritative_decision_sha256 || ''))
    ) {
        violations.push('review_execution authoritative_decision_sha256 is invalid.');
    }
    if (
        contract.classification_sha256 !== null
        && !SHA256_PATTERN.test(String(contract.classification_sha256 || ''))
    ) {
        violations.push('review_execution classification_sha256 is invalid.');
    }
    if (expectedSource === 'initial_full') {
        if (contract.authoritative_decision_sha256 !== null || contract.classification_sha256 !== null) {
            violations.push('initial FULL review_execution must not carry remediation decision or classification lineage.');
        }
    } else {
        if (!SHA256_PATTERN.test(String(contract.authoritative_decision_sha256 || ''))) {
            violations.push('remediation review_execution authoritative_decision_sha256 is required.');
        }
        if (!SHA256_PATTERN.test(String(contract.classification_sha256 || ''))) {
            violations.push('remediation review_execution classification_sha256 is required.');
        }
        const decisionBindingViolation = getRemediationContractDecisionBindingViolation(
            contract,
            expected.persistedDecisionSha256,
            expected.authoritativeDecisionSha256,
            String(expected.authoritativeClassificationSha256 || '')
        );
        if (decisionBindingViolation) {
            violations.push(decisionBindingViolation);
        }
    }
    return violations;
}

function getDecisionAuthorityViolations(
    decision: ReviewRemediationAuthoritativeDecisionBinding,
    expected: ReviewRemediationReviewContractValidationAuthority
): string[] {
    const violations = getAuthoritativeReviewRemediationDecisionViolations(decision, {
        expectedTaskId: expected.taskId
    });
    if (
        decision.decision_sha256 !== expected.authoritativeDecisionSha256
        || decision.classification_sha256 !== expected.authoritativeClassificationSha256
    ) {
        violations.push(
            'current remediation validation authority does not match its decision or classification hashes.'
        );
    }
    if (decision.status !== 'READY') {
        violations.push(
            'current remediation validation authority decision must be READY.'
        );
    }
    if (
        !SHA256_PATTERN.test(String(decision.preflight_sha256 || ''))
        || decision.preflight_sha256 !== expected.preflightSha256
    ) {
        violations.push(
            'current remediation validation authority has a stale decision preflight_sha256.'
        );
    }
    const recordedAuthorityLane = Array.isArray(decision.lane_decisions)
        ? decision.lane_decisions.find((entry) => (
            isPlainRecord(entry) && entry.review_type === expected.reviewType
        ))
        : null;
    const authorityLane = recordedAuthorityLane
        ? resolvePersistedReviewRemediationLaneDecision(expected.authoritativeClassification, recordedAuthorityLane) : null;
    if (!authorityLane) {
        violations.push(
            `current remediation validation authority has no lane '${expected.reviewType}'.`
        );
    } else if (authorityLane.mode !== expected.mode) {
        violations.push(
            `current remediation validation authority lane mode '${authorityLane.mode}' does not match `
            + `expected '${expected.mode}'.`
        );
    }
    return violations;
}

function getCurrentScopeViolations(
    contract: ReviewRemediationReviewContract,
    expected: ReviewRemediationReviewContractValidationAuthority
): string[] {
    const violations: string[] = [];
    if (contract.task_id !== expected.taskId) {
        violations.push('review_execution task_id does not match the current task.');
    }
    if (contract.review_type !== expected.reviewType) {
        violations.push('review_execution review_type does not match the current review lane.');
    }
    if (contract.preflight_sha256 !== expected.preflightSha256) {
        violations.push('review_execution preflight_sha256 is stale.');
    }
    if (contract.mode !== expected.mode) {
        violations.push(`review_execution mode '${contract.mode}' does not match expected '${expected.mode}'.`);
    }
    if (contract.full_review_scope_sha256 !== hashList(normalizeCanonicalPaths(stringList(contract.full_review_scope)))) {
        violations.push('review_execution full review scope hash is invalid.');
    }
    if (JSON.stringify(stringList(contract.full_review_scope))
        !== JSON.stringify(normalizeCanonicalPaths(stringList(contract.full_review_scope)))) {
        violations.push('review_execution full review scope must be canonical and duplicate-free.');
    }
    const expectedFullReviewScope = normalizeCanonicalPaths(expected.fullReviewScope);
    if (JSON.stringify(contract.full_review_scope) !== JSON.stringify(expectedFullReviewScope)) {
        violations.push('review_execution full review scope does not match the authoritative current preflight scope.');
    }
    return violations;
}

function getDeltaLineageViolations(
    contract: ReviewRemediationReviewContract,
    base: ReviewRemediationReviewContractBase,
    delta: ReviewRemediationReviewContractDelta,
    expected: ReviewRemediationReviewContractValidationAuthority
): string[] {
    const violations: string[] = [];
    if (!isPlainRecord(base) || !hasExactKeys(
        base as unknown as Record<string, unknown>,
        REVIEW_CONTRACT_BASE_KEYS
    )) {
        violations.push('DELTA review_execution base must contain exactly the canonical fields.');
    }
    if (!isPlainRecord(delta) || !hasExactKeys(
        delta as unknown as Record<string, unknown>,
        REVIEW_CONTRACT_DELTA_KEYS
    )) {
        violations.push('DELTA review_execution delta must contain exactly the canonical fields.');
    }
    const targets = normalizeCanonicalPaths(stringList(delta.required_delta_targets));
    const contextFiles = normalizeCanonicalPaths(stringList(delta.context_files));
    if (targets.length === 0 || delta.required_delta_targets_sha256 !== hashList(targets)) {
        violations.push('DELTA review_execution target coverage hash is invalid.');
    }
    if (JSON.stringify(stringList(delta.required_delta_targets)) !== JSON.stringify(targets)) {
        violations.push('DELTA review_execution targets must be canonical and duplicate-free.');
    }
    if (delta.context_files_sha256 !== hashList(contextFiles)) {
        violations.push('DELTA review_execution context file hash is invalid.');
    }
    if (JSON.stringify(stringList(delta.context_files)) !== JSON.stringify(contextFiles)) {
        violations.push('DELTA review_execution context files must be canonical and duplicate-free.');
    }
    const fullScope = new Set(normalizeCanonicalPaths(stringList(contract.full_review_scope)));
    if (targets.some((target) => !fullScope.has(target))) {
        violations.push('DELTA review_execution contains an out-of-scope target.');
    }
    if (contextFiles.some((contextFile) => !fullScope.has(contextFile))) {
        violations.push('DELTA review_execution contains an out-of-scope context file.');
    }
    if (
        (expected.authoritativeClassification?.source === 'delta'
            ? expected.authoritativeClassification.delta.lane_deltas?.[contract.review_type]?.classification_sha256
                ?? contract.classification_sha256 : contract.classification_sha256) !== delta.classification_sha256
        || !SHA256_PATTERN.test(String(delta.classification_sha256 || ''))
    ) {
        violations.push('DELTA review_execution classification lineage is invalid.');
    }
    for (const [label, hash] of Object.entries({
        baseline_artifact_sha256: base.baseline_artifact_sha256,
        review_receipt_sha256: base.review_receipt_sha256,
        review_receipt_snapshot_sha256: base.review_receipt_snapshot_sha256,
        review_context_sha256: base.review_context_sha256,
        review_tree_state_sha256: base.review_tree_state_sha256,
        review_scope_sha256: base.review_scope_sha256,
        scope_sha256: base.scope_sha256,
        delta_base_snapshot_sha256: base.delta_base_snapshot_sha256,
        current_snapshot_sha256: delta.current_snapshot_sha256
    })) {
        countNextStepWork('visit:review-remediation-review-contract:event:922');
        if (!SHA256_PATTERN.test(String(hash || ''))) {
            violations.push(`DELTA review_execution ${label} is invalid.`);
        }
    }
    return violations;
}

function authenticateContractBaseline(
    taskId: string,
    base: ReviewRemediationReviewContractBase,
    delta: ReviewRemediationReviewContractDelta
): { baseline: ReviewRemediationBaselineArtifact | null; violation: string | null } {
    const baselineValidation = validateReviewRemediationBaselineArtifact({
        artifactPath: base.baseline_artifact_path,
        expectedArtifactSha256: base.baseline_artifact_sha256,
        expectedTaskId: taskId,
        expectedReviewType: delta.origin_review_type,
        expectedReceiptSha256: base.review_receipt_sha256,
        expectedReviewContextSha256: base.review_context_sha256,
        expectedReviewTreeStateSha256: base.review_tree_state_sha256,
        expectedScopeSha256: base.scope_sha256
    });
    if (!baselineValidation.valid || !baselineValidation.artifact) {
        return {
            baseline: null,
            violation: `DELTA review_execution base lineage is invalid: ${baselineValidation.violations.join(' ')}`
        };
    }
    if (
        baselineValidation.artifact.bindings.receipt.snapshot_sha256
            !== base.review_receipt_snapshot_sha256
        || baselineValidation.artifact.delta_base?.snapshot_sha256
            !== base.delta_base_snapshot_sha256
    ) {
        return {
            baseline: null,
            violation: 'DELTA review_execution base snapshot lineage does not match the authenticated baseline.'
        };
    }
    return {
        baseline: baselineValidation.artifact,
        violation: getAuthenticatedBaselineReviewScopeViolation(base, baselineValidation.artifact)
    };
}

function getFindingPartitionViolations(
    reconciliation: Record<string, unknown>,
    mode: ReviewRemediationReviewContract['mode']
): string[] {
    const violations: string[] = [];
    if (!hasExactKeys(reconciliation, REVIEW_CONTRACT_RECONCILIATION_KEYS)) {
        violations.push('review_execution finding reconciliation must contain exactly the canonical fields.');
    }
    const baselineIds = normalizeCanonicalIds(stringList(reconciliation.baseline_finding_ids));
    const resolvableIds = normalizeCanonicalIds(stringList(reconciliation.resolvable_finding_ids));
    const protectedIds = normalizeCanonicalIds(stringList(reconciliation.protected_open_finding_ids));
    const protectedFixNowIds = normalizeCanonicalIds(stringList(reconciliation.protected_fix_now_finding_ids));
    if (reconciliation.baseline_finding_ids_sha256 !== hashList(baselineIds)
        || reconciliation.resolvable_finding_ids_sha256 !== hashList(resolvableIds)
        || reconciliation.protected_open_finding_ids_sha256 !== hashList(protectedIds)
        || reconciliation.protected_fix_now_finding_ids_sha256 !== hashList(protectedFixNowIds)) {
        violations.push('review_execution finding reconciliation hashes are invalid.');
    }
    if (JSON.stringify(stringList(reconciliation.baseline_finding_ids)) !== JSON.stringify(baselineIds)
        || JSON.stringify(stringList(reconciliation.resolvable_finding_ids)) !== JSON.stringify(resolvableIds)
        || JSON.stringify(stringList(reconciliation.protected_open_finding_ids)) !== JSON.stringify(protectedIds)
        || JSON.stringify(stringList(reconciliation.protected_fix_now_finding_ids))
            !== JSON.stringify(protectedFixNowIds)) {
        violations.push('review_execution finding reconciliation ids must be canonical and duplicate-free.');
    }
    const partition = normalizeCanonicalIds([...resolvableIds, ...protectedIds]);
    if (partition.length !== baselineIds.length || partition.some((entry, index) => entry !== baselineIds[index])) {
        violations.push('review_execution finding reconciliation is not a complete disjoint baseline partition.');
    }
    if (protectedFixNowIds.some((findingId) => !protectedIds.includes(findingId))) {
        violations.push('review_execution protected fix-now findings must remain in the protected-open partition.');
    }
    if (mode === 'DELTA' && protectedFixNowIds.length > 0) {
        violations.push('DELTA review_execution cannot close protected fix-now findings outside covered targets.');
    }
    return violations;
}

export function getReviewRemediationReviewContractViolations(
    value: unknown,
    expected: ReviewRemediationReviewContractValidationAuthority
): string[] {
    if (!isPlainRecord(value)) {
        return ['review_execution contract must be an object.'];
    }
    if (!hasCompleteValidationAuthority(expected)) {
        return [
            'review_execution validation requires complete current task, lane, preflight, mode, full-scope, '
            + 'and remediation-decision authority.'
        ];
    }
    const contract = value as unknown as ReviewRemediationReviewContract;
    const acceptsSupersededDeltaBaseline = expected.acceptedCurrentPassReplacement === true
        && contract.mode === 'DELTA';
    const violations = getContractFieldViolations(contract, expected);
    const authorityViolations = expected.authoritativeDecision
        ? getDecisionAuthorityViolations(expected.authoritativeDecision, expected) : [];
    const classificationViolations = expected.authoritativeDecision
        ? getRemediationContractClassificationBindingViolations(
            contract,
            expected.authoritativeDecision,
            expected.authoritativeClassification,
            { allowSupersededBaseline: expected.acceptedCurrentPassReplacement === true }
        )
        : [];
    violations.push(...authorityViolations, ...classificationViolations, ...getCurrentScopeViolations(contract, expected));
    let authenticatedBaseline: ReviewRemediationBaselineArtifact | null = null;
    if (contract.mode === 'DELTA') {
        if (!contract.base || !contract.delta) {
            violations.push('DELTA review_execution requires base and delta lineage.');
        } else {
            violations.push(...getDeltaLineageViolations(contract, contract.base, contract.delta, expected));
            if (
                !acceptsSupersededDeltaBaseline
                && authorityViolations.length === 0
                && classificationViolations.length === 0
            ) {
                const { baseline, violation } = authenticateContractBaseline(contract.task_id, contract.base, contract.delta);
                authenticatedBaseline = baseline;
                if (violation) violations.push(violation);
            }
        }
    } else if (contract.base !== null || contract.delta !== null) {
        violations.push('FULL review_execution must not carry DELTA base or target lineage.');
    }
    const reconciliation = contract.finding_reconciliation;
    if (!isPlainRecord(reconciliation)) {
        violations.push('review_execution finding reconciliation contract is missing.');
    } else {
        violations.push(...getFindingPartitionViolations(reconciliation, contract.mode));
        if (!acceptsSupersededDeltaBaseline) {
            violations.push(...getReviewRemediationFindingReconciliationViolations(
                reconciliation,
                contract.mode === 'DELTA' && contract.delta?.origin_review_type === contract.review_type
                    ? authenticatedBaseline
                    : null,
                contract.mode === 'DELTA' && contract.delta
                    ? normalizeCanonicalPaths(stringList(contract.delta.required_delta_targets))
                    : []
            ));
        }
    }
    if (contract.complete_scope_lineage_sha256 !== buildCompleteScopeLineageSha256(contract)) {
        violations.push('review_execution complete-scope lineage hash is invalid.');
    }
    const withoutHash = { ...contract } as Record<string, unknown>;
    delete withoutHash.contract_sha256;
    if (contract.contract_sha256 !== sha256RedactedJsonPayload(withoutHash)) {
        violations.push('review_execution contract hash is invalid.');
    }
    return violations;
}
