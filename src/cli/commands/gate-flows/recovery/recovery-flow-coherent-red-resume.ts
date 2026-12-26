import { readTaskEventAppendState } from '../../../../gate-runtime/task-events';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import {
    buildCoherentRestartResult,
    publishCoherentRestart,
    type CoherentRestartResult
} from './recovery-flow-coherent-cycle-publication';
import type { readPendingCoherentScope } from './recovery-flow-pending-coherent-scope';
import type { RestartCoherentCycleCommandOptions } from './recovery-flow-types';
import { assertCoherentRecoveryRequest, readCoherentRedCheckpoint, readCoherentRedCompletionReadiness,
    type CoherentRedCheckpoint } from './recovery-flow-validation-checkpoint';

export function pendingCoherentRed(taskId: string, checkpoint: CoherentRedCheckpoint): CoherentRestartResult {
    return { exitCode: EXIT_GATE_FAILURE, outputLines: [
        'COHERENT_CYCLE_RECOVERY_PENDING', `TaskId: ${taskId}`, 'PendingPhase: expected-red',
        'RestartCompleted: false', `CheckpointPath: ${checkpoint.artifactPath}`,
        'Record RED before compile: run the task test command with --expect-failure while its test fails (set the fix aside '
            + 'for that run); a build failure is not a RED. Source is never rewound automatically.'
    ] };
}

function finalizeCoherentRed(repoRoot: string, taskId: string, checkpoint: CoherentRedCheckpoint, startedAt: number,
    scopePublication?: Parameters<typeof publishCoherentRestart>[1]['scopePublication']): CoherentRestartResult {
    const { record } = checkpoint;
    const preflight = getPreflightContext(record.original_preflight_path, taskId);
    const subject = {
        repoRoot, taskId, taskModePath: record.task_mode_path, preflightPath: record.original_preflight_path, preflight,
        detectionSource: preflight.detection_source, plannedChangedFilesCount: record.planned_changed_files.length
    };
    if (checkpoint.completedArtifactPath) return buildCoherentRestartResult(subject, checkpoint.completedArtifactPath);
    const readiness = readCoherentRedCompletionReadiness(repoRoot, taskId, checkpoint);
    if (!readiness.ready) {
        const pending = pendingCoherentRed(taskId, checkpoint);
        pending.outputLines.push(`Reason: ${readiness.reason}`);
        return pending;
    }
    return publishCoherentRestart(subject, {
        startedAt,
        message: 'Prepared coherent cycle finalized after genuine current RED, implementation and GREEN.',
        restartReason: 'coherent_red_recovery_resumed',
        nextStepSummary: 'Continue normal task-test validation and required independent review gates; preparation grants no review acceptance.',
        scopePublication,
        extraDetails: { ...record.optional_skill_rebind_details,
            coherent_red_checkpoint_sha256: checkpoint.artifactSha256 }
    });
}

/**
 * A prepared coherent RED recovery only finalizes its own authenticated checkpoint; it never rolls the
 * task back again, so it resumes before the refusals that protect a fresh restart. Returns null without one.
 */
export function resumePendingCoherentRed(input: {
    repoRoot: string;
    taskId: string;
    timelinePath: string;
    startedAt: number;
    options: RestartCoherentCycleCommandOptions;
    pendingScope: ReturnType<typeof readPendingCoherentScope>;
    readPendingScope: () => ReturnType<typeof readPendingCoherentScope>;
}): CoherentRestartResult | null {
    const { repoRoot, taskId, pendingScope } = input;
    const pendingRed = readCoherentRedCheckpoint(repoRoot, taskId);
    if (!pendingRed) {
        if (pendingScope?.authority.red) throw new Error('Protected pending scope RED checkpoint is missing.');
        return null;
    }
    assertCoherentRecoveryRequest(repoRoot, input.options, pendingRed);
    const validate = () => {
        const current = input.readPendingScope();
        if (current?.authority.red?.artifact_sha256 !== pendingRed.artifactSha256
            || current.authority.red.artifact_path !== pendingRed.artifactPath)
            throw new Error('Coherent RED does not match the protected pending scope checkpoint.');
    };
    if (pendingScope) validate();
    return finalizeCoherentRed(repoRoot, taskId, pendingRed, input.startedAt, pendingScope ? {
        expectedPreviousState: readTaskEventAppendState(input.timelinePath, taskId), validateBeforeCanonicalAppend: validate
    } : undefined);
}
