import type { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { buildNextStepRecoveryCommand } from '../compile/compile-flow-shared-evidence';
import { buildCoherentCycleRestartedOutput } from './recovery-flow-rendering';
import {
    appendRestartCompletedEvidence,
    collectRequiredRestartReviewTypes,
    toNonNegativeRestartCount
} from './recovery-flow-restart-evidence';

type RestartEvidenceInput = Parameters<typeof appendRestartCompletedEvidence>[0];

export interface CoherentRestartResult {
    outputLines: string[];
    exitCode: number;
}

export interface CoherentRestartSubject {
    repoRoot: string;
    taskId: string;
    taskModePath: string;
    preflightPath: string;
    preflight: ReturnType<typeof getPreflightContext>;
    detectionSource: string;
    plannedChangedFilesCount: number;
}

export function buildCoherentRestartResult(
    subject: CoherentRestartSubject,
    restartArtifactPath: string,
    awaitedFiles: readonly string[] = []
): CoherentRestartResult {
    const { repoRoot, taskId, preflight } = subject;
    return {
        outputLines: buildCoherentCycleRestartedOutput({
            taskId,
            navigatorCommand: buildNextStepRecoveryCommand(repoRoot, taskId),
            taskModePath: subject.taskModePath,
            preflightPath: subject.preflightPath,
            restartArtifactPath,
            awaitedFiles,
            detectionSource: subject.detectionSource,
            plannedChangedFilesCount: subject.plannedChangedFilesCount,
            changedFilesCount: preflight.changed_files_count,
            preflightMode: preflight.preflight.mode,
            preflightScopeCategory: preflight.preflight.scope_category,
            preflightChangedFilesCount: preflight.changed_files_count,
            preflightRequiredReviewTypes: collectRequiredRestartReviewTypes(
                preflight.preflight.required_reviews as Record<string, boolean>
            )
        }),
        exitCode: 0
    };
}

export function publishCoherentRestart(
    subject: CoherentRestartSubject,
    completion: Pick<RestartEvidenceInput, 'message' | 'restartReason' | 'nextStepSummary' | 'extraDetails'
        | 'recoveredCompile' | 'scopePublication'> & {
            startedAt: number;
            /** Files added before they exist: the restart ran no compile. */
            awaitedFiles?: readonly string[];
        }
): CoherentRestartResult {
    const { startedAt, awaitedFiles = [], ...evidence } = completion;
    const { preflight, ...binding } = subject;
    return buildCoherentRestartResult(subject, appendRestartCompletedEvidence({
        ...binding,
        ...evidence,
        eventType: 'COHERENT_CYCLE_RESTARTED',
        artifactSuffix: '-coherent-cycle-restart.json',
        compile: awaitedFiles.length ? { deferredForFiles: awaitedFiles }
            : { evidencePath: resolveDefaultReviewsPath(subject.repoRoot, `${subject.taskId}-compile-gate.json`) },
        detectedChangedFilesCount: toNonNegativeRestartCount(preflight.changed_files_count, preflight.changed_files.length),
        elapsedMs: Date.now() - startedAt
    }), awaitedFiles);
}
