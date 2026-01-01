import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { joinOrchestratorPath, resolvePathInsideRepo, toPosix } from '../shared/helpers';
import type { DomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import type { TaskQueueEntry } from '../../core/task-queue-read';

export {
    collectKnownRequiredReviewTypes,
    safeReadJson,
    safeReviewArtifactFileSha256
} from './task-audit-summary-review-common';
export {
    buildReviewAttemptSummary,
    readReviewVerdicts,
    type ReviewAttemptSummary,
    type ReviewAttemptTypeSummary
} from './task-audit-summary-review-attempts';
export {
    buildUnavailableRequiredReviewTrustSummary,
    readReviewTrustSummary,
    readReviewTrustSummaryFromReviewGate,
    type FinalCloseoutReviewTrustSummary
} from './task-audit-summary-review-trust';
export {
    readOptionalSkillsSummary,
    type FinalCloseoutOptionalSkillsSummary
} from './task-audit-summary-optional-skills';
export {
    buildReviewIntegrityAttestation,
    collectReviewAuthorshipAttestationIssues,
    type FinalCloseoutReviewIntegrityAttestation
} from './task-audit-summary-review-integrity';

export interface TaskQueueMetadata {
    area: string | null;
    title: string | null;
    profile: string | null;
    notes: string | null;
}

export interface GateOutcome {
    gate: string;
    status: 'PASS' | 'FAIL' | 'MISSING';
    event_type?: string;
    timestamp_utc?: string | null;
    artifact_path?: string | null;
}

export interface EvidenceArtifact {
    kind: string;
    path: string;
    exists: boolean;
    sha256: string | null;
}

export interface BlockerEntry {
    gate: string;
    reason: string;
}

export interface FinalReportContract {
    status: 'READY' | 'NOT_READY';
    blocker: string | null;
    required_order: string[];
    implementation_summary_requirements: string[];
    commit_command_template: string;
    commit_command_suggestion: string;
    commit_question: string;
    /** Present only when the project allows local commits, so the commit needs no question and no approval. */
    local_commit_enabled?: true;
}

export interface FinalCloseoutArtifactPaths {
    json: string;
    markdown: string;
    final_user_report?: string;
}

export interface FinalCloseoutDocsSummary {
    decision: string | null;
    behavior_changed: boolean;
    changelog_updated: boolean;
    docs_updated: string[];
}

export interface FinalCloseoutChangeMetrics {
    preflight_changed_files_count: number;
    preflight_changed_lines_total: number;
    final_tracked_changed_files_count: number;
    final_tracked_changed_lines_total: number | null;
    final_tracked_changed_lines_source: 'workspace_snapshot' | 'unavailable';
    late_evidence_files: string[];
}

export interface FinalCloseoutImplementationSummary {
    requested_depth: number | null;
    effective_depth: number | null;
    path_mode: string | null;
    orchestrator_work?: boolean;
    workflow_config_work?: boolean;
    planned_changed_files?: string[];
    task_mode_scope_snapshot?: {
        orchestrator_work: boolean;
        workflow_config_work: boolean;
        planned_changed_files: string[];
        dirty_workspace_baseline_changed_files: string[];
        authorized_changed_files: string[];
    };
    review_verdicts: Record<string, string>;
    docs_updated: boolean;
    changed_files?: string[];
    changed_files_sha256?: string | null;
    scope_content_sha256?: string | null;
    worktree_scope_content_sha256?: string | null;
    scope_sha256?: string | null;
    domain_scope_fingerprints?: DomainScopeFingerprints | null;
    audited_scope_provenance?: FinalCloseoutAuditedScopeProvenance | null;
    change_metrics?: FinalCloseoutChangeMetrics;
    changed_files_count: number;
    changed_lines_total: number;
    scope_category: string | null;
    active_profile: string | null;
}

export interface FinalCloseoutAuditedScopeProvenance {
    source: 'preflight' | 'workspace_snapshot';
    detection_source: string | null;
    use_staged: boolean | null;
    include_untracked: boolean | null;
    changed_files: string[];
    changed_files_sha256: string | null;
    scope_content_sha256: string | null;
    scope_sha256: string | null;
    domain_scope_fingerprints: DomainScopeFingerprints | null;
    closeout_extra_scope?: {
        changed_files: string[];
        changed_files_sha256: string | null;
        scope_content_sha256: string | null;
        scope_sha256: string | null;
        domain_scope_fingerprints: DomainScopeFingerprints | null;
    } | null;
    compile_gate_scope_binding?: {
        changed_files_sha256: string | null;
        scope_content_sha256: string | null;
        scope_sha256: string | null;
    } | null;
}

export interface ProfileReviewDecisionSummary {
    profile_name: string | null;
    scope_category: string | null;
    guardrails_active: boolean;
    lightening_eligible: boolean;
    safety_floors_applied: string[];
    decisions: Array<{
        review_type: string;
        effective_value: boolean;
        decision: string;
        reason?: string;
    }>;
}


export function resolveReviewsRoot(repoRoot: string, explicit?: string | null): string {
    if (explicit) {
        const rejectedReviewsRoot = toPosix(path.resolve(repoRoot, explicit.trim()));
        let resolved: string | null;
        try {
            resolved = resolvePathInsideRepo(explicit, repoRoot, { allowMissing: true });
        } catch {
            throw new Error(
                `ReviewsRoot must resolve inside repo root without symlink or junction escape: ${rejectedReviewsRoot}`
            );
        }
        if (resolved) return resolved;
    }
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
}

export function resolveEventsRoot(repoRoot: string, explicit?: string | null): string {
    if (explicit) {
        const resolved = resolvePathInsideRepo(explicit, repoRoot, { allowMissing: true });
        if (resolved) return resolved;
    }
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
}

export function readTaskQueueMetadata(
    repoRoot: string,
    taskId: string,
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>
): TaskQueueMetadata | null {
    if (taskQueueEntries) {
        const entry = taskQueueEntries.get(taskId);
        return entry
            ? {
                area: entry.area,
                title: entry.title,
                profile: entry.profile,
                notes: entry.notes
            }
            : null;
    }
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return null;
    }

    const lines = fs.readFileSync(taskPath, 'utf8').split('\n');
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith('|')) {
            continue;
        }
        const cells = trimmed
            .split('|')
            .slice(1, -1)
            .map((cell) => cell.trim());
        if (cells.length < 9 || cells[0] !== taskId) {
            continue;
        }
        if (cells[0].toLowerCase() === 'id' || cells[0].startsWith('-') || cells[0].startsWith('=')) {
            continue;
        }
        return {
            area: cells[3] || null,
            title: cells[4] || null,
            profile: cells[7] || null,
            notes: cells[8] || null
        };
    }

    return null;
}

export function readDocImpactSummary(docImpact: Record<string, unknown> | null): FinalCloseoutDocsSummary {
    const docsUpdated = docImpact && Array.isArray(docImpact.docs_updated)
        ? docImpact.docs_updated.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
    return {
        decision: docImpact && typeof docImpact.decision === 'string' ? docImpact.decision : null,
        behavior_changed: docImpact?.behavior_changed === true,
        changelog_updated: docImpact?.changelog_updated === true,
        docs_updated: docsUpdated
    };
}

export function updateEvidenceArtifactState(
    evidence: EvidenceArtifact[],
    kind: string,
    artifactPath: string,
    exists: boolean
): void {
    const normalizedPath = toPosix(path.resolve(artifactPath));
    const entry = evidence.find((candidate) => candidate.kind === kind);
    const sha256 = exists ? readReviewArtifactFileSha256(artifactPath) : null;
    if (entry) {
        entry.path = normalizedPath;
        entry.exists = exists;
        entry.sha256 = sha256;
        return;
    }
    evidence.push({
        kind,
        path: normalizedPath,
        exists,
        sha256
    });
}

export function parseOptionalNumber(value: unknown): number | null {
    if (value == null || value === '') {
        return null;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}
