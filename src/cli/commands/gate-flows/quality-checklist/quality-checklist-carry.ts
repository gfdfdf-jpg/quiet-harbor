import type { DeclaredTestRoleRefresh } from '../../../../core/declared-test-role-refresh';
import { readJsonFile } from '../../../../core/json';
import { isPlainRecord } from '../../../../core/records';
import {
    buildQualityChecklistArtifact,
    QUALITY_CHECKLIST_ID,
    resolveDefaultQualityChecklistArtifactPath,
    type QualityChecklistArtifact
} from '../../../../gates/quality-checklist';
import { readImmutableValidationEventSnapshot } from '../../../../gates/project-validation/attempt-evidence';
import { fileSha256 } from '../../../../gates/shared/helpers';
import { resolveDefaultMetricsPath } from '../../../gate-cli/gates-artifacts';
import { publishQualityChecklistArtifact } from './quality-checklist-flow';

const CARRIED_STATUSES = new Set(['PASS', 'WARN', 'PENDING_VALIDATION']);

function readRecordedChecklist(repoRoot: string, taskId: string, artifactPath: string,
    preflightSha256: string): { artifact: QualityChecklistArtifact; sha256: string } | null {
    const artifact: unknown = readJsonFile(artifactPath);
    const sha256 = fileSha256(artifactPath);
    if (!sha256 || !isPlainRecord(artifact) || artifact.task_id !== taskId || artifact.checklist_id !== QUALITY_CHECKLIST_ID
        || artifact.preflight_sha256 !== preflightSha256 || !CARRIED_STATUSES.has(String(artifact.status))
        || !Array.isArray(artifact.answers)) return null;
    const recorded = readImmutableValidationEventSnapshot(repoRoot, taskId).events
        .filter(event => event.event_type === 'QUALITY_CHECKLIST_RECORDED').at(-1);
    return recorded?.details?.artifact_hash === sha256 ? { artifact: artifact as unknown as QualityChecklistArtifact, sha256 } : null;
}

/**
 * The answers given for the same bytes also hold after a refresh of file roles, so the record is bound to the refreshed
 * preflight and keeps the time the answers were given. A question that only the new roles raise has no answer yet: then
 * nothing is carried and the navigator asks it.
 */
export function carryQualityChecklistToRoleRefresh(repoRoot: string, taskId: string, preflightPath: string,
    refresh: DeclaredTestRoleRefresh): void {
    try {
        const artifactPath = resolveDefaultQualityChecklistArtifactPath(repoRoot, taskId);
        const recorded = readRecordedChecklist(repoRoot, taskId, artifactPath, refresh.source_preflight_sha256);
        if (!recorded) return;
        const { artifact: previous, sha256 } = recorded;
        const target = { repoRoot, taskId, preflightPath };
        const asked = new Set(buildQualityChecklistArtifact({ ...target, answers: [] }).rules
            .filter(rule => rule.scope_applicability === 'active').map(rule => rule.id));
        const carried = buildQualityChecklistArtifact({ ...target, answers: previous.answers.filter(answer => asked.has(answer.rule_id)),
            actionsTaken: previous.actions_taken, actionsRequired: previous.actions_required });
        if (!CARRIED_STATUSES.has(carried.status)
            || carried.validation_phases?.execution !== previous.validation_phases?.execution) return;
        publishQualityChecklistArtifact(repoRoot, {
            ...carried,
            timestamp_utc: previous.timestamp_utc,
            carried_from: previous.carried_from ?? { preflight_sha256: refresh.source_preflight_sha256,
                effective_policy_sha256: previous.effective_policy_sha256, artifact_sha256: sha256 }
        }, { artifactPath, metricsPath: resolveDefaultMetricsPath(repoRoot), emitMetrics: false });
    } catch {
        // Without a readable record the navigator asks the checklist for the refreshed preflight as usual.
    }
}
