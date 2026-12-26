import { ORCHESTRATOR_START_BANNER_EXAMPLES_INLINE } from '../../core/orchestrator-start-banner';
import { workspacePlannedFilesDigest } from '../../core/workspace-planned-files';
import {
    TASK_MODE_ENTRY_EXECUTION_PROVIDER_SOURCES,
    TASK_MODE_ENTRY_MODES,
    TASK_MODE_RUNTIME_IDENTITY_STATUSES,
    type TaskModeEntryMode,
    type TaskModeEvidenceResult
} from './task-mode-contracts';
import { resolveLegacyRouteIdentity } from './task-mode-legacy-identity';

function isDepth(depth: number | null): boolean {
    return !!depth && depth >= 1 && depth <= 3;
}

function findEntryRefusal(result: TaskModeEvidenceResult, expectedTaskId: string | null): string | null {
    if (result.evidence_task_id !== expectedTaskId) return 'EVIDENCE_TASK_MISMATCH';
    if ((result.evidence_source || '').toLowerCase() !== 'enter-task-mode') return 'EVIDENCE_SOURCE_INVALID';
    if (!result.entry_mode || !TASK_MODE_ENTRY_MODES.includes(result.entry_mode as TaskModeEntryMode)) {
        return 'EVIDENCE_ENTRY_MODE_INVALID';
    }
    if (!isDepth(result.requested_depth)) return 'EVIDENCE_REQUESTED_DEPTH_INVALID';
    if (!isDepth(result.effective_depth)) return 'EVIDENCE_EFFECTIVE_DEPTH_INVALID';
    return result.task_summary?.trim() ? null : 'EVIDENCE_SUMMARY_INVALID';
}

function findRuntimeIdentityRefusal(result: TaskModeEvidenceResult): string | null {
    if (!result.canonical_source_of_truth) return 'EVIDENCE_CANONICAL_SOURCE_OF_TRUTH_INVALID';
    if (
        !result.execution_provider_source
        || !TASK_MODE_ENTRY_EXECUTION_PROVIDER_SOURCES.includes(
            result.execution_provider_source as (typeof TASK_MODE_ENTRY_EXECUTION_PROVIDER_SOURCES)[number]
        )
    ) {
        return 'EVIDENCE_EXECUTION_PROVIDER_SOURCE_INVALID';
    }
    if (
        !result.runtime_identity_status
        || !TASK_MODE_RUNTIME_IDENTITY_STATUSES.includes(
            result.runtime_identity_status as (typeof TASK_MODE_RUNTIME_IDENTITY_STATUSES)[number]
        )
    ) {
        return 'EVIDENCE_RUNTIME_IDENTITY_STATUS_INVALID';
    }
    if (result.runtime_identity_status !== 'resolved') return 'EVIDENCE_RUNTIME_IDENTITY_NOT_RESOLVED';
    if (result.runtime_identity_violations.length > 0) return 'EVIDENCE_RUNTIME_IDENTITY_VIOLATIONS_PRESENT';
    const routeIdentity = resolveLegacyRouteIdentity(result.routed_to);
    return routeIdentity.provider && result.provider && routeIdentity.provider !== result.provider
        ? 'EVIDENCE_PROVIDER_ROUTE_MISMATCH' : null;
}

function findProfilePolicyRefusal(result: TaskModeEvidenceResult): string | null {
    if (result.profile_policy_snapshot_status === 'MISSING') {
        return result.profile_policy_snapshot_required === true || result.timeline_declares_profile_policy_snapshot
            ? 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_MISSING' : null;
    }
    if (result.profile_policy_snapshot_status !== 'PASS') return 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_INVALID';
    if (!result.timeline_profile_policy_snapshot_hash) return 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_TIMELINE_HASH_MISSING';
    return result.profile_policy_snapshot_hash
        && result.timeline_profile_policy_snapshot_hash !== result.profile_policy_snapshot_hash
        ? 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_STALE' : null;
}

/** What the TASK_MODE_ENTERED event recorded and the captured entry contradicts. `scopeBinding` is undefined for older events. */
function findTimelineBindingRefusal(result: TaskModeEvidenceResult, scopeBinding: unknown): string | null {
    if (
        result.timeline_artifact_path
        && result.evidence_path
        && result.timeline_artifact_path.toLowerCase() !== result.evidence_path.toLowerCase()
    ) {
        return 'EVIDENCE_ARTIFACT_PATH_MISMATCH';
    }
    const policyRefusal = findProfilePolicyRefusal(result);
    if (policyRefusal) return policyRefusal;
    return scopeBinding !== undefined && scopeBinding !== workspacePlannedFilesDigest(
        result.task_id!, [...result.planned_changed_files, ...(result.plan?.scope_files ?? [])], result.plan?.plan_sha256)
        ? 'EVIDENCE_PLANNED_SCOPE_MISMATCH' : null;
}

/** The status of a captured entry artifact; reads no files. */
export function resolveTaskModeEvidenceStatus(
    result: TaskModeEvidenceResult, expectedTaskId: string | null, scopeBinding: unknown
): string {
    const refusal = findEntryRefusal(result, expectedTaskId)
        ?? findRuntimeIdentityRefusal(result)
        ?? findTimelineBindingRefusal(result, scopeBinding);
    if (refusal) return refusal;
    if (result.evidence_status !== 'PASSED' || result.evidence_outcome !== 'PASS') return 'EVIDENCE_NOT_PASS';
    return differsFromRecordedEntry(result) ? 'EVIDENCE_ARTIFACT_DIGEST_MISMATCH' : 'PASS';
}

/** The artifact is lost or holds other bytes than its entry event recorded. Entries of earlier versions recorded none. */
export function differsFromRecordedEntry(result: TaskModeEvidenceResult): boolean {
    return !!result.timeline_artifact_sha256 && result.evidence_hash !== result.timeline_artifact_sha256;
}

/** The one way on for every gate that refuses a lost or damaged entry artifact. next-step decides which case it is. */
export const LOST_TASK_MODE_RECOVERY = 'Run next-step: it restores the exact task-mode entry from its verified copy, and finished reviews '
    + 'stay valid. Only without such a copy does it ask the operator to reset the task. '
    + 'Do not regenerate the pinned policy or rerun enter-task-mode.';

/** The recorded entry fixes facts that a new entry may not replace, so only its own bytes are a way back. */
function pinsRecordedEntry(result: TaskModeEvidenceResult): boolean {
    return result.timeline_declares_profile_policy_snapshot
        || ['EVIDENCE_PLANNED_SCOPE_MISMATCH', 'EVIDENCE_ARTIFACT_DIGEST_MISMATCH'].includes(result.evidence_status);
}

/** `recovery` replaces the way on; the navigator passes an empty one because it names its own step. */
export function getTaskModeEvidenceViolations(
    result: TaskModeEvidenceResult,
    recovery = pinsRecordedEntry(result) ? LOST_TASK_MODE_RECOVERY
        : 'Run enter-task-mode before preflight/compile/review/completion gates.'
): string[] {
    const violations = describeTaskModeEvidenceViolations(result, recovery);
    // A wrong path argument is corrected by the caller; any other refusal of a pinned entry has the same way on.
    return !violations.length || !pinsRecordedEntry(result)
        || ['TASK_ID_MISSING', 'EVIDENCE_ARTIFACT_PATH_MISMATCH'].includes(result.evidence_status)
        || violations.some(violation => violation.includes(recovery)) ? violations : [...violations, recovery];
}

function describeTaskModeEvidenceViolations(result: TaskModeEvidenceResult, recovery: string): string[] {
    const evidencePath = result.evidence_path || '<missing>';
    switch (result.evidence_status) {
        case 'PASS':
            return [];
        case 'TASK_ID_MISSING':
            return ['Task-mode entry evidence cannot be verified: task id is missing.'];
        case 'EVIDENCE_FILE_MISSING':
            return [
                `Task-mode entry evidence missing: file not found at '${evidencePath}'. ` +
                recovery
            ];
        case 'EVIDENCE_INVALID_JSON':
            return [`Task-mode entry evidence is invalid JSON at '${evidencePath}'. ${recovery}`];
        case 'EVIDENCE_PLANNED_SCOPE_MISMATCH':
            return ['Task-mode planned-source scope does not match its native TASK_MODE_ENTERED binding.'];
        case 'EVIDENCE_ARTIFACT_DIGEST_MISMATCH':
            return [`Task-mode entry evidence at '${evidencePath}' is not the artifact its TASK_MODE_ENTERED event recorded.`];
        case 'EVIDENCE_PLAN_METADATA_INVALID':
            return ['Task-mode plan attachment metadata is malformed; original attachment cannot be verified.'];
        case 'EVIDENCE_PLAN_BINDING_MISSING':
            return ['Task-mode plan attachment is not bound to TASK_MODE_ENTERED timeline evidence.'];
        case 'EVIDENCE_PLAN_BINDING_MISMATCH':
            return ['Task-mode plan attachment does not match the original TASK_MODE_ENTERED timeline binding.'];
        case 'EVIDENCE_TASK_MISMATCH':
            return [
                `Task-mode entry evidence task mismatch. Expected '${result.task_id}', got '${result.evidence_task_id}'.`
            ];
        case 'EVIDENCE_SOURCE_INVALID':
            return [
                `Task-mode entry evidence source is invalid. Expected 'enter-task-mode', got '${result.evidence_source}'.`
            ];
        case 'EVIDENCE_ENTRY_MODE_INVALID':
            return [
                `Task-mode entry evidence has invalid entry_mode '${result.entry_mode}'. ` +
                `Allowed values: ${TASK_MODE_ENTRY_MODES.join(', ')}.`
            ];
        case 'EVIDENCE_REQUESTED_DEPTH_INVALID':
            return ['Task-mode entry evidence is missing a valid requested_depth (1..3).'];
        case 'EVIDENCE_EFFECTIVE_DEPTH_INVALID':
            return ['Task-mode entry evidence is missing a valid effective_depth (1..3).'];
        case 'EVIDENCE_SUMMARY_INVALID':
            return ['Task-mode entry evidence is missing a non-empty task_summary.'];
        case 'EVIDENCE_START_BANNER_INVALID':
            return [
                `Task-mode entry evidence must record one repo-owned start_banner (` +
                `${ORCHESTRATOR_START_BANNER_EXAMPLES_INLINE}), and current-cycle banner evidence cannot be missing or malformed.`
            ];
        case 'EVIDENCE_START_BANNER_MISMATCH':
            return [
                `Task-mode entry evidence start_banner '${result.start_banner || 'missing'}' does not match the ` +
                `TASK_MODE_ENTERED timeline banner '${result.timeline_start_banner || 'missing'}'.`
            ];
        case 'EVIDENCE_CANONICAL_SOURCE_OF_TRUTH_INVALID':
            return ['Task-mode entry evidence is missing canonical_source_of_truth. ' + recovery];
        case 'EVIDENCE_EXECUTION_PROVIDER_SOURCE_INVALID':
            return [
                `Task-mode entry evidence must record an explicit execution_provider_source (` +
                `${TASK_MODE_ENTRY_EXECUTION_PROVIDER_SOURCES.join(', ')}), got '${result.execution_provider_source || 'missing'}'.`
            ];
        case 'EVIDENCE_RUNTIME_IDENTITY_STATUS_INVALID':
            return [
                `Task-mode entry evidence has invalid runtime_identity_status '${result.runtime_identity_status || 'missing'}'. ` +
                `Allowed values: ${TASK_MODE_RUNTIME_IDENTITY_STATUSES.join(', ')}.`
            ];
        case 'EVIDENCE_RUNTIME_IDENTITY_NOT_RESOLVED':
            return [
                `Task-mode entry evidence must record runtime_identity_status='resolved', got '${result.runtime_identity_status}'. ` +
                'Legacy fallback and contradictory runtime identity are invalid. ' + recovery
            ];
        case 'EVIDENCE_RUNTIME_IDENTITY_VIOLATIONS_PRESENT':
            return [
                `Task-mode entry evidence recorded runtime identity violations: ${result.runtime_identity_violations.join(' ')}`
            ];
        case 'EVIDENCE_PROVIDER_ROUTE_MISMATCH':
            return [
                `Task-mode entry evidence records provider '${result.provider || 'missing'}', ` +
                `but routed_to '${result.routed_to || 'missing'}' identifies a different provider.`
            ];
        case 'EVIDENCE_ARTIFACT_PATH_MISMATCH':
            return [
                `Task-mode entry evidence artifact path mismatch. Timeline recorded '${result.timeline_artifact_path}', ` +
                `but current evidence path is '${evidencePath}'. Re-run downstream gates with the task-mode artifact path recorded by TASK_MODE_ENTERED.`
            ];
        case 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_MISSING':
            return [
                'Task-mode entry evidence is missing the required profile policy snapshot. ' +
                recovery
            ];
        case 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_INVALID':
            return [
                'Task-mode entry evidence has an invalid profile policy snapshot: ' +
                (result.profile_policy_snapshot_violations.join(' ') || 'snapshot validation failed.') + ' ' + recovery
            ];
        case 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_TIMELINE_HASH_MISSING':
            return [
                'Task-mode entry evidence profile policy snapshot is not bound to the latest TASK_MODE_ENTERED timeline: ' +
                'profile_policy_snapshot_hash is missing from the timeline event. ' + recovery
            ];
        case 'EVIDENCE_PROFILE_POLICY_SNAPSHOT_STALE':
            return [
                `Task-mode entry evidence profile policy snapshot hash '${result.profile_policy_snapshot_hash || 'missing'}' ` +
                `does not match the latest TASK_MODE_ENTERED timeline hash '${result.timeline_profile_policy_snapshot_hash || 'missing'}'. ` +
                recovery
            ];
        case 'EVIDENCE_NOT_PASS':
            return [
                `Task-mode entry evidence must be PASSED/PASS, got status='${result.evidence_status}', outcome='${result.evidence_outcome}'.`
            ];
        default:
            return ['Task-mode entry evidence is missing or invalid. ' + recovery];
    }
}
