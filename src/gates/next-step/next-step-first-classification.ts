import type { TaskQueueEntry } from '../../core/task-queue-read';
import type { readLostPreflightSnapshot } from '../preflight/preflight-restoration';
import { resolveClassifyDecisionRoute, type NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { readFailedGateRecovery } from './next-step-preflight-recovery';
import { readOwnClassificationScope } from './next-step-own-classification-scope';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    buildAuthenticatedScopeClassifyChangeInvocation,
    getFilteredNoPreflightClassifyChangedFiles,
    type CurrentGitWorkspaceSnapshot
} from './next-step-workspace-scope';

type LostPreflight = ReturnType<typeof readLostPreflightSnapshot>;

interface FirstClassificationInputs {
    /** The authenticated bytes of a classified preflight that is no longer the current one. */
    lostPreflight: LostPreflight;
    classifyChangePassed: boolean;
    taskEntry: TaskQueueEntry | null;
    taskEntries: ReadonlyMap<string, TaskQueueEntry>;
    taskIntent: string;
    executionProvider: string | null;
    readWorkspaceSnapshot: () => CurrentGitWorkspaceSnapshot | null;
    resolveStrictDecompositionRoute: () => NextStepDecisionRoutePayload | null;
    resolveProtectedScopeRoute: () => NextStepDecisionRoutePayload | null;
}

/** Classifies a task without a current preflight, after everything that must be decided before its scope is known. */
export function resolveFirstClassificationRoute(
    context: NextStepResolutionContext,
    inputs: FirstClassificationInputs
): NextStepDecisionRoutePayload | null {
    const { repoRoot, eventsRoot, taskId, cliPrefix, taskMode, taskModePath, preflight, preflightCommandPath,
        rulePackCommandPath } = context;
    const { lostPreflight, taskEntry } = inputs;
    const buildClassifyInvocation = () => {
        const retained = readRetainedExplicitScope(lostPreflight);
        const own = retained ? null : readOwnClassificationScope(repoRoot, taskId, taskMode, taskEntry);
        const changedFiles = retained ?? own?.files
            ?? getFilteredNoPreflightClassifyChangedFiles(repoRoot, taskMode, inputs.readWorkspaceSnapshot());
        const invocation = buildAuthenticatedScopeClassifyChangeInvocation({
            rulePackCommandPath,
            repoRoot,
            cliPrefix,
            taskId,
            taskMode,
            taskModePath,
            preflightCommandPath,
            includePlannedScope: !changedFiles,
            changedFiles,
            agentNamesFiles: Boolean(own?.instruction),
            taskIntent: inputs.taskIntent,
            taskQueueEntries: inputs.taskEntries
        });
        return { ...invocation, instruction: own?.instruction ?? null };
    };
    return resolveClassifyDecisionRoute({
        preflightExists: Boolean(preflight) && !lostPreflight,
        classifyChangePassed: inputs.classifyChangePassed,
        readFailedGateRecovery: () => readFailedGateRecovery(
            repoRoot,
            eventsRoot,
            taskId,
            cliPrefix,
            taskMode,
            taskModePath,
            preflightCommandPath,
            taskEntry,
            rulePackCommandPath,
            inputs.executionProvider
        ),
        resolveStrictDecompositionRoute: inputs.resolveStrictDecompositionRoute,
        resolveProtectedScopeRoute: inputs.resolveProtectedScopeRoute,
        buildClassifyCommand: () => buildClassifyInvocation().command,
        buildClassifyInvocation
    });
}

/** The files the lost preflight was explicitly authorized for; undefined when it was not classified from explicit files. */
function readRetainedExplicitScope(lostPreflight: LostPreflight): string[] | undefined {
    if (lostPreflight?.payload.detection_source !== 'explicit_changed_files') {
        return undefined;
    }
    const { authorized_files: authorizedFiles, changed_files: changedFiles } = lostPreflight.payload;
    const retained = Array.isArray(authorizedFiles) ? authorizedFiles : Array.isArray(changedFiles) ? changedFiles : undefined;
    return retained?.filter((entry): entry is string => typeof entry === 'string');
}
