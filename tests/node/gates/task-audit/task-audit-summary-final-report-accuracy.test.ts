import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatFinalUserReport, type FinalCloseoutArtifact } from '../../../../src/gates/task-audit/task-audit-summary';
import { formatNextStepFinalReportLines } from '../../../../src/gates/next-step/next-step-command-formatters';

type TimingEntry = NonNullable<FinalCloseoutArtifact['review_timing_audit']>['entries'][number];
type Attestation = NonNullable<FinalCloseoutArtifact['review_integrity_attestation']>;

function timingEntry(reviewType: string, overrides: Partial<TimingEntry> = {}): TimingEntry {
    return {
        review_type: reviewType, reviewer_identity: `agent:${reviewType}-reviewer`, reviewer_execution_mode: 'delegated_subagent',
        reused_existing_review: false, receipt_path: `runtime/reviews/T-1-${reviewType}-receipt.json`, receipt_sha256: null,
        review_output_path: null, review_output_sha256: null, provider: null, provider_invocation_id: null,
        reviewer_launch_attestation_source: null, launch_prepared_at_utc: null, delegation_started_at_utc: null,
        launched_at_utc: null, launch_completed_at_utc: null, invocation_attested_at_utc: null,
        review_result_recorded_at_utc: null, review_output_source_mtime_utc: null, delegation_to_result_ms: null,
        delegation_to_source_mtime_ms: null, gate_finalize_ms: null, launch_to_result_ms: null,
        launch_to_source_mtime_ms: null, hidden_timing_status: 'TRUSTED', hidden_timing_distrust_code: null,
        ...overrides
    };
}

function attestation(overrides: Partial<Attestation> = {}): Attestation {
    return {
        schema_version: 1, enforcement_mode: 'BLOCKING', status: 'INDEPENDENT_REVIEW_ATTESTED', required_review_count: 1,
        required_review_types: ['code'], independent_review_completed: true, completion_review_attested: true,
        completion_review_attestation_not_required: false, completion_allowed: true, fake_or_fallback_artifacts_observed: false,
        same_agent_fallback_observed: false, fallback_artifacts_observed: false, legacy_local_review_observed: false,
        missing_or_unverifiable_artifacts_observed: false, fabricated_artifacts_observed: false, observed_issues: [],
        reason: 'All mandatory reviews are independently audited.', visible_summary_line: 'Review integrity: attested.',
        final_report_lines: [], ...overrides
    };
}

function closeout(overrides: Partial<FinalCloseoutArtifact> = {}): FinalCloseoutArtifact {
    return {
        schema_version: 1, event_source: 'task-audit-summary', task_id: 'T-1', generated_utc: '2026-01-01T00:00:00.000Z',
        audit_status: 'PASS', status: 'READY', blocker: null, artifact_state: 'MATERIALIZED',
        artifact_paths: { json: 'runtime/reviews/T-1-final-closeout.json', markdown: 'runtime/reviews/T-1-final-closeout.md',
            final_user_report: 'runtime/reviews/T-1-final-user-report.md' },
        implementation_summary: { requested_depth: 2, effective_depth: 2, path_mode: 'FULL_PATH', review_verdicts: { code: 'REVIEW PASSED' },
            docs_updated: false, changed_files_count: 1, changed_lines_total: 4, scope_category: 'code', active_profile: 'balanced' },
        review_timing_audit: { entries: [], visible_summary_line: 'Review timing audit: none.' },
        review_integrity_attestation: attestation(),
        workflow: { mandatory_full_suite_enabled: true, visible_summary_line: 'Mandatory full-suite: true' },
        docs: { decision: 'NO_DOC_UPDATES', behavior_changed: false, changelog_updated: false, docs_updated: [] },
        token_economy: null, commit_command_template: 'git commit', commit_command_suggestion: 'git commit', commit_question: 'Commit?',
        ...overrides
    };
}

const PARENT_ATTESTATION = attestation({
    enforcement_mode: 'ADVISORY', status: 'DEGRADED_OR_UNVERIFIABLE', required_review_count: 0, required_review_types: [],
    independent_review_completed: false, completion_review_attested: false, completion_allowed: true,
    fake_or_fallback_artifacts_observed: true, fallback_artifacts_observed: true,
    observed_issues: ['code: fallback-capable review context routing observed'],
    reason: 'Review evidence is degraded or unverifiable, but no mandatory review was required for this scope.'
});

function aggregateParent(overrides: Partial<FinalCloseoutArtifact> = {}): FinalCloseoutArtifact {
    return closeout({
        task_id: 'T-10',
        implementation_summary: { requested_depth: null, effective_depth: null, path_mode: 'DECOMPOSED_PARENT', review_verdicts: {},
            docs_updated: false, changed_files_count: 0, changed_lines_total: 0, scope_category: 'decomposed-parent', active_profile: 'balanced' },
        review_integrity_attestation: PARENT_ATTESTATION,
        docs: { decision: 'AGGREGATE_SOURCE_PROVENANCE', behavior_changed: false, changelog_updated: false, docs_updated: [] },
        aggregate_acceptance: {
            status: 'ACCEPTED', child_task_ids: ['T-10-1', 'T-10-2'],
            accepted_children: [
                { task_id: 'T-10-1', basis: 'commit', commit_sha: 'a'.repeat(40) },
                { task_id: 'T-10-2', basis: 'audited-no-op', commit_sha: 'b'.repeat(40) }
            ]
        },
        ...overrides
    });
}

describe('final report: aggregate parent acceptance', () => {
    it('shows the accepted children and their basis without claiming a parent review or parent test run', () => {
        const report = formatFinalUserReport(aggregateParent());
        assert.ok(report.includes('Status: DONE'), report);
        assert.ok(report.includes('Reviews:\nnone required on the parent'), report);
        assert.ok(report.includes('Full test suite: no direct parent run; see child acceptance'), report);
        assert.ok(report.includes('Child acceptance:\nStatus: accepted\nAccepted children: T-10-1 (commit aaaaaaaaaaaa), T-10-2 (audited no-op)'), report);
        assert.ok(report.includes('no direct parent review or parent test run is claimed'), report);
        assert.ok(!report.includes('WARNING: review evidence is degraded or unverifiable'), report);
        assert.ok(report.includes('Direct parent reviews: not applicable; 1 observation(s)'), report);
        assert.ok(!report.includes('Full test suite: passed'), report);
    });

    it('keeps an incomplete aggregate blocked and names the children not yet proven', () => {
        const report = formatFinalUserReport(aggregateParent({
            audit_status: 'BLOCKED', status: 'NOT_READY', blocker: 'Original native parent obligations are not qualified.',
            aggregate_acceptance: { status: 'INCOMPLETE', child_task_ids: ['T-10-1', 'T-10-2'],
                accepted_children: [{ task_id: 'T-10-1', basis: 'commit', commit_sha: 'a'.repeat(40) }] }
        }));
        assert.ok(report.includes('Status: BLOCKED'), report);
        assert.ok(report.includes('Status: incomplete'), report);
        assert.ok(report.includes('Not yet proven: T-10-2'), report);
        assert.ok(report.includes('Unresolved blockers:\nOriginal native parent obligations are not qualified.'), report);
    });

    it('keeps the degraded-evidence warning when a parent observes missing or fabricated review evidence', () => {
        for (const flags of [{ missing_or_unverifiable_artifacts_observed: true }, { fabricated_artifacts_observed: true }]) {
            const report = formatFinalUserReport(aggregateParent({
                review_integrity_attestation: { ...PARENT_ATTESTATION, ...flags }
            }));
            assert.ok(report.includes('WARNING: review evidence is degraded or unverifiable.'), report);
            assert.ok(!report.includes('Direct parent reviews: not applicable'), report);
        }
    });

    it('does not infer a full run or build from a completed leaf without check evidence', () => {
        const report = formatFinalUserReport(closeout({
            review_timing_audit: { entries: [timingEntry('code', { delegation_to_result_ms: 65_000 })], visible_summary_line: '' }
        }));
        assert.ok(report.includes('code(1): passed (1m 05s)'), report);
        assert.ok(report.includes('Full test suite: result unavailable\nBuild: result unavailable\n'
            + 'Targeted tests (current files): result unavailable'), report);
        assert.ok(!report.includes('Child acceptance:'), report);

        const degradedLeaf = formatFinalUserReport(closeout({ review_integrity_attestation: PARENT_ATTESTATION }));
        assert.ok(degradedLeaf.includes('WARNING: review evidence is degraded or unverifiable.'), degradedLeaf);
    });
});

type CheckResults = NonNullable<NonNullable<FinalCloseoutArtifact['workflow']>['check_results']>;

function withChecks(selected: Partial<CheckResults['selected_checks']>, overrides: Partial<CheckResults> = {},
    workflow: Partial<NonNullable<FinalCloseoutArtifact['workflow']>> = {}): FinalCloseoutArtifact {
    return closeout({ workflow: { mandatory_full_suite_enabled: false, visible_summary_line: 'Mandatory full-suite: false', ...workflow,
        check_results: { compile_gate: 'PASS', task_test_gate: 'NOT_REQUIRED', ...overrides,
            selected_checks: { status: 'CONFIRMED', commands: [], count_complete: true, ...selected } } } });
}

describe('final report: selected checks, build, task tests and reviews stay separate', () => {
    it('keeps confirmed selected checks of several modules when the full run is disabled', () => {
        const report = formatFinalUserReport(withChecks({
            commands: ['node --test tests/billing.test.js', 'node --test tests/orders.test.js'] }));
        assert.ok(report.includes('Reviews:\ncode(0): passed'), report);
        assert.ok(report.includes('Full test suite: not required\nBuild: passed\n'
            + 'Targeted tests (current files): passed, 2 distinct command(s)'), report);
        assert.doesNotMatch(report, /node --test/u);
    });

    it('keeps audit-only targeted checks separate from the full suite and omits uncertain counts', () => {
        for (const complete of [true, false]) {
            const audit = withChecks({ commands: ['node --test tests/cart.test.js'], count_complete: complete, passed_tests: 5 });
            audit.cycle_binding = { preflight_path: 'preflight.json', preflight_sha256: '1'.repeat(64),
                compile_gate_timestamp: null, no_op_event_sha256: '2'.repeat(64), no_op_sha256: '3'.repeat(64) };
            const report = formatFinalUserReport(audit);
            assert.ok(report.includes('Full test suite: not required'), report);
            assert.ok(report.includes('Targeted tests (audit): passed, ' + (complete ? '5/5 tests' : 'count unavailable')), report);
        }
    });

    it('reports no count without complete evidence and claims nothing without checks', () => {
        const uncounted = formatFinalUserReport(withChecks({ commands: ['node --test tests/billing.test.js'], count_complete: false }));
        assert.ok(uncounted.includes('Targeted tests (current files): passed (count unavailable)'), uncounted);
        assert.doesNotMatch(uncounted, /node --test/u);
        assert.ok(!uncounted.includes('distinct command'), uncounted);
        const none = formatFinalUserReport(withChecks({ status: 'NONE' }));
        assert.ok(none.includes('Targeted tests (current files): none confirmed for the current files'), none);
        assert.ok(!/^- /mu.test(none), none);
        const unavailable = formatFinalUserReport(withChecks({ status: 'UNAVAILABLE', count_complete: false },
            { compile_gate: 'MISSING' }));
        assert.ok(unavailable.includes('Build: not confirmed for the current files'), unavailable);
        assert.ok(unavailable.includes('Targeted tests (current files): unavailable (no current authenticated binding)'), unavailable);
    });

    it('never reports a passing task test run of another file version as passed', () => {
        const fullSuite = { status: 'PASSED', timed_out: false, warnings: [] } as unknown as NonNullable<NonNullable<FinalCloseoutArtifact['workflow']>['full_suite_timeout']>;
        const stale = formatFinalUserReport(withChecks({ status: 'NONE' }, { task_test_gate: 'MISSING' },
            { mandatory_full_suite_enabled: true, full_suite_timeout: fullSuite }));
        assert.ok(stale.includes('Full test suite: latest passing run is not confirmed for the current files'), stale);
        assert.ok(!stale.includes('Full test suite: passed'), stale);
        const current = formatFinalUserReport(withChecks({ status: 'NONE' }, { task_test_gate: 'PASS' },
            { mandatory_full_suite_enabled: true, full_suite_timeout: fullSuite }));
        assert.ok(current.includes('Full test suite: passed'), current);
        const selected = formatFinalUserReport(withChecks({ status: 'NONE' }, { task_test_gate: 'PASS' },
            { mandatory_full_suite_enabled: true, full_suite_timeout: { ...fullSuite, task_selection: true } }));
        assert.match(selected, /Selected task tests: passed\nFull test suite: not confirmed/u);
        assert.doesNotMatch(selected, /Full test suite: passed/u);
        assert.doesNotMatch(selected, /Targeted tests .*none confirmed/u);
        const withAdditional = formatFinalUserReport(withChecks({
            status: 'CONFIRMED', commands: ['node --test tests/billing.test.js'], count_complete: true
        }, { task_test_gate: 'PASS' }, {
            mandatory_full_suite_enabled: true, full_suite_timeout: { ...fullSuite, task_selection: true }
        }));
        assert.match(withAdditional, /Selected task tests: passed/u);
        assert.match(withAdditional, /Additional targeted tests \(current files\): passed/u);
        assert.doesNotMatch(withAdditional, /node --test/u);
    });
});

describe('final report: active reviewer duration', () => {
    it('reports the delegation-bounded active time and the long prelaunch wait separately', () => {
        const report = formatFinalUserReport(closeout({
            implementation_summary: { ...closeout().implementation_summary, review_verdicts: { test: 'REVIEW PASSED' } },
            review_timing_audit: { visible_summary_line: '', entries: [timingEntry('test', {
                launch_prepared_at_utc: '2026-01-02T19:22:28.000Z',
                delegation_started_at_utc: '2026-01-02T20:11:07.000Z',
                review_output_source_mtime_utc: '2026-01-02T20:13:00.000Z',
                launch_completed_at_utc: '2026-01-02T20:13:13.000Z',
                review_result_recorded_at_utc: '2026-01-02T20:13:20.000Z',
                delegation_to_result_ms: 133_000
            })] }
        }));
        assert.ok(report.includes('test(1): passed (2m 06s active, 48m 39s waiting before delegation)'), report);
        assert.ok(!report.includes('50m 52s'), report);
    });

    it('attributes a failed first provider attempt to the wait, not to the accepted review', () => {
        const report = formatFinalUserReport(closeout({
            review_timing_audit: { visible_summary_line: '', entries: [timingEntry('code', {
                launch_prepared_at_utc: '2026-01-02T10:00:00.000Z',
                // The first provider failed inside this prepared launch; the second delegation started 12 minutes later.
                delegation_started_at_utc: '2026-01-02T10:12:00.000Z',
                launch_completed_at_utc: '2026-01-02T10:15:30.000Z',
                review_result_recorded_at_utc: '2026-01-02T10:15:40.000Z'
            })] }
        }));
        assert.ok(report.includes('code(1): passed (3m 30s active, 12m 00s waiting before delegation)'), report);
    });

    it('prints only the active time for a normal review and keeps unknown durations honest', () => {
        const report = formatFinalUserReport(closeout({
            implementation_summary: { ...closeout().implementation_summary, review_verdicts: { code: 'REVIEW PASSED', test: 'REVIEW PASSED' } },
            review_timing_audit: { visible_summary_line: '', entries: [
                timingEntry('code', {
                    launch_prepared_at_utc: '2026-01-02T10:00:00.000Z',
                    delegation_started_at_utc: '2026-01-02T10:00:05.000Z',
                    launch_completed_at_utc: '2026-01-02T10:01:35.000Z',
                    review_result_recorded_at_utc: '2026-01-02T10:01:40.000Z'
                }),
                timingEntry('test')
            ] }
        }));
        assert.ok(report.includes('code(1): passed (1m 30s)'), report);
        assert.ok(report.includes('test(1): passed (unknown)'), report);
    });

    it('keeps the prepared-launch anchor when delegation start was recorded after the reviewer output', () => {
        const report = formatFinalUserReport(closeout({
            review_timing_audit: { visible_summary_line: '', entries: [timingEntry('code', {
                launch_prepared_at_utc: '2026-01-02T17:04:47.000Z',
                review_output_source_mtime_utc: '2026-01-02T17:06:33.000Z',
                delegation_started_at_utc: '2026-01-02T17:07:31.000Z',
                launch_completed_at_utc: '2026-01-02T17:07:40.000Z',
                review_result_recorded_at_utc: '2026-01-02T17:07:49.000Z'
            })] }
        }));
        assert.ok(report.includes('code(1): passed (3m 02s)'), report);
    });
});

describe('final report: reviewer attribution across rounds', () => {
    it('does not attribute a round without provider metadata to the earlier declared provider', () => {
        const report = formatFinalUserReport(closeout({
            implementation_summary: { ...closeout().implementation_summary, review_verdicts: { security: 'REVIEW PASSED' } },
            review_timing_audit: { visible_summary_line: '', entries: [
                timingEntry('security', { reviewer_provider: 'Claude', reviewer_model: 'Opus', delegation_to_result_ms: 60_000,
                    review_result_recorded_at_utc: '2026-01-02T10:00:00.000Z' }),
                timingEntry('security', { reviewer_identity: 'agent:qwen4:qwen4-20260102110000', delegation_to_result_ms: 30_000,
                    review_result_recorded_at_utc: '2026-01-02T11:00:00.000Z' })
            ] }
        }));
        const line = report.split('\n').find((entry) => entry.startsWith('security(2): '));
        assert.ok(line, report);
        assert.ok(line.endsWith('; reviewer: Claude Opus / provider unrecorded (agent qwen4)'), line);
    });

    it('lists mixed declared reviewers in round order and adds nothing when no round declared one', () => {
        const mixed = formatFinalUserReport(closeout({
            review_timing_audit: { visible_summary_line: '', entries: [
                timingEntry('code', { reviewer_provider: 'Codex', delegation_to_result_ms: 60_000, review_result_recorded_at_utc: '2026-01-02T10:00:00.000Z' }),
                timingEntry('code', { reviewer_provider: 'Gemini', delegation_to_result_ms: 60_000, review_result_recorded_at_utc: '2026-01-02T11:00:00.000Z' })
            ] }
        }));
        assert.ok(mixed.includes('code(2): passed (1m 00s / 1m 00s); reviewer: Codex / Gemini'), mixed);

        const undeclared = formatFinalUserReport(closeout({
            review_timing_audit: { visible_summary_line: '', entries: [timingEntry('code', { delegation_to_result_ms: 60_000 })] }
        }));
        assert.ok(undeclared.split('\n').includes('code(1): passed (1m 00s)'), undeclared);
    });
});

describe('next-step final report text', () => {
    it('prints the verbatim report without the agent-side closeout artifact paths', () => {
        const lines = formatNextStepFinalReportLines({
            final_user_report_path: 'runtime/reviews/T-1-final-user-report.md', final_user_report_sha256: 'c'.repeat(64),
            final_user_report_body: 'GARDA FINAL REPORT', closeout_json_path: 'runtime/reviews/T-1-final-closeout.json',
            closeout_markdown_path: 'runtime/reviews/T-1-final-closeout.md', required_order: ['verbatim Garda final user report'],
            commit_command_suggestion: 'git commit', commit_question: 'Commit?'
        });
        const text = lines.join('\n');
        assert.ok(text.includes('CopyPasteFinalUserReport:\nGARDA FINAL REPORT'), text);
        assert.ok(text.includes('FinalReportOrder:\n  1. verbatim Garda final user report'), text);
        assert.ok(!text.includes('CloseoutArtifact:'), text);
        assert.ok(!text.includes('CloseoutMarkdown:'), text);
        assert.ok(!text.includes('T-1-final-closeout'), text);
    });
});
