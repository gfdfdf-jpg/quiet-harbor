import * as path from 'node:path';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { resolveReviewRemediationScopeReviewTypes } from '../../policy/review-remediation-mode-policy';
import { normalizePath } from '../shared/helpers';
import type { ReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import { authenticateContractDelta, getScopeBindingViolations, readAuthenticatedBaseline } from './review-remediation-classification-authority';
import { readRestartReviewClassification } from './review-remediation-classification-evidence';
import {
    getAuthoritativeReviewRemediationDecisionViolations,
    resolvePersistedReviewRemediationLaneDecision,
    type ReviewRemediationDecisionClassification
} from './review-remediation-decision-contract';
import type { ReviewRemediationDeltaClassification } from './review-remediation-delta';
import { buildReviewRemediationFindingScope } from './review-remediation-finding-scope';
import {
    buildCompleteScopeLineageSha256,
    buildReviewRemediationFindingReconciliation,
    hashList,
    normalizeCanonicalPaths,
    normalizeHash,
    REVIEW_REMEDIATION_REVIEW_CONTRACT_SCHEMA_VERSION,
    type ReviewRemediationAuthoritativeDecisionBinding,
    type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractBase,
    type ReviewRemediationReviewContractDelta,
    type ReviewRemediationReviewContractValidationAuthority,
    type ReviewRemediationReviewMode
} from './review-remediation-review-contract-model';
import { getReviewRemediationDeltaClassificationViolations } from './review-remediation-delta-classification-validation';

export { getRemediationContractClassificationBindingViolations } from './review-remediation-classification-authority';
export {
    buildReviewerRemediationCoverageDeclaration,
    formatDeltaFindingIdExpectation,
    getReviewerRemediationCoverageViolations,
    type ReviewerRemediationCoverageDeclaration
} from './review-remediation-coverage-declaration';
export {
    buildReviewRemediationFindingReconciliation,
    getReviewRemediationFindingReconciliationViolations,
    REVIEW_REMEDIATION_REVIEW_CONTRACT_SCHEMA_VERSION
} from './review-remediation-review-contract-model';
export type {
    ReviewRemediationAuthoritativeDecisionBinding,
    ReviewRemediationFindingReconciliationContract,
    ReviewRemediationReviewContract,
    ReviewRemediationReviewContractBase,
    ReviewRemediationReviewContractDelta,
    ReviewRemediationReviewContractValidationAuthority,
    ReviewRemediationReviewMode
} from './review-remediation-review-contract-model';
export {
    getAuthenticatedBaselineReviewScopeViolation,
    getRemediationContractDecisionBindingViolation,
    getReviewRemediationReviewContractViolations
} from './review-remediation-review-contract-validation';

/**
 * Receipt trees kept through the current fix and consecutive authenticated decisions whose trees link up.
 */
export function resolveFixPreservedTreeStateSha256s(
    authority: Pick<ReviewRemediationReviewContractValidationAuthority,
        'taskId' | 'reviewType' | 'authoritativeDecision' | 'authoritativeClassification'> | null
): string[] {
    const decision = authority?.authoritativeDecision;
    const classification = authority?.authoritativeClassification;
    if (!decision || classification?.source !== 'delta') return [];
    if (decision.status !== 'READY' || getAuthoritativeReviewRemediationDecisionViolations(decision, { expectedTaskId: authority.taskId }).length
        || decision.classification_sha256 !== classification.delta.classification_sha256
        || getReviewRemediationDeltaClassificationViolations(classification.delta).length) return [];
    const scopeReviewTypes = resolveReviewRemediationScopeReviewTypes(classification.delta.mode_policy_assessment);
    if (!Array.isArray(scopeReviewTypes) || scopeReviewTypes.includes(authority.reviewType)) return [];
    if (getScopeBindingViolations(classification, decision, true).length) return [];
    const lane = decision.lane_decisions.find((entry) => entry.review_type === authority?.reviewType);
    if (!lane || lane.invalidated || !lane.reuse_eligible) return [];
    const baselineTree = normalizeHash(readAuthenticatedBaseline(classification.delta).bindings.tree.review_tree_state_sha256);
    const reviewsRoot = path.dirname(classification.delta.baseline.artifact_path);
    const restarts: Record<string, unknown>[] = [];
    const integrity = inspectTaskEventFile(path.resolve(reviewsRoot, '../task-events', authority.taskId + '.jsonl'), authority.taskId, {
        onIntegrityEvent: (event) => {
            if (event.event_type === 'REVIEW_CYCLE_RESTARTED') restarts.push(isPlainRecord(event.details) ? event.details : {});
        }
    });
    if (!isAuthenticatedTaskHistoryStatus(integrity.status)) return [baselineTree];
    let tree = baselineTree;
    const trees = [tree];
    for (const details of restarts.reverse()) {
        const previousDecision = details.authoritative_review_decision;
        if (isPlainRecord(previousDecision) && previousDecision.decision_sha256 === decision.decision_sha256) continue;
        // An evidence-only restart that kept this lane changes no tree: it neither extends nor ends the chain.
        if (details.task_id === authority.taskId && details.status === 'PASSED' && details.remediation_category === 'review_evidence_only'
            && isPlainRecord(previousDecision) && Array.isArray(previousDecision.lane_decisions)
            && previousDecision.lane_decisions.some((entry) => isPlainRecord(entry) && entry.review_type === authority.reviewType
                && entry.invalidated === false)) {
            let evidenceOnly: unknown = null;
            try { evidenceOnly = readRestartReviewClassification({ reviewsRoot, taskId: authority.taskId, details }); } catch { evidenceOnly = null; }
            if (isPlainRecord(evidenceOnly) && evidenceOnly.source === 'runtime_fix' && isPlainRecord(evidenceOnly.classification)
                && evidenceOnly.classification.category === 'review_evidence_only') continue;
        }
        if (details.task_id !== authority.taskId || details.status !== 'PASSED'
            || details.event_type !== 'REVIEW_CYCLE_RESTARTED'
            || details.review_tree_state_sha256 !== tree
            || getAuthoritativeReviewRemediationDecisionViolations(previousDecision, { expectedTaskId: authority.taskId }).length
            || !isPlainRecord(previousDecision) || previousDecision.status !== 'READY'
            || previousDecision.preflight_sha256 !== details.preflight_sha256) break;
        try {
            const previous = readRestartReviewClassification({ reviewsRoot, taskId: authority.taskId, details }) as ReviewRemediationDecisionClassification;
            if (previous?.source !== 'delta') break;
            const typedDecision = previousDecision as unknown as ReviewRemediationAuthoritativeDecisionBinding;
            buildReviewRemediationReviewContract({ taskId: authority.taskId, reviewType: typedDecision.current_review_type,
                preflightSha256: typedDecision.preflight_sha256, fullReviewScope: previous.delta.scope.full_review_scope,
                authoritativeDecision: typedDecision, classification: previous });
            const previousLane = typedDecision.lane_decisions.find((entry) => entry.review_type === authority.reviewType);
            const previousScopeReviewTypes = resolveReviewRemediationScopeReviewTypes(previous.delta.mode_policy_assessment);
            if (!previousLane || previousLane.invalidated || !previousLane.reuse_eligible
                || previousScopeReviewTypes === null || previousScopeReviewTypes.includes(authority.reviewType)) break;
            tree = normalizeHash(readAuthenticatedBaseline(previous.delta).bindings.tree.review_tree_state_sha256);
            trees.push(tree);
        } catch {
            break;
        }
    }
    return [...new Set(trees)];
}

export function reviewEvidenceRequiresFindingsValidation(
    receipt: Readonly<Record<string, unknown>>,
    reviewContext: Readonly<Record<string, unknown>>
): boolean {
    const hasOwn = (record: Readonly<Record<string, unknown>>, key: string): boolean => (
        Object.prototype.hasOwnProperty.call(record, key)
    );
    const hasMalformedOutputContract = hasOwn(receipt, 'review_output_contract')
        && !isPlainRecord(receipt.review_output_contract);
    const outputContract = isPlainRecord(receipt.review_output_contract)
        ? receipt.review_output_contract
        : null;
    const rawFormats = [
        ...(hasOwn(receipt, 'review_output_format') ? [receipt.review_output_format] : []),
        ...(outputContract && hasOwn(outputContract, 'format') ? [outputContract.format] : [])
    ];
    const hasMissingOutputContractFormat = outputContract !== null && !hasOwn(outputContract, 'format');
    const formats = rawFormats
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean);
    const hasBlankFormat = rawFormats.some((value) => typeof value === 'string' && !value.trim());
    const hasMalformedFormat = rawFormats.some((value) => typeof value !== 'string');
    const hasUnknownFormat = formats.some((format) => !['findings_json', 'verdict_token'].includes(format));
    const hasFindingsValidationMarker = hasOwn(receipt, 'review_findings_validation');
    const hasSchemaVersion = hasOwn(reviewContext, 'schema_version');
    const schemaVersion = Number(reviewContext.schema_version);
    const hasMalformedSchemaVersion = hasSchemaVersion && (
        !['number', 'string'].includes(typeof reviewContext.schema_version)
        || !Number.isInteger(schemaVersion)
        || schemaVersion < 1
    );
    return schemaVersion >= 3
        || hasMalformedOutputContract
        || hasMissingOutputContractFormat
        || hasBlankFormat
        || hasMalformedFormat
        || hasUnknownFormat
        || hasMalformedSchemaVersion
        || formats.includes('findings_json')
        || hasFindingsValidationMarker;
}

function requireLaneDecision(
    decision: ReviewRemediationAuthoritativeDecisionBinding,
    taskId: string,
    reviewType: string,
    preflightSha256: string
) {
    const violations = getAuthoritativeReviewRemediationDecisionViolations(decision, { expectedTaskId: taskId });
    if (normalizeHash(decision.preflight_sha256) !== preflightSha256) {
        violations.push('authoritative remediation decision preflight_sha256 is stale.');
    }
    if (violations.length > 0 || decision.status !== 'READY') {
        throw new Error(`Authoritative remediation decision is invalid: ${violations.join(' ')}`);
    }
    const lane = decision.lane_decisions.find((entry) => entry.review_type === reviewType);
    if (!lane) {
        throw new Error(`Authoritative remediation decision has no lane '${reviewType}'.`);
    }
    return lane;
}

function assertClassificationMatchesDecision(
    decision: ReviewRemediationAuthoritativeDecisionBinding | null,
    classification: ReviewRemediationDecisionClassification | null
): void {
    if ((decision === null) !== (classification === null)) {
        throw new Error(
            'Review remediation review contract requires decision and classification authority together.'
        );
    }
    if (decision && classification?.source !== decision.classification_source) {
        throw new Error(
            'Review remediation classification source does not match the authoritative decision.'
        );
    }
    if (decision && classification?.source === 'runtime_fix') {
        if (
            !isPlainRecord(classification.classification)
            || sha256RedactedJsonPayload(classification.classification) !== decision.classification_sha256
        ) {
            throw new Error(
                'Review remediation runtime-fix classification does not match the authoritative decision.'
            );
        }
    }
}

/** The files a DELTA review must cover and may read, all inside the current preflight scope. */
function resolveCoveredDeltaScope(
    delta: ReviewRemediationDeltaClassification,
    findingBaseline: ReviewRemediationBaselineArtifact | null,
    fullReviewScope: readonly string[]
): { targets: string[]; contextFiles: string[] } {
    const findingScope = findingBaseline ? buildReviewRemediationFindingScope(
        findingBaseline, delta.scope.required_delta_targets, delta.scope.full_review_scope
    ) : null;
    if (findingScope?.fullReviewReasons.length) {
        throw new Error(`DELTA review cannot cover the blocking baseline: ${findingScope.fullReviewReasons.join(' ')}`);
    }
    const requiredDeltaTargets = normalizeCanonicalPaths(
        findingScope?.requiredTargets ?? delta.scope.required_delta_targets
    );
    const contextFiles = normalizeCanonicalPaths(
        findingScope?.contextFiles ?? delta.scope.optional_context_files
    );
    const deltaFullReviewScope = normalizeCanonicalPaths(delta.scope.full_review_scope);
    const fullScopeSet = new Set(fullReviewScope);
    const foreignTargets = requiredDeltaTargets.filter((entry) => !fullScopeSet.has(entry));
    const foreignContextFiles = contextFiles.filter((entry) => !fullScopeSet.has(entry));
    if (requiredDeltaTargets.length === 0 || foreignTargets.length > 0) {
        throw new Error(
            `DELTA review targets must be a non-empty subset of the authenticated full review scope: `
            + `${foreignTargets.join(', ') || 'no targets'}.`
        );
    }
    if (JSON.stringify(deltaFullReviewScope) !== JSON.stringify(fullReviewScope)) {
        throw new Error('DELTA classification full review scope does not match the current preflight scope.');
    }
    if (foreignContextFiles.length > 0) {
        throw new Error(
            'DELTA review context files must be a subset of the authenticated full review scope: '
            + `${foreignContextFiles.join(', ')}.`
        );
    }
    return { targets: requiredDeltaTargets, contextFiles };
}

export function buildReviewRemediationReviewContract(options: {
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    fullReviewScope: readonly string[];
    authoritativeDecision?: ReviewRemediationAuthoritativeDecisionBinding | null;
    classification?: ReviewRemediationDecisionClassification | null;
}): ReviewRemediationReviewContract {
    const taskId = String(options.taskId || '').trim();
    const reviewType = String(options.reviewType || '').trim().toLowerCase();
    const preflightSha256 = normalizeHash(options.preflightSha256);
    const fullReviewScope = normalizeCanonicalPaths(options.fullReviewScope);
    if (!taskId) {
        throw new Error('Review remediation review contract requires a non-empty task id.');
    }
    if (!/^[a-z][a-z0-9-]*$/u.test(reviewType)) {
        throw new Error('Review remediation review contract requires a canonical review type.');
    }
    const decision = options.authoritativeDecision ?? null;
    const classification = options.classification ?? null;
    const lane = decision ? resolvePersistedReviewRemediationLaneDecision(classification,
        requireLaneDecision(decision, taskId, reviewType, preflightSha256)) : null;
    if (lane && !['FULL', 'DELTA'].includes(lane.mode)) {
        throw new Error(
            `Review remediation review contract cannot be built for lane mode '${lane.mode}'.`
        );
    }
    assertClassificationMatchesDecision(decision, classification);
    const mode: ReviewRemediationReviewMode = lane?.mode === 'DELTA' ? 'DELTA' : 'FULL';
    const delta = authenticateContractDelta(taskId, reviewType, mode, decision, classification);
    const baseline = delta && mode === 'DELTA' ? readAuthenticatedBaseline(delta) : null;
    // Only the failed review owes its findings; another review that repeats reads the fix alone.
    const findingBaseline = delta?.review_type === reviewType ? baseline : null;
    const { targets: requiredDeltaTargets, contextFiles } = delta && mode === 'DELTA'
        ? resolveCoveredDeltaScope(delta, findingBaseline, fullReviewScope) : { targets: [], contextFiles: [] };
    const base: ReviewRemediationReviewContractBase | null = baseline && delta
        ? {
            baseline_artifact_path: normalizePath(delta.baseline.artifact_path),
            baseline_artifact_sha256: normalizeHash(delta.baseline.artifact_sha256),
            review_receipt_sha256: normalizeHash(baseline.bindings.receipt.artifact_sha256),
            review_receipt_snapshot_sha256: normalizeHash(baseline.bindings.receipt.snapshot_sha256),
            review_context_sha256: normalizeHash(baseline.bindings.context.review_context_sha256),
            review_tree_state_sha256: normalizeHash(baseline.bindings.tree.review_tree_state_sha256),
            review_scope_sha256: normalizeHash(baseline.bindings.scope.review_scope_sha256),
            scope_sha256: normalizeHash(baseline.bindings.scope.scope_sha256),
            delta_base_snapshot_sha256: normalizeHash(delta.baseline.delta_base_snapshot_sha256)
        }
        : null;
    const deltaContract: ReviewRemediationReviewContractDelta | null = delta && mode === 'DELTA'
        ? {
            origin_review_type: delta.review_type,
            classification_sha256: normalizeHash(delta.classification_sha256),
            current_snapshot_sha256: normalizeHash(delta.current_snapshot_sha256),
            required_delta_targets: requiredDeltaTargets,
            required_delta_targets_sha256: hashList(requiredDeltaTargets),
            context_files: contextFiles,
            context_files_sha256: hashList(contextFiles)
        }
        : null;
    const findingReconciliation = buildReviewRemediationFindingReconciliation(findingBaseline, requiredDeltaTargets);
    if (mode === 'DELTA' && findingReconciliation.protected_fix_now_finding_ids.length > 0) {
        throw new Error(
            'DELTA review cannot resolve the complete blocking baseline because fix-now findings remain outside '
            + `the covered targets: ${findingReconciliation.protected_fix_now_finding_ids.join(', ')}.`
        );
    }
    const fullReviewScopeSha256 = hashList(fullReviewScope);
    const completeScopeLineageSha256 = buildCompleteScopeLineageSha256({
        task_id: taskId,
        review_type: reviewType,
        mode,
        preflight_sha256: preflightSha256,
        full_review_scope_sha256: fullReviewScopeSha256,
        authoritative_decision_sha256: decision?.decision_sha256 ?? null,
        classification_sha256: decision?.classification_sha256 ?? null,
        base,
        delta: deltaContract,
        finding_reconciliation: findingReconciliation
    });
    const withoutHash: Omit<ReviewRemediationReviewContract, 'contract_sha256'> = {
        schema_version: REVIEW_REMEDIATION_REVIEW_CONTRACT_SCHEMA_VERSION,
        task_id: taskId,
        review_type: reviewType,
        mode,
        source: mode === 'DELTA'
            ? 'remediation_delta'
            : decision
                ? 'remediation_full'
                : 'initial_full',
        preflight_sha256: preflightSha256,
        authoritative_decision_sha256: decision?.decision_sha256 ?? null,
        classification_sha256: decision?.classification_sha256 ?? null,
        full_review_scope: fullReviewScope,
        full_review_scope_sha256: fullReviewScopeSha256,
        base,
        delta: deltaContract,
        finding_reconciliation: findingReconciliation,
        complete_scope_lineage_sha256: completeScopeLineageSha256
    };
    return {
        ...withoutHash,
        contract_sha256: sha256RedactedJsonPayload(withoutHash as unknown as Record<string, unknown>)
    };
}
