import * as path from 'node:path';
import { assertCanonicalTaskId } from '../../core/task-ids';
import { emitMandatoryCompletionGateEventAsync } from '../../gate-runtime/lifecycle-events';
import { appendTaskEventAsync } from '../../gate-runtime/task-events';
import { formatCompletionGateResult, runCompletionGate } from '../../gates/completion/completion';
import { isRetryableCompletionFinalizationError } from '../../gates/completion/completion-finalization-retry';
import { buildCloseoutRecoveryFinalizationVerifier, captureCloseoutRecoverySnapshot, getCloseoutLinkageRecoveryProof, readCloseoutLinkageRecovery } from '../../gates/completion/completion-linkage-recovery';
import {
    buildOutOfOrderCompletionRefusal,
    formatPrematureCompletionRefusal,
    readPrematureCompletionRefusal,
    type PrematureCompletionRefusal
} from '../../gates/completion/completion-premature-refusal';
import {
    captureGroupedCompletionEvidence, groupedCompletionPaths, readFreshGroupedCompletion, usesCanonicalGroupedCompletionEvidence
} from '../../gates/completion/grouped-completion-evidence';
import { withCompletionGateFinalizationLockAsync } from '../../gates/locks/finalization-lock';
import { resolveCurrentReviewFollowUpMaterializationBinding } from '../../gates/next-step/next-step-review-artifact-readers';
import { readGroupedCompletionForCloseout } from '../../gates/review/review-follow-up-lineage';
import * as gateHelpers from '../../gates/shared/helpers';
import { captureFinishedFileStates } from '../../gates/workspace/finished-task-files';
import { EXIT_GATE_FAILURE } from '../exit-codes';
import { ensureDirectoryExists, normalizePathValue, parseRequiredText } from './cli-helpers';
import { runGateCliHandler } from './gate-cli-handler';
import {
    authorizeGroupedFollowUpPublication, recordCompletionBeforeGroupedPublication, reconcileSuccessfulCompletionFinalizationAsync
} from './gate-flows/completion/completion-finalization';
import {
    formatOutOfOrderRefusal,
    INTACT_CYCLE_FORWARD_GATES,
    readNavigatorRoute,
    routesIntactCycleElsewhere
} from './gate-flows/support/out-of-order-gate-guard';
import type { ParsedOptionsRecord } from './shared-command-utils';

type CompletionGateResult = ReturnType<typeof runCompletionGate>;
type GroupedCompletionEvidence = ReturnType<typeof captureGroupedCompletionEvidence>;

/** Refuses premature completion before it can change the task timeline. */
function refusePrematureCompletion(repoRoot: string, taskId: string, timelinePath: unknown): PrematureCompletionRefusal | null {
    const premature = readPrematureCompletionRefusal(taskId,
        gateHelpers.resolvePathInsideRepo(String(timelinePath || ''), repoRoot, { allowMissing: true })
        || gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`)));
    if (premature) {
        return premature;
    }
    // A late edit can invalidate the rule binding even when the staged preflight still matches.
    const route = readNavigatorRoute(path.resolve(repoRoot), taskId);
    return routesIntactCycleElsewhere(route, 'completion-gate', [
        ...INTACT_CYCLE_FORWARD_GATES, 'restart-coherent-cycle', 'bind-rule-pack-to-preflight'
    ])
        ? buildOutOfOrderCompletionRefusal(taskId, formatOutOfOrderRefusal('completion-gate', taskId, route,
            'Completion needs that step first.'))
        : null;
}

/** A grouped completion already passed: only its follow-up publication is still pending. */
async function authorizePassedGroupedCompletion(repoRoot: string, taskId: string, canonical: boolean) {
    if (!canonical) return buildOutOfOrderCompletionRefusal(taskId, 'Grouped completion requires canonical task evidence paths.');
    const pending = readFreshGroupedCompletion(repoRoot, taskId, { allowPendingAuthorization: true });
    if (!pending || pending.authorized) return buildOutOfOrderCompletionRefusal(taskId,
        pending ? 'Completion already passed for this grouped review cycle. Run next-step to finish publication and final audit.'
            : 'Grouped completion evidence changed. Resolve the reported evidence before retrying the gate.');
    await authorizeGroupedFollowUpPublication(repoRoot, taskId);
    return { outcome: 'PASS', status: 'PASSED', task_id: taskId, repo_root: repoRoot, grouped_follow_up_required: true };
}

async function recordFailedCompletion(orchestratorRoot: string, taskId: string, completionResult: CompletionGateResult): Promise<void> {
    try {
        await emitMandatoryCompletionGateEventAsync(orchestratorRoot, taskId, false, {
            status: completionResult.status,
            outcome: completionResult.outcome,
            preflight_path: completionResult.preflight_path,
            timeline_path: completionResult.timeline_path,
            violations: completionResult.violations
        });
    } catch (error: unknown) {
        throw new Error(
            `completion-gate failed because mandatory lifecycle event 'COMPLETION_GATE_FAILED' could not be appended. ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

/** Records the failed finalization of a passed validation and returns the error to raise for it. */
async function recordFailedFinalization(
    repoRoot: string,
    orchestratorRoot: string,
    taskId: string,
    completionResult: CompletionGateResult,
    error: unknown,
    recoverySnapshot: ReturnType<typeof captureCloseoutRecoverySnapshot>
): Promise<Error> {
    try {
        await emitMandatoryCompletionGateEventAsync(orchestratorRoot, taskId, false, {
            status: completionResult.status,
            outcome: 'FINALIZATION_FAILED',
            preflight_path: completionResult.preflight_path,
            timeline_path: completionResult.timeline_path,
            violations: completionResult.violations,
            finalization_error: error instanceof Error ? error.message : String(error),
            finalization_retryable: isRetryableCompletionFinalizationError(error),
            closeout_linkage_recovery: getCloseoutLinkageRecoveryProof(error, recoverySnapshot, repoRoot)
        });
    } catch (eventError: unknown) {
        return new Error(
            `completion-gate finalization failed after validation PASS, and mandatory lifecycle event `
            + `'COMPLETION_GATE_FAILED' could not be appended. FinalizationError: `
            + `${error instanceof Error ? error.message : String(error)} EventError: `
            + `${eventError instanceof Error ? eventError.message : String(eventError)}`
        );
    }
    return new Error(
        `completion-gate finalization failed after validation PASS. ${error instanceof Error ? error.message : String(error)}`
    );
}

async function finalizePassedCompletion(
    repoRoot: string,
    taskId: string,
    completionResult: CompletionGateResult,
    groupedEvidence: GroupedCompletionEvidence | null
): Promise<void> {
    const orchestratorRoot = gateHelpers.joinOrchestratorPath(repoRoot, '');
    const recovery = readCloseoutLinkageRecovery(repoRoot, taskId,
        String(completionResult.preflight_path), String(completionResult.timeline_path));
    if (recovery) {
        await appendTaskEventAsync(orchestratorRoot, taskId, 'CLOSEOUT_METADATA_RETRY_STARTED',
            'INFO', 'Retrying unchanged validated scope after canonical follow-up linkage correction.', {
                preflight_path: recovery.preflight_path, state_sha256: recovery.state_sha256
            });
    }
    const recoverySnapshot = captureCloseoutRecoverySnapshot(repoRoot, taskId,
        String(completionResult.preflight_path), true);
    try {
        if (recovery && !readCloseoutLinkageRecovery(repoRoot, taskId,
            String(completionResult.preflight_path), String(completionResult.timeline_path))) {
            throw new Error('Closeout metadata recovery bindings changed before finalization; rerun next-step.');
        }
        const finalize = completionResult.grouped_follow_up_required
            ? recordCompletionBeforeGroupedPublication : reconcileSuccessfulCompletionFinalizationAsync;
        await finalize({
            repoRoot,
            assertRecoveryBindings: recovery ? buildCloseoutRecoveryFinalizationVerifier(repoRoot, recovery) : undefined,
            taskId,
            preflightPath: String(completionResult.preflight_path || ''),
            previousStatusHint: 'IN_REVIEW',
            completionEventDetails: {
                status: completionResult.status,
                outcome: completionResult.outcome,
                preflight_path: completionResult.preflight_path,
                timeline_path: completionResult.timeline_path,
                violations: completionResult.violations,
                finished_files: captureFinishedFileStates(repoRoot, taskId),
                ...(completionResult.grouped_follow_up_required && groupedEvidence
                    ? { grouped_completion_evidence: groupedEvidence } : {})
            }
        });
    } catch (error: unknown) {
        throw await recordFailedFinalization(repoRoot, orchestratorRoot, taskId, completionResult, error, recoverySnapshot);
    }
}

async function completeUnderFinalizationLock(repoRoot: string, taskId: string, preflightPath: string, options: ParsedOptionsRecord) {
    const completedGroup = readGroupedCompletionForCloseout(
        gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')), taskId);
    const canonical = usesCanonicalGroupedCompletionEvidence(repoRoot, taskId, options);
    if (completedGroup) return authorizePassedGroupedCompletion(repoRoot, taskId, canonical);
    const canonicalPaths = groupedCompletionPaths(repoRoot, taskId);
    const grouped = resolveCurrentReviewFollowUpMaterializationBinding(
        repoRoot, canonicalPaths.reviewsRoot, taskId)?.mode === 'grouped_by_parent';
    if (grouped && !canonical) return buildOutOfOrderCompletionRefusal(taskId,
        'Grouped completion requires canonical task evidence paths.');
    const groupedEvidence = grouped ? captureGroupedCompletionEvidence(repoRoot, taskId) : null;
    const completionResult = runCompletionGate({
        repoRoot,
        preflightPath,
        taskId,
        taskModePath: String(options.taskModePath || ''),
        rulePackPath: String(options.rulePackPath || ''),
        timelinePath: String(options.timelinePath || ''),
        reviewsRoot: String(options.reviewsRoot || ''),
        compileEvidencePath: String(options.compileEvidencePath || ''),
        reviewEvidencePath: String(options.reviewEvidencePath || ''),
        docImpactPath: String(options.docImpactPath || ''),
        noOpArtifactPath: String(options.noOpArtifactPath || ''),
        handshakePath: String(options.handshakePath || ''),
        shellSmokePath: String(options.shellSmokePath || '')
    });

    const resolvedTaskId = String(completionResult.task_id || '').trim();
    if (!resolvedTaskId) return completionResult;
    if (completionResult.outcome !== 'PASS') {
        await recordFailedCompletion(gateHelpers.joinOrchestratorPath(repoRoot, ''), resolvedTaskId, completionResult);
        return completionResult;
    }
    if (completionResult.grouped_follow_up_required && (!canonical || !groupedEvidence
        || JSON.stringify(groupedEvidence) !== JSON.stringify(captureGroupedCompletionEvidence(repoRoot, taskId)))) {
        return buildOutOfOrderCompletionRefusal(taskId,
            'Grouped completion requires unchanged canonical timeline, preflight, compile and protected evidence.');
    }
    await finalizePassedCompletion(repoRoot, resolvedTaskId, completionResult, groupedEvidence);
    return completionResult;
}

export async function handleCompletionGate(gateArgv: string[]): Promise<void> {
    const defs = {
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--task-id': { key: 'taskId', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--rule-pack-path': { key: 'rulePackPath', type: 'string' },
        '--timeline-path': { key: 'timelinePath', type: 'string' },
        '--reviews-root': { key: 'reviewsRoot', type: 'string' },
        '--compile-evidence-path': { key: 'compileEvidencePath', type: 'string' },
        '--review-evidence-path': { key: 'reviewEvidencePath', type: 'string' },
        '--doc-impact-path': { key: 'docImpactPath', type: 'string' },
        '--no-op-artifact-path': { key: 'noOpArtifactPath', type: 'string' },
        '--handshake-path': { key: 'handshakePath', type: 'string' },
        '--shell-smoke-path': { key: 'shellSmokePath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, async (options: ParsedOptionsRecord) => {
        const repoRoot = normalizePathValue(options.repoRoot || '.');
        ensureDirectoryExists(repoRoot, 'Repo root');
        const taskId = assertCanonicalTaskId(parseRequiredText(options.taskId, 'TaskId'));
        const reviewsRoot = gateHelpers.resolvePathInsideRepo(String(options.reviewsRoot || ''), repoRoot, { allowMissing: true })
            || gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
        const preflightPath = parseRequiredText(options.preflightPath, 'PreflightPath');
        const { result } = await withCompletionGateFinalizationLockAsync(reviewsRoot, taskId,
            async () => refusePrematureCompletion(repoRoot, taskId, options.timelinePath)
                ?? completeUnderFinalizationLock(repoRoot, taskId, preflightPath, options));
        return result;
    }, {
        formatOutput: (result) => `${result.outcome === 'REFUSED'
            ? formatPrematureCompletionRefusal(result as unknown as PrematureCompletionRefusal)
            : formatCompletionGateResult(result as Record<string, unknown>)}\n`,
        resolveExitCode: (result) => result.outcome === 'PASS' ? 0 : EXIT_GATE_FAILURE
    });
}
