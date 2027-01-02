import type { TaskModeEvidenceResult } from '../task-mode/task-mode-contracts';
import { getCurrentNoOpEventSha256, getNoOpEvidence } from '../task-mode/no-op';
import { readFreshEntryPlanScopeFiles } from '../task-mode/task-mode-plan-protection';
import { getWorkflowConfigChangedFiles } from '../workflow-config/workflow-config-work';
import {
    canOperatorApproveSharedWork,
    findCurrentFileConflicts,
    findFilesOfOtherTasks,
    findOtherActiveImplementationOwners,
    findRequestedFileConflicts,
    resolveFileOrder,
    findUnapprovedActiveImplementationOwners,
    readImplementationTaskMode
} from '../workspace/active-implementation-ownership';
import { listDeclaredPaths, readTaskFileClaims } from '../workspace/task-file-claims';
import { describeFileOrder } from '../workspace/task-file-wait';
import { ownerAwaitingScope, waitForScopeMessage, type UnfinishedTaskConflict } from '../workspace/unfinished-task-files';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand, quoteCommandValue } from './next-step-command-formatters';
import { readCurrentWorkspaceChangedFiles } from './next-step-command-workspace-files';
import type { NavigatedTask } from './next-step-navigated-task';
import { plannedFilesNeedOrchestratorWork } from './next-step-protected-entry-hint';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { resolveAuthenticatedGroupedReviewFollowUpScope } from './next-step-review-artifact-readers';
import type { NextStepStartupRoute } from './next-step-startup-routing';
import type { EntryBesideTasks, SeparateFilesEntry } from './next-step-task-mode-entry-commands';

/** What the other unfinished tasks of the worktree mean for this one; null when it may simply go on. */
export interface UnfinishedTasksDecision {
    owners: string[];
    awaitingScope?: string;
    /** The entry that declares this task's files; its list is empty while the files are unknown. */
    entry: SeparateFilesEntry;
    conflicts: UnfinishedTaskConflict[];
    /** What an entry declares that shares the files in conflict: all of this task's files and those. */
    sharedEntryFiles: string[];
    /** The entered task stays out of the conflict when it enters again with the files it planned. */
    canKeepPlannedFiles: boolean;
    /** The entered task does protected work, so every entry of it needs the operator whatever the other tasks do. */
    protectedWork: boolean;
}

function readFreshEntryFiles(repoRoot: string, { taskEntry }: Pick<NavigatedTask, 'taskEntry'>, taskId: string): string[] {
    const followUp = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, taskEntry);
    const files = followUp.status === 'valid' ? followUp.files : [];
    const configFiles = new Set(getWorkflowConfigChangedFiles(files));
    return [...new Set([...readFreshEntryPlanScopeFiles(repoRoot, taskId), ...files.filter(file => !configFiles.has(file))])];
}

/** The files an entered task declared and the ones it changed since; the changes of the other tasks are left out. */
function readEnteredTaskFiles(repoRoot: string, taskId: string, mode: TaskModeEvidenceResult): { planned: string[]; changed: string[] } {
    const planned = mode.planned_changed_files.length > 0 ? mode.planned_changed_files : listDeclaredPaths([], mode.plan?.scope_files);
    const before = new Set(mode.dirty_workspace_baseline?.changed_files ?? []);
    const added = readCurrentWorkspaceChangedFiles(repoRoot).changedFiles.filter(file => !before.has(file) && !planned.includes(file));
    const foreign = new Set(findFilesOfOtherTasks(repoRoot, taskId, added));
    return { planned, changed: added.filter(file => !foreign.has(file)) };
}

function joinFiles(files: readonly string[], conflicts: readonly UnfinishedTaskConflict[]): string[] {
    return [...new Set([...files, ...conflicts.flatMap(conflict => conflict.files)])];
}

export function readUnfinishedTasksDecision(
    { repoRoot, taskId, taskMode }: NextStepResolutionContext,
    task: Pick<NavigatedTask, 'taskEntries' | 'taskEntry'>,
    /** Files an interrupted first entry had named; they stand for the ones of a plan. */
    requestedFiles: readonly string[] = []
): UnfinishedTasksDecision | null {
    const { taskEntries } = task;
    const owners = findUnapprovedActiveImplementationOwners(repoRoot, taskId, taskEntries);
    if (owners.length === 0) return null;
    if (!taskMode) {
        const files = requestedFiles.length > 0 ? [...requestedFiles] : readFreshEntryFiles(repoRoot, task, taskId);
        const conflicts = findRequestedFileConflicts(repoRoot, taskId, files, taskEntries);
        const awaitingScope = conflicts.length ? undefined : ownerAwaitingScope(repoRoot, owners.map(id => readTaskFileClaims(repoRoot, id)));
        return { owners, awaitingScope, entry: { files, completeScope: false }, conflicts, sharedEntryFiles: joinFiles(files, conflicts),
            canKeepPlannedFiles: false, protectedWork: false };
    }
    const mode = readImplementationTaskMode(repoRoot, taskId);
    // A damaged entry has its own recovery, which no other task changes.
    if (mode.evidence_status !== 'PASS') return null;
    const protectedWork = mode.orchestrator_work === true || mode.workflow_config_work === true;
    const { planned, changed } = readEnteredTaskFiles(repoRoot, taskId, mode);
    const current = findCurrentFileConflicts(repoRoot, taskId, taskEntries);
    if (current.length > 0) {
        const files = mode.planned_changed_files;
        const foreign = current.flatMap(conflict => conflict.files);
        return { owners, entry: { files, completeScope: false }, conflicts: current, protectedWork,
            sharedEntryFiles: joinFiles([...planned, ...changed], current),
            // Only a file that this task then really leaves out does not come back with its next classification.
            canKeepPlannedFiles: files.length > 0
                && findRequestedFileConflicts(repoRoot, taskId, files, taskEntries).length === 0
                && findFilesOfOtherTasks(repoRoot, taskId, foreign).length === foreign.length };
    }
    // Protected files need the operator's own approval, so a changed one never enters the scope through this route.
    const ordinary = mode.orchestrator_work === true ? changed
        : changed.filter(file => !plannedFilesNeedOrchestratorWork(repoRoot, [file]));
    const files = [...planned, ...ordinary];
    const conflicts = findRequestedFileConflicts(repoRoot, taskId, files, taskEntries);
    return { owners, entry: { files, completeScope: ordinary.length === changed.length }, conflicts, protectedWork,
        sharedEntryFiles: joinFiles([...planned, ...changed], conflicts), canKeepPlannedFiles: false };
}

/** The planned files a repeated entry has to name again; null when no other task is unfinished. */
export function readPlannedFilesBesideTasks(
    { repoRoot, taskId, taskMode }: NextStepResolutionContext, { taskEntries }: Pick<NavigatedTask, 'taskEntries'>
): string[] | null {
    if (findOtherActiveImplementationOwners(repoRoot, taskId, taskEntries).length === 0) return null;
    return Array.isArray(taskMode?.planned_changed_files) ? taskMode.planned_changed_files.map(String) : [];
}

/** What a first or repeated entry beside unfinished tasks tells the agent. */
export function describeSeparateEntry({ owners, entry }: UnfinishedTasksDecision, protectedWork: boolean): string {
    const starts = protectedWork
        ? 'so the unfinished tasks need no confirmation; the protected work of this task still does. '
        : 'so Garda starts it without a question and records that. ';
    return `Unfinished tasks in this worktree: ${owners.join(', ')}. `
        + (entry.files.length > 0 ? `The files of this task are separate, ${starts}`
            : 'Replace <task-owned-file> with a file this task will change and repeat --planned-changed-file for every other one. '
                + `The files have to be separate from those of the unfinished tasks, ${starts}`)
        + 'Leave the changes of the unfinished tasks as they are.';
}

/** Routes an entered task that has to declare its files, or any task whose files another one holds; null for a plain first entry. */
export function resolveUnfinishedTasksRoute(
    { repoRoot, taskId, taskMode, cliPrefix, eventsRoot, preflightPath }: NextStepResolutionContext,
    decision: UnfinishedTasksDecision,
    taskEntries: NavigatedTask['taskEntries'],
    buildEntryCommand: (beside: EntryBesideTasks, files?: readonly string[]) => string
): NextStepStartupRoute | null {
    const { owners, entry, conflicts, sharedEntryFiles, protectedWork, canKeepPlannedFiles } = decision;
    if (decision.awaitingScope) {
        const first = decision.awaitingScope;
        return {
            status: 'BLOCKED', nextGate: 'enter-task-mode', title: `Wait for ${first} to identify its files.`,
            reason: waitForScopeMessage(first),
            commands: [buildCommand(`Check ${first}`, `${cliPrefix} next-step ${quoteCommandValue(first)} --repo-root "."`)]
        };
    }
    const boundary = protectedWork ? 'operator' : 'agent';
    if (taskMode && entry.completeScope && !entry.files.length && !conflicts.length && !protectedWork
        && getCurrentNoOpEventSha256(repoRoot, taskId, getNoOpEvidence(repoRoot, taskId, '', preflightPath), eventsRoot)) {
        const first = owners[0];
        return {
            status: 'BLOCKED', nextGate: 'enter-task-mode',
            title: `Wait for ${owners.join(', ')}. Keep the recorded audit.`,
            reason: `Pause ${taskId} until ${owners.join(', ')} finish. READY refers to the other task. Then run next-step for ${taskId}. Do not add files, reset or re-enter the audit.`,
            commands: [buildCommand(`Continue with ${first}`, `${cliPrefix} next-step ${quoteCommandValue(first)} --repo-root "."`)]
        };
    }
    if (conflicts.length === 0) {
        return taskMode ? {
            status: 'BLOCKED',
            nextGate: 'enter-task-mode',
            title: protectedWork ? 'Enter task mode again with the files of this protected task after operator confirmation.'
                : 'Enter task mode again with the files of this task.',
            reason: describeSeparateEntry(decision, protectedWork),
            commands: [attachNextStepCommandExecution(buildCommand('Enter task mode again', buildEntryCommand(entry)), boundary)]
        } : null;
    }
    const order = resolveFileOrder(repoRoot, taskId, conflicts, taskEntries);
    const { first } = order;
    const cycle = order.cycle.length > 0;
    const mayShare = canOperatorApproveSharedWork(repoRoot, owners, sharedEntryFiles);
    const held = conflicts.map(conflict => `${conflict.taskId}: ${conflict.files.join(', ')}`).join('; ');
    return {
        status: 'BLOCKED',
        nextGate: 'enter-task-mode',
        title: cycle ? `Coordinate the file handoff for ${first} first.` : `Continue with ${first} first: both tasks need the same files.`,
        reason: `${taskId} needs files that an unfinished task planned, classified or may have changed since it entered: ${held}. `
            + (cycle ? describeFileOrder(order)
                : `Continue with ${first} until it is finished, then rerun the navigator for ${taskId}. No question is needed for that. `)
            + (canKeepPlannedFiles ? `If ${taskId} does not need these files, enter it again with only the files it planned. ` : '')
            + (mayShare ? 'Work on the same files at the same time is possible only after the operator confirms it.'
                : 'A file that another unfinished task planned is never shared, not even with a confirmation: leave it out of the plan '
                    + 'of one task to work on both now.'),
        commands: [
            ...(!cycle ? [buildCommand(`Continue with ${first}`, `${cliPrefix} next-step ${quoteCommandValue(first)} --repo-root "."`)] : []),
            ...(canKeepPlannedFiles ? [attachNextStepCommandExecution(
                buildCommand('Enter task mode again with only the planned files', buildEntryCommand(entry)), boundary)] : []),
            ...(mayShare ? [attachNextStepCommandExecution(buildCommand('Work on the same files after operator confirmation',
                buildEntryCommand(owners, sharedEntryFiles)), 'operator')] : [])
        ]
    };
}
