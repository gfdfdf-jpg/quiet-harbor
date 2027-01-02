import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createTaskTestScopeMatcher } from '../../../core/file-role-bindings';
import { readInvocationPathObservation } from '../../../core/invocation-file-observation';
import { createInvocationReadMemoKey, memoizeInvocationRead } from '../../../core/invocation-read-observation';
import { normalizePath } from '../../../core/orchestrator-paths';
import { readNativeRealpath } from '../../../core/paths';
import { validationDigest } from '../../../core/project-validation-identity';
import { isPlainRecord } from '../../../core/records';
import { buildTaskValidationPlan, type TaskValidationPlan } from '../../../core/task-validation-plan';
import { stringSha256 } from '../../../gate-runtime/hash';
import {
    assertValidTaskId, inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, readTaskTimelineJsonlEntries, signedTaskHistoryEntries,
    withTaskTimelineReadSnapshot
} from '../../../gate-runtime/task-events';
import { readRecordedOutOfScopeFailures, type RecordedOutOfScopeFailure } from '../../../gates/full-suite/recorded-out-of-scope-failures';
import { matchesRecordedFailureRecheck } from '../../../gates/full-suite/recorded-out-of-scope-follow-ups';
import { getClassificationConfig } from '../../../gates/preflight/classify-change-config';
import { getTaskModeEvidence } from '../../../gates/task-mode/task-mode';
import { readHeadSha, type WorkspaceSnapshotRequest } from '../../../gates/workspace/workspace-snapshot-cache';
import { onlyFinishedPeersAdvancedHead } from '../../../gates/workspace/finished-task-files';
import type { WorkflowCommandRoots } from './workflow-command-types';
import { unresolvedOutOfScopeCommand } from './workflow-command-test-selection-failures';
import { latestEntry, readCurrentPreflight, type PreflightScope } from './workflow-command-test-selection-scope';
import { changedPath, readTarget, testBasenameConflict } from './workflow-command-test-selection-targets';

export interface TaskTestSelectionAuthority {
    schema_version: 1;
    origin: 'task_scoped_test_selection';
    decision_utc: string;
    task_id: string;
    workspace_root: string;
    workspace_fingerprint: string;
    head_sha: string;
    task_paths?: string[];
    task_mode_entry_sha256: string;
    task_mode_artifact_sha256: string;
    preflight_sha256: string;
    preflight_scope: PreflightScope;
    changed_tests: string[];
    command: string;
    require_operator_confirmation: boolean;
    operator_confirmed_at_utc?: string;
    reason: string;
    targets: Array<{ path: string; sha256: string }>;
    /** Files inspected to admit the command; older decisions retain the native validation path. */
    command_inputs?: Array<{ path: string; sha256: string }>;
    validation_plan: TaskValidationPlan;
    previous_selection_sha256?: string;
    recorded_out_of_scope_failures?: RecordedOutOfScopeFailure[];
}

export interface CurrentTaskTestSelection {
    status: 'missing' | 'current' | 'stale';
    command: string | null;
    targets: string[];
    plan?: TaskValidationPlan;
    reason?: string;
    /** Authenticated decision for recording an already-finished review of this exact preflight. */
    reviewedPreflight?: { sha256: string; command: string; targets: string[]; plan: TaskValidationPlan };
    /** The authenticated reason of that earlier selection, offered for an explicit re-confirmation only. */
    /** Authenticated earlier declaration, for guidance only; grants no execution or review authority. */
    previousSelection?: { command: string; reason: string; targets: string[]; plan?: TaskValidationPlan };
}

const TASK_TEST_SELECTION_READ = createInvocationReadMemoKey<CurrentTaskTestSelection>('task-test-selection');
interface AuthenticatedTaskTestSelection {
    selection: CurrentTaskTestSelection;
    authority?: TaskTestSelectionAuthority;
}
const TASK_TEST_SELECTION_AUTHORITY = createInvocationReadMemoKey<AuthenticatedTaskTestSelection>('task-test-selection-authority');
function selectionReadKey(roots: WorkflowCommandRoots, taskId: string): string {
    return JSON.stringify([path.resolve(roots.targetRoot), path.resolve(roots.bundleRoot), path.resolve(roots.configPath), taskId]);
}

export function readTaskTestSelection(roots: WorkflowCommandRoots, taskId: string, workspaceSnapshotRequest?: WorkspaceSnapshotRequest): CurrentTaskTestSelection {
    const current = memoizeInvocationRead(TASK_TEST_SELECTION_READ,
        selectionReadKey(roots, taskId),
        () => readTaskTestSelectionUncached(roots, taskId, workspaceSnapshotRequest)).value;
    return { ...current, targets: [...current.targets], ...(current.reviewedPreflight ? {
        reviewedPreflight: { ...current.reviewedPreflight, targets: [...current.reviewedPreflight.targets] }
    } : {}) };
}

/** The existing reviewed-preflight exception does not authorize executing tests on the current worktree. */
export function readReviewedTaskTestSelection(roots: WorkflowCommandRoots, taskId: string, preflightSha256: string): CurrentTaskTestSelection | null {
    const reviewed = readAuthenticatedTaskTestSelection(roots, taskId).selection.reviewedPreflight;
    return reviewed?.sha256 === preflightSha256
        ? { status: 'current', command: reviewed.command, targets: [...reviewed.targets], plan: reviewed.plan } : null;
}

function readAuthenticatedTaskTestSelection(roots: WorkflowCommandRoots, taskId: string): AuthenticatedTaskTestSelection {
    return memoizeInvocationRead(TASK_TEST_SELECTION_AUTHORITY, selectionReadKey(roots, taskId),
        () => captureTaskTestSelectionAuthority(roots, taskId)).value;
}

/** A task's role declaration survives coherent refreshes; execution authority does not. */
export function readDeclaredTaskTestSelection(roots: WorkflowCommandRoots, taskId: string): TaskTestSelectionAuthority | undefined {
    return captureTaskTestSelectionAuthority(roots, taskId, true).authority;
}

function captureTaskTestSelectionAuthority(roots: WorkflowCommandRoots, taskId: string, declarationOnly = false): AuthenticatedTaskTestSelection {
    const missing: CurrentTaskTestSelection = { status: 'missing', command: null, targets: [] };
    let staleTargets: string[] = [];
    if (!taskId) return { selection: missing };
    try {
        assertValidTaskId(taskId);
        const eventsRoot = path.join(roots.bundleRoot, 'runtime/task-events');
        const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
        return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
            const allEntries = readTaskTimelineJsonlEntries(timeline);
            if (!allEntries.some(item => ['TASK_TEST_SELECTION_RECORDED', 'WORKFLOW_CONFIG_MUTATION_AUDITED'].includes(String(item.record?.event_type)))) {
                return { selection: missing };
            }
            if (!isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timeline, taskId).status)) return { selection: { ...missing, status: 'stale' } };
            // A selection found only in an unsigned legacy prefix is not evidence: read the signed chain alone.
            const entries = signedTaskHistoryEntries(allEntries);
            const entry = latestEntry(entries, item => item.record?.event_type === 'TASK_TEST_SELECTION_RECORDED');
            if (!entry) return { selection: missing };
            const details = entry.record?.details;
            const candidate = isPlainRecord(details) ? details.task_test_selection_authority : null;
            const stale: CurrentTaskTestSelection = { status: 'stale', command: null, targets: [] };
            if (entry.record?.outcome !== 'PASS'
                || entry.record.actor !== 'task-selection-command'
                || !isPlainRecord(candidate) || candidate.schema_version !== 1
                || candidate.origin !== 'task_scoped_test_selection' || candidate.task_id !== taskId
                || typeof candidate.command !== 'string' || !candidate.command.trim()
                || typeof candidate.preflight_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(candidate.preflight_sha256)
                || typeof candidate.require_operator_confirmation !== 'boolean'
                || !Array.isArray(candidate.changed_tests) || !candidate.changed_tests.every(item => typeof item === 'string')
                || !Array.isArray(candidate.targets) || !candidate.targets.every(item => isPlainRecord(item)
                    && typeof item.path === 'string' && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(item.sha256))) return { selection: stale };
            const authority = candidate as unknown as TaskTestSelectionAuthority;
            const reset = latestEntry(entries, item => ['TASK_RESET', 'TASK_DISCARDED'].includes(String(item.record?.event_type)));
            if (reset && entries.indexOf(reset) > entries.indexOf(entry)) return { selection: missing };
            if (!isPlainRecord(candidate.validation_plan) || !isPlainRecord(candidate.validation_plan.binding)) {
                return { selection: { ...stale, reason: 'Selection lacks a current validation plan binding. Select current own tests and rerun task-test-validation.' } };
            }
            stale.targets = authority.targets.map(target => target.path);
            staleTargets = stale.targets;
            if (authority.workspace_root !== readNativeRealpath(roots.targetRoot)
                || (authority.require_operator_confirmation === true && !authority.operator_confirmed_at_utc)) return { selection: stale };
            if (declarationOnly) {
                // A coherent refresh changes execution identity, not the task's declared file roles.
                // Explicit reset/discard ends the declaration; no execution evidence is projected here.
                return { selection: stale, authority };
            }
            // Admission already validated task-mode semantics. Bind its exact authenticated bytes
            // through the invocation's contained-file observation instead of opening another ACL snapshot.
            const modeEntry = latestEntry(entries, item => item.record?.event_type === 'TASK_MODE_ENTERED');
            const entryHash = modeEntry ? stringSha256(modeEntry.rawLine.trim()) : null;
            const head = readHeadSha(roots.targetRoot);
            if (head !== authority.head_sha && (!authority.task_paths?.length
                || !onlyFinishedPeersAdvancedHead(roots.targetRoot, taskId, authority.decision_utc, authority.head_sha, head,
                    [...authority.task_paths, ...stale.targets, ...(authority.command_inputs ?? []).map(input => input.path)]))) {
                return { selection: stale };
            }
            if (typeof authority.reason === 'string' && authority.reason.trim()) {
                stale.previousSelection = { command: authority.command, reason: authority.reason,
                    targets: [...stale.targets], plan: authority.validation_plan };
            }
            if (entryHash !== authority.task_mode_entry_sha256) return { selection: stale };
            const modePath = normalizePath(path.relative(roots.targetRoot,
                path.join(roots.bundleRoot, 'runtime/reviews', `${taskId}-task-mode.json`)));
            if (modeEntry?.record?.outcome !== 'PASS'
                || readTarget(roots.targetRoot, modePath).sha256 !== authority.task_mode_artifact_sha256) return { selection: stale };
            // A later edit expires execution authority, but does not erase the decision on the tree a
            // completed reviewer saw. Keep its signed preflight pin without additional filesystem reads.
            stale.reviewedPreflight = { sha256: authority.preflight_sha256, command: authority.command, targets: [...stale.targets],
                plan: authority.validation_plan };
            return { selection: stale, authority };
        });
    } catch (error) { return { selection: { status: 'stale', command: null, targets: staleTargets,
        reason: error instanceof Error ? error.message : String(error) } }; }
}

/** Only when the last classification already covers every changed target is a new selection alone enough. */
function isClassificationCurrent(roots: WorkflowCommandRoots, taskId: string, authority: TaskTestSelectionAuthority,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest): boolean {
    try {
        // Same order as for a current selection: hydrate task-mode evidence before the workspace is read.
        const taskMode = getTaskModeEvidence(roots.targetRoot, taskId);
        if (taskMode.evidence_status !== 'PASS' || taskMode.evidence_hash !== authority.task_mode_artifact_sha256) return false;
        const preflight = readCurrentPreflight(roots, taskId, authority.task_mode_entry_sha256, false, undefined, workspaceSnapshotRequest);
        // The classification proves only the files on its list, so a changed target outside it needs a new one.
        const classified = new Set(preflight.changedFiles.map(changedPath));
        return authority.targets.every(target => classified.has(target.path)
            || readTarget(roots.targetRoot, target.path).sha256 === target.sha256);
    } catch { return false; }
}

function readTaskTestSelectionUncached(roots: WorkflowCommandRoots, taskId: string, workspaceSnapshotRequest?: WorkspaceSnapshotRequest): CurrentTaskTestSelection {
    let stale: CurrentTaskTestSelection = { status: 'stale', command: null, targets: [] };
    if (!taskId) return { status: 'missing', command: null, targets: [] };
    try {
        assertValidTaskId(taskId);
        const eventsRoot = path.join(roots.bundleRoot, 'runtime/task-events');
        return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
            const captured = readAuthenticatedTaskTestSelection(roots, taskId);
            stale = captured.selection;
            const authority = captured.authority;
            if (!authority) return stale;
            const targetMismatch = authority.targets.find(target => readTarget(roots.targetRoot, target.path).sha256 !== target.sha256);
            if (targetMismatch) {
                const next = isClassificationCurrent(roots, taskId, authority, workspaceSnapshotRequest)
                    ? 'Select current own tests again.' : 'Refresh preflight and select current own tests again.';
                return { ...stale, reason: `Selected target '${targetMismatch.path}' changed after selection. ${next}` };
            }
            // A cold reader can reach selection from expected-RED/quality inspection before
            // the navigator's deferred workspace reader. Hydrate the authenticated entry
            // before either reader binds the invocation's immutable workspace generation.
            const taskMode = getTaskModeEvidence(roots.targetRoot, taskId);
            if (taskMode.evidence_status !== 'PASS' || taskMode.evidence_hash !== authority.task_mode_artifact_sha256)
                return { ...stale, reason: 'Current resolved task-mode evidence is required before checking the selected workspace.' };
            const preflight = readCurrentPreflight(roots, taskId, authority.task_mode_entry_sha256, true, authority, workspaceSnapshotRequest);
            if (preflight.hash !== authority.preflight_sha256
                && !isDeepStrictEqual(preflight.scope, authority.preflight_scope)) return { ...stale, reason: 'The selected preflight scope binding is stale. Refresh preflight and select current own tests again.' };
            if (preflight.recordedFailureRecheck) {
                const recheck = preflight.recordedFailureRecheck;
                if (authority.command !== recheck.command
                    || recheck.targets.some(target => !authority.targets.some(item => item.path === target))
                    || !matchesRecordedFailureRecheck(authority.validation_plan, recheck)) {
                    return { ...stale, reason: 'The recorded failure command or target binding is no longer current.' };
                }
            }
            const classification = preflight.classification ?? getClassificationConfig(roots.targetRoot);
            const boundTargets = new Set(authority.targets.map(item => item.path));
            const isTaskTest = createTaskTestScopeMatcher(classification.test_trigger_regexes, classification.file_roles,
                [...boundTargets], authority.validation_plan?.support.map(item => item.path));
            const changedTests = preflight.changedFiles.map(changedPath)
                .filter(target => isTaskTest(target)
                    && (() => {
                        const absolute = path.join(roots.targetRoot, target);
                        const observed = readInvocationPathObservation(absolute);
                        return observed ? 'value' in observed.targetStat : fs.existsSync(absolute);
                    })()).sort();
            // HEAD, target content and current native preflight scope were checked above. A second
            // explicit-path workspace fingerprint only re-probes those same inputs.
            if (!isDeepStrictEqual(changedTests, authority.changed_tests)) return { ...stale, reason: 'Changed test obligations differ from the selection. Select every current changed test and carried regression target again.' };
            if (changedTests.some(target => !boundTargets.has(target))) return { ...stale,
                reason: 'A changed test is absent from the authenticated target bindings. Select current own tests again.' };
            const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
            const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(timeline));
            const blockedCommand = unresolvedOutOfScopeCommand(entries, readRecordedOutOfScopeFailures(roots.targetRoot, taskId));
            if (blockedCommand && authority.command !== blockedCommand) return stale;
            if (authority.command_inputs !== undefined && !Array.isArray(authority.command_inputs)) return stale;
            if (authority.command_inputs?.length) {
                if (!Array.isArray(authority.command_inputs) || !authority.command_inputs.every(input => isPlainRecord(input)
                    && typeof input.path === 'string' && typeof input.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(input.sha256))
                    || !isDeepStrictEqual(authority.command_inputs.map(input => readTarget(roots.targetRoot, input.path)), authority.command_inputs)) return { ...stale, reason: 'A selected runner/config/support input binding changed. Refresh preflight and select current own tests again.' };
            }
            if (authority.validation_plan) {
                const stored = authority.validation_plan;
                const rebuilt = buildTaskValidationPlan(authority.command, [...authority.targets,
                    ...(stored.support ?? []).map(item => ({ path: item.path, sha256: item.sha256 }))], {
                    targets: stored.targets.map(target => ({ path: target.path, invocation: target.invocation,
                        ...(target.association === 'symbolic' ? { entrypoint: target.selector, reason: target.reason } : { selector: target.selector, ...(target.reason ? { reason: target.reason } : {}) }) })),
                    support: stored.support.map(({ path, role, targets }) => ({ path, role, targets })) }, authority.command_inputs ?? []);
                const conflict = testBasenameConflict(roots.targetRoot, rebuilt, Boolean(preflight?.recordedFailureRecheck));
                if (conflict) return { ...stale, previousSelection: undefined, reason: conflict };
                rebuilt.binding = { task_id: authority.task_id, workspace_root: authority.workspace_root,
                    task_mode_entry_sha256: authority.task_mode_entry_sha256, preflight_sha256: authority.preflight_sha256,
                    ...authority.preflight_scope, selected_at: authority.decision_utc };
                if (validationDigest(stored) !== validationDigest(rebuilt)) return { ...stale, reason: 'Stored task validation plan binding is invalid; select current own tests again.' };
            }
            return { status: 'current', command: authority.command, targets: stale.targets,
                plan: authority.validation_plan };
        });
    } catch (error) { return { ...stale, reason: error instanceof Error ? error.message : String(error) }; }
}
