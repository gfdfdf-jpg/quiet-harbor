import { T212_FIELD_CASE_IDS } from './walk-decomposition-field-scenarios';
import { F_TASK_LOW_FIELD_CASE_IDS } from './walk-recovery-coverage-scenarios';

/** Field cases for the defects of the 1.4.4 final review (sol-r144-*, opus-r144-freshness, opus-fix144-review). */
export const R144_FIELD_CASE_IDS = ['field-r144-lane-enable-keeps-passed-reviews', 'field-r144-lane-disable-keeps-passed-reviews',
    'field-r144-lane-enable-with-criteria-change',
    'field-r144-protected-restart-keeps-criteria', 'field-r144-protected-restart-after-agent-supplement',
    'field-r144-protected-restart-operator-criteria-change', 'field-r144-protected-restart-confirms-agent-supplement',
    'field-r144-omitted-required-lane-refresh', 'field-r144-unavailable-required-lane', 'field-r144-disabled-required-lane-after-selection',
    'field-r144-red-changed-declared-fixture', 'field-r144-failed-task-local-compile-retry',
    // T-469 item 3: a legacy-prefixed history continues to DONE; a launch found only in its unsigned prefix is refused
    // and the navigator hands the forged state to the operator instead of offering a refused launch preparation.
    'field-r144-legacy-prefix-continue', 'field-r144-legacy-prefix-forged-launch',
    'field-r144-criteria-change-double-context', 'field-r144-criteria-change-double-context-operator-intent',
    'field-r144-depth-change-double-context'] as const;

export const R144_BACKFILL_FIELD_CASE_IDS = [
    'field-r144-renamed-parent-audit', 'field-r144-update-active-task', 'field-r144-update-draft-status',
    'field-r144-workflow-set-no-change', 'field-r144-review-cycle-mark-blocked', 'field-r144-update-operator-closed-task',
    'field-r144-test-failure-stale', 'field-r144-test-failure-own', 'field-r144-test-failure-outside',
    'field-r144-test-failure-superset', 'field-r144-test-failure-flaky',
    'field-r144-test-failure-docs-only',
    'field-r144-update-legacy-built-in-profile'] as const;

/** Stable public selection: GARDA_SYNTHETIC_WALK_ONLY=field-cases. */
export const FIELD_CASE_IDS = ['field-misleading-in-scope-refusal',
    'field-onlinestore-passed-delta-after-test-repair', 'field-project-command-reselection', 'field-cmd-call-argv', 'field-onlinestore-t006-7-1-audit-only',
    'field-onlinestore-t022-1-closeout', 'field-onlinestore-op050-case-source',
    'field-onlinestore-op055-deferred-other-lane', 'field-onlinestore-op051-literal-brackets', 'field-t409-planned-superset-restart', 'field-guard-intent-change-restart', 'field-guard-restore-deferred-edit',
    // OnlineStore T-030 (OP-066): a git mv rename source is committed with its audited destination.
    'field-onlinestore-t030-rename-commit',
    // Talunari T-030-F1: a transport-changed copy of a completed reviewer report records the authenticated bytes.
    'field-talunari-t030f1-output-restore',
    // Talunari T-016-F1: output written before a blocking launch recorded delegation start records on the first attempt.
    'field-talunari-t016f1-blocking-launch',
    // OnlineStore T-032: a test review leaving its selected cases UNRESOLVED is refused at record, not at the gate.
    'field-onlinestore-t032-unresolved-case',
    // OnlineStore T-032: an expected-red task at the clean baseline writes only the failing test first and records RED.
    'field-onlinestore-t032-expected-red-test-first', 'field-onlinestore-t032-expected-red-planned-scope',
    // OnlineStore T-033: a passing class-command run that did not bind a case must not hide that case's own GREEN.
    'field-onlinestore-t033-native-case-shadowing',
    // Shop T-014-2-F1: each review is measured from its own last review, whichever review starts the restart.
    'field-onlinestore-t014-2-f1-failed-lane-delta', 'field-onlinestore-t014-2-f1-origin-periodic-full',
    // T-403: a stale failure whose cause is gone must route to the retry of the failed step (OP-056).
    'field-onlinestore-op056-config-drift-resolved', 'field-onlinestore-op056-retry-while-drifted-resolved',
    'field-onlinestore-op056-control-plane-retry-while-drifted-resolved',
    // T-437: next-step's own task-test selection must progress while the live quality baseline is older than shipped.
    'field-t437-stale-quality-baseline-selection',
    // T-437: an agent mistake in a closeout evidence step on the unchanged reviewed tree is corrected by rerunning that step.
    'field-t437-doc-impact-flag-mismatch', 'field-t437-unchanged-reclassification-keeps-reviews', ...R144_FIELD_CASE_IDS,
    // T-212: a decomposition decision is checked against the work, and an authenticated split gets its rows from Garda.
    ...T212_FIELD_CASE_IDS, ...R144_BACKFILL_FIELD_CASE_IDS,
    // OnlineStore T-014-2-F1: a follow-up task's LOW-only review passes and is linked in TASK.md; MEDIUM+LOW restarts.
    ...F_TASK_LOW_FIELD_CASE_IDS] as const;
