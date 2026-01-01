import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createInvocationReadMemoKey, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isPlainRecord } from '../../core/records';
import { inspectValidationCommand, type ValidationCommandDescriptor } from '../../core/validation-command-contract';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, readTaskTimelineJsonlEntries, signedTaskHistoryEntries,
    withTaskTimelineReadSnapshot } from '../../gate-runtime/task-events';
import { stringSha256 } from '../../gate-runtime/hash';

/** Diagnostic references are not proof that individual tests failed.
 * Current producers emit repository-relative paths; retain all legacy raw values
 * in authenticated evidence, but never relabel opaque tokens as failed tests.
 */
export function displayableFailureReferences(refs: readonly string[]): readonly string[] | null {
    return refs.length && refs.every(ref => ref.includes('/') && !ref.includes('\\')
        && !/^[\s/]|[\s/]$/u.test(ref) && !/[\u0000-\u001f\u007f|:]/u.test(ref)
        && ref.split('/').every(part => part !== '' && part !== '.' && part !== '..')) ? refs : null;
}

export function recordedFailureAttributionText(refs: readonly string[]): string {
    const paths = displayableFailureReferences(refs);
    return paths ? `Reported failure references (informational): ${paths.join(', ')}`
        : 'Tests: not attributed' + (refs.length
            ? '; Original diagnostic references are retained in the authenticated failure artifact' : '');
}

export function recordedFailureTestNames(artifact: Record<string, unknown>, refs: readonly string[]): string[] {
    if (!Array.isArray(artifact.out_of_scope_failed_tests)) return [];
    return [...new Set(artifact.out_of_scope_failed_tests.flatMap(test =>
        isPlainRecord(test) && typeof test.file === 'string' && displayableFailureReferences([test.file])
        && refs.includes(test.file) && typeof test.name === 'string' && test.name.length > 0 && test.name.length <= 512
        && !/[\u0000-\u001f\u007f]/u.test(test.name)
            ? [`${test.file}#${test.name}`] : []))];
}

/**
 * A failed task test result observed a test process. A run that never spawned (a pre-run refusal, or a runner that
 * could not be resolved or started) carries an explicit authenticated `command_executed: false`. Refusals recorded by
 * older builds keep their authenticated pre-spawn shape: no exit code, no timeout and no retained output. Every other
 * failure, including an ambiguous historical one, counts as executed.
 */
export function fullSuiteFailureExecuted(details: unknown): boolean {
    if (!isPlainRecord(details) || details.command_executed === false) return false;
    return details.command_executed !== undefined || details.exit_code !== null || details.timed_out === true
        || (details.output_artifact_path !== undefined && details.output_artifact_path !== null);
}

export interface RecordedOutOfScopeFailure {
    task_id: string;
    task_mode_entry_sha256: string;
    failure_event_sha256: string;
    command: string;
    failing_tests: string[];
    attribution?: 'attributed' | 'not attributed';
    artifact_path: string;
    artifact_sha256: string;
    // Retain the original artifact even after narrow validation replaces its mutable path.
    artifact: Record<string, unknown>;
}

const RECORDED = createInvocationReadMemoKey<RecordedOutOfScopeFailure[]>('recorded-out-of-scope-failures');

export function readRecordedOutOfScopeFailures(repoRoot: string, taskId: string): RecordedOutOfScopeFailure[] {
    if (!taskId) return [];
    return memoizeInvocationRead(RECORDED, JSON.stringify([path.resolve(repoRoot), taskId]), () => {
        const eventsRoot = joinOrchestratorPath(repoRoot, 'runtime/task-events');
        const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
        return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
            // Only signed entries are evidence: a selection or failure found in an unsigned legacy prefix is ignored.
            const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(timeline));
            const recorded = new Map<string, RecordedOutOfScopeFailure>();
            for (const entry of entries) {
                if (entry.record?.event_type !== 'TASK_TEST_SELECTION_RECORDED' || entry.record.outcome !== 'PASS'
                    || entry.record.actor !== 'task-selection-command') continue;
                const details = entry.record.details;
                const authority = isPlainRecord(details) ? details.task_test_selection_authority : null;
                if (!isPlainRecord(authority) || authority.task_id !== taskId
                    || authority.workspace_root !== path.resolve(repoRoot)) continue;
                const failures = authority.recorded_out_of_scope_failures;
                if (!Array.isArray(failures)) continue;
                if (!isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timeline, taskId).status)) {
                    throw new Error('Recorded out-of-scope failures have invalid task timeline integrity.');
                }
                for (const value of failures) {
                    if (!isPlainRecord(value) || value.task_id !== taskId || !isPlainRecord(value.artifact)
                        || typeof value.failure_event_sha256 !== 'string' || typeof value.command !== 'string'
                        || !Array.isArray(value.failing_tests)
                        || (!value.failing_tests.length && value.attribution !== 'not attributed')
                        || (value.attribution !== undefined && value.attribution !== (value.failing_tests.length ? 'attributed' : 'not attributed'))
                        || !value.failing_tests.every(ref => typeof ref === 'string')) throw new Error('Invalid recorded out-of-scope failure.');
                    const failure = entries.find(item => stringSha256(item.rawLine.trim()) === value.failure_event_sha256);
                    const source = failure?.record?.details;
                    const optionalRefs = isPlainRecord(source) ? source.out_of_scope_failure_refs ?? value.artifact.out_of_scope_failure_refs : null;
                    const cycle = [...entries.slice(0, failure ? entries.indexOf(failure) : 0)].reverse()
                        .find(item => item.record?.event_type === 'TASK_MODE_ENTERED');
                    if (!cycle || stringSha256(cycle.rawLine.trim()) !== value.task_mode_entry_sha256
                        || failure?.record?.event_type !== 'FULL_SUITE_VALIDATION_FAILED'
                        || failure.record.actor !== 'gate' || failure.record.outcome !== 'FAIL' || !isPlainRecord(source)
                        || value.artifact.status !== 'FAILED' || !isDeepStrictEqual(source.cycle_binding, value.artifact.cycle_binding)
                        || source.command !== value.command || value.artifact.command !== value.command
                        || source.artifact_sha256 !== value.artifact_sha256 || source.artifact_path !== value.artifact_path
                        || !isDeepStrictEqual(Array.isArray(optionalRefs)
                            ? optionalRefs.filter(ref => typeof ref === 'string') : [], value.failing_tests)
                        || stringSha256(JSON.stringify(value.artifact, null, 2) + '\n') !== value.artifact_sha256) {
                        throw new Error('Recorded out-of-scope failure is not bound to its authenticated task cycle and task-test artifact.');
                    }
                    // A run that never started (including an older build's pre-run refusal) is not a failure to follow up.
                    if (!fullSuiteFailureExecuted(source)) continue;
                    recorded.set(value.failure_event_sha256, value as unknown as RecordedOutOfScopeFailure);
                }
            }
            return [...recorded.values()];
        });
    }).value;
}

/** Written only by the materialize step (`materialize-review-follow-up-tasks --review-type recorded-out-of-scope`). */
export const OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED = 'OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED';

type TestInvocation = ValidationCommandDescriptor['invocations'][number];

function isFocusedMavenInvocation(argv: readonly string[]): boolean {
    if (!/^(?:test|verify)$/u.test(argv.at(-1) ?? '')) return false;
    let selectors = 0;
    for (let index = 0; index < argv.length - 1; index += 1) {
        const argument = argv[index];
        if (argument === '-f' || argument === '-pl') {
            if (++index >= argv.length - 1 || !/^[\w.][\w./\\:-]*$/u.test(argv[index])) return false;
        } else if (/^-Dtest=[\w$.]+(?:#[\w$]+)?(?:,[\w$.]+(?:#[\w$]+)?)*$/u.test(argument)) {
            selectors += 1;
        } else if (!/^(?:-am|-q|-B|-o|-ntp|--batch-mode|--no-transfer-progress|-D(?:surefire|failsafe)\.failIfNoSpecifiedTests=false)$/u.test(argument)) {
            return false;
        }
    }
    return selectors === 1;
}

function replacementCoversInvocation(failed: TestInvocation, replacement: TestInvocation, targets: ReadonlySet<unknown>): boolean {
    if (failed.executable !== replacement.executable) return false;
    const runner = path.win32.basename(failed.executable).replace(/\.(?:cmd|bat|exe)$/iu, '').toLowerCase();
    if (runner === 'node') {
        if (failed.argv[0] !== '--test' || replacement.argv[0] !== '--test') return false;
        const files = (argv: readonly string[]) => argv.slice(1)
            .filter(argument => !/^--test-reporter=(?:tap|spec|dot|junit)$/u.test(argument))
            .map(argument => argument.replace(/^\.\//u, ''));
        const before = files(failed.argv), after = new Set(files(replacement.argv));
        const isLiteralTarget = (file: string) => !/^-/u.test(file) && !/[?*\[\]{}]/u.test(file) && targets.has(file);
        return before.length > 0 && [...after].every(isLiteralTarget) && before.every(file => after.has(file));
    }
    // Keep every Maven selector and scope argument intact. Adding -am keeps the selected module in the reactor.
    // Other runner grammars (including their filters and discovery modes) require the original recheck.
    return /^(?:mvn|mvnw)$/u.test(runner) && isFocusedMavenInvocation(failed.argv)
        && isFocusedMavenInvocation(replacement.argv)
        && (!failed.argv.includes('-am') || replacement.argv.includes('-am'))
        && isDeepStrictEqual(failed.argv.filter(argument => argument !== '-am'),
            replacement.argv.filter(argument => argument !== '-am'));
}

// A failed relative file lookup can be corrected to its declared path. Keep every other argument
// and invocation, and require the replacement to name every original target literally.
function correctsMissingTestPath(failed: ValidationCommandDescriptor, replacement: ValidationCommandDescriptor,
    targets: readonly Record<string, unknown>[], artifact: Record<string, unknown>): boolean {
    if (artifact.timed_out === true || artifact.in_scope_failure_detected === true
        || (isPlainRecord(artifact.failure_evidence) && artifact.failure_evidence.failure_kind === 'assertion')) return false;
    const process = artifact.task_test_process_evidence;
    if (!isPlainRecord(process) || !Array.isArray(process.invocations)) return false;
    const failure = process.invocations.at(-1);
    if (!isPlainRecord(failure) || typeof failure.exit_code !== 'number' || failure.exit_code === 0
        || failure.cancelled || failure.timed_out) return false;
    const lines = [artifact.compact_summary, artifact.failure_chunks].flat(2);
    let corrected = false;
    for (const [index, before] of failed.invocations.entries()) {
        const after = replacement.invocations[index];
        const local = targets.filter(target => target.invocation === index);
        if (!after || after.executable !== before.executable || after.argv.length !== before.argv.length
            || !local.length || local.some(target => !after.argv.includes(String(target.path)))) return false;
        for (const [position, arg] of before.argv.entries()) {
            const file = after.argv[position];
            if (arg === file) continue;
            if (corrected || failure.invocation !== index || !/^[\w.-]+(?:\/[\w.-]+)+$/u.test(arg) || arg.startsWith('-')
                || !file.endsWith('/' + arg) || !local.some(target => target.path === file && target.selector === arg)
                || !lines.some(line => typeof line === 'string' && line.includes(arg) && !/assertion/iu.test(line)
                    && /does not exist|not found|no such file|ENOENT/iu.test(line))) return false;
            corrected = true;
        }
    }
    return corrected;
}

interface FailedSelection {
    record: RecordedOutOfScopeFailure;
    failed: ValidationCommandDescriptor;
    plannedTargets: readonly Record<string, unknown>[];
    required: ReadonlySet<unknown>;
    literal: boolean;
}

/** A later selection replaces the failed one when it covers it, or when it only corrects a missing test path. */
function evaluateReplacementSelection(
    repoRoot: string, taskId: string, failure: FailedSelection, authority: unknown
): { selection: Record<string, unknown> | null; correctedRunPending: boolean } {
    const { record, failed, plannedTargets, required, literal } = failure;
    const targets = new Set(isPlainRecord(authority) && Array.isArray(authority.targets)
        ? authority.targets.flatMap(item => isPlainRecord(item) ? [item.path] : []) : []);
    const replacement = isPlainRecord(authority) && typeof authority.command === 'string'
        ? inspectValidationCommand(authority.command, 'test', { allowConjunction: true }).descriptor : null;
    if (isPlainRecord(authority) && authority.task_id === taskId
        && authority.workspace_root === path.resolve(repoRoot)
        && authority.task_mode_entry_sha256 === record.task_mode_entry_sha256
        && typeof authority.command === 'string' && authority.command !== record.command
        && typeof authority.preflight_sha256 === 'string'
        && [...required].every(target => targets.has(target))
        && replacement?.invocations.length === failed.invocations.length) {
        const covers = literal && failed.invocations.every((invocation, index) =>
            replacementCoversInvocation(invocation, replacement.invocations[index], targets));
        const correctedRunPending = !covers && !record.failing_tests.length
            && correctsMissingTestPath(failed, replacement, plannedTargets, record.artifact);
        if (covers || correctedRunPending) return { selection: authority, correctedRunPending };
    }
    return { selection: null, correctedRunPending: false };
}

/** A corrected selection must pass in the same cycle and cover the failed command's actual selection. */
export function readSupersededRecordedFailures(
    repoRoot: string, taskId: string, records: readonly RecordedOutOfScopeFailure[]
): Map<string, string> {
    return readReplacementSelections(repoRoot, taskId, records).passed;
}

/** The latest selection only corrects a missing test path of a recorded failure and has not run yet. */
export function recordedFailureAwaitsCorrectedRun(
    repoRoot: string, taskId: string, records: readonly RecordedOutOfScopeFailure[]
): boolean {
    return readReplacementSelections(repoRoot, taskId, records).awaitsCorrectedRun;
}

function readReplacementSelections(
    repoRoot: string, taskId: string, records: readonly RecordedOutOfScopeFailure[]
): { passed: Map<string, string>; awaitsCorrectedRun: boolean } {
    const resolved = new Map<string, string>();
    let awaitsCorrectedRun = false;
    if (!records.length) return { passed: resolved, awaitsCorrectedRun };
    const eventsRoot = joinOrchestratorPath(repoRoot, 'runtime/task-events');
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
        // Reading the failures already authenticated this timeline. Check the snapshot used here as well.
        const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
        if (!isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timeline, taskId).status)) return { passed: resolved, awaitsCorrectedRun };
        const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(timeline));
        for (const record of records) {
            const plan = record.artifact.task_test_validation_plan;
            if (!isPlainRecord(plan) || !Array.isArray(plan.targets)
                || !plan.targets.length || !plan.targets.every(target => isPlainRecord(target)
                    && typeof target.path === 'string' && target.path)) continue;
            const literal = plan.requires_semantic_review === false && plan.targets.every(target => target.association === 'literal');
            const failed = inspectValidationCommand(record.command, 'test', { allowConjunction: true }).descriptor;
            if (!failed?.invocations.length || !isDeepStrictEqual(plan.descriptor, failed)) continue;
            const required = new Set([...plan.targets.map(target => target.path), ...record.failing_tests]);
            const failedAt = entries.findIndex(entry => stringSha256(entry.rawLine.trim()) === record.failure_event_sha256);
            if (failedAt < 0) continue;
            let selection: Record<string, unknown> | null = null;
            // The covering PASS must stay the latest test evidence: a later run or selection may describe other code,
            // so it settles the failure only when it is itself a covering selection and its PASS; a cycle boundary
            // always leaves the failed command to its recheck.
            let passedCommand: string | null = null;
            let correctedRunPending = false;
            for (const { record: event } of entries.slice(failedAt + 1)) {
                if (!event) continue;
                const eventType = String(event.event_type);
                if (['TASK_MODE_ENTERED', 'TASK_RESET', 'REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED'].includes(eventType)) {
                    passedCommand = null;
                    correctedRunPending = false;
                    break;
                }
                // A refusal before the process started is not a run of the corrected selection.
                if (/^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|SKIPPED)$/u.test(eventType)
                    || (eventType === 'FULL_SUITE_VALIDATION_FAILED' && fullSuiteFailureExecuted(event.details))) correctedRunPending = false;
                if (passedCommand !== null) {
                    if (eventType !== 'TASK_TEST_SELECTION_RECORDED' && !eventType.startsWith('FULL_SUITE_VALIDATION_')) continue;
                    passedCommand = null;
                    if (eventType === 'TASK_TEST_SELECTION_RECORDED') selection = null;
                }
                if (!isPlainRecord(event.details)) continue;
                const details = event.details;
                if (event.event_type === 'TASK_TEST_SELECTION_RECORDED' && event.actor === 'task-selection-command' && event.outcome === 'PASS') {
                    ({ selection, correctedRunPending } = evaluateReplacementSelection(repoRoot, taskId,
                        { record, failed, plannedTargets: plan.targets, required, literal }, details.task_test_selection_authority));
                } else if (selection && event.event_type === 'FULL_SUITE_VALIDATION_PASSED' && event.actor === 'gate'
                    && event.outcome === 'PASS' && details.exit_code === 0 && typeof details.command === 'string'
                    && details.command === selection.command && details.reported_zero_tests !== true
                    // A summary of zero tests may be in the omitted part.
                    && details.output_truncated !== true
                    && isPlainRecord(details.cycle_binding) && details.cycle_binding.task_id === taskId
                    && details.cycle_binding.preflight_sha256 === selection.preflight_sha256) {
                    passedCommand = details.command;
                }
            }
            if (passedCommand !== null) resolved.set(record.failure_event_sha256, passedCommand);
            awaitsCorrectedRun ||= correctedRunPending;
        }
        return { passed: resolved, awaitsCorrectedRun };
    });
}

export interface RecordedFailureResolvedOnRecheck {
    record: RecordedOutOfScopeFailure;
    /** The authenticated materialize event that retained the passing result. */
    event_sha256: string;
    replacement_command?: string;
}

/** Recorded failures resolved by a passing recheck or a passing replacement for the same targets. */
export function readRecordedFailuresResolvedOnRecheck(repoRoot: string, taskId: string): RecordedFailureResolvedOnRecheck[] {
    const records = readRecordedOutOfScopeFailures(repoRoot, taskId);
    if (!records.length) return [];
    const eventsRoot = joinOrchestratorPath(repoRoot, 'runtime/task-events');
    const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
        // Only signed entries are evidence: a materialize event found in an unsigned legacy prefix is ignored.
        const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(timeline)).filter(entry =>
            entry.record?.event_type === OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED && entry.record.actor === 'gate'
            && entry.record.outcome === 'PASS' && isPlainRecord(entry.record.details)
            && Array.isArray(entry.record.details.resolved_on_recheck));
        if (!entries.length) return [];
        if (!isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timeline, taskId).status)) {
            throw new Error('Recorded failure rechecks have invalid task timeline integrity.');
        }
        return records.flatMap(record => {
            for (const entry of entries) {
                const match = (entry.record!.details as { resolved_on_recheck: unknown[] }).resolved_on_recheck.find(value =>
                    isPlainRecord(value) && value.failure_event_sha256 === record.failure_event_sha256
                    && value.command === record.command && value.exit_code === 0);
                if (!isPlainRecord(match)) continue;
                return [{ record, event_sha256: stringSha256(entry.rawLine.trim())!,
                    ...(typeof match.replacement_command === 'string' ? { replacement_command: match.replacement_command } : {}) }];
            }
            return [];
        });
    });
}

export function recordedOutOfScopeNotice(repoRoot: string, taskId: string): string {
    const resolved = readRecordedFailuresResolvedOnRecheck(repoRoot, taskId);
    const open = readRecordedOutOfScopeFailures(repoRoot, taskId).filter(record =>
        !resolved.some(item => item.record.failure_event_sha256 === record.failure_event_sha256));
    const notices = open.length ? [`Task completed with recorded out-of-scope failures: ${[...new Set(open.flatMap(record =>
        displayableFailureReferences(record.failing_tests) ?? [`not attributed (command: ${record.command}; artifact: ${record.artifact_path})`]))].join(', ')}. See the recorded failure follow-up task and its authenticated task-test evidence.`] : [];
    if (resolved.length) notices.push(`Recorded test failures that failed, then passed on recheck: ${resolved.map(({ record, event_sha256, replacement_command }) =>
        `'${record.command}' (failure event ${record.failure_event_sha256}; recheck event ${event_sha256}`
        + (replacement_command ? `; passed with '${replacement_command}')` : ')')).join(', ')}. No follow-up task is needed for them.`);
    return notices.join(' ');
}
