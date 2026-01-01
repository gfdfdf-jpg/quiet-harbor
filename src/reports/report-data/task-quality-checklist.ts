import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleRootForTarget } from '../../core/constants';
import { isPlainRecord } from '../../core/records';
import { fileSha256 } from '../../gate-runtime/hash';
import { toPosix } from '../../gates/shared/helpers';
import { readImmutableOrderedTaskEvents } from '../../gates/task-audit/task-audit-summary-lifecycle';
import {
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest
} from '../../gates/workspace/workspace-snapshot-cache';
import {
    assessTaskQualityChecklistEvidence,
    taskQualityChecklistTimelineEvidenceStatus
} from './task-quality-checklist-evidence';
import {
    normalizeKnownQualityChecklistStatus,
    normalizeQualityChecklistStatus,
    safeReadJsonRecord,
    toFiniteNumber,
    toLimitedStringArray,
    toStringArray
} from './task-quality-checklist-fields';
import {
    qualityChecklistEffect,
    qualityChecklistStaleReasonCodes,
    qualityChecklistSummary,
    qualityChecklistSummaryKey
} from './task-quality-checklist-outcome';
import type {
    ReportArtifactLink,
    ReportQualityGateActionRequiredHistoryEntry,
    ReportQualityGateAnswerSummary,
    ReportTaskQualityChecklist,
    ReportTaskQualityChecklistLatest
} from './types';

const MAX_ACTION_HISTORY = 8;

function normalizePathText(value: unknown): string | null {
    const text = String(value || '').trim();
    return text ? toPosix(text) : null;
}

function summarizeQualityChecklistAnswers(value: unknown): ReportQualityGateAnswerSummary[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .filter(isPlainRecord)
        .slice(0, 12)
        .map((answer) => ({
            rule_id: String(answer.rule_id || '').trim(),
            status: normalizeQualityChecklistStatus(answer.status) || '',
            answer: String(answer.answer || '').trim().replace(/\s+/gu, ' ').slice(0, 220),
            evidence_files: toLimitedStringArray(answer.evidence_files, 8).map(toPosix),
            actions_taken: toLimitedStringArray(answer.actions_taken, 5),
            actions_required: toLimitedStringArray(answer.actions_required, 5)
        }));
}

function changedFilesPreviewFromQualityChecklist(payload: Record<string, unknown> | null): {
    changedFilesCount: number | null;
    changedFilesPreview: string[];
} {
    const evidence = isPlainRecord(payload?.changed_file_evidence) ? payload.changed_file_evidence : {};
    const changedFilesPreview = toLimitedStringArray(evidence.changed_files, 8).map(toPosix);
    return {
        changedFilesCount: toFiniteNumber(evidence.changed_files_count) ?? changedFilesPreview.length,
        changedFilesPreview
    };
}

function buildTaskQualityChecklistLatest(
    taskId: string,
    repoRoot: string,
    currentPreflightPath: string,
    artifactPath: string,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): ReportTaskQualityChecklistLatest | null {
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return null;
    }
    const payload = safeReadJsonRecord(artifactPath);
    const actionsTaken = toLimitedStringArray(payload?.actions_taken, 5);
    const actionsRequired = toLimitedStringArray(payload?.actions_required, 5);
    const status = normalizeKnownQualityChecklistStatus(payload?.status);
    const { evidenceStatus, staleReasons } = assessTaskQualityChecklistEvidence(
        payload,
        taskId,
        repoRoot,
        currentPreflightPath,
        workspaceSnapshotRequest
    );
    const effect = qualityChecklistEffect(status, actionsTaken.length, evidenceStatus);
    const changedFiles = changedFilesPreviewFromQualityChecklist(payload);
    return {
        artifact_path: toPosix(artifactPath),
        artifact_exists: true,
        artifact_sha256: fileSha256(artifactPath),
        evidence_status: evidenceStatus,
        checklist_status: status,
        outcome: String(payload?.outcome || '').trim() || null,
        effect,
        summary_key: qualityChecklistSummaryKey(effect),
        summary: qualityChecklistSummary(status, effect, staleReasons, actionsRequired.length, actionsTaken.length),
        stale_reason_codes: qualityChecklistStaleReasonCodes(staleReasons),
        stale_reasons: staleReasons,
        timestamp_utc: String(payload?.timestamp_utc || '').trim() || null,
        changed_files_count: changedFiles.changedFilesCount,
        changed_files_preview: changedFiles.changedFilesPreview,
        answer_count: Array.isArray(payload?.answers) ? payload.answers.length : 0,
        action_taken_count: Array.isArray(payload?.actions_taken) ? payload.actions_taken.length : actionsTaken.length,
        action_required_count: Array.isArray(payload?.actions_required) ? payload.actions_required.length : actionsRequired.length,
        actions_taken: actionsTaken,
        actions_required: actionsRequired,
        answers: summarizeQualityChecklistAnswers(payload?.answers)
    };
}

function readTaskQualityChecklistActionHistory(
    taskId: string,
    repoRoot: string,
    eventsRoot: string
): ReportQualityGateActionRequiredHistoryEntry[] {
    const eventPath = path.join(eventsRoot, `${taskId}.jsonl`);
    if (!fs.existsSync(eventPath) || !fs.statSync(eventPath).isFile()) {
        return [];
    }
    try {
        return readImmutableOrderedTaskEvents(eventPath).events
            .filter((event) => String(event.event_type || '').toUpperCase() === 'QUALITY_CHECKLIST_RECORDED')
            .filter((event) => {
                const details = isPlainRecord(event.details) ? event.details : {};
                return normalizeQualityChecklistStatus(details.status ?? event.outcome) === 'ACTION_REQUIRED';
            })
            .reverse()
            .slice(0, MAX_ACTION_HISTORY)
            .map((event) => {
                const details = isPlainRecord(event.details) ? event.details : {};
                const artifactPath = normalizePathText(details.artifact_path)
                    || toPosix(path.join(resolveBundleRootForTarget(repoRoot), 'runtime', 'reviews', `${taskId}-quality-checklist.json`));
                return {
                    task_id: taskId,
                    timestamp_utc: String(event.timestamp_utc || '').trim() || null,
                    artifact_path: artifactPath,
                    evidence_status: taskQualityChecklistTimelineEvidenceStatus(repoRoot, details),
                    action_required_count: toFiniteNumber(details.action_required_count) ?? toStringArray(details.actions_required).length,
                    actions_required: toLimitedStringArray(details.actions_required, 5),
                    changed_files_count: toFiniteNumber(details.changed_files_count),
                    changed_files_preview: toLimitedStringArray(details.changed_files_preview ?? details.changed_files, 8).map(toPosix)
                };
            });
    } catch {
        return [];
    }
}

export function buildTaskQualityChecklist(
    taskId: string,
    repoRoot: string,
    eventsRoot: string,
    reviewsRoot: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): ReportTaskQualityChecklist {
    const resolvedWorkspaceSnapshotRequest = resolveWorkspaceSnapshotRequest(
        repoRoot,
        workspaceSnapshotRequest
    );
    const artifactPath = path.join(reviewsRoot, `${taskId}-quality-checklist.json`);
    const currentPreflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
    return {
        latest: buildTaskQualityChecklistLatest(
            taskId,
            repoRoot,
            currentPreflightPath,
            artifactPath,
            resolvedWorkspaceSnapshotRequest
        ),
        action_required_history: readTaskQualityChecklistActionHistory(taskId, repoRoot, eventsRoot)
    };
}

export function withQualityChecklistArtifactLink(
    artifactLinks: ReportArtifactLink[],
    taskId: string,
    reviewsRoot: string
): ReportArtifactLink[] {
    const artifactPath = path.join(reviewsRoot, `${taskId}-quality-checklist.json`);
    const artifactPathPosix = toPosix(artifactPath);
    if (artifactLinks.some((artifact) => toPosix(artifact.path) === artifactPathPosix)) {
        return artifactLinks;
    }
    return [
        ...artifactLinks,
        {
            kind: 'quality-checklist',
            path: artifactPathPosix,
            exists: fs.existsSync(artifactPath) && fs.statSync(artifactPath).isFile(),
            sha256: fileSha256(artifactPath)
        }
    ];
}
