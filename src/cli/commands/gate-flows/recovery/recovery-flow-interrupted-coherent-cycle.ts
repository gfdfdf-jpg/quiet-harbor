import { readTaskWorkspaceSnapshot } from '../../../../gates/workspace/task-workspace-scope';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isPlainRecord } from '../../../../core/records';
import { readPlanDriftOverrideReason } from '../../../../schemas/task-plan';
import {
    inspectTaskEventFile,
    type TaskEventAppendState,
    withTaskTimelineReadSnapshot
} from '../../../../gate-runtime/task-events';
import { TASK_EVENT_INTEGRITY_SCHEMA_VERSION } from '../../../../gate-runtime/timeline/task-events-helpers';
import { getPreflightContext, hasConfiguredCompileAuthority } from '../../../../gates/compile/compile-gate';
import {
    collectOrderedTimelineEvents,
    findLatestTimelineEvent,
    type TimelineEventEntry
} from '../../../../gates/completion/completion-evidence';
import { readPreflightWorkspaceReadiness } from '../../../../gates/next-step/next-step-preflight-workspace-readiness';
import { getRulePackEvidence, getRulePackEvidenceViolations } from '../../../../gates/rule-pack/rule-pack';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { selectTaskModePlan } from '../../../../gates/task-mode/task-mode-plan';
import { getProtectedDirtyWorkspaceScopeFromPreflight } from '../../../../gates/workspace/dirty-worktree-protection';
import { detectTaskBaselineDrift } from '../../../../gates/workspace/task-baseline-drift';
import { createWorkspaceSnapshotRequest } from '../../../../gates/workspace/workspace-snapshot-cache';
import { assertSingleActiveImplementationOwner } from '../../../../gates/workspace/active-implementation-ownership';
import { evaluateCompileProtectedManifestGuard, evaluateCompileWorkflowConfigGuard } from '../compile/compile-flow-scope-guards';
import { readConfiguredCompileGateCommandForCompileGate } from '../compile/compile-flow-shared-evidence';
import { resolveOutputFiltersPath } from '../compile/output-budget-filter';
import { evaluateGateFlowStartupDiagnostics } from '../support/gate-flow-runtime';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';

const LIFECYCLE_BOUNDARY_EVENTS = new Set([
    'IMPLEMENTATION_STARTED',
    'REVIEW_PHASE_STARTED',
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'COMPLETION_GATE_FAILED',
    'COMPLETION_GATE_PASSED'
]);
const RESTART_EVENTS = new Set(['COHERENT_CYCLE_RESTARTED', 'REVIEW_CYCLE_RESTARTED']);

interface CompileRecoveryBindings {
    taskModeSha256: string;
    preflightSha256: string;
    compileEvidenceSha256: string;
}

export interface InterruptedCompileRecovery extends CompileRecoveryBindings {
    compileSequence: number;
    failedCompileSequence: number;
    passedShellSmokeSequence: number;
    expectedPreviousState: TaskEventAppendState;
    validateBeforeCanonicalAppend: () => void;
}

interface RecoveryInput {
    repoRoot: string;
    taskId: string;
    timelinePath: string;
    taskModePath: string;
    taskMode: ReturnType<typeof getTaskModeEvidence>;
    preflightPath: string;
    compileEvidencePath: string;
    outputFiltersPath?: string;
    allowPlanDriftReason?: string;
}

type PreflightContext = ReturnType<typeof getPreflightContext>;

interface VerifiedEvent {
    type: string;
    actor: string;
    outcome: string;
    details: Record<string, unknown>;
    sequence: number;
}

function pathMatches(value: unknown, expectedPath: string): boolean {
    return typeof value === 'string' && path.isAbsolute(value)
        && gateHelpers.normalizePath(path.resolve(value)) === gateHelpers.normalizePath(path.resolve(expectedPath));
}

function isGateEvent(event: VerifiedEvent | undefined, outcome: string): event is VerifiedEvent {
    return event?.actor === 'gate' && event.outcome === outcome;
}

function isCanonicalUtcTimestamp(value: unknown): value is string {
    return typeof value === 'string' && Number.isFinite(Date.parse(value))
        && value === new Date(value).toISOString();
}

/** The whole worktree and the classified scope must still be exactly what the preflight and its compile recorded. */
function compiledWorkspaceIsCurrent(repoRoot: string, taskMode: RecoveryInput['taskMode'], preflight: PreflightContext,
    classified: Record<string, unknown>, compiled: Record<string, unknown>): boolean {
    if (!['explicit_changed_files', 'git_auto'].includes(preflight.detection_source)
        || !preflight.include_untracked || preflight.preflight.include_untracked === false) return false;
    const workspaceSnapshotRequest = createWorkspaceSnapshotRequest(repoRoot);
    // An explicit scope alone cannot detect edits to a previously clean input outside that scope.
    workspaceSnapshotRequest.read('git_auto', true, []);
    const globalReadiness = readPreflightWorkspaceReadiness(repoRoot, preflight.preflight, {
        allowDocsOnlyDelta: false,
        plannedChangedFiles: taskMode.planned_changed_files,
        dirtyWorkspaceBaselineChangedFiles: taskMode.dirty_workspace_baseline?.changed_files,
        dirtyWorkspaceBaselineFileHashes: Object.fromEntries(Object.entries(taskMode.dirty_workspace_baseline?.file_hashes ?? {})
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
        workspaceSnapshotRequest
    });
    if (!globalReadiness.ready || globalReadiness.acceptedCloseoutOnlyDeltaFiles?.length) return false;
    const workspace = readTaskWorkspaceSnapshot(repoRoot, preflight.task_id,
        preflight.detection_source, preflight.include_untracked, preflight.authorized_files, workspaceSnapshotRequest);
    return Boolean(preflight.scope_sha256 && preflight.scope_content_sha256)
        && classified.scope_sha256 === workspace.scope_sha256
        && classified.scope_content_sha256 === workspace.scope_content_sha256
        && compiled.scope_detection_source === workspace.detection_source
        && compiled.scope_include_untracked === workspace.include_untracked
        && compiled.scope_authorized_files_sha256 === workspace.authorized_files_sha256
        && compiled.scope_changed_files_sha256 === workspace.changed_files_sha256
        && compiled.scope_changed_lines_total === workspace.changed_lines_total
        && compiled.scope_sha256 === workspace.scope_sha256
        && compiled.scope_content_sha256 === workspace.scope_content_sha256;
}

/** The protected control plane, the workflow config and the task baseline must still be the ones the preflight admitted. */
function admittedControlPlaneIsUnchanged(repoRoot: string, taskId: string, taskMode: RecoveryInput['taskMode'],
    preflight: PreflightContext): boolean {
    const protectedSnapshot = gateHelpers.scanProtectedPathHashes(repoRoot, gateHelpers.getProtectedControlPlaneRoots(repoRoot),
        { readOnly: true, noCache: true });
    const triggers: unknown = preflight.preflight.triggers;
    if (!isPlainRecord(triggers)
        || triggers.protected_control_plane_snapshot_sha256 !== gateHelpers.computeProtectedSnapshotDigest(protectedSnapshot)) return false;
    const guardInput = { repoRoot, taskModeEvidence: taskMode, phaseLabel: 'coherent-cycle compile recovery',
        preflightChangedFiles: preflight.authorized_files };
    const { guard } = evaluateCompileProtectedManifestGuard({ ...guardInput, preflight: preflight.preflight,
        buildRestartCommand: () => '' });
    const workflow = evaluateCompileWorkflowConfigGuard({ ...guardInput, baselineFileHashes: taskMode.workflow_config_file_hashes });
    return guard.status !== 'BLOCK' && !workflow.scanError && workflow.violations.length === 0
        && detectTaskBaselineDrift(repoRoot, taskId, getProtectedDirtyWorkspaceScopeFromPreflight(preflight.preflight)).status !== 'DRIFT_DETECTED';
}

function readCompileRecoveryBindings(
    input: RecoveryInput,
    preflightEvent: VerifiedEvent,
    rulePackEvent: VerifiedEvent,
    compile: VerifiedEvent
): CompileRecoveryBindings | null {
    const { repoRoot, taskId, taskMode, taskModePath, preflightPath, compileEvidencePath, timelinePath } = input;
    if (![taskModePath, preflightPath, compileEvidencePath].every(file =>
        gateHelpers.isPathRealpathInsideRoot(file, repoRoot, { allowMissing: false }))) return null;
    const taskModeSha256 = gateHelpers.fileSha256(taskModePath);
    const preflightSha256 = gateHelpers.fileSha256(preflightPath);
    const compileText = fs.readFileSync(compileEvidencePath, 'utf8');
    const compileEvidenceSha256 = gateHelpers.stringSha256(compileText);
    const artifact: unknown = JSON.parse(compileText);
    const { event_type: eventType, timestamp_utc: eventTime, ...details } = compile.details;

    if (!isPlainRecord(artifact) || !taskModeSha256 || !preflightSha256 || !compileEvidenceSha256
        || eventType !== 'compile_gate_check' || !isCanonicalUtcTimestamp(eventTime)
        || !isCanonicalUtcTimestamp(artifact.timestamp_utc) || artifact.timestamp_utc < eventTime
        || details.task_id !== taskId || details.status !== 'PASSED' || details.exit_code !== 0
        || !isDeepStrictEqual(artifact, { ...details, timestamp_utc: artifact.timestamp_utc,
            event_source: 'compile-gate', outcome: 'PASS', error: null })
        || !pathMatches(details.evidence_path, compileEvidencePath)
        || !pathMatches(details.preflight_path, preflightPath)
        || details.preflight_hash_sha256 !== preflightSha256
        || preflightEvent.details.output_sha256 !== preflightSha256
        || !isPlainRecord(details.task_mode) || details.task_mode.evidence_hash !== taskModeSha256
        || taskMode.evidence_hash !== taskModeSha256) return null;

    if (taskMode.plan) selectTaskModePlan(repoRoot, taskId, '', taskMode.plan);

    const preflight = getPreflightContext(preflightPath, taskId);
    const rulePack = getRulePackEvidence(repoRoot, taskId, 'POST_PREFLIGHT', { preflightPath, taskModePath });
    if (!isPlainRecord(details.rule_pack) || !rulePack.evidence_hash
        || !pathMatches(rulePackEvent.details.artifact_path, rulePack.evidence_path ?? '')
        || details.rule_pack.evidence_hash !== rulePack.evidence_hash
        || getRulePackEvidenceViolations(rulePack).length > 0
        || evaluateGateFlowStartupDiagnostics({ repoRoot, taskId, taskModePath, timelinePath, preflightPath }).length > 0) return null;

    if (!compiledWorkspaceIsCurrent(repoRoot, taskMode, preflight, preflightEvent.details, details)) return null;

    const configured = readConfiguredCompileGateCommandForCompileGate(repoRoot);
    if (!hasConfiguredCompileAuthority(details, configured.command)
        || !pathMatches(details.workflow_config_path, configured.configPath)
        || !pathMatches(details.output_filters_path, resolveOutputFiltersPath(repoRoot, input.outputFiltersPath || ''))
        || !Array.isArray(details.invocation_executions) || details.invocation_executions.length === 0
        || !details.invocation_executions.every(result => isPlainRecord(result) && result.exit_code === 0
            && result.execution_error === null && result.timed_out === false && result.cancelled === false)) return null;

    if (!admittedControlPlaneIsUnchanged(repoRoot, taskId, taskMode, preflight)) return null;

    assertSingleActiveImplementationOwner(repoRoot, taskId, 'compile gate');
    return { taskModeSha256, preflightSha256, compileEvidenceSha256 };
}

function readCurrentInterruptedCompile(input: RecoveryInput): InterruptedCompileRecovery | null {
    const events: VerifiedEvent[] = [];
    let lastEventHash: string | null = null;
    const inspection = inspectTaskEventFile(input.timelinePath, input.taskId, {
        onIntegrityEvent: event => {
            const integrity = event.integrity;
            if (!isPlainRecord(integrity) || integrity.schema_version !== TASK_EVENT_INTEGRITY_SCHEMA_VERSION
                || typeof integrity.task_sequence !== 'number' || typeof integrity.event_sha256 !== 'string') return;
            lastEventHash = integrity.event_sha256;
            events.push({ type: String(event.event_type), actor: String(event.actor), outcome: String(event.outcome),
                details: isPlainRecord(event.details) ? event.details : {}, sequence: integrity.task_sequence });
        }
    });
    if (!['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspection.status) || !lastEventHash) return null;
    events.reverse();
    const latest = (type: string, after = 0) => events.find(event => event.type === type && event.sequence > after);
    const taskMode = latest('TASK_MODE_ENTERED');
    const lastReset = latest('TASK_RESET');
    if (!isGateEvent(taskMode, 'PASS') || !pathMatches(taskMode.details.artifact_path, input.taskModePath)
        || !events.some(event => event.sequence > (lastReset?.sequence ?? 0) && event.sequence < taskMode.sequence
            && event.actor === 'gate'
            && LIFECYCLE_BOUNDARY_EVENTS.has(event.type))
        || events.some(event => event.sequence > taskMode.sequence
            && (RESTART_EVENTS.has(event.type) || event.type === 'TASK_RESET' || event.type === 'TASK_INTENT_UPDATED'
                || (event.type !== 'IMPLEMENTATION_STARTED' && LIFECYCLE_BOUNDARY_EVENTS.has(event.type))))) return null;

    const taskEntry = events.find(event => event.type === 'RULE_PACK_LOADED' && event.sequence > taskMode.sequence
        && event.details.stage === 'TASK_ENTRY');
    const handshake = latest('HANDSHAKE_DIAGNOSTICS_RECORDED');
    const shellSmoke = latest('SHELL_SMOKE_PREFLIGHT_RECORDED');
    const preflight = latest('PREFLIGHT_CLASSIFIED');
    if (!isGateEvent(taskEntry, 'PASS') || !isGateEvent(handshake, 'PASS') || handshake.sequence <= taskEntry.sequence
        || !isGateEvent(shellSmoke, 'PASS') || shellSmoke.sequence <= handshake.sequence
        || !isGateEvent(preflight, 'INFO') || preflight.sequence <= shellSmoke.sequence
        || preflight.details.review_restart_origin != null
        || !pathMatches(preflight.details.output_path, input.preflightPath)) return null;

    const rulePack = events.find(event => event.type === 'RULE_PACK_LOADED' && event.details.stage === 'POST_PREFLIGHT');
    const implementation = latest('IMPLEMENTATION_STARTED');
    const compile = events.find(event => event.type === 'COMPILE_GATE_PASSED' || event.type === 'COMPILE_GATE_FAILED');
    if (!isGateEvent(rulePack, 'PASS') || rulePack.sequence <= preflight.sequence
        || !pathMatches(rulePack.details.preflight_path, input.preflightPath)
        || !isGateEvent(implementation, 'INFO') || implementation.sequence <= rulePack.sequence
        || !pathMatches(implementation.details.preflight_path, input.preflightPath)
        || !isGateEvent(compile, 'PASS') || compile.type !== 'COMPILE_GATE_PASSED'
        || compile.sequence <= implementation.sequence) return null;

    const failedCompile = latest('COMPILE_GATE_FAILED', rulePack.sequence);
    if (!isGateEvent(failedCompile, 'FAIL') || failedCompile.sequence >= implementation.sequence
        || failedCompile.details.preflight_hash_sha256 !== compile.details.preflight_hash_sha256
        || !pathMatches(failedCompile.details.preflight_path, input.preflightPath)) return null;

    const drift = compile.details.plan_drift;
    const failedDrift = failedCompile.details.plan_drift;
    const recordedOverride = readPlanDriftOverrideReason(drift);
    if (drift === null) {
        if (input.taskMode.plan !== null || input.allowPlanDriftReason !== undefined) return null;
    } else if (!input.taskMode.plan || !isPlainRecord(drift) || !isPlainRecord(failedDrift)
        || !recordedOverride || (input.allowPlanDriftReason !== undefined && recordedOverride !== input.allowPlanDriftReason)
        || drift.plan_sha256 !== input.taskMode.plan.plan_sha256
        || failedDrift.status !== 'REPLAN_REQUIRED' || failedDrift.plan_sha256 !== drift.plan_sha256
        || !isDeepStrictEqual(failedDrift.extra_files, drift.extra_files)) return null;

    const bindings = readCompileRecoveryBindings(input, preflight, rulePack, compile);
    if (!bindings) return null;
    return {
        ...bindings,
        passedShellSmokeSequence: shellSmoke.sequence,
        failedCompileSequence: failedCompile.sequence,
        compileSequence: compile.sequence,
        expectedPreviousState: { matching_events: inspection.matching_events, parse_errors: inspection.parse_errors,
            last_integrity_sequence: inspection.last_integrity_sequence, last_event_sha256: lastEventHash },
        validateBeforeCanonicalAppend: () => {
            if (!isDeepStrictEqual(bindings, readCompileRecoveryBindings(input, preflight, rulePack, compile))) {
                throw new Error('Current compile or recovery inputs changed before coherent-cycle finalization.');
            }
        }
    };
}

/** Finish an already recovered cycle without replacing its preflight or focused validation evidence. */
export function readInterruptedCompileRecovery(input: RecoveryInput): InterruptedCompileRecovery | null {
    try {
        return withTaskTimelineReadSnapshot(path.dirname(input.timelinePath), input.taskId,
            () => readCurrentInterruptedCompile(input));
    } catch {
        return null;
    }
}

const PRIOR_CYCLE_BOUNDARY_EVENTS = new Set([
    'IMPLEMENTATION_STARTED',
    'REVIEW_PHASE_STARTED',
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'REVIEW_CYCLE_RESTARTED',
    'COMPLETION_GATE_FAILED',
    'COMPLETION_GATE_PASSED'
]);

export interface InterruptedCoherentCycleReadiness {
    ready: boolean;
    reason: string;
    failedShellSmokeSequence: number | null;
    passedShellSmokeSequence: number | null;
    compileSequence: number | null;
}

function eventPassed(entry: TimelineEventEntry): boolean {
    return entry.outcome === 'PASS' || entry.details?.passed === true;
}

function eventFailed(entry: TimelineEventEntry): boolean {
    return entry.outcome === 'FAIL' || entry.details?.passed === false;
}

function eventPathMatches(entry: TimelineEventEntry, key: string, expectedPath: string): boolean {
    const value = String(entry.details?.[key] || '').trim();
    return Boolean(value)
        && gateHelpers.normalizePath(path.resolve(value)) === gateHelpers.normalizePath(path.resolve(expectedPath));
}

function failure(reason: string): InterruptedCoherentCycleReadiness {
    return {
        ready: false,
        reason,
        failedShellSmokeSequence: null,
        passedShellSmokeSequence: null,
        compileSequence: null
    };
}

function latestAfter(events: readonly TimelineEventEntry[], type: string, sequence: number,
    matches: (entry: TimelineEventEntry) => boolean = () => true): TimelineEventEntry | null {
    return findLatestTimelineEvent(events, entry => entry.event_type === type && entry.sequence > sequence && matches(entry));
}

function isRulePackStage(stage: string): (entry: TimelineEventEntry) => boolean {
    return entry => String(entry.details?.stage || '').trim().toUpperCase() === stage;
}

/** The compile that completed the recovered startup, with the preflight it was built for. */
function findRecoveredCompile(events: readonly TimelineEventEntry[], startupSequence: number, preflightPath: string,
    compileEvidencePath: string): { preflight: TimelineEventEntry; compilePass: TimelineEventEntry } | null {
    const preflight = latestAfter(events, 'PREFLIGHT_CLASSIFIED', startupSequence,
        entry => eventPathMatches(entry, 'output_path', preflightPath));
    const rules = preflight && latestAfter(events, 'RULE_PACK_LOADED', preflight.sequence, isRulePackStage('POST_PREFLIGHT'));
    const implementation = rules && latestAfter(events, 'IMPLEMENTATION_STARTED', rules.sequence);
    const compilePass = implementation && latestAfter(events, 'COMPILE_GATE_PASSED', implementation.sequence,
        entry => eventPassed(entry) && eventPathMatches(entry, 'evidence_path', compileEvidencePath));
    return preflight && compilePass ? { preflight, compilePass } : null;
}

export function readInterruptedCoherentCycleReadiness(input: {
    repoRoot: string;
    taskId: string;
    taskModePath: string;
    preflightPath: string;
    compileEvidencePath: string;
}): InterruptedCoherentCycleReadiness {
    const timelinePath = path.join(
        resolveOrchestratorRoot(input.repoRoot),
        'runtime',
        'task-events',
        `${input.taskId}.jsonl`
    );
    const errors: string[] = [];
    const events = collectOrderedTimelineEvents(timelinePath, errors);
    if (errors.length > 0 || events.length === 0) {
        return failure('task timeline is missing or invalid');
    }

    const latestTaskMode = findLatestTimelineEvent(events, (entry) => entry.event_type === 'TASK_MODE_ENTERED');
    if (!latestTaskMode || !eventPassed(latestTaskMode) || !eventPathMatches(latestTaskMode, 'artifact_path', input.taskModePath)) {
        return failure('latest task-mode evidence does not match the current task-mode artifact');
    }
    const priorBoundary = findLatestTimelineEvent(
        events,
        (entry) => entry.sequence < latestTaskMode.sequence && PRIOR_CYCLE_BOUNDARY_EVENTS.has(entry.event_type)
    );
    if (!priorBoundary) {
        return failure('no prior lifecycle boundary proves that startup was part of a coherent-cycle restart');
    }

    const taskEntryRules = latestAfter(events, 'RULE_PACK_LOADED', latestTaskMode.sequence, isRulePackStage('TASK_ENTRY'));
    const handshake = taskEntryRules
        && latestAfter(events, 'HANDSHAKE_DIAGNOSTICS_RECORDED', taskEntryRules.sequence, eventPassed);
    if (!handshake) {
        return failure('current task-mode cycle lacks passed TASK_ENTRY rules or handshake evidence');
    }

    const failedShellSmoke = latestAfter(events, 'SHELL_SMOKE_PREFLIGHT_RECORDED', handshake.sequence, eventFailed);
    const passedShellSmoke = failedShellSmoke
        && latestAfter(events, 'SHELL_SMOKE_PREFLIGHT_RECORDED', failedShellSmoke.sequence, eventPassed);
    const latestShellSmoke = latestAfter(events, 'SHELL_SMOKE_PREFLIGHT_RECORDED', handshake.sequence);
    if (!failedShellSmoke || !passedShellSmoke || latestShellSmoke?.sequence !== passedShellSmoke.sequence) {
        return failure('no failed-then-passed shell-smoke sequence proves recovery from an interrupted restart');
    }

    const recovered = findRecoveredCompile(events, passedShellSmoke.sequence, input.preflightPath, input.compileEvidencePath);
    if (!recovered) {
        return failure('recovered startup is not followed by matching preflight, POST_PREFLIGHT rules, and compile evidence');
    }
    const { preflight, compilePass } = recovered;

    if (events.some(entry => entry.event_type === 'COMPILE_GATE_FAILED' && entry.sequence > preflight.sequence)) {
        return failure('a failed compile in this preflight cycle requires compile recovery validation');
    }

    const laterRestartCompletion = findLatestTimelineEvent(
        events,
        (entry) => ['COHERENT_CYCLE_RESTARTED', 'REVIEW_CYCLE_RESTARTED'].includes(entry.event_type)
            && entry.sequence > compilePass.sequence
    );
    if (laterRestartCompletion) {
        return failure('restart completion is already recorded after the current compile evidence');
    }

    return {
        ready: true,
        reason: 'failed shell-smoke was retried successfully and current preflight/compile evidence completes the interrupted restart',
        failedShellSmokeSequence: failedShellSmoke.sequence,
        passedShellSmokeSequence: passedShellSmoke.sequence,
        compileSequence: compilePass.sequence
    };
}
