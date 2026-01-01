import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { parseOperatorConfirmationYes, validateFreshOperatorConfirmation } from '../../../../core/operator-confirmation';
import { taskIntentSha256 } from '../../../../gates/review-context/review-context-task-intent';
import type { TaskModeEvidenceResult } from '../../../../gates/task-mode/task-mode-contracts';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { authorizedReplayFiles, readAgentScopeExpansion } from './task-mode-agent-scope-expansion';
import { coherentEventHash, currentCoherentClassification, readCoherentScopeTimeline } from './task-mode-coherent-scope-timeline';

export { readAgentScopeExpansion };

export interface CoherentScopeApproval {
    approved_at_utc?: string;
    agent_task_test_repair?: AgentTaskTestRepair;
    agent_scope_expansion?: Pick<AgentTaskTestRepair, 'reason' | 'candidate_content_sha256'>
        & { review_type?: string; follow_up_publication_sha256?: string };
    added_files: string[];
    previous_task_mode_sha256: string;
    previous_task_mode_event_sha256: string;
    previous_preflight_path: string;
    previous_preflight_sha256: string;
    previous_preflight_event_sha256: string;
    previous_timeline_head_sha256: string;
    task_intent_sha256: string;
}

export function readCoherentScopePredecessor(input: { repoRoot: string; taskId: string; taskMode: TaskModeEvidenceResult;
    taskModePath: string; preflightPath: string }) {
    const events = readCoherentScopeTimeline(input.repoRoot, input.taskId);
    const mode = events.filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1);
    const classify = currentCoherentClassification(events);
    const modeSha256 = fileSha256(input.taskModePath);
    const preflightSha256 = fileSha256(input.preflightPath);
    const modeEventSha256 = coherentEventHash(mode);
    const preflightEventSha256 = coherentEventHash(classify?.event);
    const timelineHeadSha256 = coherentEventHash(events.at(-1));
    if (mode?.actor !== 'gate' || mode.outcome !== 'PASS' || !modeEventSha256 || !preflightEventSha256 || !timelineHeadSha256
        || !isPlainRecord(mode.details) || path.resolve(String(mode.details.artifact_path)) !== path.resolve(input.taskModePath)
        || input.taskMode.evidence_status !== 'PASS' || !modeSha256 || modeSha256 !== input.taskMode.evidence_hash
        || !preflightSha256 || classify?.details.output_sha256 !== preflightSha256
        || path.resolve(String(classify.details.output_path)) !== path.resolve(input.preflightPath))
        throw new Error('Coherent scope expansion requires the current authenticated task-mode entry and preflight.');
    return {
        previous_task_mode_sha256: modeSha256, previous_task_mode_event_sha256: modeEventSha256,
        previous_preflight_path: path.resolve(input.preflightPath), previous_preflight_sha256: preflightSha256,
        previous_preflight_event_sha256: preflightEventSha256, previous_timeline_head_sha256: timelineHeadSha256
    };
}

export function confirmCoherentScopeExpansion(confirmed: unknown, approvedAtUtc: string): void {
    validateFreshOperatorConfirmation({
        actionLabel: 'restart-coherent-cycle with expanded planned scope',
        confirmed: parseOperatorConfirmationYes(confirmed), confirmedAtUtc: approvedAtUtc, requireConfirmedAtUtc: true,
        instruction: 'Ask the operator to approve the exact added files and the coherent-cycle restart together, then pass the confirmation and its timestamp.'
    });
}

export interface AgentTaskTestRepair {
    authority: 'agent_task_test_repair';
    reason: string;
    failure_event_sha256: string;
    failure_artifact_sha256: string;
    candidate_content_sha256: Record<string, string>;
}

export function coherentScopeAdditions(files: string[], previous: TaskModeEvidenceResult, approval: CoherentScopeApproval,
    taskId: string): string[] {
    const existing = new Set(previous.planned_changed_files);
    const scope = getPreflightContext(approval.previous_preflight_path, taskId);
    if (scope.detection_source !== 'git_auto' || approval.agent_scope_expansion || approval.agent_task_test_repair) {
        for (const file of authorizedReplayFiles(scope)) existing.add(file);
    }
    return files.filter(file => !existing.has(file)).sort();
}

export function assertCoherentScopePublication(input: {
    repoRoot: string; taskId: string; taskModePath: string; previous: TaskModeEvidenceResult | null;
    plannedFiles: string[]; taskSummary: string; operatorConfirmed: unknown; operatorConfirmedAtUtc: unknown;
    approval: CoherentScopeApproval;
}): void {
    const { approval, previous } = input;
    if (!previous) throw new Error('Coherent scope approval has no current predecessor.');
    const predecessor = readCoherentScopePredecessor({ ...input, taskMode: previous, preflightPath: approval.previous_preflight_path });
    const addition = coherentScopeAdditions(input.plannedFiles, previous, approval, input.taskId);
    if (!Object.entries(predecessor).every(([key, value]) => approval[key as keyof CoherentScopeApproval] === value)
        || !isDeepStrictEqual(addition, approval.added_files) || !addition.length
        || previous.planned_changed_files.some(file => !input.plannedFiles.includes(file))
        || approval.task_intent_sha256 !== taskIntentSha256(input.taskId, input.taskSummary))
        throw new Error('Coherent scope approval no longer matches the current task, preflight, planned files or intent.');
    const diagnosis = approval.agent_scope_expansion ?? approval.agent_task_test_repair;
    if (diagnosis) {
        const expected = approval.agent_scope_expansion ? { agent_scope_expansion: diagnosis } : { agent_task_test_repair: diagnosis };
        if (approval.approved_at_utc !== undefined || input.operatorConfirmed !== undefined || input.operatorConfirmedAtUtc !== undefined
            || (approval.agent_scope_expansion && approval.agent_task_test_repair)
            || !isDeepStrictEqual(expected, readAgentScopeExpansion({
                ...input, taskMode: previous, preflightPath: approval.previous_preflight_path, addedFiles: addition, reason: diagnosis.reason,
                publishing: true, admittedReviewType: approval.agent_scope_expansion?.review_type,
                admittedFollowUpSha256: approval.agent_scope_expansion?.follow_up_publication_sha256
            }))) throw new Error('Agent scope proof no longer matches the current task.');
    } else {
        const operatorTime = String(input.operatorConfirmedAtUtc ?? '').trim();
        if (operatorTime !== approval.approved_at_utc)
            throw new Error('Coherent scope operator confirmation no longer matches the approved time.');
        confirmCoherentScopeExpansion(input.operatorConfirmed, operatorTime);
    }
}
