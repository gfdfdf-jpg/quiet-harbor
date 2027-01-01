import * as path from 'node:path';
import { getHandshakeEvidence } from '../../../../gates/diagnostics/handshake-diagnostics';
import { getRulePackEvidence } from '../../../../gates/rule-pack/rule-pack-evidence';
import { readTimelineEventsSummary } from '../../gate-build-handlers';
import {
    runHandshakeDiagnosticsCommand,
    runLoadRulePackCommand,
    runShellSmokePreflightCommand
} from '../task-mode/task-mode-flow';
import type { RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import { getReviewCyclePrePreflightRefreshPlan, getTaskEntryRuleFilesForDepth } from './recovery-flow-replay-scope';
import { ensureRestartStepPassed } from './recovery-flow-restart-evidence';

/** Which startup evidence the restarted cycle must record again. */
export interface ReviewRestartStartupPlan {
    implementationAlreadyStarted: boolean;
    taskEntryRulesInCycle: boolean;
    rerunHandshakeDiagnostics: boolean;
    rerunShellSmokePreflight: boolean;
}

/**
 * The answer about isolated reviewers that a restart may reuse. A handshake passes only after the answer "yes", so its
 * event still proves that answer when the report itself was lost and the restart has to write it again.
 */
export function readRetainedSubagentDeclaration(repoRoot: string, taskId: string, timelinePath: string): 'yes' | undefined {
    const handshake = getHandshakeEvidence(repoRoot, taskId);
    if (handshake.can_launch_subagents) return 'yes';
    if (!['EVIDENCE_FILE_MISSING', 'EVIDENCE_INVALID_JSON'].includes(handshake.evidence_status)) return undefined;
    const timeline = readTimelineEventsSummary(timelinePath);
    const recorded = timeline.events.filter(event => event.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED').at(-1);
    return !timeline.hasInvalidLines && recorded?.outcome === 'PASS' ? 'yes' : undefined;
}

export function planReviewRestartStartup(
    repoRoot: string,
    taskId: string,
    orchestratorRoot: string,
    reopen: Parameters<typeof getReviewCyclePrePreflightRefreshPlan>[2]
): ReviewRestartStartupPlan {
    const refreshPlan = getReviewCyclePrePreflightRefreshPlan(repoRoot, taskId, reopen);
    const startup = readTimelineEventsSummary(path.join(
        orchestratorRoot, 'runtime', 'task-events', `${taskId}.jsonl`
    ));
    const startupEvents = startup.events;
    const implementationIndex = startupEvents.map(event => event.event_type).lastIndexOf('IMPLEMENTATION_STARTED');
    const entryRulesIndex = startupEvents.map(event => event.event_type === 'RULE_PACK_LOADED'
        && String(event.details?.stage).toUpperCase() === 'TASK_ENTRY' ? 'TASK_ENTRY' : '').lastIndexOf('TASK_ENTRY');
    const implementationAlreadyStarted = implementationIndex > entryRulesIndex;
    return {
        implementationAlreadyStarted,
        // Restart owns both diagnostics and can supersede the old shell smoke in sequence.
        // Keep a fresh TASK_ENTRY anchor for re-entry or a reopened review gate.
        taskEntryRulesInCycle: !startup.hasInvalidLines && entryRulesIndex >= 0
            && startupEvents[entryRulesIndex].outcome === 'PASS'
            && !startupEvents.slice(entryRulesIndex + 1).some(event =>
                ['TASK_MODE_ENTERED', 'REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE',
                    'COMPLETION_GATE_PASSED'].includes(event.event_type)),
        rerunHandshakeDiagnostics: implementationAlreadyStarted || refreshPlan.rerunHandshakeDiagnostics,
        rerunShellSmokePreflight: implementationAlreadyStarted || refreshPlan.rerunShellSmokePreflight
    };
}

export function refreshReviewRestartStartup(
    cycle: RecoveryFlowPreflightPipelineOutput,
    plan: ReviewRestartStartupPlan,
    canLaunchSubagents: string | undefined,
    emitMetrics: unknown
): void {
    const { repoRoot, resolvedTaskId: taskId, resolvedTaskModePath: taskModePath, previousTaskMode } = cycle;
    const provider = previousTaskMode.provider || undefined;
    if (plan.implementationAlreadyStarted && (!plan.taskEntryRulesInCycle
        || getRulePackEvidence(repoRoot, taskId, 'TASK_ENTRY', { taskModePath }).evidence_status !== 'PASS')) {
        ensureRestartStepPassed('load-rule-pack TASK_ENTRY', runLoadRulePackCommand({
            repoRoot, taskId, taskModePath, stage: 'TASK_ENTRY',
            loadedRuleFiles: getTaskEntryRuleFilesForDepth(previousTaskMode.effective_depth),
            emitMetrics
        }));
    }
    if (plan.rerunHandshakeDiagnostics) {
        ensureRestartStepPassed('handshake-diagnostics', runHandshakeDiagnosticsCommand({
            canLaunchSubagents, repoRoot, taskId, provider, taskModePath,
            allowCurrentShellSmokePrecheck: true,
            emitMetrics
        }));
    }
    if (plan.rerunShellSmokePreflight) {
        ensureRestartStepPassed('shell-smoke-preflight', runShellSmokePreflightCommand({
            repoRoot, taskId, provider, taskModePath, emitMetrics
        }));
    }
}
