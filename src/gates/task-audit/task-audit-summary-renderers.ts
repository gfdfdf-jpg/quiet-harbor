import { countNextStepWork } from '../../core/next-step-measurement';
import {
    buildAgentReportBlock,
    getAgentReportMessages
} from '../../cli/commands/cli-format-output';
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
import { formatReviewResultStatus } from './task-audit-summary-final-report';
import { getReviewIntegrityAttestation, type ReviewIntegrityAttestation } from './task-audit-summary-renderer-common';
import type { FinalCloseoutArtifact } from './task-audit-summary-types';
export { buildCommitCommandSuggestion } from './task-audit-summary-commit-suggestion';
export { formatFinalUserReport } from './task-audit-summary-final-report';
export { formatTaskAuditSummaryText } from './task-audit-summary-text-output';

function buildLocalizedCloseoutReviewMode(
    closeout: FinalCloseoutArtifact,
    reviewIntegrityAttestation: ReviewIntegrityAttestation
): string {
    const reportMessages = getAgentReportMessages();
    let trustPrefix: string;
    if (
        reviewIntegrityAttestation.status === 'INDEPENDENT_REVIEW_ATTESTED' &&
        reviewIntegrityAttestation.completion_review_attested
    ) {
        trustPrefix = reportMessages.summaries.independentReviewAttested;
    } else if (
        reviewIntegrityAttestation.status === 'NO_REVIEW_REQUIRED' ||
        reviewIntegrityAttestation.completion_review_attestation_not_required
    ) {
        trustPrefix = reportMessages.summaries.noRequiredReview;
    } else {
        trustPrefix = `review integrity=${reviewIntegrityAttestation.status}`;
    }
    const reviewResults = Object.entries(closeout.implementation_summary.review_verdicts)
        .map(([reviewType, verdict]) => (countNextStepWork('visit:task-audit-summary-renderers:event:44'), `${reviewType}=${formatReviewResultStatus(verdict)}`));
    if (reviewResults.length === 0) {
        return trustPrefix;
    }
    return `${trustPrefix}; review results: ${reviewResults.join(', ')}`;
}

function buildLocalizedOptionalSkillsSummary(
    closeout: FinalCloseoutArtifact
): string | null {
    const reportMessages = getAgentReportMessages();
    const summary = closeout.optional_skills;
    if (!summary) {
        return null;
    }
    const visibleSummaryLine = String(summary.visible_summary_line || '').trim();
    const reasonMatch = visibleSummaryLine.match(/(?:\(|,\s*)reason:\s*([^)]+)\)\s*$/i);
    const reasonValue = reasonMatch?.[1]?.trim() || null;
    const reasonSuffix = reasonValue
        ? ` (${reportMessages.summaries.reason}: ${reasonValue})`
        : '';
    if (summary.decision === 'selected_installed_skills' && summary.selected_skill_ids.length > 0) {
        if (summary.post_diff_self_check === true && visibleSummaryLine) {
            return visibleSummaryLine.replace(/^Optional skills:\s*/i, '');
        }
        if (summary.used_skill_ids.length === 0) {
            const selectedDetails = `${reportMessages.summaries.selected}: ${summary.selected_skill_ids.join(', ')}`;
            return `${reportMessages.summaries.noneUsed} (${selectedDetails}${reasonValue ? `, ${reportMessages.summaries.reason}: ${reasonValue}` : ''})`;
        }
        if (summary.used_skill_ids.length !== summary.selected_skill_ids.length) {
            return `${summary.used_skill_ids.join(', ')}${reasonSuffix}`;
        }
        return `${reportMessages.summaries.selected}: ${summary.selected_skill_ids.join(', ')}`;
    }
    if (summary.decision === 'recommended_missing_packs' && summary.recommended_missing_pack_ids.length > 0) {
        return `${reportMessages.summaries.recommendedPacks}: ${summary.recommended_missing_pack_ids.join(', ')}`;
    }
    if (summary.decision === 'as_is') {
        return `${reportMessages.summaries.noAdditionalSkills}${summary.as_is_reason ? ` (${summary.as_is_reason})` : ''}`;
    }
    if (summary.decision === 'unavailable' || summary.decision === 'invalidated') {
        return `${reportMessages.summaries.unavailable}${reasonSuffix}`;
    }
    if (visibleSummaryLine) {
        return visibleSummaryLine.replace(/^Optional skills:\s*/i, '');
    }
    return summary.visible_summary_line;
}

function isCommitCommandSuggestion(value: string): boolean {
    const trimmed = String(value || '').trim();
    return /^git\s+commit\s+-m\s+"/u.test(trimmed)
        || /\bgarda(?:\.js)?\s+gate\s+human-commit\b/u.test(trimmed)
        || /\bhuman-commit\s+--operator-confirmed\s+yes\b/u.test(trimmed);
}

function formatTaskCompletionLine(closeout: FinalCloseoutArtifact): string {
    const profileText = closeout.implementation_summary.active_profile
        ? `profile=${closeout.implementation_summary.active_profile}`
        : 'profile=unknown';
    const pathModeText = closeout.implementation_summary.path_mode || 'unknown';
    const reviewResults = Object.entries(closeout.implementation_summary.review_verdicts)
        .map(([reviewType, verdict]) => (countNextStepWork('visit:task-audit-summary-renderers:event:259'), `\`${reviewType}: ${formatReviewResultStatus(verdict)}\``));
    const reviewResultText = reviewResults.length > 0 ? reviewResults.join(', ') : '`none required`';
    const docsUpdatedText = closeout.implementation_summary.docs_updated ? '`yes`' : '`no`';
    return (
        `Task \`${closeout.task_id}\` completed in \`${profileText}\`, \`path mode=${pathModeText}\`. ` +
        `Review result status: ${reviewResultText}. Docs updated: ${docsUpdatedText}.`
    );
}

function appendReviews(lines: string[], closeout: FinalCloseoutArtifact): void {
    const reviewAttemptSummaryLine = getReviewAttemptSummaryLine(closeout.review_attempt_summary);
    if (reviewAttemptSummaryLine) {
        lines.push(reviewAttemptSummaryLine);
    }
    appendReviewFindingsAuditLines(lines, closeout.review_findings_audit);
    if (closeout.review_coverage_summary) {
        lines.push(closeout.review_coverage_summary.visible_summary_line);
        for (const entry of closeout.review_coverage_summary.entries) {
            countNextStepWork('visit:task-audit-summary-renderers:event:308');
            lines.push(
                `Review coverage ${entry.review_type}: status=${entry.status}; ` +
                `mode=${entry.review_execution_mode || 'legacy_unknown'}; ` +
                `obligations=${entry.completed_obligation_count}/${entry.obligation_count}; ` +
                `omitted=${entry.omitted_obligation_ids.join(',') || 'none'}; ` +
                `violations=${entry.violations.join(',') || 'none'}.`
            );
        }
    }

    if (closeout.review_timing_audit?.visible_summary_line) {
        lines.push(closeout.review_timing_audit.visible_summary_line);
    }
}

function appendCommitGuidance(lines: string[], commitSuggestion: string, commitQuestion: string): void {
    if (isCommitCommandSuggestion(commitSuggestion)) {
        lines.push('Suggested commit command:');
        lines.push('```bash');
        lines.push(commitSuggestion);
        lines.push('```');
        lines.push('');
        lines.push(commitQuestion);
    } else {
        lines.push('Commit guidance:');
        lines.push(commitSuggestion);
        if (commitQuestion) {
            lines.push(commitQuestion);
        }
    }
}

export function formatFinalCloseoutMarkdown(closeout: FinalCloseoutArtifact): string {
    const reviewIntegrityAttestation = getReviewIntegrityAttestation(closeout);
    const taskCompletionLine = formatTaskCompletionLine(closeout);

    const lines: string[] = ['## Review Integrity Attestation'];
    for (const entry of reviewIntegrityAttestation.final_report_lines) {
        lines.push(`- ${entry}`);
    }
    if (reviewIntegrityAttestation.observed_issues.length > 0) {
        lines.push('- Observed review evidence issues:');
        for (const issue of reviewIntegrityAttestation.observed_issues) {
            lines.push(`  - ${issue}`);
        }
    }

    lines.push('');
    lines.push(taskCompletionLine);
    lines.push(`Task-mode authorization: ${formatTaskModeAuthorizationSummary(closeout.implementation_summary)}.`);
    lines.push(`Task-mode authorization snapshot: ${formatAuthorizationScopeSnapshot(closeout.implementation_summary)}.`);
    lines.push(
        `Current audited changed files: ${closeout.implementation_summary.changed_files_count}.`
    );
    lines.push(`Preflight changed lines: ${closeout.implementation_summary.change_metrics?.preflight_changed_lines_total ?? closeout.implementation_summary.changed_lines_total}.`);
    lines.push(`Final tracked changed lines: ${formatFinalTrackedChangedLines(closeout.implementation_summary)}.`);
    lines.push(`Late evidence files: ${formatLateEvidenceFiles(closeout.implementation_summary)}.`);

    lines.push(...buildOptionalSkillsAndTrustLines(closeout, reviewIntegrityAttestation));

    appendReviews(lines, closeout);

    lines.push(...buildWorkflowLines(closeout.workflow, 'Full-suite timeout warnings'));

    if (
        closeout.workflow?.workflow_config_audit
        && closeout.workflow.workflow_config_audit.status !== 'none'
    ) {
        lines.push(closeout.workflow.workflow_config_audit.visible_summary_line);
    }

    if (closeout.project_memory?.visible_summary_line) {
        lines.push(closeout.project_memory.visible_summary_line);
    }
    if (closeout.orchestrator_defect_capture) {
        lines.push(closeout.orchestrator_defect_capture.visible_summary_line);
        for (const record of closeout.orchestrator_defect_capture.records) {
            countNextStepWork('visit:task-audit-summary-renderers:event:351');
            lines.push(
                `Orchestrator defect ${record.defect_id || 'unknown'}: status=${record.status}; `
                + `resolution=${record.resolution || 'missing'}; `
                + `problem_record=${record.problem_record_id || 'missing'}; `
                + `follow_up=${record.follow_up_task_id || 'missing'}.`
            );
        }
    }
    lines.push(...buildClosingLines(closeout, closeout.task_id));
    lines.push('');
    lines.push(buildAgentReportBlock({
        context: 'task_closeout',
        assistantLanguage: closeout.agent_report?.assistant_language || null,
        assistantLanguageConfirmed: closeout.agent_report?.assistant_language_confirmed ?? null,
        profileSummary: closeout.implementation_summary.active_profile,
        reviewModeSummary: buildLocalizedCloseoutReviewMode(closeout, reviewIntegrityAttestation),
        optionalSkillsSummary: buildLocalizedOptionalSkillsSummary(closeout),
        mandatoryFullSuiteEnabled: closeout.workflow?.mandatory_full_suite_enabled ?? null,
        nextTaskPrompt: closeout.agent_report?.next_task_command || null,
        latestUpdateNotice: closeout.agent_report?.latest_update_notice || null
    }));

    lines.push('');
    appendCommitGuidance(lines, closeout.commit_command_suggestion, closeout.commit_question);

    return lines.join('\n');
}
