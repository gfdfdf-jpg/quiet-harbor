import { countNextStepWork, countNextStepArrayCopy } from '../../core/next-step-measurement';
import { OPEN_LOW_REVIEW_FINDINGS_RECHECK_MARK } from '../../core/task-md-table';
import { formatReviewerProviderModel } from '../../gate-runtime/review/reviewer-provider-model';
import type { FinalCloseoutArtifact } from './task-audit-summary';
import {
    getReviewIntegrityAttestation,
    type ReviewIntegrityAttestation,
    type ReviewTimingAuditEntry
} from './task-audit-summary-renderer-common';
const MAX_FINAL_USER_REPORT_FINDING_PREVIEW = 10;
const MAX_FINAL_USER_REPORT_INLINE_CHARACTERS = 1_000;
const MAX_FINAL_USER_REPORT_REVIEW_COMPONENT_CHARACTERS = 384;

interface FinalUserReportSection {
    preview: string[];
    totalEntries: number;
}

function createFinalUserReportSection(): FinalUserReportSection {
    return { preview: [], totalEntries: 0 };
}

/** Preview entries are stored escaped; `gardaSuffix` is Garda's own markup (e.g. ` -> <follow-up id>`) appended after escaping. */
function appendFinalUserReportSectionEntry(
    section: FinalUserReportSection,
    buildEntry: () => string,
    gardaSuffix: () => string = () => ''
): void {
    section.totalEntries += 1;
    if (section.preview.length < MAX_FINAL_USER_REPORT_FINDING_PREVIEW) {
        section.preview.push(formatFinalUserReportInlineText(buildEntry()) + gardaSuffix());
    }
}

function normalizeBoundedFinalUserReportInlineText(
    value: unknown,
    maxCharacters: number = MAX_FINAL_USER_REPORT_INLINE_CHARACTERS
): string {
    const rawText = String(value ?? '');
    const omittedCharacterCount = Math.max(
        0,
        rawText.length - maxCharacters
    );
    const normalizedText = rawText
        .slice(0, maxCharacters)
        .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
    return omittedCharacterCount > 0
        ? normalizedText + `... (${omittedCharacterCount} more character(s); see machine-readable closeout evidence.)`
        : normalizedText;
}

function formatFinalUserReportInlineText(value: unknown): string {
    const boundedText = normalizeBoundedFinalUserReportInlineText(value);
    const inlineText = boundedText
        .replace(/\\/gu, '\\\\')
        .replace(/\b([a-z][a-z0-9+.-]{1,31}):(?=\/\/)/giu, '$1\\:')
        .replace(
            /\b([a-z0-9.!#$%&'*+/=?^_`{|}~-]+)@((?:[a-z0-9-]+\.)+[a-z]{2,63})\b/giu,
            '$1\\@$2'
        )
        .replace(/\bwww\.(?=[a-z0-9])/giu, 'www\\.')
        .replace(/&/gu, '&amp;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
        .replace(/([`*_[\]!|~])/gu, '\\$1');
    return inlineText
        .replace(/^([#+\-=])/u, '\\$1')
        .replace(/^(\d{1,9})([.)])(?=\s)/u, '$1\\$2');
}

/** A prelaunch wait shorter than this is ordinary launch overhead and stays out of the report line. */
const MIN_REPORTED_PRELAUNCH_WAIT_MS = 60_000;

// A blocking reviewer launch records delegation start only after the reviewer returned, so the
// reviewer work time runs from the prepared launch (the same anchor as the output timing checks).
function preparedLaunchDurationMs(entry: ReviewTimingAuditEntry): number | null | undefined {
    const preparedMs = parseReviewTimingAuditTimestamp(entry.launch_prepared_at_utc);
    const recordedMs = parseReviewTimingAuditTimestamp(entry.review_result_recorded_at_utc);
    return preparedMs != null && recordedMs != null && recordedMs >= preparedMs
        ? recordedMs - preparedMs
        : entry.delegation_to_result_ms;
}

/**
 * The active reviewer time runs from the recorded delegation start to the recorded launch completion when the
 * reviewer output was not written before that delegation start. Time between the prepared launch and that
 * delegation start (waiting, a failed earlier provider, a retry) is reported separately, never as review time.
 */
function formatReviewerWorkDuration(entry: ReviewTimingAuditEntry): string {
    const delegatedMs = parseReviewTimingAuditTimestamp(entry.delegation_started_at_utc);
    const completedMs = parseReviewTimingAuditTimestamp(entry.launch_completed_at_utc);
    const outputMs = parseReviewTimingAuditTimestamp(entry.review_output_source_mtime_utc);
    if (delegatedMs == null || completedMs == null || completedMs < delegatedMs || (outputMs != null && outputMs < delegatedMs)) {
        return formatDurationMsAsMinutesSeconds(preparedLaunchDurationMs(entry));
    }
    const active = formatDurationMsAsMinutesSeconds(completedMs - delegatedMs);
    const preparedMs = parseReviewTimingAuditTimestamp(entry.launch_prepared_at_utc);
    const waitMs = preparedMs != null && delegatedMs >= preparedMs ? delegatedMs - preparedMs : null;
    return waitMs != null && waitMs >= MIN_REPORTED_PRELAUNCH_WAIT_MS
        ? `${active} active, ${formatDurationMsAsMinutesSeconds(waitMs)} waiting before delegation`
        : active;
}

function formatDurationMsAsMinutesSeconds(durationMs: number | null | undefined): string {
    if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) {
        return 'unknown';
    }
    const totalSeconds = Math.floor(durationMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

function parseReviewTimingAuditTimestamp(value: string | null | undefined): number | null {
    const text = String(value || '').trim();
    if (!text) {
        return null;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
}

function getReviewTimingAuditSortTimestamp(entry: ReviewTimingAuditEntry): number {
    return parseReviewTimingAuditTimestamp(entry.review_result_recorded_at_utc)
        ?? parseReviewTimingAuditTimestamp(entry.review_output_source_mtime_utc)
        ?? parseReviewTimingAuditTimestamp(entry.invocation_attested_at_utc)
        ?? parseReviewTimingAuditTimestamp(entry.launch_completed_at_utc)
        ?? parseReviewTimingAuditTimestamp(entry.launched_at_utc)
        ?? parseReviewTimingAuditTimestamp(entry.delegation_started_at_utc)
        ?? parseReviewTimingAuditTimestamp(entry.launch_prepared_at_utc)
        ?? Number.NEGATIVE_INFINITY;
}

function selectPreferredFinalUserReportTimingEntries(
    timingEntries: readonly ReviewTimingAuditEntry[],
    reviewType: string,
    limit: number
): { entries: ReviewTimingAuditEntry[]; totalEligibleEntries: number; latest: ReviewTimingAuditEntry | null } {
    const selected: Array<{ entry: ReviewTimingAuditEntry; index: number }> = [];
    let totalEligibleEntries = 0;
    // The newest fresh attempt is the review the lane accepted (a kept review stands for it).
    let latest: ReviewTimingAuditEntry | null = null;
    for (let index = 0; index < timingEntries.length; index += 1) {
        countNextStepWork('visit:task-audit-summary-final-report:event:105');
        const entry = timingEntries[index];
        if (entry.review_type !== reviewType || entry.reused_existing_review) {
            continue;
        }
        totalEligibleEntries += 1;
        if (!latest || getReviewTimingAuditSortTimestamp(entry) >= getReviewTimingAuditSortTimestamp(latest)) latest = entry;
        if (limit <= 0) {
            continue;
        }
        const insertionIndex = selected.findIndex((candidate) => (
            getReviewTimingAuditSortTimestamp(entry) < getReviewTimingAuditSortTimestamp(candidate.entry)
            || (
                getReviewTimingAuditSortTimestamp(entry) === getReviewTimingAuditSortTimestamp(candidate.entry)
                && index < candidate.index
            )
        ));
        if (insertionIndex < 0) {
            selected.push({ entry, index });
        } else {
            selected.splice(insertionIndex, 0, { entry, index });
        }
        if (selected.length > limit) {
            selected.pop();
        }
    }
    return {
        entries: selected.map(({ entry }) => entry),
        totalEligibleEntries,
        latest
    };
}

export function formatReviewResultStatus(value: string): string {
    const text = String(value || '').trim();
    if (!text) {
        return 'unknown';
    }
    if (/\bPASSED\b/iu.test(text)) {
        return 'findings-satisfied';
    }
    if (/\bFAILED\b/iu.test(text)) {
        return 'findings-unsatisfied';
    }
    return text.toLowerCase();
}

function formatHumanReviewOutcome(value: string): string {
    const text = String(value || '').trim();
    if (/\bPASSED\b/iu.test(text)) {
        return 'passed';
    }
    if (/\bFAILED\b/iu.test(text)) {
        return 'failed';
    }
    return text ? text.toLowerCase() : 'unknown';
}

function buildUnescapedFinalUserReportReviewLine(
    reviewType: string,
    verdict: string,
    timingEntries: readonly ReviewTimingAuditEntry[],
    closeout: FinalCloseoutArtifact
): string {
    const boundedReviewType = normalizeBoundedFinalUserReportInlineText(
        reviewType,
        MAX_FINAL_USER_REPORT_REVIEW_COMPONENT_CHARACTERS
    );
    const boundedVerdict = normalizeBoundedFinalUserReportInlineText(
        verdict,
        MAX_FINAL_USER_REPORT_REVIEW_COMPONENT_CHARACTERS
    );
    const lane = closeout.review_findings_audit?.lanes.find((entry) => entry.review_type === reviewType);
    const hasUnmaterializedRequiredFollowUp = lane?.findings.some((finding) => (
        finding.action === 'create_follow_up'
        && (!finding.follow_up_task_id || finding.materialization_status !== 'MATERIALIZED')
    ));
    const hasMaterializedRequiredFollowUp = lane?.findings.some((finding) => (
        finding.action === 'create_follow_up'
        && !!finding.follow_up_task_id
        && finding.materialization_status === 'MATERIALIZED'
    ));
    const normalizedVerdict = /\bFAILED\b/iu.test(boundedVerdict)
        || (lane?.remaining_blocker_ids.length || 0) > 0
        || hasUnmaterializedRequiredFollowUp
        ? 'failed'
        : hasMaterializedRequiredFollowUp
            ? 'passed with follow-up'
            : formatHumanReviewOutcome(boundedVerdict);
    const recordedAttemptSummary = closeout.review_attempt_summary?.review_types
        .find((entry) => entry.review_type === reviewType);
    const recordedAttemptCount = recordedAttemptSummary?.total_attempts;
    const timingSelection = selectPreferredFinalUserReportTimingEntries(
        timingEntries,
        reviewType,
        recordedAttemptCount == null
            ? MAX_FINAL_USER_REPORT_FINDING_PREVIEW
            : Math.min(recordedAttemptCount, MAX_FINAL_USER_REPORT_FINDING_PREVIEW)
    );
    const attemptCount = recordedAttemptCount ?? timingSelection.totalEligibleEntries;
    const authenticatedTimedCount = Math.min(attemptCount, timingSelection.totalEligibleEntries);
    const durations = countNextStepArrayCopy('visit:task-audit-summary-final-report:copy:204', timingSelection.entries
        .slice(0, attemptCount))
        .map((entry) => (countNextStepWork('visit:task-audit-summary-final-report:event:204'), formatReviewerWorkDuration(entry)));
    const omittedDurationCount = Math.max(0, authenticatedTimedCount - durations.length);
    if (omittedDurationCount > 0) {
        durations.push(`${omittedDurationCount} more duration(s); see machine-readable closeout evidence`);
    }
    const missingDurationCount = Math.max(0, attemptCount - authenticatedTimedCount);
    if (missingDurationCount > 0) {
        durations.push(missingDurationCount === 1 ? 'unknown' : `unknown x${missingDurationCount}`);
    }
    const durationSuffix = durations.length > 0 ? ` (${durations.join(' / ')})` : '';
    return `${boundedReviewType}(${attemptCount}): ${normalizedVerdict}${durationSuffix}`
        + formatReviewerProviderModelSuffix(timingSelection.entries, timingSelection.latest);
}

/**
 * Distinct declared reviewer provider/model values of the shown attempts in round order, always including the
 * accepted (newest) attempt even when the preview of the oldest attempts leaves it out; none declared keeps the line
 * unchanged. When only some rounds declared a reviewer, the other rounds stay visibly unrecorded instead of being
 * attributed to a declared provider of another round.
 */
function formatReviewerProviderModelSuffix(entries: readonly ReviewTimingAuditEntry[],
    accepted: ReviewTimingAuditEntry | null): string {
    const shown = accepted && !entries.includes(accepted) ? [...entries, accepted] : entries;
    if (!shown.some((entry) => formatReviewerProviderModel(entry))) return '';
    const labels: string[] = [];
    for (const entry of shown) {
        const label = formatReviewerProviderModel(entry) || formatUnrecordedReviewerProvider(entry);
        if (!labels.includes(label)) labels.push(label);
    }
    return `; reviewer: ${labels.map((label) => normalizeBoundedFinalUserReportInlineText(
        label, MAX_FINAL_USER_REPORT_REVIEW_COMPONENT_CHARACTERS)).join(' / ')}`;
}

/** Names the reviewer agent of a round without declared provider metadata; the provider itself stays unknown. */
function formatUnrecordedReviewerProvider(entry: ReviewTimingAuditEntry): string {
    const agent = /^agent:([^:\s]+):/u.exec(String(entry.reviewer_identity || ''))?.[1];
    return agent ? `provider unrecorded (agent ${agent})` : 'provider unrecorded';
}

function buildReviewTimingWarning(closeout: FinalCloseoutArtifact, attestation: ReviewIntegrityAttestation): string {
    const hasSuspiciousEntry = (closeout.review_timing_audit?.entries || [])
        .some((entry) => (countNextStepWork('visit:task-audit-summary-final-report:event:220'), !entry.reused_existing_review && entry.hidden_timing_status === 'DISTRUSTED'));
    if (hasSuspiciousEntry) {
        return 'WARNING: review accepted, but timing looked unusual; operator may double-check.';
    }
    if (attestation.completion_allowed !== true || attestation.status === 'DEGRADED_OR_UNVERIFIABLE') {
        if (isInapplicableAggregateParentReviewObservation(closeout, attestation)) {
            return `Direct parent reviews: not applicable; ${attestation.observed_issues.length} observation(s) on earlier `
                + 'parent review artifacts do not affect the child acceptance.';
        }
        return `WARNING: review evidence is degraded or unverifiable. ${attestation.reason}`;
    }
    return 'none';
}

/**
 * A decomposed parent requires no direct review: its acceptance rests on child SOURCE provenance. Observations on its
 * own earlier review artifacts are then inapplicable, unless they report missing, corrupt or fabricated evidence.
 */
function isInapplicableAggregateParentReviewObservation(closeout: FinalCloseoutArtifact, attestation: ReviewIntegrityAttestation): boolean {
    return Boolean(closeout.aggregate_acceptance)
        && attestation.enforcement_mode === 'ADVISORY'
        && attestation.required_review_count === 0
        && attestation.completion_allowed === true
        && attestation.missing_or_unverifiable_artifacts_observed !== true
        && attestation.fabricated_artifacts_observed !== true;
}

function formatAggregateAcceptanceLines(closeout: FinalCloseoutArtifact): string[] {
    const acceptance = closeout.aggregate_acceptance;
    if (!acceptance) return [];
    const accepted = acceptance.accepted_children.map((child) => child.basis === 'commit'
        ? `${child.task_id} (commit ${child.commit_sha.slice(0, 12)})`
        : `${child.task_id} (${child.basis === 'native-completion' ? 'native DONE' : 'audited no-op'})`);
    const acceptedIds = new Set(acceptance.accepted_children.map((child) => child.task_id));
    const pending = acceptance.child_task_ids.filter((taskId) => !acceptedIds.has(taskId));
    const lines = [
        '',
        'Child acceptance:',
        `Status: ${acceptance.status === 'ACCEPTED' ? 'accepted' : 'incomplete'}`,
        `Accepted children: ${accepted.length > 0 ? accepted.join(', ') : 'none proven'}`
    ];
    if (acceptance.status !== 'ACCEPTED' && pending.length > 0) lines.push(`Not yet proven: ${pending.join(', ')}`);
    const nativeCompletion = acceptance.accepted_children.some(child => child.basis === 'native-completion');
    lines.push(nativeCompletion
        ? 'Basis: authenticated native child closeouts; no SOURCE, direct parent review or parent test run is claimed.'
        : 'Basis: each child\'s own completed task and SOURCE provenance; no direct parent review or parent test run is claimed.');
    return lines.map((line) => (line ? formatFinalUserReportInlineText(line) : line));
}

function buildFullSuiteResult(closeout: FinalCloseoutArtifact): string {
    const status = String(closeout.workflow?.full_suite_timeout?.status || '').trim();
    const gate = closeout.workflow?.check_results?.task_test_gate;
    // A passing artifact without a current-cycle gate pass belongs to another file version: never report it as passed.
    if (status.toUpperCase() === 'PASSED' && gate !== 'PASS') {
        return 'latest passing run is not confirmed for the current files';
    }
    if (status) {
        return status.toLowerCase();
    }
    if (closeout.aggregate_acceptance) {
        return 'no direct parent run; see child acceptance';
    }
    if (gate === 'PASS') return 'passed';
    if (gate === 'FAIL') return 'failed';
    if (closeout.workflow?.mandatory_full_suite_enabled === false) {
        return 'not required';
    }
    return 'result unavailable';
}

const CHECK_GATE_LABELS: Readonly<Record<string, string>> = {
    PASS: 'passed', FAIL: 'failed', MISSING: 'not confirmed for the current files', NOT_REQUIRED: 'not required'
};

/**
 * Build status and selected checks, apart from the task test run. A count appears only when the bounded read saw
 * every confirmed run; distinct commands are counted once, so a repeated run never adds to the count.
 */
function formatCheckResultLines(closeout: FinalCloseoutArtifact): string[] {
    const results = closeout.workflow?.check_results;
    const label = closeout.workflow?.full_suite_timeout?.task_selection === true
        ? 'Additional targeted tests (current files)'
        : 'Targeted tests (current files)';
    if (!results) return closeout.aggregate_acceptance ? [] : ['Build: result unavailable', `${label}: result unavailable`];
    const selected = results.selected_checks;
    const build = `Build: ${CHECK_GATE_LABELS[results.compile_gate] ?? 'unknown'}`;
    if (closeout.workflow?.full_suite_timeout?.task_selection === true && selected.status === 'NONE') {
        return [build];
    }
    if (closeout.cycle_binding?.no_op_event_sha256 && selected.status === 'CONFIRMED') {
        const count = selected.passed_tests;
        const detail = count && selected.count_complete ? `${count}/${count} tests`
            : selected.count_complete ? `${selected.commands.length} distinct command(s)` : 'count unavailable';
        return [build, `Targeted tests (audit): passed, ${detail}`];
    }
    const summary = selected.status === 'UNAVAILABLE' ? 'unavailable (no current authenticated binding)'
        : selected.status === 'NONE' ? 'none confirmed for the current files'
            : selected.count_complete ? `passed, ${selected.commands.length} distinct command(s)` : 'passed (count unavailable)';
    return [build, `${label}: ${summary}`];
}

function appendExceptionalFullSuiteLines(
    section: FinalUserReportSection,
    closeout: FinalCloseoutArtifact
): void {
    const timeout = closeout.workflow?.full_suite_timeout;
    if (!timeout || (
        timeout.timed_out !== true
        && timeout.warnings.length === 0
        && !timeout.forecast_warning
        && !timeout.repair_task_proposal
    )) {
        return;
    }
    appendFinalUserReportSectionEntry(section, () => timeout.visible_summary_line);
    for (const warning of timeout.warnings) {
        appendFinalUserReportSectionEntry(section, () => `Warning: ${warning}`);
    }
    if (timeout.forecast_warning) {
        appendFinalUserReportSectionEntry(section, () => `Forecast warning: ${timeout.forecast_warning}`);
    }
    const repairTaskProposal = timeout.repair_task_proposal;
    if (repairTaskProposal) {
        appendFinalUserReportSectionEntry(section, () => (
            `RepairTask: ${repairTaskProposal.suggested_task_id} - ${repairTaskProposal.title}`
        ));
    }
}

function buildReviewFindingSections(closeout: FinalCloseoutArtifact): {
    deferred: number;
    nonBlocking: FinalUserReportSection;
    followUps: FinalUserReportSection;
    blockers: FinalUserReportSection;
    residualRisks: FinalUserReportSection;
} {
    const sections = {
        deferred: 0,
        nonBlocking: createFinalUserReportSection(),
        followUps: createFinalUserReportSection(),
        blockers: createFinalUserReportSection(),
        residualRisks: createFinalUserReportSection()
    };
    const summary = closeout.review_findings_audit;
    if (!summary) {
        return sections;
    }
    const materializedFollowUpTaskIds = new Set<string>();
    for (const lane of summary.lanes) {
        const blockers = new Map<string, string>(lane.remaining_blocker_ids.map(id => [id, '']));
        const recheckMark = lane.files_changed_since_review ? OPEN_LOW_REVIEW_FINDINGS_RECHECK_MARK : '';
        for (const item of lane.findings) {
            const requiresFollowUp = item.action === 'create_follow_up';
            const hasMaterializedFollowUp = requiresFollowUp
                && !!item.follow_up_task_id
                && item.materialization_status === 'MATERIALIZED';
            const missingRequiredFollowUp = requiresFollowUp && !hasMaterializedFollowUp;
            if (missingRequiredFollowUp) {
                blockers.set(item.id, ' has no materialized follow-up');
            } else if (item.blocking || blockers.has(item.id)) {
                blockers.set(item.id, item.source_rule === 'review_follow_up_task_closure_policy.forbid_child_tasks'
                    ? ' retained in the current F task; descendant creation prohibited'
                    : '');
            } else if (item.kind === 'finding') {
                if (hasMaterializedFollowUp) sections.deferred += 1;
                appendFinalUserReportSectionEntry(sections.nonBlocking, () => (
                    `${lane.review_type}/${item.id} (${item.severity}): ${item.title || item.description}`
                    + (item.source_rule === 'review_follow_up_task_closure_policy.skip_low_findings'
                        ? ' [ignored by F-task skip-low policy]'
                        : '')
                ), () => (item.follow_up_task_id
                    ? ` -> ${formatFinalUserReportInlineText(item.follow_up_task_id)}`
                    : (summary.review_follow_up_task_closure_policy && item.severity === 'low'
                        && item.source_rule === 'review_finding_policy.findings.low'
                        ? ` -> TASK.md "Open LOW review findings"${recheckMark}`
                        : '')));
            }
            if (
                hasMaterializedFollowUp
                && !materializedFollowUpTaskIds.has(item.follow_up_task_id!)
            ) {
                materializedFollowUpTaskIds.add(item.follow_up_task_id!);
                appendFinalUserReportSectionEntry(sections.followUps, () => item.follow_up_task_id!);
            }
            if (item.kind === 'residual_risk') {
                appendFinalUserReportSectionEntry(
                    sections.residualRisks,
                    () => `${lane.review_type}/${item.id}: ${item.description}`,
                    () => (item.action === 'ignore' ? recheckMark : '')
                );
            }
        }
        for (const [id, reason] of blockers) {
            appendFinalUserReportSectionEntry(sections.blockers, () => `${lane.review_type}/${id}${reason}`);
        }
    }
    return sections;
}

function appendReviewFindingTotals(
    lines: string[],
    closeout: FinalCloseoutArtifact,
    sections: ReturnType<typeof buildReviewFindingSections>
): void {
    const attempts = closeout.review_attempt_summary;
    const findings = attempts?.findings_by_severity;
    const incompleteHistory = attempts?.review_types.some(type => type.missing_or_invalid_count > 0 || type.evidence_lost_count);
    const audit = closeout.review_findings_audit;
    if (findings) {
        const { critical, high, medium, low } = findings;
        const label = incompleteHistory ? 'Known findings (incomplete history)' : 'Findings across all rounds';
        lines.push(`${label}: ${critical + high + medium + low} (${critical}C ${high}H ${medium}M ${low}L)`);
    } else if (audit?.lanes.length) {
        const clean = !incompleteHistory && attempts && attempts.total_attempts > 0
            && audit.finding_count === 0 && audit.status === 'CLEAR'
            && attempts.review_types.every(type => type.fail_count === 0);
        lines.push(`Findings across all rounds: ${clean ? '0' : 'unavailable'}`);
    }
    if (audit?.lanes.length) {
        const incomplete = audit.status === 'INCOMPLETE' ? ' (incomplete audit)' : '';
        lines.push(`Current review items${incomplete}: blocking ${sections.blockers.totalEntries}, `
            + `deferred ${sections.deferred}, residual risks ${sections.residualRisks.totalEntries}`);
    } else if (findings) {
        lines.push('Current review items: unavailable');
    }
}

function formatFinalUserReportSectionEntries(
    section: FinalUserReportSection,
    entryLabel: string,
    emptyEntry: string = 'none'
): string[] {
    const entries = [...section.preview];
    if (section.totalEntries > section.preview.length) {
        entries.push(formatFinalUserReportInlineText(
            `${section.totalEntries - section.preview.length} more ${entryLabel}(s); `
            + 'see machine-readable closeout evidence.'
        ));
    }
    return entries.length > 0 ? entries : [emptyEntry];
}

function pushReportSection(
    lines: string[],
    title: string,
    section: FinalUserReportSection,
    entryLabel: string
): void {
    lines.push('');
    lines.push(`${title}:`);
    lines.push(...formatFinalUserReportSectionEntries(section, entryLabel));
}

function selectFinalUserReportReviewEntries(
    verdicts: Readonly<Record<string, string>>
): { preview: Array<[string, string]>; totalEntries: number } {
    const preview: Array<[string, string]> = [];
    let totalEntries = 0;
    for (const reviewType in verdicts) {
        if (!Object.prototype.hasOwnProperty.call(verdicts, reviewType)) {
            continue;
        }
        totalEntries += 1;
        const entry: [string, string] = [reviewType, verdicts[reviewType]];
        const insertionIndex = preview.findIndex(([candidate]) => reviewType.localeCompare(candidate) < 0);
        if (insertionIndex < 0) {
            preview.push(entry);
        } else {
            preview.splice(insertionIndex, 0, entry);
        }
        if (preview.length > MAX_FINAL_USER_REPORT_FINDING_PREVIEW) {
            preview.pop();
        }
    }
    return { preview, totalEntries };
}

export function formatFinalUserReport(closeout: FinalCloseoutArtifact): string {
    const reviewIntegrityAttestation = getReviewIntegrityAttestation(closeout);
    const taskStatus = closeout.status === 'READY' && closeout.audit_status === 'PASS' ? 'DONE' : 'BLOCKED';
    const timingEntries = closeout.review_timing_audit?.entries || [];
    const reviewEntries = selectFinalUserReportReviewEntries(
        closeout.implementation_summary.review_verdicts || {}
    );
    const reviewSection = createFinalUserReportSection();
    reviewSection.totalEntries = reviewEntries.totalEntries;
    for (const [reviewType, verdict] of reviewEntries.preview) {
        countNextStepWork('visit:task-audit-summary-final-report:event:397');
        reviewSection.preview.push(formatFinalUserReportInlineText(buildUnescapedFinalUserReportReviewLine(
            reviewType,
            verdict,
            timingEntries,
            closeout
        )));
    }
    const lines = [
        'GARDA FINAL REPORT',
        '',
        `Task: ${formatFinalUserReportInlineText(closeout.task_id)}`,
        `Status: ${taskStatus}`,
        ...(closeout.opened_by ? [`Opened by: ${formatFinalUserReportInlineText(closeout.opened_by)}`] : []),
        '',
        'Reviews:'
    ];
    lines.push(...formatFinalUserReportSectionEntries(reviewSection, 'review',
        closeout.aggregate_acceptance ? 'none required on the parent' : 'none required'));
    const findingSections = buildReviewFindingSections(closeout);
    appendReviewFindingTotals(lines, closeout, findingSections);
    const closurePolicy = closeout.review_findings_audit?.review_follow_up_task_closure_policy;
    // Print the F-task policy line only when it changed the outcome; all-zero counters are noise.
    if (closurePolicy && (closurePolicy.ignored_low_findings_count > 0
        || closurePolicy.retained_current_task_count > 0
        || closurePolicy.prohibited_descendant_creation_count > 0)) {
        lines.push('');
        lines.push(
            `F-task closure policy: skip_low_findings=${closurePolicy.skip_low_findings}; `
            + `forbid_child_tasks=${closurePolicy.forbid_child_tasks}; `
            + `ignored_low=${closurePolicy.ignored_low_findings_count}; `
            + `retained_current_task=${closurePolicy.retained_current_task_count}; `
            + `prohibited_descendants=${closurePolicy.prohibited_descendant_creation_count}`
        );
    }
    lines.push('');
    const testResult = formatFinalUserReportInlineText(buildFullSuiteResult(closeout));
    if (closeout.workflow?.full_suite_timeout?.task_selection) {
        lines.push('Selected task tests: ' + testResult, 'Full test suite: not confirmed by task selection');
    } else lines.push('Full test suite: ' + testResult);
    lines.push(...formatCheckResultLines(closeout));
    lines.push(...formatAggregateAcceptanceLines(closeout));
    pushReportSection(lines, 'Non-blocking findings', findingSections.nonBlocking, 'finding');
    pushReportSection(lines, 'Follow-ups', findingSections.followUps, 'follow-up');
    if (closeout.blocker) {
        appendFinalUserReportSectionEntry(findingSections.blockers, () => closeout.blocker!);
    }
    pushReportSection(lines, 'Unresolved blockers', findingSections.blockers, 'blocker');
    pushReportSection(lines, 'Residual risks', findingSections.residualRisks, 'residual risk');
    const processWarnings = createFinalUserReportSection();
    for (const entry of closeout.review_findings_audit?.correction_transports || []) {
        countNextStepWork('visit:task-audit-summary-final-report:event:436');
        if (
            entry.event_type === 'REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED'
            || entry.transport === 'full_reviewer_relaunch'
        ) {
            appendFinalUserReportSectionEntry(processWarnings, () => (
                `WARNING: review-output validation caused a full reviewer relaunch for ${entry.review_type}.`
            ));
        }
    }
    const timingWarning = buildReviewTimingWarning(closeout, reviewIntegrityAttestation);
    if (timingWarning !== 'none') {
        appendFinalUserReportSectionEntry(processWarnings, () => timingWarning);
    }
    appendExceptionalFullSuiteLines(processWarnings, closeout);
    for (const signal of closeout.known_non_blocking_signals || []) {
        appendFinalUserReportSectionEntry(
            processWarnings,
            () => `Known non-blocking notes: ${signal.summary}`
        );
    }
    if (processWarnings.totalEntries > 0) {
        pushReportSection(lines, 'Process warnings', processWarnings, 'process warning');
    }
    return lines.join('\n');
}
