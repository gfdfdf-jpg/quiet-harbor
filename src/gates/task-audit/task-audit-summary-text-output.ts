import { countNextStepWork } from '../../core/next-step-measurement';
import {
    getReviewExecutionPreparationOrder
} from '../../core/review-execution-policy';
import {
    appendReviewFindingsAuditLines,
    buildClosingLines,
    buildOptionalSkillsAndTrustLines,
    buildWorkflowLines,
    formatAuthorizationScopeSnapshot,
    formatFinalTrackedChangedLines,
    formatLateEvidenceFiles,
    formatTaskModeAuthorizationSummary,
    getReviewAttemptSummaryLine
} from './task-audit-summary-closeout-lines';
import { getReviewIntegrityAttestation, type ReviewTimingAuditEntry } from './task-audit-summary-renderer-common';
import type { FinalCloseoutArtifact, TaskAuditSummaryResult } from './task-audit-summary-types';

function indentLines(lines: readonly string[]): string[] {
    return lines.map((line) => `  ${line}`);
}

function getOrderedRequiredReviewTypes(summary: TaskAuditSummaryResult): string[] {
    const preparationOrder = getReviewExecutionPreparationOrder();
    return Object.entries(summary.required_reviews)
        .filter(([, required]) => (countNextStepWork('visit:task-audit-summary-renderers:event:239'), required))
        .map(([reviewType]) => (countNextStepWork('visit:task-audit-summary-renderers:event:239'), reviewType))
        .sort((left, right) => {
            countNextStepWork('visit:task-audit-summary-renderers:event:239');
            const leftRank = preparationOrder.indexOf(left);
            const rightRank = preparationOrder.indexOf(right);
            if (leftRank !== rightRank) {
                return (leftRank === -1 ? Number.MAX_SAFE_INTEGER : leftRank)
                    - (rightRank === -1 ? Number.MAX_SAFE_INTEGER : rightRank);
            }
            return left.localeCompare(right);
        });
}

function appendReviews(lines: string[], summary: TaskAuditSummaryResult): void {
    const reviewAttemptSummaryLine = getReviewAttemptSummaryLine(summary.review_attempt_summary);
    if (reviewAttemptSummaryLine) {
        lines.push('');
        lines.push(reviewAttemptSummaryLine);
    }
    appendReviewFindingsAuditLines(lines, summary.review_findings_audit);
    if (summary.review_coverage_summary) {
        lines.push(summary.review_coverage_summary.visible_summary_line);
        for (const entry of summary.review_coverage_summary.entries) {
            countNextStepWork('visit:task-audit-summary-renderers:event:459');
            lines.push(
                `  - ${entry.review_type}: status=${entry.status}; ` +
                `mode=${entry.review_execution_mode || 'legacy_unknown'}; ` +
                `obligations=${entry.completed_obligation_count}/${entry.obligation_count}; ` +
                `omitted=${entry.omitted_obligation_ids.join(',') || 'none'}; ` +
                `duplicate=${entry.duplicate_obligation_ids.join(',') || 'none'}; ` +
                `unknown=${entry.unknown_obligation_ids.join(',') || 'none'}; ` +
                `violations=${entry.violations.join(',') || 'none'}`
            );
        }
    }
}

function appendProfileReviewDecisions(lines: string[], prd: NonNullable<TaskAuditSummaryResult['profile_review_decisions']>): void {
    lines.push('');
    lines.push('ProfileReviewDecisions:');
    if (prd.profile_name) lines.push(`  Profile: ${prd.profile_name}`);
    if (prd.scope_category) lines.push(`  ScopeCategory: ${prd.scope_category}`);
    lines.push(`  GuardrailsActive: ${prd.guardrails_active}`);
    lines.push(`  LighteningEligible: ${prd.lightening_eligible}`);
    if (prd.decisions.length > 0) {
        for (const d of prd.decisions) {
            const marker = d.decision === 'safety_floor_enforced' ? '[!]'
                : d.decision === 'lightened_by_profile' || d.decision === 'not_required_by_preflight' ? '[-]'
                    : d.decision === 'domain_triggered' || d.decision === 'preflight_required' ? '[+]'
                        : '[=]';
            const reasonSuffix = d.reason ? ` - ${d.reason}` : '';
            lines.push(`  ${marker} ${d.review_type}: ${d.effective_value} (${d.decision})${reasonSuffix}`);
        }
    }
    if (prd.safety_floors_applied.length > 0) {
        lines.push('  SafetyFloors:');
        for (const f of prd.safety_floors_applied) {
            lines.push(`    - ${f}`);
        }
    }
}

function appendEvidence(lines: string[], evidence: TaskAuditSummaryResult['evidence']): void {
    const presentEvidence = evidence.filter((e) => e.exists);
    const missingEvidence = evidence.filter((e) => !e.exists);
    lines.push('');
    lines.push(`Evidence (${presentEvidence.length} present, ${missingEvidence.length} absent):`);
    for (const e of presentEvidence) {
        lines.push(`  [+] ${e.kind}: ${e.path}`);
    }
    for (const e of missingEvidence) {
        lines.push(`  [ ] ${e.kind}: ${e.path}`);
    }
}

function appendPointInTimeSnapshot(lines: string[], snapshot: TaskAuditSummaryResult['point_in_time_snapshot']): void {
    lines.push('');
    lines.push(`PointInTimeSnapshot: ${snapshot.status}`);
    if (snapshot.message) {
        lines.push(`  Reason: ${snapshot.message}`);
    }
    if (snapshot.recommended_action) {
        lines.push(`  RecommendedAction: ${snapshot.recommended_action}`);
    }
    if (snapshot.lock_path) {
        lines.push(`  LockPath: ${snapshot.lock_path}`);
    }
    if (snapshot.owner_pid !== undefined) {
        lines.push(`  OwnerPid: ${snapshot.owner_pid === null ? 'unknown' : snapshot.owner_pid}`);
    }
    if (snapshot.owner_hostname !== undefined) {
        lines.push(`  OwnerHost: ${snapshot.owner_hostname || 'unknown'}`);
    }
    if (snapshot.owner_created_at_utc !== undefined) {
        lines.push(`  OwnerCreatedAtUtc: ${snapshot.owner_created_at_utc || 'unknown'}`);
    }
    if (snapshot.owner_alive !== undefined) {
        lines.push(`  OwnerAlive: ${snapshot.owner_alive === null ? 'unknown' : snapshot.owner_alive}`);
    }
    if (snapshot.owner_metadata_status !== undefined) {
        lines.push(`  OwnerMetadataStatus: ${snapshot.owner_metadata_status || 'unknown'}`);
    }
    if (snapshot.stale_reason !== undefined) {
        lines.push(`  StaleReason: ${snapshot.stale_reason || 'none'}`);
    }
    if (snapshot.subsystem_scope_note) {
        lines.push(`  Scope: ${snapshot.subsystem_scope_note}`);
    }
    if (snapshot.acquisition_policy) {
        lines.push(
            `  AcquisitionPolicy: timeout=${snapshot.acquisition_policy.timeout_ms}ms ` +
            `retry=${snapshot.acquisition_policy.retry_ms}ms ` +
            `stale_after=${snapshot.acquisition_policy.stale_after_ms}ms`
        );
    }
}

function formatReviewTimingEntry(entry: ReviewTimingAuditEntry): string {
    return (
        `    - ${entry.review_type}: reviewer=${entry.reviewer_identity || 'unknown'} ` +
        `provider=${entry.provider || 'unknown'} ` +
        `provider_invocation=${entry.provider_invocation_id || 'unknown'} ` +
        `delegation_started=${entry.delegation_started_at_utc || 'unknown'} ` +
        `launched=${entry.launched_at_utc || 'unknown'} ` +
        `result_recorded=${entry.review_result_recorded_at_utc || 'unknown'} ` +
        `source_mtime=${entry.review_output_source_mtime_utc || 'unknown'} ` +
        `delegation_to_result=${entry.delegation_to_result_ms == null ? 'unknown' : `${entry.delegation_to_result_ms}ms`} ` +
        `delegation_to_source_mtime=${entry.delegation_to_source_mtime_ms == null ? 'unknown' : `${entry.delegation_to_source_mtime_ms}ms`} ` +
        `gate_finalize=${entry.gate_finalize_ms == null ? 'unknown' : `${entry.gate_finalize_ms}ms`} ` +
        `hidden_timing_status=${entry.hidden_timing_status}` +
        `${entry.hidden_timing_distrust_code ? `:${entry.hidden_timing_distrust_code}` : ''}`
    );
}

function appendFinalCloseout(lines: string[], taskId: string, closeout: FinalCloseoutArtifact): void {
    lines.push(`FinalCloseout: ${closeout.status} (${closeout.artifact_state})`);
    lines.push(`  JsonArtifact: ${closeout.artifact_paths.json}`);
    lines.push(`  MarkdownArtifact: ${closeout.artifact_paths.markdown}`);
    if (closeout.artifact_paths.final_user_report) {
        lines.push(`  FinalUserReportArtifact: ${closeout.artifact_paths.final_user_report}`);
    }
    const reviewIntegrityAttestation = getReviewIntegrityAttestation(closeout);
    lines.push(...indentLines(buildOptionalSkillsAndTrustLines(closeout, reviewIntegrityAttestation)));
    if (closeout.review_attempt_summary?.visible_summary_line) {
        lines.push(`  ${closeout.review_attempt_summary.visible_summary_line}`);
    }
    appendReviewFindingsAuditLines(lines, closeout.review_findings_audit, '  ');
    if (closeout.review_coverage_summary) {
        lines.push(`  ${closeout.review_coverage_summary.visible_summary_line}`);
    }
    if (closeout.review_timing_audit?.visible_summary_line) {
        lines.push(`  ${closeout.review_timing_audit.visible_summary_line}`);
        for (const entry of closeout.review_timing_audit.entries) {
            countNextStepWork('visit:task-audit-summary-renderers:event:589');
            lines.push(formatReviewTimingEntry(entry));
        }
    }
    lines.push(`  ${reviewIntegrityAttestation.visible_summary_line}`);
    if (reviewIntegrityAttestation.observed_issues.length > 0) {
        lines.push('  ReviewIntegrityIssues:');
        for (const issue of reviewIntegrityAttestation.observed_issues) {
            lines.push(`    - ${issue}`);
        }
    }
    lines.push(...indentLines(buildWorkflowLines(closeout.workflow, '  Warnings')));
    if (
        closeout.workflow?.workflow_config_audit
        && closeout.workflow.workflow_config_audit.status !== 'none'
    ) {
        lines.push(`  WorkflowConfigAudit: ${closeout.workflow.workflow_config_audit.visible_summary_line}`);
    }
    if (closeout.project_memory?.visible_summary_line) {
        lines.push(`  ${closeout.project_memory.visible_summary_line}`);
    }
    if (closeout.orchestrator_defect_capture) {
        lines.push(`  ${closeout.orchestrator_defect_capture.visible_summary_line}`);
        for (const record of closeout.orchestrator_defect_capture.records) {
            countNextStepWork('visit:task-audit-summary-renderers:event:637');
            lines.push(
                `  OrchestratorDefect: id=${record.defect_id || 'unknown'}; status=${record.status}; `
                + `resolution=${record.resolution || 'missing'}; `
                + `problem_record=${record.problem_record_id || 'missing'}; `
                + `follow_up=${record.follow_up_task_id || 'missing'}`
            );
        }
    }
    lines.push(...indentLines(buildClosingLines(closeout, taskId)));
}

function appendFinalReport(lines: string[], summary: TaskAuditSummaryResult): void {
    lines.push('');
    lines.push(`FinalReportContract: ${summary.final_report_contract.status}`);
    if (summary.final_report_contract.blocker) {
        lines.push(`  Reason: ${summary.final_report_contract.blocker}`);
    }
    appendFinalCloseout(lines, summary.task_id, summary.final_closeout);
    lines.push('FinalReportOrder:');
    for (const [index, entry] of summary.final_report_contract.required_order.entries()) {
        countNextStepWork('visit:task-audit-summary-renderers:event:658');
        const suffix = entry === 'implementation summary' ? ` (include ${summary.final_report_contract.implementation_summary_requirements.join(', ')})` : '';
        lines.push(`  ${index + 1}. ${entry}${suffix}`);
    }
}

export function formatTaskAuditSummaryText(summary: TaskAuditSummaryResult): string {
    const lines: string[] = [];

    lines.push(`Task: ${summary.task_id}`);
    lines.push(`Status: ${summary.status}`);
    lines.push(`Events: ${summary.events_count}`);
    lines.push(`Integrity: ${summary.integrity_status}`);
    if (summary.first_event_utc) lines.push(`FirstEvent: ${summary.first_event_utc}`);
    if (summary.last_event_utc) lines.push(`LastEvent: ${summary.last_event_utc}`);

    lines.push('');
    lines.push('Gates:');
    for (const gate of summary.gates) {
        const marker = gate.status === 'PASS' ? '[+]' : gate.status === 'FAIL' ? '[X]' : '[ ]';
        const ts = gate.timestamp_utc ? ` (${gate.timestamp_utc})` : '';
        lines.push(`  ${marker} ${gate.gate}${ts}`);
    }

    lines.push('');
    lines.push(`ChangedFiles: ${summary.changed_files_count}`);
    for (const file of summary.changed_files) {
        lines.push(`  - ${file}`);
    }

    const activeReviews = getOrderedRequiredReviewTypes(summary);
    if (activeReviews.length > 0) {
        lines.push('');
        lines.push(`RequiredReviews: ${activeReviews.join(', ')}`);
    }

    if (summary.scope_category) {
        lines.push(`ScopeCategory: ${summary.scope_category}`);
    }

    if (summary.task_cycle_diagnostics && summary.task_cycle_diagnostics.status !== 'NONE') {
        lines.push(`TaskCycleDiagnostics: ${summary.task_cycle_diagnostics.visible_summary_line}`);
    }

    lines.push(`TaskModeAuthorization: ${formatTaskModeAuthorizationSummary(summary.final_closeout.implementation_summary)}`);
    lines.push(`TaskModeAuthorizationSnapshot: ${formatAuthorizationScopeSnapshot(summary.final_closeout.implementation_summary)}`);
    lines.push(`CurrentAuditedChangedFiles: ${summary.changed_files_count}`);
    lines.push(`PreflightChangedLines: ${summary.final_closeout.implementation_summary.change_metrics?.preflight_changed_lines_total ?? summary.changed_lines_total}`);
    lines.push(`FinalTrackedChangedLines: ${formatFinalTrackedChangedLines(summary.final_closeout.implementation_summary)}`);
    lines.push(`LateEvidenceFiles: ${formatLateEvidenceFiles(summary.final_closeout.implementation_summary)}`);

    appendReviews(lines, summary);

    if (summary.profile_review_decisions) {
        appendProfileReviewDecisions(lines, summary.profile_review_decisions);
    }

    appendEvidence(lines, summary.evidence);

    if (summary.blockers.length > 0) {
        lines.push('');
        lines.push('Blockers:');
        for (const b of summary.blockers) {
            lines.push(`  [!] ${b.gate}: ${b.reason}`);
        }
    }

    if (summary.point_in_time_snapshot.status !== 'STABLE') {
        appendPointInTimeSnapshot(lines, summary.point_in_time_snapshot);
    }

    appendFinalReport(lines, summary);

    return lines.join('\n');
}
