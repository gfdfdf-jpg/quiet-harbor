import { buildForeignFilesChangedAgainNote, buildTakeFilesInNote } from '../../../../core/onboarding-contract';
import { resolveGardaCliPrefix } from '../../../../core/garda-cli-prefix';
import { toRepoDisplayPath } from '../../../../gates/next-step/next-step-command-formatters';
import { buildClassifyChangeInvocation, getTaskModePlannedChangedFiles } from '../../../../gates/next-step/next-step-lifecycle-command-builders';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { readCurrentTaskSummary } from './compile-flow-shared-evidence';

interface ClassifiedTask {
    repoRoot: string;
    taskId: string;
    taskModeEvidence: ReturnType<typeof getTaskModeEvidence>;
    preflightPath: string | null;
    /** Empty for the default place of the rule pack. */
    rulePackPath: string;
    detectionSource: string;
    /** The files the classification names. */
    authorizedFiles: readonly string[];
}

/** What classification and compile say about files outside the task that changed again: to the user, and to an agent that changed one itself. */
export function formatNewForeignChanges(task: ClassifiedTask, files: readonly string[]): string[] {
    if (files.length === 0) return [];
    const note = buildForeignFilesChangedAgainNote(files);
    // Staged files and the commits of a split part are chosen in Git, not by naming files.
    if (!task.preflightPath || task.detectionSource !== 'explicit_changed_files') return [note];
    const { repoRoot, taskId, taskModeEvidence } = task;
    const taskMode = taskModeEvidence as unknown as Record<string, unknown>;
    const { command } = buildClassifyChangeInvocation({
        repoRoot, cliPrefix: resolveGardaCliPrefix(repoRoot), taskId, taskMode,
        taskModePath: taskModeEvidence.evidence_path,
        preflightCommandPath: toRepoDisplayPath(repoRoot, task.preflightPath),
        rulePackCommandPath: task.rulePackPath ? toRepoDisplayPath(repoRoot, task.rulePackPath) : null,
        includePlannedScope: false,
        changedFiles: [...new Set([...getTaskModePlannedChangedFiles(taskMode), ...task.authorizedFiles, ...files])].sort(),
        taskIntent: readCurrentTaskSummary(repoRoot, taskId, taskModeEvidence.task_summary)
    });
    return [note, buildTakeFilesInNote(files, command)];
}
