import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import {
    isTaskHistoryLedgerVerifiedPass,
    readTaskHistoryLedgerScanStatus,
    type TaskHistoryLedgerScanStatus
} from '../../gate-runtime/timeline/task-history-ledger-reader';
import { readTimelineSummaryIndex } from '../../gate-runtime/timeline-summary';
import {
    readTaskQueueStatusToken,
    type collectRuntimeTaskState
} from '../../core/active-task-state';
import type { CandidateGroup } from './runtime-retention-candidates';
import type { RuntimeRetentionPolicy } from './runtime-retention-config';

export type RuntimeRetentionTier =
    | 'active_evidence'
    | 'compact_ledger_candidate'
    | 'compressed_forensic_candidate';

export type RuntimeRetentionHealthState =
    | 'active'
    | 'healthy_done'
    | 'blocked'
    | 'failed'
    | 'incomplete'
    | 'tampered'
    | 'ambiguous';

export interface RuntimeRetentionTaskPreview {
    task_id: string;
    queue_status: string | null;
    health_state: RuntimeRetentionHealthState;
    has_open_follow_up?: true;
    retention_tier: RuntimeRetentionTier;
    ledger_status: TaskHistoryLedgerScanStatus;
    eligible_now: boolean;
    age_days: number | null;
    threshold_days: number | null;
    latest_artifact_mtime_ms: number | null;
    candidate_categories: string[];
    candidate_count: number;
    reasons: string[];
}

interface TimelineEvidence {
    latestStatus: string | null;
    hasCompletionPass: boolean;
    hasFailureEvent: boolean;
    hasBlockedEvent: boolean;
    parseFailed: boolean;
}

function scanTimelineEvidence(bundleRoot: string, taskId: string): TimelineEvidence {
    const timelinePath = path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`);
    if (!fs.existsSync(timelinePath)) {
        return {
            latestStatus: null,
            hasCompletionPass: false,
            hasFailureEvent: false,
            hasBlockedEvent: false,
            parseFailed: false
        };
    }

    const result: TimelineEvidence = {
        latestStatus: null,
        hasCompletionPass: false,
        hasFailureEvent: false,
        hasBlockedEvent: false,
        parseFailed: false
    };

    try {
        const content = fs.readFileSync(timelinePath, 'utf8');
        for (const rawLine of content.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) {
                continue;
            }
            const parsed = JSON.parse(line) as Record<string, unknown>;
            const eventType = String(parsed.event_type || '').trim().toUpperCase();
            if (!eventType) {
                continue;
            }

            if (eventType === 'COMPLETION_GATE_PASSED') {
                result.hasCompletionPass = true;
            }
            if (eventType === 'TASK_BLOCKED' || eventType === 'COMPLETION_GATE_FAILED') {
                result.hasBlockedEvent = true;
            }
            if (eventType.endsWith('_FAILED') || String(parsed.outcome || '').trim().toUpperCase() === 'FAIL') {
                result.hasFailureEvent = true;
            }
            if (eventType === 'STATUS_CHANGED' && isPlainRecord(parsed.details)) {
                const nextStatus = readTaskQueueStatusToken(String(parsed.details.new_status || ''));
                if (nextStatus) {
                    result.latestStatus = nextStatus;
                }
            }
        }
    } catch {
        result.parseFailed = true;
    }

    return result;
}

function normalizeAgeDays(ageMs: number): number {
    return Math.floor(ageMs / (24 * 60 * 60 * 1000));
}

interface TaskHealthEvidence {
    queueStatus: string | null;
    activeByRuntime: boolean;
    ambiguousByRuntime: boolean;
    integrityStatus: string;
    timelineEvidence: TimelineEvidence;
    ledgerVerifiedPass: boolean;
    hasCompleteDoneEvidence: boolean;
}

function resolveTaskHealth(
    evidence: TaskHealthEvidence,
    requireLedger: boolean
): { healthState: RuntimeRetentionHealthState; reasons: string[] } {
    const { queueStatus, activeByRuntime, integrityStatus, timelineEvidence, ledgerVerifiedPass } = evidence;
    let healthState: RuntimeRetentionHealthState = 'ambiguous';
    const reasons: string[] = [];

    if (integrityStatus === 'MISSING' && ledgerVerifiedPass && queueStatus === 'DONE' && !activeByRuntime) {
        // An earlier ledger compaction removed the timeline; the verified ledger is the remaining history.
        healthState = 'healthy_done';
        reasons.push('Timeline compacted into verified ledger.');
    } else if (integrityStatus !== 'PASS') {
        healthState = 'tampered';
        reasons.push(`Timeline integrity status is ${integrityStatus}.`);
    } else if (activeByRuntime) {
        healthState = 'active';
        reasons.push('Active task evidence is protected.');
    } else if (queueStatus === 'BLOCKED' || timelineEvidence.hasBlockedEvent) {
        healthState = 'blocked';
        reasons.push('Task is blocked or completion failed.');
    } else if (timelineEvidence.hasFailureEvent) {
        healthState = 'failed';
        reasons.push('Timeline contains failed gate or review events.');
    } else if (evidence.hasCompleteDoneEvidence) {
        healthState = 'healthy_done';
        reasons.push('Terminal DONE evidence is complete and integrity passed.');
        if (requireLedger && ledgerVerifiedPass) {
            reasons.push('Verified task ledger exists for this task.');
        } else if (requireLedger) {
            reasons.push('Heavy artifacts stay authoritative until a ledger exists and is verified.');
        }
    } else if (queueStatus === 'IN_PROGRESS' || queueStatus === 'IN_REVIEW') {
        healthState = 'active';
        reasons.push('Queue status still marks the task as active.');
    } else if (queueStatus === 'DONE' || timelineEvidence.hasCompletionPass) {
        healthState = 'incomplete';
        reasons.push('Terminal task evidence is present but completeness is not COMPLETE.');
    } else if (evidence.ambiguousByRuntime || timelineEvidence.parseFailed) {
        healthState = 'ambiguous';
        reasons.push('Runtime state is ambiguous or timeline parsing failed.');
    } else {
        healthState = 'incomplete';
        reasons.push('Task did not reach a verified terminal retention state.');
    }

    return { healthState, reasons };
}

function resolveRetentionTier(
    healthState: RuntimeRetentionHealthState,
    policy: RuntimeRetentionPolicy
): { retentionTier: RuntimeRetentionTier; thresholdDays: number } {
    switch (healthState) {
        case 'active':
            return { retentionTier: 'active_evidence', thresholdDays: policy.activeTasks.protectRuntimeGraceDays };
        case 'healthy_done':
            return { retentionTier: 'compact_ledger_candidate', thresholdDays: policy.healthyDone.compactAfterDays };
        default:
            return { retentionTier: 'compressed_forensic_candidate', thresholdDays: policy.problemTasks.compressAfterDays };
    }
}

export function classifyTaskPreview(
    bundleRoot: string,
    taskId: string,
    candidateGroup: CandidateGroup,
    policy: RuntimeRetentionPolicy,
    runtimeState: ReturnType<typeof collectRuntimeTaskState>,
    queueStatuses: ReadonlyMap<string, string>,
    nowMs: number
): { preview: RuntimeRetentionTaskPreview; resolveEarlierFailure: boolean } {
    const queueStatus = queueStatuses.get(taskId) ?? null;

    const activeByRuntime = runtimeState.activeTaskIds.has(taskId);
    const ambiguousByRuntime = runtimeState.ambiguousTaskIds.has(taskId);
    const integrityPath = path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`);
    const integrityStatus = fs.existsSync(integrityPath)
        ? inspectTaskEventFile(integrityPath, taskId).status
        : 'MISSING';
    const timelineSummary = readTimelineSummaryIndex(path.join(bundleRoot, 'runtime', 'task-events'))?.entries?.[taskId] ?? null;
    const timelineEvidence = scanTimelineEvidence(bundleRoot, taskId);
    const ageDays = candidateGroup.newestMtimeMs > 0
        ? normalizeAgeDays(nowMs - Math.floor(candidateGroup.newestMtimeMs))
        : null;
    const ledgerStatus = readTaskHistoryLedgerScanStatus(bundleRoot, taskId);
    // A VERIFIED ledger of a blocked audit records the artifacts only; it never stands for a healthy DONE close.
    const ledgerVerifiedPass = ledgerStatus === 'VERIFIED' && isTaskHistoryLedgerVerifiedPass(bundleRoot, taskId);

    const hasCompleteDoneEvidence = (
        (queueStatus === 'DONE' || timelineEvidence.hasCompletionPass)
        && timelineSummary?.completeness_status === 'COMPLETE'
    );
    const resolveEarlierFailure = hasCompleteDoneEvidence
        && !activeByRuntime && queueStatus === 'DONE'
        && (timelineEvidence.hasBlockedEvent || timelineEvidence.hasFailureEvent);

    const { healthState, reasons } = resolveTaskHealth({
        queueStatus,
        activeByRuntime,
        ambiguousByRuntime,
        integrityStatus,
        timelineEvidence,
        ledgerVerifiedPass,
        hasCompleteDoneEvidence
    }, policy.healthyDone.requireLedger);
    const { retentionTier, thresholdDays } = resolveRetentionTier(healthState, policy);

    const ledgerRequirementSatisfied = healthState !== 'healthy_done'
        || (!policy.healthyDone.requireLedger && ledgerStatus === 'MISSING')
        || ledgerVerifiedPass;
    const problemEvidencePreservationSatisfied = retentionTier !== 'compressed_forensic_candidate'
        || !policy.problemTasks.preserveDetailedEvidence;
    const eligibleNow = ageDays !== null
        && thresholdDays !== null
        && ageDays >= thresholdDays
        && healthState !== 'active'
        && ledgerRequirementSatisfied
        && problemEvidencePreservationSatisfied;
    if (retentionTier === 'compressed_forensic_candidate' && policy.problemTasks.preserveDetailedEvidence) {
        reasons.push('Problem task detailed evidence is preserved by policy.');
    }

    return { resolveEarlierFailure: resolveEarlierFailure && ledgerVerifiedPass, preview: {
        task_id: taskId,
        queue_status: queueStatus,
        health_state: healthState,
        retention_tier: retentionTier,
        ledger_status: ledgerStatus,
        eligible_now: eligibleNow,
        age_days: ageDays,
        threshold_days: thresholdDays,
        latest_artifact_mtime_ms: candidateGroup.newestMtimeMs > 0 ? Math.floor(candidateGroup.newestMtimeMs) : null,
        candidate_categories: Array.from(candidateGroup.categories).sort(),
        candidate_count: candidateGroup.count,
        reasons
    } };
}

export function resolveHealthyDonePreview(preview: RuntimeRetentionTaskPreview, policy: RuntimeRetentionPolicy): RuntimeRetentionTaskPreview {
    const thresholdDays = policy.healthyDone.compactAfterDays;
    const reasons = ['Terminal DONE evidence is complete and integrity passed.'];
    if (policy.healthyDone.requireLedger) reasons.push(preview.ledger_status === 'VERIFIED'
        ? 'Verified task ledger exists for this task.' : 'Heavy artifacts stay authoritative until a ledger exists and is verified.');
    return { ...preview, health_state: 'healthy_done', retention_tier: 'compact_ledger_candidate',
        threshold_days: thresholdDays, reasons,
        eligible_now: preview.age_days !== null && thresholdDays !== null && preview.age_days >= thresholdDays
            && (!policy.healthyDone.requireLedger || preview.ledger_status === 'VERIFIED') };
}
