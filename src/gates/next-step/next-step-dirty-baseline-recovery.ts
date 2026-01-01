import type { TaskQueueEntry } from '../../core/task-queue-read';
import type { FailedClassification, FailedGateRecovery } from './next-step-failed-classification';
import {
    formatPathList,
    normalizeEventPathList
} from './next-step-failed-preflight-scope';
import {
    buildClassifyChangeInvocation,
    getTaskModePlannedChangedFiles,
    readCurrentStagedChangedFiles,
    resolveAuthenticatedSplitCheckpointCommandScope
} from './next-step-lifecycle-command-builders';
import { describeOwnFilesInput, readOwnClassificationScope } from './next-step-own-classification-scope';

type ClassifyChangeParams = Parameters<typeof buildClassifyChangeInvocation>[0];

/** What a recovery classification of this task keeps; each recovery adds its own scope. */
export interface RecoveryClassification extends Pick<ClassifyChangeParams,
    'repoRoot' | 'taskId' | 'cliPrefix' | 'taskModePath' | 'preflightCommandPath' | 'rulePackCommandPath'> {
    taskMode: Record<string, unknown>;
}

/** Repeats the refused classification with an explicit scope: split checkpoint, own, staged or planned files, or the ones the agent names. */
export function buildDirtyBaselineRecovery(
    classification: RecoveryClassification,
    { event, errorText }: FailedClassification,
    taskEntry: TaskQueueEntry | null
): FailedGateRecovery {
    const splitCheckpointRecovery = resolveSplitCheckpointRecovery(classification, event);
    if (splitCheckpointRecovery) {
        return splitCheckpointRecovery;
    }

    const own = readOwnClassificationScope(classification.repoRoot, classification.taskId, classification.taskMode, taskEntry);
    if (own) {
        return buildOwnFilesRecovery(classification, event, own.files, own.instruction);
    }

    const stagedFiles = readCurrentStagedChangedFiles(classification.repoRoot);
    if (stagedFiles.length > 0) {
        return {
            nextGate: 'classify-change',
            title: 'Recover failed classify-change with staged scope.',
            reason:
                `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports dirty pre-task files, ` +
                `and the current staged scope is available ${formatPathList(stagedFiles)}. ` +
                'Rerun classify-change with --use-staged so the recovery scope is explicit instead of repeating the failed unscoped command.',
            label: 'Classify staged scope',
            ...buildClassifyRecoveryCommand(classification, [])
        };
    }

    const plannedChangedFiles = getTaskModePlannedChangedFiles(classification.taskMode);
    if (plannedChangedFiles.length > 0) {
        return {
            nextGate: 'classify-change',
            title: 'Recover failed classify-change with explicit task scope.',
            reason:
                `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports dirty pre-task files. ` +
                `Task-mode planned scope is available ${formatPathList(plannedChangedFiles)}, so recovery can use explicit ` +
                '--changed-file arguments instead of repeating the failed unscoped command.',
            label: 'Classify explicit task scope',
            ...buildClassifyRecoveryCommand(classification, plannedChangedFiles)
        };
    }

    const preTaskModifiedFiles = normalizeEventPathList(event.details?.pre_task_modified_files);
    // Never reconstruct paths from a comma-separated diagnostic. Git paths can contain commas.
    const candidateFiles = preTaskModifiedFiles.length ? preTaskModifiedFiles
        : normalizeEventPathList(event.details?.current_workspace_changed_files);
    const legacyList = /before task-mode entry: (.+?)\. This run is invalid/u.exec(errorText)?.[1];
    const count = candidateFiles.length || legacyList?.split(', ').length || 0;
    return buildOwnFilesRecovery(classification, event, [], describeOwnFilesInput(classification.taskId, count));
}

/** The refused classification with the files of this task; an instruction says what the agent still has to name. */
function buildOwnFilesRecovery(
    classification: RecoveryClassification,
    event: FailedClassification['event'],
    files: string[],
    instruction: string | null
): FailedGateRecovery {
    return {
        nextGate: 'classify-change',
        title: instruction ? 'Name the files of this task.' : 'Repeat the classification with the files of this task.',
        reason: `The last classification (PREFLIGHT_FAILED, seq ${event.sequence}) named no files, although other files were already changed at the start. `
            + (instruction ?? `Files that ${classification.taskId} changed since then: ${formatPathList(files)}. The other changed files stay outside the task.`),
        label: 'Classify the files of this task',
        ...buildClassifyRecoveryCommand(classification, files, undefined, Boolean(instruction))
    };
}

function resolveSplitCheckpointRecovery(
    classification: RecoveryClassification,
    event: FailedClassification['event']
): FailedGateRecovery | null {
    const splitCheckpointScope = resolveAuthenticatedSplitCheckpointCommandScope(classification.repoRoot, classification.taskId);
    if (splitCheckpointScope?.violation) {
        const candidateFiles = [
            ...normalizeEventPathList(event.details?.pre_task_modified_files),
            ...normalizeEventPathList(event.details?.current_workspace_changed_files)
        ];
        return {
            nextGate: 'manual-scope-selection',
            title: 'Choose explicit preflight scope after split-checkpoint authentication failed.',
            reason:
                `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports dirty pre-task files, ` +
                `but the split-checkpoint task scope is not authenticated: ${splitCheckpointScope.violation} ` +
                'Do not recover with an inferred dirty workspace scope. Restart task mode with a corrected task checkpoint, ' +
                'or choose an explicit bounded operator scope after inspecting ownership. ' +
                `Candidate dirty paths needing operator/user scope selection: ${formatPathList([...new Set(candidateFiles)].sort())}.`
        };
    }
    if (!splitCheckpointScope) {
        return null;
    }
    return {
        nextGate: 'classify-change',
        title: 'Recover failed classify-change with authenticated split-checkpoint scope.',
        reason:
            `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports dirty pre-task files. ` +
            `The task has an authenticated split-checkpoint scope ${formatPathList(splitCheckpointScope.changedFiles)}, ` +
            'so recovery can use the checkpoint detection source and exact --changed-file arguments instead of repeating the failed unscoped command.',
        label: 'Classify authenticated split-checkpoint scope',
        ...buildClassifyRecoveryCommand(classification, splitCheckpointScope.changedFiles, splitCheckpointScope.detectionSource)
    };
}

/** The recovery classification with the typed arguments a composite runner needs. */
function buildClassifyRecoveryCommand(
    classification: RecoveryClassification,
    changedFiles: ClassifyChangeParams['changedFiles'],
    detectionSource?: ClassifyChangeParams['detectionSource'],
    agentNamesFiles = false
): Pick<FailedGateRecovery, 'command' | 'classifyArguments'> {
    const invocation = buildClassifyChangeInvocation({ ...classification, includePlannedScope: false, changedFiles, detectionSource,
        agentNamesFiles });
    return { command: invocation.command, classifyArguments: invocation.arguments };
}
