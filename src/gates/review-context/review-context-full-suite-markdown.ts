import type { TaskValidationPlan } from '../../core/task-validation-plan';
import { REVIEWER_MISSING_FOCUSED_TEST_GUIDANCE } from '../../core/templates';
import type { ReviewContextFullSuiteValidationEvidence } from './review-context-full-suite-values';

function buildValidationPlanLines(plan: TaskValidationPlan): string[] {
    const lines = [
        '- Task-local validation plan (process identity is mechanical; relevance and assertions require this lane\'s independent review):'
    ];
    for (const [index, invocation] of plan.descriptor.invocations.entries()) {
        lines.push(`  - Command ${index + 1}: ${JSON.stringify([invocation.executable, ...invocation.argv])}`);
        for (const target of plan.targets.filter(target => target.invocation === index))
            lines.push(`    - ${target.path} (sha256=${target.sha256}; ${target.association} mapping=${JSON.stringify(target.selector)}${target.reason ? `; ${target.reason}` : ''})`);
    }
    for (const support of plan.support)
        lines.push(`  - ${support.role}: ${support.path} (sha256=${support.sha256}) supports ${support.targets.join(', ')}`);
    lines.push('- Review every invocation and target against the task criteria, runner/config and changed tests. A zero exit or a recognized adapter is not a semantic verdict. Resolve missing/skipped/zero-case adapter findings in this existing review lane.');
    return lines;
}

/** What this lane may demand depends on whether the suite ran before it and on the configured placement. */
function buildReviewerInstructionLines(evidence: ReviewContextFullSuiteValidationEvidence): string[] {
    const lines: string[] = [];
    if (
        evidence.required_for_review === true
        && (evidence.status === 'PASSED' || evidence.status === 'WARNED')
        && evidence.command
        && evidence.cycle_binding_valid === true
    ) {
        lines.push(
            '- Reviewer instruction: Garda already ran the task tests for this cycle (see the command and result above); do not run tests yourself; if you doubt coverage, report a finding. Compare the selectors and executed cases with every changed test and acceptance criterion. Report exclusions or missing deliverables; do not equate test source or Mockito verification statements with execution evidence.'
        );
    } else {
        lines.push('- Reviewer instruction: Do not run tests yourself. Report concrete coverage gaps as findings.');
    }
    lines.push(`- ${REVIEWER_MISSING_FOCUSED_TEST_GUIDANCE}`);
    lines.push('- For validation, never invoke Garda or write task-owned validation logs.');
    if (
        evidence.enabled === true
        && evidence.required_for_review === false
        && evidence.placement === 'after_compile_before_reviews'
    ) {
        lines.push(
            '- Reviewer note: the current hash-bound compiled docs-only scope does not require an executed pre-review suite. ' +
            'Completion still requires the gate-owned not-required artifact.'
        );
    }
    if (
        evidence.enabled === true
        && evidence.required_for_review === false
        && evidence.placement === 'before_test_review'
        && evidence.review_type !== 'test'
    ) {
        lines.push(
            `- Reviewer note: before_test_review placement reserves task-test evidence for the test review; this ${evidence.review_type} ` +
            'review must not demand pre-review task-test evidence or run it manually.'
        );
    }
    if (
        evidence.enabled === true
        && evidence.required_for_review === false
        && evidence.placement === 'before_completion'
    ) {
        lines.push(
            '- Reviewer note: before_completion placement does not require pre-review task-test evidence; do not demand or rerun the task tests ' +
            'for this review because completion still enforces task test validation later.'
        );
    }
    return lines;
}

export function buildFullSuiteValidationEvidenceMarkdown(evidence: ReviewContextFullSuiteValidationEvidence): string[] {
    const lines = [
        '## Task-test validation evidence',
        `- Required before this review: ${evidence.required_for_review ? 'yes' : 'no'}`,
        `- Placement: ${evidence.placement || 'unknown'}`,
        `- Evidence artifact: ${evidence.artifact_path || 'unavailable'}`,
        `- Evidence sha256: ${evidence.artifact_sha256 || 'unavailable'}`,
        `- Artifact freshness: ${evidence.artifact_freshness}`,
        `- Status: ${evidence.status || 'unavailable'}`,
        `- Enabled: ${evidence.enabled == null ? 'unknown' : String(evidence.enabled)}`,
        `- Command: ${evidence.command || 'unavailable'}`,
        `- Exit code: ${evidence.exit_code == null ? 'unknown' : String(evidence.exit_code)}`,
        `- Timed out: ${evidence.timed_out == null ? 'unknown' : String(evidence.timed_out)}`,
        `- Duration: ${evidence.duration_human || 'unavailable'}${evidence.duration_ms == null ? '' : ` (${evidence.duration_ms} ms)`}`,
        `- Output artifact: ${evidence.output_artifact_path
            || (evidence.output_retention?.raw_output_retained === false
                ? 'intentionally omitted for clean success retention policy'
                : 'unavailable')}`,
        `- Matches current preflight: ${evidence.matches_current_preflight == null ? 'unknown' : String(evidence.matches_current_preflight)}`,
        `- Compile gate artifact: ${evidence.compile_gate_artifact_path || 'unavailable'}`,
        `- Compile gate timestamp: ${evidence.compile_gate_timestamp_utc || 'unavailable'}`,
        `- Compile gate status: ${evidence.compile_gate_status || 'unavailable'}`,
        `- Matches current compile gate: ${evidence.matches_current_compile_gate == null ? 'unknown' : String(evidence.matches_current_compile_gate)}`,
        `- Cycle binding valid: ${evidence.cycle_binding_valid == null ? 'unknown' : String(evidence.cycle_binding_valid)}`
    ];
    for (const attempt of evidence.report_attempts ?? []) {
        lines.push(`- Retained report attempt ${attempt.attempt}: ${attempt.output_path} (sha256=${attempt.output_sha256}). `
            + 'Inspect report_capture.reports content_base64; these are retained bytes, independent of later mutable output files.');
    }
    if (evidence.validation_plan) {
        for (const line of buildValidationPlanLines(evidence.validation_plan)) lines.push(line);
    }
    if (evidence.task_test_adapter_reports?.length) lines.push(`- Optional adapter captures: ${evidence.task_test_adapter_reports.length}. Inspect task_test_adapter_reports retained content_base64 and findings, including skipped/failed/zero-case observations; process success is checked separately.`);
    for (const [index, capture] of (evidence.task_test_adapter_reports ?? []).entries()) {
        for (const report of capture.reports) {
            lines.push(`  - task_test_adapter_reports[${index}] ${JSON.stringify(report.observation.identity.path)} `
                + `(sha256=${report.observation.identity.sha256}, execution_ids=${JSON.stringify(capture.execution_ids ?? [])}). `
                + 'Decode the retained XML to check individual test cases. Do not rely on mutable report files.');
        }
    }
    lines.push(...buildReviewerInstructionLines(evidence));
    if (evidence.mismatch_reason) {
        lines.push(`- Mismatch reason: ${evidence.mismatch_reason}`);
    }
    lines.push('- Compact summary:');
    if (evidence.compact_summary.length === 0) {
        lines.push('  - none');
    } else {
        for (const summaryLine of evidence.compact_summary) {
            lines.push(`  - ${summaryLine}`);
        }
    }
    if (evidence.output_retention) {
        lines.push(
            `- Output retention: retained=${String(evidence.output_retention.raw_output_retained)}; `
            + `reason=${String(evidence.output_retention.retention_reason || 'unknown')}; `
            + `sha256=${String(evidence.output_retention.raw_output_sha256 || 'null')}; `
            + `lines=${String(evidence.output_retention.raw_output_line_count || 0)}; `
            + `chars=${String(evidence.output_retention.raw_output_char_count || 0)}`
        );
    }
    if (evidence.violations.length > 0) {
        lines.push('- Violations:');
        for (const violation of evidence.violations) {
            lines.push(`  - ${violation}`);
        }
    }
    if (evidence.warnings.length > 0) {
        lines.push('- Warnings:');
        for (const warning of evidence.warnings) {
            lines.push(`  - ${warning}`);
        }
    }
    return lines;
}
