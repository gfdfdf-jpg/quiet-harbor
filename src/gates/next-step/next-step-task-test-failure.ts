import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { isValidationEnvironmentFailure } from '../../core/validation-environment-failure';
import {
    inspectTaskEventFile,
    isAuthenticatedTaskHistoryStatus,
    readTaskTimelineJsonlEntries,
    signedTaskHistoryEntries
} from '../../gate-runtime/task-events';
import { buildCoherentCycleRestartCommand } from '../completion/completion-reporting';
import { isBlockingOutOfScopeFullSuiteFailure } from '../full-suite/full-suite-repair-decomposition';
import { isRestoredFullSuiteRepairParent } from '../full-suite/full-suite-repair-task';
import {
    fullSuiteFailureExecuted,
    readRecordedOutOfScopeFailures,
    recordedFailureAwaitsCorrectedRun
} from '../full-suite/recorded-out-of-scope-failures';
import { recordedOutOfScopeFollowUpViolations } from '../full-suite/recorded-out-of-scope-follow-ups';
import { findUnapprovedActiveImplementationOwners } from '../workspace/active-implementation-ownership';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { toRepoDisplayPath } from './next-step-command-formatters';
import { buildFollowUpMaterializationCommand } from './next-step-follow-up-materialization-command';
import type { FullSuiteReadiness } from './next-step-full-suite-readiness';
import type { NextStepFullSuiteValidationRoutingOptions } from './next-step-full-suite-routing';
import { buildTaskRepairScopeHint, getTaskModePlannedChangedFiles } from './next-step-lifecycle-command-builders';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { TaskTestSelectionProposal } from './next-step-task-test-selection';
import { getPreflightRefreshCommandChangedFiles } from './next-step-workspace-scope';

type OutOfScopeFailure = NonNullable<NextStepFullSuiteValidationRoutingOptions['outOfScopeFailure']>;

/** What decides whether a failed task test run is repaired inside this task, narrowed away or handed over. */
interface TaskTestFailureInputs {
    readiness: FullSuiteReadiness;
    selection: TaskTestSelectionProposal;
    /** The current selection belongs to this task and its scope needs the task test. */
    ownSelectionCurrent: boolean;
    /** Repeats the same validation. */
    validationCommand: string;
    /** The run never started; see readRefusedTaskTestExecution. */
    refusedExecution: boolean;
    timeoutRepairTaskMaterialized: boolean;
    taskEntries: ReadonlyMap<string, TaskQueueEntry>;
    changedFiles: string[];
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    reviewGatePassed: boolean;
    /** The workspace changed after the review gate passed, so a restart needs the user's approval. */
    reviewRestartApprovalRequired: boolean;
}

export interface TaskTestFailureRepair {
    environmentFailure: boolean;
    repairTaskCommand: string;
    /** The repair child and the reselection are absent while this task has to fix a failing selected test itself. */
    taskRepairCommand: string | undefined;
    reselectCommand: string | undefined;
    scopeRepairHint: string;
    outOfScopeFailure: OutOfScopeFailure | null;
    failuresRecorded: boolean;
    /** The selection corrects a missing test path; its first run shows whether the recorded failure needs a follow-up. */
    correctedTestRunPending: boolean;
}

/** Only an authenticated latest refusal of exactly this artifact proves the command never ran. */
export function readRefusedTaskTestExecution(
    { taskEventsPath, taskId, readinessArtifacts }: NextStepResolutionContext,
    artifactSha256: string | null | undefined
): boolean {
    const artifact = readinessArtifacts.fullSuiteValidation;
    if (!artifact || fullSuiteFailureExecuted(artifact)
        || !isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(taskEventsPath, taskId).status)) return false;
    const latest = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(taskEventsPath)).reverse()
        .find(entry => entry.record?.actor === 'gate' && /^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u.test(String(entry.record.event_type)))?.record;
    return latest?.event_type === 'FULL_SUITE_VALIDATION_FAILED' && latest.outcome === 'FAIL'
        && isPlainRecord(latest.details) && !fullSuiteFailureExecuted(latest.details)
        && !!artifactSha256 && latest.details.artifact_sha256 === artifactSha256;
}

/**
 * After a failure outside the selected tests the agent can select exactly the same tests again. The first time, that
 * confirms them as this task's own tests, so they run once more. When they then fail again, the task has to fix them.
 */
function readRepeatedSelection(
    { taskEventsPath }: NextStepResolutionContext, command: unknown, artifactSha256: string | null | undefined
): 'confirmed' | 'failed again' | null {
    const events = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(taskEventsPath)).reverse().map(entry => entry.record);
    // Newest first. Another compile result can mean other code, so it starts over.
    const cycleStart = events.findIndex(event => /^(?:COMPILE_GATE_PASSED|TASK_MODE_ENTERED|TASK_RESET)$/u.test(String(event?.event_type)));
    const cycle = cycleStart < 0 ? events : events.slice(0, cycleStart);
    const runs = cycle.filter(event => event?.actor === 'gate'
        && (/^FULL_SUITE_VALIDATION_(?:PASSED|WARNED)$/u.test(String(event.event_type))
            || (event.event_type === 'FULL_SUITE_VALIDATION_FAILED' && fullSuiteFailureExecuted(event.details))));
    const [failed, previous] = runs;
    if (!artifactSha256 || !isPlainRecord(failed?.details) || failed.details.artifact_sha256 !== artifactSha256) return null;
    const selectedWithin = (from: number, to: number) => cycle.slice(from, to).some(event => event?.outcome === 'PASS'
        && event.event_type === 'TASK_TEST_SELECTION_RECORDED' && event.actor === 'task-selection-command');
    const failedAt = cycle.indexOf(failed);
    if (previous?.event_type === 'FULL_SUITE_VALIDATION_FAILED' && isPlainRecord(previous.details)
        && previous.details.command === command && selectedWithin(failedAt, cycle.indexOf(previous))) return 'failed again';
    return selectedWithin(0, failedAt) ? 'confirmed' : null;
}

export function readTaskTestFailureRepair(
    context: NextStepResolutionContext,
    inputs: TaskTestFailureInputs
): TaskTestFailureRepair {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix, taskMode, preflight, preflightSha256 } = context;
    const { readiness, selection } = inputs;
    const artifact = context.readinessArtifacts.fullSuiteValidation;
    const artifactPath = context.readinessArtifacts.paths.fullSuiteValidationPath;
    const repairTaskCommand =
        `${cliPrefix} gate materialize-full-suite-repair-task --task-id "${taskId}" --preflight-path "${context.preflightCommandPath}" --full-suite-artifact-path "${toRepoDisplayPath(repoRoot, artifactPath)}" --repo-root "."`;
    const restoredRepair = !!artifact && readiness.artifactMatchesCycleAndConfig
        && isRestoredFullSuiteRepairParent({ repoRoot, reviewsRoot, eventsRoot, taskId, fullSuiteArtifactPath: artifactPath, artifact });
    const recordedFailures = inputs.ownSelectionCurrent ? readRecordedOutOfScopeFailures(repoRoot, taskId) : [];
    // Run a corrected test path first: its result shows whether the recorded failure needs a follow-up at all.
    const correctedTestRunPending = recordedFailureAwaitsCorrectedRun(repoRoot, taskId, recordedFailures);
    const pendingFollowUp = recordedFailures.length > 0 && !selection.routeOptions.testSelectionViolations.length
        && !correctedTestRunPending && recordedOutOfScopeFollowUpViolations(repoRoot, taskId).length > 0;
    // A failed project command (including old evidence without attribution) can be replaced by
    // a task selection. Once narrowed, a failure of the selected task tests needs normal repair.
    // A selected target takes priority even when a wider command also failed elsewhere.
    const executedFailure = artifact?.status === 'FAILED' && readiness.artifactMatchesCycleAndConfig
        && !inputs.timeoutRepairTaskMaterialized && !inputs.refusedExecution;
    const fixSelectedTest = executedFailure && artifact.in_scope_failure_detected === true
        && !artifact.timed_out && !restoredRepair;
    const scopeRepairHint = fixSelectedTest && taskMode && !inputs.reviewGatePassed
        && !findUnapprovedActiveImplementationOwners(repoRoot, taskId, inputs.taskEntries).length
        ? buildTaskRepairScopeHint(repoRoot, cliPrefix, taskId, taskMode, String(preflight?.detection_source), preflightSha256,
            artifact) : '';
    const broadFailure = executedFailure && !fixSelectedTest
        && (artifact.command === selection.configuredCommand
            || (!recordedFailures.length && (isBlockingOutOfScopeFullSuiteFailure(artifact)
                || artifact.out_of_scope_failure_detected === true)));
    const repeatedSelection = broadFailure && !pendingFollowUp && !restoredRepair && !artifact.timed_out
        ? readRepeatedSelection(context, artifact.command, readiness.artifactSha256) : null;
    return {
        environmentFailure: readiness.currentRunFailed && artifact?.status === 'FAILED' && !fixSelectedTest
            && isValidationEnvironmentFailure(artifact.timed_out, [
                ...(Array.isArray(artifact.failure_chunks) ? artifact.failure_chunks.flat(1) : []),
                ...(Array.isArray(artifact.violations) ? artifact.violations : [])
            ]),
        repairTaskCommand,
        taskRepairCommand: fixSelectedTest ? undefined : repairTaskCommand,
        reselectCommand: fixSelectedTest ? undefined : selection.routeOptions.testSelectionCommand,
        scopeRepairHint,
        outOfScopeFailure: !fixSelectedTest && repeatedSelection !== 'failed again' && (pendingFollowUp || broadFailure)
            ? {
                ...buildOutOfScopeFailure(context, inputs, { repairTaskCommand, restoredRepair, narrowSelection: broadFailure && !pendingFollowUp }),
                ...(repeatedSelection ? { confirmedSelectionCommand: inputs.validationCommand } : {})
            }
            : null,
        failuresRecorded: recordedFailures.length > 0,
        correctedTestRunPending
    };
}

/** The ways on for a failure outside this task: a narrower selection, a follow-up, a repair child or a wider scope. */
function buildOutOfScopeFailure(
    context: NextStepResolutionContext,
    inputs: TaskTestFailureInputs,
    repair: { repairTaskCommand: string; restoredRepair: boolean; narrowSelection: boolean }
): OutOfScopeFailure {
    const artifact = context.readinessArtifacts.fullSuiteValidation;
    const { configuredCommand, narrowFrom } = inputs.selection;
    const failedCommand = typeof artifact?.command === 'string' ? artifact.command : undefined;
    const narrowed = repair.narrowSelection ? narrowFrom(failedCommand ?? configuredCommand) : null;
    return {
        refs: Array.isArray(artifact?.out_of_scope_failure_refs)
            ? artifact.out_of_scope_failure_refs.map(String)
            : [],
        repairCommand: repair.repairTaskCommand,
        ...(narrowed ? { narrowCommand: narrowed.command, narrowDeclaration: narrowed.declaration,
            narrowMappingRequired: narrowed.mappingRequired, narrowPlanTargets: narrowed.planTargets } : {}),
        followUpCommand: buildFollowUpMaterializationCommand('Materialize recorded failure follow-up', context.cliPrefix, {
            task_id: context.taskId, review_type: 'recorded-out-of-scope', review_types: [], disposition_artifact_path: null,
            receipt_path: null, artifact_path: null, reviews_root: null
        }),
        referenceCommand: configuredCommand,
        failedCommand,
        ...(repair.restoredRepair ? { restoredRepairValidationCommand: inputs.validationCommand } : {}),
        widenScopeCommand: buildWidenScopeCommand(context, inputs)
    };
}

function buildWidenScopeCommand(context: NextStepResolutionContext, inputs: TaskTestFailureInputs): string {
    const { repoRoot, taskId, taskMode, preflight, preflightCommandPath, taskModePath } = context;
    const changedFiles = getPreflightRefreshCommandChangedFiles({
        repoRoot, preflight, taskMode, workspaceSnapshotRequest: inputs.workspaceSnapshotRequest,
        fallbackChangedFiles: inputs.changedFiles
    });
    // The restart admits every replayed changed file outside the entry plan as an added file and requires the approval
    // to name each one, so the printed command lists them next to the repair placeholder.
    const enteredPlan = new Set(changedFiles?.length ? getTaskModePlannedChangedFiles(taskMode) : []);
    return buildCoherentCycleRestartCommand(repoRoot, taskId, preflightCommandPath, taskModePath, null, null, {
        plannedScopeExpansion: [...(changedFiles ?? []).filter(file => !enteredPlan.has(file)),
            '<operator-approved repair source path>'],
        operatorStatedTaskIntentChange: true,
        requiresOperatorConfirmation: taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true,
        changedFiles,
        requiresReviewRestartApproval: inputs.reviewRestartApprovalRequired
    });
}
