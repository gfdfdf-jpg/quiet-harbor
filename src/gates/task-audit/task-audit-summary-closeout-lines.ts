import { countNextStepWork } from '../../core/next-step-measurement';
import { buildTaskQueueStatusContract } from '../../core/task-queue-status-contract';
import { formatKnownNonBlockingSignals } from '../shared/known-nonblocking-signals';
import type { ReviewAttemptSummary } from './task-audit-summary-collectors';
import { shouldRenderReviewTrustSummary, type ReviewIntegrityAttestation } from './task-audit-summary-renderer-common';
import type { ReviewFindingsAuditSummary } from './task-audit-summary-review-findings';
import type { FinalCloseoutArtifact } from './task-audit-summary-types';

export function getReviewAttemptSummaryLine(summary: ReviewAttemptSummary | null | undefined): string | null {
    const visibleSummaryLine = String(summary?.visible_summary_line || '').trim();
    const reviewCycleSummaryLine = String(summary?.review_cycle_summary_line || '').trim();
    if (visibleSummaryLine && reviewCycleSummaryLine) {
        return `${visibleSummaryLine}; ${reviewCycleSummaryLine}`;
    }
    return visibleSummaryLine || reviewCycleSummaryLine || null;
}

export function appendReviewFindingsAuditLines(
    lines: string[],
    summary: ReviewFindingsAuditSummary | null | undefined,
    indent = ''
): void {
    if (!summary) {
        return;
    }
    lines.push(`${indent}${summary.visible_summary_line}`);
    if (summary.review_follow_up_task_closure_policy) {
        lines.push(`${indent}${summary.review_follow_up_task_closure_policy.visible_summary_line}`);
        for (const diagnostic of summary.review_follow_up_task_closure_policy.diagnostics) {
            lines.push(`${indent}  F-task closure policy diagnostic: ${diagnostic}`);
        }
    }
    for (const lane of summary.lanes) {
        lines.push(
            `${indent}Review findings ${lane.review_type}: source=${lane.source_mode}; validation=${lane.validation_status}; ` +
            `disposition=${lane.disposition_status}; fix_now=${lane.disposition_counts.fix_now}; ` +
            `follow_up=${lane.disposition_counts.create_follow_up}; ignored=${lane.disposition_counts.ignore}; ` +
            `remaining=${lane.remaining_blocker_ids.join(',') || 'none'}.`
        );
        for (const violation of lane.validation_violations) {
            lines.push(`${indent}  Validation violation: ${violation}`);
        }
        for (const item of lane.findings) {
            lines.push(
                `${indent}  Finding ${lane.review_type}/${item.id}: kind=${item.kind}; severity=${item.severity}; ` +
                `title=${item.title || 'none'}; ` +
                `action=${item.action || 'evidence_only'}; blocking=${item.blocking}; ` +
                `source_rule=${item.source_rule || 'none'}; ` +
                `materialization=${item.follow_up_task_id ? `task:${item.follow_up_task_id}` : item.materialization_status || 'none'}; ` +
                `evidence=${item.evidence_locations.join(',') || 'none'}; description=${item.description}`
            );
        }
        for (const violation of lane.disposition_violations) {
            lines.push(`${indent}  Disposition blocker: ${violation}`);
        }
    }
    for (const failure of summary.validation_failures) {
        lines.push(
            `${indent}Rejected findings validation ${failure.review_type} at ${failure.timestamp_utc || 'unknown'}: ` +
            `${failure.violation}`
        );
    }
    for (const cycle of summary.remediation_cycles) {
        countNextStepWork('visit:task-audit-summary-renderers:event:148');
        lines.push(
            `${indent}Remediation cycle ${cycle.timestamp_utc || 'unknown'}: reason=${cycle.reason || 'unknown'}; ` +
            `invalidated=${cycle.invalidated_review_types.join(',') || 'none'}; ` +
            `preserved=${cycle.preserved_review_types.join(',') || 'none'}; ` +
            `launch_required=${cycle.launch_required_review_types.join(',') || 'none'}; ` +
            `reused=${cycle.reused_review_types.join(',') || 'none'}.`
        );
    }
}

export function formatTaskModeAuthorizationSummary(
    implementationSummary: FinalCloseoutArtifact['implementation_summary']
): string {
    const plannedChangedFiles = Array.isArray(implementationSummary.planned_changed_files)
        ? implementationSummary.planned_changed_files
        : [];
    const base =
        `orchestrator_work=${implementationSummary.orchestrator_work === true}; ` +
        `workflow_config_work=${implementationSummary.workflow_config_work === true}`;
    if (plannedChangedFiles.length === 0) {
        return base;
    }
    return `${base}; planned_changed_files=${plannedChangedFiles.join(', ')}`;
}

export function formatAuthorizationScopeSnapshot(
    implementationSummary: FinalCloseoutArtifact['implementation_summary']
): string {
    const snapshot = implementationSummary.task_mode_scope_snapshot;
    const plannedChangedFiles = Array.isArray(snapshot?.planned_changed_files)
        ? snapshot.planned_changed_files
        : [];
    const dirtyWorkspaceBaselineChangedFiles = Array.isArray(snapshot?.dirty_workspace_baseline_changed_files)
        ? snapshot.dirty_workspace_baseline_changed_files
        : [];
    const authorizedChangedFiles = Array.isArray(snapshot?.authorized_changed_files)
        ? snapshot.authorized_changed_files
        : [];
    const parts = [
        `orchestrator_work=${snapshot?.orchestrator_work === true}`,
        `workflow_config_work=${snapshot?.workflow_config_work === true}`,
        `original_planned_changed_files=${plannedChangedFiles.length > 0 ? plannedChangedFiles.join(', ') : 'none'}`,
        `dirty_workspace_baseline_changed_files=${dirtyWorkspaceBaselineChangedFiles.length > 0 ? dirtyWorkspaceBaselineChangedFiles.join(', ') : 'none'}`,
        `authorized_changed_files=${authorizedChangedFiles.length > 0 ? authorizedChangedFiles.join(', ') : 'none'}`
    ];
    return `${parts.join('; ')} (historical task-mode authorization snapshot; current audited files are reported in ChangedFiles)`;
}

export function formatFinalTrackedChangedLines(
    implementationSummary: FinalCloseoutArtifact['implementation_summary']
): string {
    const metrics = implementationSummary.change_metrics;
    if (!metrics || metrics.final_tracked_changed_lines_source !== 'workspace_snapshot') {
        return 'unavailable';
    }
    return String(metrics.final_tracked_changed_lines_total ?? 0);
}

export function formatLateEvidenceFiles(
    implementationSummary: FinalCloseoutArtifact['implementation_summary']
): string {
    const lateEvidenceFiles = implementationSummary.change_metrics?.late_evidence_files || [];
    if (lateEvidenceFiles.length === 0) {
        return 'none';
    }
    return lateEvidenceFiles.join(', ');
}

export function buildOptionalSkillsAndTrustLines(
    closeout: FinalCloseoutArtifact,
    reviewIntegrityAttestation: ReviewIntegrityAttestation
): string[] {
    const lines: string[] = [];
    if (closeout.optional_skills?.visible_summary_line) {
        lines.push(closeout.optional_skills.visible_summary_line);
    }
    if (shouldRenderReviewTrustSummary(closeout, reviewIntegrityAttestation)) {
        if (closeout.review_trust?.visible_summary_line) {
            lines.push(closeout.review_trust.visible_summary_line);
        }
        if (closeout.review_trust?.policy_summary_line) {
            lines.push(closeout.review_trust.policy_summary_line);
        }
    }
    return lines;
}

export function buildWorkflowLines(workflow: FinalCloseoutArtifact['workflow'], timeoutWarningsLabel: string): string[] {
    const lines: string[] = [];
    if (workflow?.visible_summary_line) {
        lines.push(workflow.visible_summary_line);
    }
    const timeout = workflow?.full_suite_timeout;
    if (timeout?.visible_summary_line) {
        lines.push(timeout.visible_summary_line);
        const warnings = [
            ...timeout.warnings,
            ...(timeout.forecast_warning ? [`Forecast: ${timeout.forecast_warning}`] : [])
        ].join(' | ');
        if (warnings) {
            lines.push(`${timeoutWarningsLabel}: ${warnings}`);
        }
    }
    if (workflow?.task_test_evidence?.visible_summary_line) {
        lines.push(workflow.task_test_evidence.visible_summary_line);
    }
    if (workflow?.review_execution_policy_summary_line) {
        lines.push(workflow.review_execution_policy_summary_line);
    }
    return lines;
}

/** Known signals, token economy, cycle diagnostics and the queue status contract close every closeout. */
export function buildClosingLines(closeout: FinalCloseoutArtifact, taskId: string): string[] {
    const lines: string[] = [];
    const knownNonBlockingSignalsLine = formatKnownNonBlockingSignals(closeout.known_non_blocking_signals || []);
    if (knownNonBlockingSignalsLine) {
        lines.push(knownNonBlockingSignalsLine);
    }
    if (closeout.token_economy?.visible_summary_line) {
        lines.push(closeout.token_economy.visible_summary_line);
    }
    if (closeout.task_cycle_diagnostics && closeout.task_cycle_diagnostics.status !== 'NONE') {
        lines.push(closeout.task_cycle_diagnostics.visible_summary_line);
    }
    lines.push((closeout.task_queue_status_contract || buildTaskQueueStatusContract(taskId)).visible_summary_line);
    return lines;
}
