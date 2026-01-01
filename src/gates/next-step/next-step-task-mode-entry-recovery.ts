import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleRootForTarget } from '../../core/constants';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile, readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { evaluateProtectedControlPlaneManifest, readProtectedControlPlaneManifestEnvelope } from '../protected-control-plane/protected-control-plane';
import { blockingProtectedManifestChangedFiles } from '../protected-control-plane/protected-manifest-guard';
import { normalizePath } from '../shared/helpers';
import { readRestorableTaskMode, restoreTaskMode } from '../task-mode/task-mode-copy';
import { differsFromRecordedEntry, getTaskModeEvidence, getTaskModeEvidenceViolations } from '../task-mode/task-mode-evidence';
import { getWorkflowConfigPreTaskBaselineState } from '../workflow-config/workflow-config-work-baseline';
import { quoteCommandValue } from './next-step-command-formatters';
import { NextStepEffectPlanStaleError, type NextStepEffectController } from './next-step-effects';
import type { NextStepResolutionContext } from './next-step-resolution-context';

function readJsonRecord(filePath: string): Record<string, unknown> | null {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    } catch {
        return null;
    }
}

function fileSha256(filePath: string): string {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readPathList(value: unknown): string[] {
    return Array.isArray(value) ? value.map((entry) => normalizePath(entry)).filter(Boolean) : [];
}

function formatFailureReason(value: unknown): string {
    return String(value || 'unavailable').replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 1000) || 'unavailable';
}

function lastMatchingEvent(events: readonly (Readonly<Record<string, unknown>> | null)[], type: string, outcome: string): Readonly<Record<string, unknown>> | null {
    for (let index = events.length - 1; index >= 0; index--) {
        countNextStepWork('visit:next-step-startup-routing:candidate');
        const event = events[index];
        if (event?.event_type === type && event.outcome === outcome) return event;
    }
    return null;
}

function latestEventDetails(eventsRoot: string, taskId: string, eventType: string, outcome: string): Record<string, unknown> | null {
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const inspection = inspectTaskEventFile(timelinePath, taskId);
    if (inspection.status !== 'PASS' && inspection.status !== 'PASS_WITH_LEGACY_PREFIX') return null;
    const indexed = readInvocationVerifiedEventIndex(timelinePath, taskId);
    const entries = indexed ? indexed.byType[eventType] ?? [] : readTaskTimelineJsonlEntries(timelinePath);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step-startup-routing:event:39');
        const item = entries[index];
        const event = indexed ? item as Readonly<Record<string, unknown>> : (item as { record: Readonly<Record<string, unknown>> | null }).record;
        if (event?.event_type === eventType && event.outcome === outcome) {
            return event.details && typeof event.details === 'object' && !Array.isArray(event.details)
                ? event.details as Record<string, unknown> : null;
        }
    }
    return null;
}

function recoveryEventDetails(eventsRoot: string, taskId: string): Record<string, unknown> | null {
    return latestEventDetails(eventsRoot, taskId, 'TASK_MODE_PROTECTED_MANIFEST_RECOVERED', 'PASS');
}

function trustedFailureArtifact(eventsRoot: string, taskId: string, failurePath: string, failure: Record<string, unknown>): boolean {
    const details = latestEventDetails(eventsRoot, taskId, 'TASK_MODE_ENTRY_FAILED', 'FAIL');
    const attemptPath = path.resolve(String(details?.artifact_path || ''));
    const reviewsRoot = path.dirname(failurePath);
    const expectedAttemptName = new RegExp(`^${taskId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}-task-mode-entry-failure-[0-9a-f-]{36}\\.json$`, 'iu');
    return failure.schema_version === 1
        && failure.task_id === taskId && failure.status === 'BLOCKED'
        && /^[0-9a-f-]{36}$/iu.test(String(failure.attempt_id || ''))
        && !!details && path.dirname(attemptPath) === reviewsRoot && expectedAttemptName.test(path.basename(attemptPath))
        && normalizePath(String(details.current_artifact_path || '')) === normalizePath(failurePath)
        && String(details.current_artifact_sha256 || '') === fileSha256(failurePath)
        && fs.existsSync(attemptPath)
        && String(details.artifact_sha256 || '') === fileSha256(attemptPath)
        && fileSha256(attemptPath) === fileSha256(failurePath)
        && String(details.attempt_id || '') === String(failure.attempt_id || '')
        && String(details.timestamp_utc || '') === String(failure.timestamp_utc || '')
        && String(details.manifest_status || '') === String(failure.manifest_status || '')
        && details.requires_orchestrator_approval === failure.requires_orchestrator_approval
        && JSON.stringify(details.traversal_error) === JSON.stringify(failure.traversal_error)
        && normalizePath(String(details.manifest_path || '')) === normalizePath(String(failure.manifest_path || ''))
        && String(details.observed_protected_snapshot_sha256 || '') === String(failure.observed_protected_snapshot_sha256 || '')
        && JSON.stringify(details.requested_entry) === JSON.stringify(failure.requested_entry);
}

function buildValidatedFreshEntryCommand(cliPrefix: string, taskId: string, value: unknown): string | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const input = value as Record<string, unknown>;
    if (String(input.taskId || '') !== taskId) return null;
    const parts = [
        `${cliPrefix} gate enter-task-mode`, `--task-id ${quoteCommandValue(taskId)}`,
        `--entry-mode ${quoteCommandValue(String(input.entryMode || 'EXPLICIT_TASK_EXECUTION'))}`,
        `--requested-depth ${quoteCommandValue(String(input.requestedDepth || '2'))}`,
        `--task-summary ${quoteCommandValue(String(input.taskSummary || ''))}`,
        `--provider ${quoteCommandValue(String(input.provider || ''))}`
    ];
    for (const [flag, key] of [
        ['--effective-depth', 'effectiveDepth'], ['--start-banner', 'startBanner'], ['--routed-to', 'routedTo'],
        ['--actor', 'actor'], ['--plan-path', 'planPath'], ['--artifact-path', 'artifactPath'],
        ['--metrics-path', 'metricsPath']
    ] as const) {
        const field = String(input[key] || '').trim();
        if (field) parts.push(`${flag} ${quoteCommandValue(field)}`);
    }
    if (input.orchestratorWork === true) parts.push('--orchestrator-work');
    if (input.workflowConfigWork === true) parts.push('--workflow-config-work');
    if (input.orchestratorWork === true || input.workflowConfigWork === true) {
        parts.push('--operator-confirmed yes', '--operator-confirmed-at-utc "<ISO-8601 timestamp>"');
    }
    if (input.emitMetrics === false || String(input.emitMetrics || '').trim().toLowerCase() === 'false') {
        parts.push('--emit-metrics false');
    }
    for (const file of readPathList(input.plannedChangedFiles)) parts.push(`--planned-changed-file ${quoteCommandValue(file)}`);
    parts.push('--repo-root "."');
    return parts.join(' ');
}

export type ProtectedManifestRecoveryRoute = {
    reason: string;
    command: string;
} & (
    | { kind: 'repair' | 'recovered' | 'retry-entry' }
    | { kind: 'approval'; entryAfterRestore: string }
    | { kind: 'restored'; boundary: 'agent' | 'operator' }
);

function protectedTraversalRetry(cliPrefix: string, command: string, diagnostic: unknown): ProtectedManifestRecoveryRoute {
    const location = isPlainRecord(diagnostic)
        ? ` at ${formatFailureReason(diagnostic.path)} (${formatFailureReason(diagnostic.code)})` : '';
    return {
        kind: 'retry-entry', command,
        reason: `Strict traversal could not verify the protected tree during entry${location}. `
            + `Inspect read-only with ${cliPrefix} repair inspect --target-root ".". `
            + 'The operator must make the protected tree readable before running the entry retry.'
    };
}

export function readTaskModeProtectedManifestRecoveryRoute(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    cliPrefix: string,
    /** Beside other unfinished tasks an entry names its files: these when the failed one named none. Null without such tasks. */
    readFilesBesideTasks: () => readonly string[] | null = () => null
): (ProtectedManifestRecoveryRoute & { /** The files the failed entry had named. */ requestedFiles: string[] }) | null {
    const reviewsRoot = path.join(resolveBundleRootForTarget(repoRoot), 'runtime', 'reviews');
    const failurePath = path.join(reviewsRoot, `${taskId}-task-mode-entry-failure.json`);
    const failure = readJsonRecord(failurePath);
    if (!failure) return null;
    if (!trustedFailureArtifact(eventsRoot, taskId, failurePath, failure)) return null;
    const taskMode = readJsonRecord(path.join(reviewsRoot, `${taskId}-task-mode.json`));
    if (taskMode && Date.parse(String(taskMode.timestamp_utc || '')) > Date.parse(String(failure.timestamp_utc || ''))) return null;
    const requestedEntry = failure.requested_entry;
    if (!isPlainRecord(requestedEntry)) return null;
    const requestedFiles = readPathList(requestedEntry.plannedChangedFiles);
    const filesBesideTasks = requestedFiles.length === 0 ? readFilesBesideTasks() : null;
    const entry = filesBesideTasks ? { ...requestedEntry,
        plannedChangedFiles: filesBesideTasks.length > 0 ? filesBesideTasks : ['<task-owned-file>'] } : requestedEntry;
    const route = resolveProtectedManifestRecovery({ repoRoot, eventsRoot, taskId, cliPrefix, reviewsRoot, failurePath, failure,
        requestedEntry, entry });
    return route && { ...route, requestedFiles };
}

function resolveProtectedManifestRecovery({ repoRoot, eventsRoot, taskId, cliPrefix, reviewsRoot, failurePath, failure, requestedEntry,
    entry }: {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    cliPrefix: string;
    reviewsRoot: string;
    failurePath: string;
    failure: Record<string, unknown>;
    /** The failed entry as it was recorded, and as it has to be repeated now. */
    requestedEntry: Record<string, unknown>;
    entry: Record<string, unknown>;
}): ProtectedManifestRecoveryRoute | null {
    const freshEntryCommand = buildValidatedFreshEntryCommand(cliPrefix, taskId, entry);
    if (!freshEntryCommand) return null;
    if (failure.requires_orchestrator_approval === true && failure.manifest_status === 'DRIFT') {
        const current = evaluateProtectedControlPlaneManifest(repoRoot, null, { readOnly: true, strict: true });
        // Compatible workflow config admitted at entry stays admitted here, bound to the observed bytes.
        const blocking = current.status === 'DRIFT' && !current.traversal_error
            ? blockingProtectedManifestChangedFiles(current, (file, sha256) =>
                getWorkflowConfigPreTaskBaselineState(repoRoot, { [file]: sha256 }).compatibility_baseline_files.includes(file))
            : null;
        if (current.status === 'MATCH' || blocking?.length === 0) {
            return {
                kind: 'restored', command: freshEntryCommand,
                boundary: requestedEntry.orchestratorWork === true || requestedEntry.workflowConfigWork === true ? 'operator' : 'agent',
                reason: current.status === 'MATCH' ? 'The protected tree matches the trusted baseline again.'
                    : 'Only compatible workflow config remains drifted; it is admitted at entry.'
            };
        }
        if (current.traversal_error) return protectedTraversalRetry(cliPrefix, freshEntryCommand, current.traversal_error);
        const command = buildValidatedFreshEntryCommand(cliPrefix, taskId, { ...entry, orchestratorWork: true });
        if (!command) return null;
        return {
            kind: 'approval', command, entryAfterRestore: freshEntryCommand,
            reason: 'Task-mode entry detected protected control-plane drift in '
                + (blocking?.length ? blocking : readPathList(failure.affected_protected_paths)).join(', ')
                + '. Ask the operator whether this drift belongs to the task. With approval, use the orchestrator-work entry and the fresh confirmation time. '
                + 'If the operator declines, restore the drifted files or refresh the trusted baseline with setup/update/reinit for trusted baseline drift, '
                + 'then run the ordinary entry command.'
        };
    }
    const snapshotSha256 = String(failure.observed_protected_snapshot_sha256 || '');
    if (!/^[0-9a-f]{64}$/u.test(snapshotSha256)) {
        return protectedTraversalRetry(cliPrefix, freshEntryCommand, failure.traversal_error);
    }
    const recoveryPath = path.join(reviewsRoot, `${taskId}-task-mode-entry-recovery.json`);
    const recovery = readJsonRecord(recoveryPath);
    const eventDetails = recoveryEventDetails(eventsRoot, taskId);
    const recoveryMatchesFailure = recovery
        && recovery.schema_version === 1
        && String(recovery.task_id || '') === taskId
        && recovery.status === 'RECOVERED'
        && recovery.status_after === 'MATCH'
        && normalizePath(String(recovery.failure_artifact_path || '')) === normalizePath(failurePath)
        && String(recovery.failure_artifact_sha256 || '') === fileSha256(failurePath)
        && eventDetails
        && normalizePath(String(eventDetails.artifact_path || '')) === normalizePath(recoveryPath)
        && String(eventDetails.artifact_sha256 || '') === fileSha256(recoveryPath)
        && String(eventDetails.failure_artifact_sha256 || '') === String(recovery.failure_artifact_sha256 || '')
        && String(eventDetails.inspected_protected_snapshot_sha256 || '') === String(recovery.inspected_protected_snapshot_sha256 || '')
        && String(eventDetails.operator_confirmed_at_utc || '') === String(recovery.operator_confirmed_at_utc || '')
        && JSON.stringify(eventDetails.requested_entry) === JSON.stringify(requestedEntry)
        && JSON.stringify(recovery.requested_entry) === JSON.stringify(requestedEntry)
        && Date.parse(String(recovery.timestamp_utc || '')) >= Date.parse(String(failure.timestamp_utc || ''))
        && readProtectedControlPlaneManifestEnvelope(repoRoot).status === 'MATCH';
    if (recoveryMatchesFailure) {
        return { kind: 'recovered', reason: 'Confirmed protected-manifest recovery is recorded; retry task-mode entry with fresh authorization.', command: freshEntryCommand };
    }
    const affected = readPathList(failure.affected_protected_paths);
    const admitted = readPathList(failure.manifest_changed_files).filter(file => !affected.includes(file));
    return {
        kind: 'repair',
        reason: `Task-mode entry failed because protected manifest status is ${String(failure.manifest_status || 'unknown')}. Failure reason: ${formatFailureReason(failure.reason)}. Manifest: ${String(failure.manifest_path || 'unknown')}. Affected paths: ${affected.join(', ') || 'unavailable'}. ${admitted.length > 0 ? `The repair also trusts the compatible workflow config admitted at entry: ${admitted.join(', ')}. ` : ''}Inspect read-only with: ${String(failure.inspection_command || '')}. Explicit operator confirmation is required before mutation.`,
        command: `${cliPrefix} gate recover-task-mode-protected-manifest --task-id ${quoteCommandValue(taskId)} --inspected-protected-snapshot-sha256 ${quoteCommandValue(snapshotSha256)} --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --repo-root "."`
    };
}

export function readFailedTaskModePublicationRecoveryRoute(
    repoRoot: string, eventsRoot: string, taskId: string, cliPrefix: string, reviewsRoot: string, taskModePath: string
): { reason: string; command: string } | null {
    const runtimeRoot = path.join(resolveBundleRootForTarget(repoRoot), 'runtime');
    const canonicalTaskModePath = path.join(runtimeRoot, 'reviews', `${taskId}-task-mode.json`);
    if (path.resolve(eventsRoot) !== path.resolve(runtimeRoot, 'task-events')
        || path.resolve(reviewsRoot) !== path.resolve(runtimeRoot, 'reviews')
        || path.resolve(taskModePath) !== path.resolve(canonicalTaskModePath) || fs.existsSync(taskModePath)) return null;
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const inspection = inspectTaskEventFile(timelinePath, taskId);
    if (inspection.status !== 'PASS' && inspection.status !== 'PASS_WITH_LEGACY_PREFIX') return null;
    const indexed = readInvocationVerifiedEventIndex(timelinePath, taskId);
    const events = indexed?.byType.TASK_MODE_ENTERED ?? (indexed ? [] : readTaskTimelineJsonlEntries(timelinePath).map(entry => entry.record));
    const entry = lastMatchingEvent(events, 'TASK_MODE_ENTERED', 'PASS');
    const entryDetails = entry?.details;
    if (!entry || !isPlainRecord(entry.integrity) || !isPlainRecord(entryDetails)
        || path.resolve(String(entryDetails.artifact_path || '')) !== path.resolve(taskModePath)) return null;
    const failures = indexed?.byType.TASK_MODE_ENTRY_FAILED ?? (indexed ? [] : events);
    const failure = lastMatchingEvent(failures, 'TASK_MODE_ENTRY_FAILED', 'FAIL');
    if (!failure || (indexed ? verifiedEventPosition(failure)! <= verifiedEventPosition(entry)! : events.indexOf(failure) <= events.indexOf(entry))) return null;
    if (!isPlainRecord(failure.integrity)) return null;
    const failureDetails = isPlainRecord(failure.details) ? failure.details : null;
    return {
        reason: 'Task-mode publication failed after TASK_MODE_ENTERED and invalidated its artifact. '
            + `Failure: ${formatFailureReason(failureDetails?.reason)}. `
            + 'Startup gates and ordinary re-entry cannot recover the missing frozen policy snapshot. '
            + 'Preserve the task evidence and source work, preview the explicit operator reset, then reopen and enter the task again.',
        command: `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`
    };
}

/**
 * Plan to put back the exact entry bytes when the task-mode artifact is lost or differs from the digest its signed
 * TASK_MODE_ENTERED event recorded. Nothing is regenerated: without a kept copy of those bytes nothing is planned.
 */
export function scheduleTaskModeRestore(
    { repoRoot, taskId, taskModePath }: NextStepResolutionContext, effects: NextStepEffectController
): boolean {
    // An intact entry costs only this comparison of two digests; the loss itself is then proved in full.
    if (!differsFromRecordedEntry(getTaskModeEvidence(repoRoot, taskId, taskModePath))) return false;
    const lost = readRestorableTaskMode(repoRoot, taskId);
    if (!lost) return false;
    effects.run({
        kind: 'restore-task-mode-copy',
        summary: `Restore the exact task-mode entry of ${taskId} from its verified copy; finished reviews stay valid`,
        input: { task_id: taskId, task_mode_sha256: lost.sha256, damaged_sha256: lost.damagedSha256 },
        preview: () => false,
        executeAfterReadBarrier: true,
        execute: () => {
            if (!restoreTaskMode(repoRoot, taskId, lost)) {
                throw new NextStepEffectPlanStaleError('Task-mode recovery evidence changed. Rerun next-step inspection.');
            }
            return true;
        }
    });
    return true;
}

/**
 * TASK_MODE_ENTERED pinned a profile policy snapshot, but its artifact is now missing, unreadable or no longer
 * matches the recorded evidence, and no kept copy proves the original bytes. A frozen policy is never regenerated and
 * enter-task-mode refuses to replace it, so recommending re-entry would recommend a command that refuses. The way out
 * is an operator reset and re-entry.
 */
export function readLostTaskModePolicyRecoveryRoute(
    repoRoot: string, eventsRoot: string, taskId: string, cliPrefix: string, reviewsRoot: string, taskModePath: string
): { reason: string; command: string } | null {
    const runtimeRoot = path.join(resolveBundleRootForTarget(repoRoot), 'runtime');
    if (path.resolve(eventsRoot) !== path.resolve(runtimeRoot, 'task-events')
        || path.resolve(reviewsRoot) !== path.resolve(runtimeRoot, 'reviews')) return null;
    const evidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    // Every gate refuses a readable artifact with other bytes than recorded, at a custom path and without a policy too.
    const replaced = !!evidence.evidence_hash && differsFromRecordedEntry(evidence);
    if (!replaced && path.resolve(taskModePath) !== path.resolve(runtimeRoot, 'reviews', `${taskId}-task-mode.json`)) return null;
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const inspection = inspectTaskEventFile(timelinePath, taskId);
    if (inspection.status !== 'PASS' && inspection.status !== 'PASS_WITH_LEGACY_PREFIX') return null;
    const entry = readTaskTimelineJsonlEntries(timelinePath).map(item => item.record).reverse()
        .find(event => event?.event_type === 'TASK_MODE_ENTERED' && event.outcome === 'PASS');
    if (!entry || !isPlainRecord(entry.integrity) || !isPlainRecord(entry.details)
        || path.resolve(String(entry.details.artifact_path || '')) !== path.resolve(taskModePath)) return null;
    if (!replaced && !evidence.timeline_declares_profile_policy_snapshot
        || evidence.evidence_status === 'PASS' && evidence.profile_policy_snapshot_status === 'PASS') return null;
    const state = !fs.existsSync(taskModePath) ? 'missing'
        : evidence.profile_policy_snapshot_status === 'PASS' ? 'no longer authentic' : 'unreadable or invalid';
    const violations = [...new Set([...evidence.profile_policy_snapshot_violations, ...getTaskModeEvidenceViolations(evidence, '')])];
    return {
        reason: `The task-mode artifact that pins this task's profile policy is ${state}: ${normalizePath(taskModePath)}. `
            + (violations.length ? `Evidence: ${violations.join(' ').slice(0, 600)} ` : '')
            + 'No kept copy matches the entry recorded in the task history. '
            + 'Garda never regenerates a frozen task policy, and enter-task-mode refuses to replace it. '
            + 'Ask the operator to preserve the task evidence and source work, reset the task, then enter it again.',
        command: `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`
    };
}
