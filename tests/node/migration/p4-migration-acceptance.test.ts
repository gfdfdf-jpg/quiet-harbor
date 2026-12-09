import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import '../isolate-compile-cache';
import { inspectTaskEventFile } from '../../../src/gate-runtime/timeline/task-events-integrity';
import { isAuthenticatedTaskHistoryStatus } from '../../../src/gate-runtime/timeline/task-history-authentication';
import { loadTaskFullSuiteConfig } from '../../../src/gates/full-suite/task-full-suite-config';
import { readRecordedOutOfScopeFailures } from '../../../src/gates/full-suite/recorded-out-of-scope-failures';
import { taskTestProcessEvidenceViolations } from '../../../src/gates/full-suite/task-test-execution-proof';
import { parseCanonicalActiveTaskQueue } from '../../../src/core/task-md-table';
import { readRollbackRecords } from '../../../src/lifecycle/lifecycle-common';
import { BASELINES, BROAD_COMMAND, BUNDLE, OWN_COMMAND, PREFLIGHT, RELEASE_BASELINE, TASK, assertRetained, buildRuntime, cli,
    command, createProject, digest, enter, enterAndCheckShell, events, follow, gate, interruptUpdate, json, navigate, ownRunCount, packRuntime, prepare, quality, refresh, retainedBytes, review, select,
    succeeds, tempRoot, upgrade, write, type CommandResult, type Project, type Runtime } from './p4-fixtures';

let root: string;
// Runtimes build on first use, so a filtered run builds only the versions its cases start from.
const runtimes = new Map<string, Runtime>();
const runtime = (ref: string, isCandidate = false): Runtime => {
    let built = runtimes.get(ref);
    if (!built) runtimes.set(ref, built = buildRuntime(root, ref, isCandidate));
    return built;
};
const old = () => runtime(BASELINES[0]);
const tagged = () => runtime(BASELINES[1]);
const release = () => runtime(RELEASE_BASELINE);
const candidate = () => runtime('HEAD', true);
let packedCandidate: ReturnType<typeof packRuntime>;
const routeText = (next: Record<string, unknown>) => JSON.stringify({ gate: next.next_gate, title: next.title,
    reason: next.reason, commands: next.commands });

function projectFiles(project: Project): Map<string, string> {
    return new Map(fs.readdirSync(project.root, { recursive: true, withFileTypes: true }).map(entry => {
        const file = path.join(entry.parentPath, entry.name);
        const state = entry.isDirectory() ? 'directory' : entry.isSymbolicLink()
            ? `link:${fs.readlinkSync(file)}` : digest(fs.readFileSync(file));
        return [path.relative(project.root, file), state];
    }));
}

/** The refusal names each blocking task with its queue row and says how to finish or reset it. */
const ACTIVE_TASK_REFUSAL = [
    new RegExp(`Update refused because the project has active tasks[.]\\r?\\n- ${TASK} — Continue total \\((?:IN_PROGRESS|IN_REVIEW)\\)`, 'u'),
    /Next lifecycle step to finish the task or Reset task to stop the attempt/u,
    /follow the gates through garda gate completion-gate/u,
    /gate task-reset --task-id "<task-id>" --reopen --confirm --repo-root "[.]"/u,
    /Then rerun garda update[.]/u
];

function assertUpdateRefused(project: Project, apply: () => CommandResult, expected: RegExp[] = ACTIVE_TASK_REFUSAL): void {
    const before = projectFiles(project);
    const result = apply();
    assert.notEqual(result.code, 0, result.output);
    for (const pattern of expected) assert.match(result.output, pattern);
    assert.deepEqual(projectFiles(project), before, 'refusal must leave the project byte-for-byte intact, including the bundle, runtime, snapshots and live files');
}

before(() => {
    root = tempRoot();
    candidate();
}, { timeout: 600_000 });
after(() => {
    if (root && process.env.GARDA_P4_KEEP_FIXTURES !== '1') {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('garda-p4-'));
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
});

test('P4/T-441 §8.1–4: real old PASS stays readable and update refuses the active task', { timeout: 180_000 }, () => {
    const project = createProject(root, old(), 'pass');
    prepare(project);
    succeeds(select(project));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]));
    assert.equal(ownRunCount(project), 1, 'the old test must really execute, independent of its retained event');
    const pass = events(project).find(event => event.event_type === 'FULL_SUITE_VALIDATION_PASSED')!;
    assert.ok(pass);
    assertUpdateRefused(project, () => upgrade(project, candidate()));
    const retained = retainedBytes(project);
    const next = gate(project, 'next-step', ['--as-json'], candidate().readerCli);
    succeeds(next);
    assertRetained(project, retained);
    const route = JSON.parse(next.output) as Record<string, unknown>;
    const checklistState = route.quality_checklist as { evidence_status: string; status: string };
    assert.equal(checklistState.evidence_status, 'stale', 'the older checklist policy needs a refresh');
    assert.equal(checklistState.status, 'PASS', 'the old verdict stays readable');
    assert.equal(route.next_gate, 'next-step-effect', routeText(route));
    assert.match(String(route.reason), /Materialize the quality-checklist answers template/u);
    assert.doesNotMatch(routeText(route),
        /integrity.*(?:invalid|mismatch)|operator.*(?:reset|decision)/iu);
    const timeline = path.join(project.root, BUNDLE, `runtime/task-events/${TASK}.jsonl`);
    assert.ok(isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timeline, TASK).status));
    const selected = loadTaskFullSuiteConfig(project.root, TASK).selection;
    assert.equal(selected.status, 'current', 'P4: sufficient old bindings should be reusable');
    assert.equal(selected.command, OWN_COMMAND);
    const passDetails = pass.details as { artifact_path: string; artifact_sha256: string };
    const passBytes = fs.readFileSync(path.resolve(project.root, passDetails.artifact_path));
    assert.equal(digest(passBytes), passDetails.artifact_sha256);
    assert.deepEqual(taskTestProcessEvidenceViolations(selected.plan, JSON.parse(passBytes.toString('utf8')), selected.legacyPlan), [],
        'a sufficiently bound old PASS must satisfy process identity without rerunning the tests');
    const checklist = json(project.root, `${BUNDLE}/runtime/reviews/${TASK}-quality-checklist.json`);
    assert.equal(checklist.status, 'PASS', 'the old native checklist must also survive reader migration');
    const auditPath = path.join(project.root, BUNDLE, 'runtime/workflow-config-audit.jsonl');
    const auditBytes = fs.readFileSync(auditPath);
    try {
        fs.writeFileSync(auditPath, auditBytes.toString('utf8').replace('"actor":"task_selection_command"', '"actor":"operator_command"'));
        const damaged = loadTaskFullSuiteConfig(project.root, TASK).selection;
        assert.equal(damaged.status, 'stale');
        assert.match(damaged.reason || '', /audit digest.*(?:missing|invalid)/u);
    } finally { fs.writeFileSync(auditPath, auditBytes); }
    const legacyAudit = auditBytes.toString('utf8')
        .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
        .reverse().find(record => record.actor === 'task_selection_command')!;
    succeeds(select(project, OWN_COMMAND, candidate().readerCli));
    const replacement = events(project).reverse().find(event => event.event_type === 'TASK_TEST_SELECTION_RECORDED')!;
    assert.equal(((replacement.details as Record<string, unknown>).task_test_selection_authority as Record<string, unknown>).previous_selection_sha256,
        digest(Buffer.from(JSON.stringify(legacyAudit.task_test_selection_authority))), 'replacement must reference the authentic legacy audit selection');
});

for (const baseline of BASELINES) {
    test(`P4/T-441 §8.3,6: ${baseline} broad FAILED narrows without attribution; only the materialize step reruns the broad command once`, { timeout: 180_000 }, () => {
        const project = createProject(root, baseline === BASELINES[0] ? old() : tagged(), 'broad-failed');
        // Publish digest-bearing rule-pack stages while the historical CLI produces the validation evidence.
        prepare(project, candidate().readerCli);
        // 9cc56c65 predates mandatory selections and cannot admit this opaque broad runner.
        // Its real global-command run is exactly the legacy missing-selection case; never forge a selection for it.
        if (baseline !== BASELINES[0]) succeeds(select(project, BROAD_COMMAND));
        succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
        const failed = gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]);
        assert.notEqual(failed.code, 0, failed.output);
        assert.equal(ownRunCount(project), 1, 'the broad command must really execute its own test before the unrelated failure');
        const event = events(project).find(event => event.event_type === 'FULL_SUITE_VALIDATION_FAILED')!;
        assert.ok(event, 'the older Garda must produce an authenticated FAILED event');
        const details = event.details as Record<string, unknown>;
        const artifactPath = path.resolve(project.root, String(details.artifact_path));
        const artifactBytes = fs.readFileSync(artifactPath);
        const artifact = JSON.parse(artifactBytes.toString()) as Record<string, unknown>;
        assert.equal(artifact.status, 'FAILED');
        assert.equal(digest(artifactBytes), details.artifact_sha256);
        assert.equal(typeof details.output_artifact_path, 'string', 'the native broad failure retains raw output');
        const rawOutputPath = path.resolve(project.root, String(details.output_artifact_path));
        const rawOutput = fs.readFileSync(rawOutputPath);
        assert.equal(digest(rawOutput), (details.output_retention as { raw_output_sha256: string }).raw_output_sha256);
        assert.deepEqual(details.out_of_scope_failure_refs ?? artifact.out_of_scope_failure_refs ?? [], [],
            'fixture must exercise missing attribution without rewriting the old event');
        const timelineBefore = fs.readFileSync(path.join(project.root, BUNDLE, `runtime/task-events/${TASK}.jsonl`));
        const previousSelectionLine = timelineBefore.toString('utf8').trim().split('\n').reverse()
            .find(line => (JSON.parse(line) as Record<string, unknown>).event_type === 'TASK_TEST_SELECTION_RECORDED');
        succeeds(select(project, OWN_COMMAND, candidate().readerCli));
        const records = readRecordedOutOfScopeFailures(project.root, TASK);
        assert.equal(records.length, 1);
        assert.equal(records[0].attribution, 'not attributed');
        assert.equal(records[0].command, BROAD_COMMAND);
        assert.equal(records[0].artifact_sha256, digest(artifactBytes));
        assert.deepEqual(records[0].artifact, artifact);
        assert.ok(records[0].failure_event_sha256);
        assert.equal(loadTaskFullSuiteConfig(project.root, TASK).selection.status, 'current');
        const executions = events(project).filter(event => /^FULL_SUITE_VALIDATION_(?:PASSED|FAILED)$/u.test(String(event.event_type)));
        assert.equal(executions.length, 1, 'narrowing must not run the broad command again');
        const after = fs.readFileSync(path.join(project.root, BUNDLE, `runtime/task-events/${TASK}.jsonl`));
        assert.deepEqual(after.subarray(0, timelineBefore.length), timelineBefore);
        succeeds(gate(project, 'materialize-review-follow-up-tasks', ['--review-type', 'recorded-out-of-scope'], candidate().readerCli));
        const children = parseCanonicalActiveTaskQueue(fs.readFileSync(path.join(project.root, 'TASK.md'), 'utf8')).rows
            .filter(row => row.notes.includes('out_of_scope_follow_up=grouped') && row.notes.includes(`out_of_scope_parent=${TASK}`));
        assert.equal(children.length, 1, 'one grouped follow-up must retain the original unattributed failure');
        assert.match(children[0].notes, /Tests: not attributed/u);
        assert.ok(children[0].notes.includes(digest(artifactBytes)));
        assert.equal(ownRunCount(project), 2, 'the materialize step reruns the recorded broad command once');
        assert.match(children[0].notes, /; Recheck: it exited [1-9]/u, 'the broad command fails again, so the row keeps the original evidence');
        const narrowedNext = navigate(project, candidate().readerCli);
        assert.equal(narrowedNext.next_gate, 'full-suite-validation', routeText(narrowedNext));
        succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT], candidate().readerCli));
        assert.equal(ownRunCount(project), 3, 'narrow validation must execute only the own-test command');
        assert.deepEqual(readRecordedOutOfScopeFailures(project.root, TASK)[0].artifact, artifact,
            'a narrow PASS must not turn the retained broad failure into PASS');
        if (previousSelectionLine) {
            const previousSelection = JSON.parse(previousSelectionLine) as { integrity: { event_sha256: string }; details: { task_test_selection_authority: unknown } };
            const replacement = events(project).filter(event => event.event_type === 'TASK_TEST_SELECTION_RECORDED').at(-1)!;
            const lineage = JSON.stringify(replacement.details);
            assert.ok([digest(Buffer.from(previousSelectionLine)), previousSelection.integrity.event_sha256,
                digest(Buffer.from(JSON.stringify(previousSelection.details.task_test_selection_authority)))]
                .some(hash => lineage.includes(hash)), 'T-441 §8.6: replacement must reference the authenticated previous selection identity');
        }
        assert.ok(fs.existsSync(rawOutputPath), 'T-441 §8.1,3: narrow PASS must retain the original authenticated broad FAILED output');
        assert.deepEqual(fs.readFileSync(rawOutputPath), rawOutput, 'old raw failure output must remain byte-for-byte intact');
    });
}

test('P4/T-457: update refuses a task after reset and real re-entry', { timeout: 180_000 }, () => {
    const project = createProject(root, tagged(), 'reset');
    prepare(project);
    assert.equal(loadTaskFullSuiteConfig(project.root, TASK).selection.status, 'missing');
    succeeds(select(project));
    assert.equal(loadTaskFullSuiteConfig(project.root, TASK).selection.status, 'current');
    enter(project, candidate().readerCli);
    const reentered = loadTaskFullSuiteConfig(project.root, TASK).selection;
    assert.equal(reentered.status, 'stale', 'a new entry invalidates prior execution authority');
    assert.equal(reentered.command, null);
    assert.equal(reentered.reviewedPreflight, undefined);
    succeeds(gate(project, 'task-reset', ['--reopen', '--confirm', '--one-action', '--operator-confirmed', 'yes',
        '--operator-confirmed-at-utc', new Date().toISOString()], candidate().readerCli));
    const missing = { status: 'missing', command: null, targets: [] };
    assert.deepEqual(loadTaskFullSuiteConfig(project.root, TASK).selection, missing);
    enter(project, candidate().readerCli);
    assert.deepEqual(loadTaskFullSuiteConfig(project.root, TASK).selection, missing);
    assertUpdateRefused(project, () => upgrade(project, candidate(), ['check-update', '--apply']));
    const premature = gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT], candidate().readerCli);
    assert.notEqual(premature.code, 0);
    assert.doesNotMatch(premature.output, /FULL_SUITE_VALIDATION_PASSED/u);
    assert.equal(ownRunCount(project), 0);
});

test('P4/T-441: a failed own target cannot be dropped while migrating to a new selection', { timeout: 180_000 }, () => {
    const project = createProject(root, old(), 'own-failed');
    fs.writeFileSync(path.join(project.root, project.sourcePath), 'exports.total = (a, b) => a - b;\n');
    prepare(project, candidate().readerCli);
    succeeds(select(project));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    assert.notEqual(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]).code, 0);
    const originalFailure = events(project).filter(event => event.event_type === 'FULL_SUITE_VALIDATION_FAILED').at(-1)!;
    const failureOutputPath = path.resolve(project.root, String((originalFailure.details as Record<string, unknown>).output_artifact_path));
    const failureOutput = fs.readFileSync(failureOutputPath);
    const before = events(project).filter(event => event.event_type === 'TASK_TEST_SELECTION_RECORDED').length;
    const dropped = select(project, 'node -e "process.exit(0)"', candidate().readerCli);
    assert.notEqual(dropped.code, 0, dropped.output);
    assert.match(dropped.output, /target|selection|test/iu);
    assert.equal(events(project).filter(event => event.event_type === 'TASK_TEST_SELECTION_RECORDED').length, before);
    const timelineBefore = fs.readFileSync(path.join(project.root, BUNDLE, `runtime/task-events/${TASK}.jsonl`));
    fs.writeFileSync(path.join(project.root, project.sourcePath), 'exports.total = (a, b) => a + b;\n// task implementation\n');
    let fixedNext = navigate(project, candidate().readerCli);
    for (let step = 0; step < 4 && ['load-rule-pack', 'handshake-diagnostics', 'shell-smoke-preflight',
        'restart-coherent-cycle'].includes(String(fixedNext.next_gate)); step += 1) {
        succeeds(follow(project, (fixedNext.commands as Array<{ command: string }>)[0].command, candidate().readerCli));
        fixedNext = navigate(project, candidate().readerCli);
    }
    refresh(project, candidate().readerCli);
    succeeds(select(project, project.ownCommand, candidate().readerCli));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT], candidate().readerCli));
    fixedNext = navigate(project, candidate().readerCli);
    for (let step = 0; step < 6; step += 1) {
        if (['restart-coherent-cycle', 'compile-gate'].includes(String(fixedNext.next_gate))) {
            succeeds(follow(project, (fixedNext.commands as Array<{ command: string }>)[0].command, candidate().readerCli));
        } else if (fixedNext.next_gate === 'quality-checklist') quality(project, candidate().readerCli);
        else if (fixedNext.next_gate === 'task-test-selection') succeeds(select(project, project.ownCommand, candidate().readerCli));
        else break;
        fixedNext = navigate(project, candidate().readerCli);
    }
    assert.equal(fixedNext.next_gate, 'full-suite-validation', 'a fixed own failure must route to the same own-test command: ' + routeText(fixedNext));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT], candidate().readerCli));
    assert.equal(ownRunCount(project), 2, 'the own target must fail first and genuinely run again after its source fix');
    const timelineAfter = fs.readFileSync(path.join(project.root, BUNDLE, `runtime/task-events/${TASK}.jsonl`));
    assert.deepEqual(timelineAfter.subarray(0, timelineBefore.length), timelineBefore);
    assert.equal(events(project).filter(event => event.event_type === 'FULL_SUITE_VALIDATION_FAILED').length, 1);
    assert.deepEqual(fs.readFileSync(failureOutputPath), failureOutput, 'own-failure raw evidence also survives recovery');
});

test('P4/T-441 §8.5: an old active task without execution identity gets an own-test selection route', { timeout: 180_000 }, () => {
    const project = createProject(root, old(), 'no-execution');
    succeeds(cli(project, ['workflow', 'set', '--target-root', project.root, '--full-suite-command', OWN_COMMAND,
        '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]));
    prepare(project, candidate().readerCli);
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]));
    assert.equal(ownRunCount(project), 1, 'legacy PASS without a selection must be genuinely produced');
    const before = retainedBytes(project);
    assert.equal(loadTaskFullSuiteConfig(project.root, TASK).selection.status, 'missing');
    const next = gate(project, 'next-step', ['--as-json'], candidate().readerCli);
    succeeds(next);
    assertRetained(project, before);
    const missingIdentityNext = JSON.parse(next.output) as Record<string, unknown>;
    assert.equal(missingIdentityNext.next_gate, 'task-test-selection', routeText(missingIdentityNext));
    assert.doesNotMatch(routeText(missingIdentityNext), /ask (?:the )?operator|operator-only/iu);
    succeeds(select(project, OWN_COMMAND, candidate().readerCli));
    const selectedNext = navigate(project, candidate().readerCli);
    assert.equal(selectedNext.next_gate, 'full-suite-validation',
        'T-441 §8.5: navigator must require a fresh own-test run, not reuse a PASS recorded before selection identity existed: ' + routeText(selectedNext));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT], candidate().readerCli));
    assert.equal(ownRunCount(project), 2, 'missing old identity requires a new own-test process, not reuse of the old PASS');
});

test('P4/T-441: selecting the old project command offers executable own-test reselection', { timeout: 180_000 }, () => {
    const project = createProject(root, tagged(), 'project-command');
    prepare(project, candidate().readerCli);
    succeeds(select(project, BROAD_COMMAND));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    const next = routeText(navigate(project, candidate().readerCli));
    assert.match(next, /workflow set/u);
    assert.match(next, /tests\/total[.]test[.]cjs/u);
    assert.match(next, /<command that runs only this task/u);
    assert.doesNotMatch(next, /operator.*(?:decision|confirmation).*required/iu);
});

for (const mode of ['throw', 'exit'] as const) {
    test(`P4/T-441: active task is refused before an update can reach the ${mode} interruption`, { timeout: 180_000 }, () => {
        const project = createProject(root, release(), `active-update-${mode}`);
        enter(project);
        assertUpdateRefused(project, () => interruptUpdate(project, candidate(), mode));
    });
}

test('P4/T-441: interrupted update exception rolls back real materialization with no active task', { timeout: 300_000 }, () => {
    const project = createProject(root, release(), 'update-exception');
    const before = retainedBytes(project);
    const queueBefore = fs.readFileSync(path.join(project.root, 'TASK.md'));
    const launcherBefore = fs.readFileSync(project.cli);
    const failed = interruptUpdate(project, candidate(), 'throw');
    assert.equal(failed.code, 19, failed.output);
    assert.match(failed.output, /rollback completed successfully.*P4 interruption/isu);
    assertRetained(project, before, true);
    assert.deepEqual(fs.readFileSync(path.join(project.root, 'TASK.md')), queueBefore);
    assert.deepEqual(fs.readFileSync(project.cli), launcherBefore);
    succeeds(cli(project, ['workflow', 'show', '--target-root', project.root]));
});

test('P4/T-441: actual killed update with no active task retains a verified snapshot and safe recovery', { timeout: 300_000 }, () => {
    const project = createProject(root, release(), 'update-crash');
    const before = retainedBytes(project);
    const queueBefore = fs.readFileSync(path.join(project.root, 'TASK.md'));
    const stopped = interruptUpdate(project, candidate(), 'exit');
    assert.equal(stopped.code, 17, stopped.output);
    assert.ok(fs.existsSync(path.join(project.root, BUNDLE, 'live/docs/agent-rules/90-review-trigger-matrix.md')),
        'the candidate rules must have materialized before the crash');
    const snapshotsRoot = path.join(project.root, BUNDLE, 'runtime/update-rollbacks');
    const snapshots = fs.readdirSync(snapshotsRoot).filter(name => name.startsWith('update-'));
    assert.equal(snapshots.length, 1, 'the real update must leave its authenticated rollback snapshot');
    const snapshot = path.join(snapshotsRoot, snapshots[0]);
    assert.ok(readRollbackRecords(snapshot).length > 0, 'read and verify the actual snapshot even if rollback is refused');
    const rolledBack = cli(project, ['rollback', '--target-root', project.root, '--snapshot-path',
        snapshot], candidate().readerCli, 240_000);
    if (rolledBack.code === 0) {
        assertRetained(project, before, true);
        assert.deepEqual(fs.readFileSync(path.join(project.root, 'TASK.md')), queueBefore);
        succeeds(cli(project, ['workflow', 'show', '--target-root', project.root]));
    } else {
        assert.match(rolledBack.output, /integrity|authority|owner|lock|sentinel|process/iu, 'only a real safety boundary may refuse rollback');
        assert.match(rolledBack.output, /(?:node .*garda[.]js|garda) (?:rollback|repair|doctor|gate) /iu,
            'T-441/R7: a refused interrupted update needs an executable recovery route');
        assertRetained(project, before, true);
    }
});

test('P4/T-441 §8.2: a damaged old execution artifact cannot become reusable PASS', { timeout: 180_000 }, () => {
    const project = createProject(root, tagged(), 'tampered');
    prepare(project);
    succeeds(select(project));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]));
    assert.equal(loadTaskFullSuiteConfig(project.root, TASK).selection.status, 'current');
    const event = events(project).find(event => event.event_type === 'FULL_SUITE_VALIDATION_PASSED')!;
    assert.ok(event);
    const artifact = path.resolve(project.root, String((event.details as Record<string, unknown>).artifact_path));
    fs.appendFileSync(artifact, ' '); // Negative control: deliberately damage bytes, never re-sign them.
    const next = gate(project, 'next-step', ['--as-json'], candidate().readerCli);
    const output = next.code === 0 ? routeText(JSON.parse(next.output) as Record<string, unknown>) : next.output;
    assert.match(output, /(?:hash|digest|integrity|artifact|evidence).*(?:mismatch|changed|invalid|stale|missing)|full-suite-validation/isu);
    assert.match(output, /gate |workflow set/u, 'a refusal needs an executable route');
    assert.doesNotMatch(output, /"gate"\s*:\s*"(?:completion-gate|human-commit)"/u);
});

test('P4/T-406,T-408: packed tarball update refuses an active owner', { timeout: 300_000 }, () => {
    const packed = packedCandidate ??= packRuntime(root, candidate());
    const project = createProject(root, release(), 'pack-active');
    enter(project);
    assertUpdateRefused(project, () => upgrade(project, packed, ['update'], ['--package-spec', packed.tarball]));
});

test('P4: alternate bundle replacement commands refuse an active task', { timeout: 180_000 }, () => {
    const project = createProject(root, release(), 'alternate-update');
    enter(project);
    for (const args of [
        ['update', 'git', '--repo-url', candidate().root, '--trust-override', '--no-prompt'],
        ['install'],
        ['setup'],
        ['rollback', '--to-version', '9.9.9']
    ]) {
        assertUpdateRefused(project, () => command(process.execPath, [
            candidate().cli, ...args, '--target-root', project.root
        ], project.root));
    }
});

test('P4: packed upgrade from 1.4.4 syncs the bundle, keeps the current config and preserves finished history', { timeout: 300_000 }, () => {
    const packed = packedCandidate ??= packRuntime(root, candidate());
    assert.match(fs.readFileSync(path.join(packed.root, 'docs/configuration.md'), 'utf8'), /task_test_validation.*full_suite_validation/u);
    assert.match(fs.readFileSync(path.join(packed.root, 'AGENT_INIT_PROMPT.md'), 'utf8'),
        /workflow set --task-test-enabled true --task-test-command/u);

    const project = createProject(root, release(), 'pack-idle');
    const bundle = path.join(project.root, BUNDLE);
    assert.equal(fs.readFileSync(path.join(bundle, 'VERSION'), 'utf8').trim(), '1.4.4');
    // Seed the existing DONE row's history with the historical runtime's signed event writer.
    succeeds(command(process.execPath, ['-e',
        "const [bundle] = process.argv.slice(1); " +
        "require(require('node:path').join(bundle, 'dist/src/gate-runtime/task-events.js')).appendTaskEvent(" +
        "bundle, 'T-HISTORY', 'STATUS_CHANGED', 'INFO', 'Historical closeout', { new_status: 'DONE' });", bundle], project.root));
    const history = path.join(bundle, 'runtime/task-events/T-HISTORY.jsonl');
    const historyBefore = fs.readFileSync(history);
    assert.ok(isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(history, 'T-HISTORY').status));
    const configPath = `${BUNDLE}/live/config/workflow-config.json`;
    const configBefore = json(project.root, configPath);
    // 1.4.4 ships per-file runtime modules; the candidate ships one runtime bundle and entry stubs.
    const selectionModule = 'dist/src/cli/commands/workflow/workflow-command-task-test-selection.js';
    const runtimeBundle = 'dist/src/garda-runtime.js';
    const distTree = (base: string) => new Map(fs.readdirSync(path.join(base, 'dist'), { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile()).map(entry => {
            const file = path.join(entry.parentPath, entry.name);
            return [path.relative(base, file).split(path.sep).join('/'), digest(fs.readFileSync(file))];
        }));
    assert.ok(fs.existsSync(path.join(bundle, selectionModule)) && !fs.existsSync(path.join(bundle, runtimeBundle)));
    assert.ok(!fs.existsSync(path.join(packed.root, selectionModule)) && fs.existsSync(path.join(packed.root, runtimeBundle)));

    succeeds(upgrade(project, packed));

    const triggerMatrix = 'docs/agent-rules/90-review-trigger-matrix.md';
    assert.deepEqual(fs.readFileSync(path.join(bundle, 'live', triggerMatrix)),
        fs.readFileSync(path.join(packed.root, 'template', triggerMatrix)));
    assert.deepEqual(fs.readFileSync(project.cli), fs.readFileSync(packed.cli));
    // The whole runtime is replaced: no stale per-file module of the old layout survives beside the bundle.
    assert.deepEqual(distTree(bundle), distTree(packed.root));
    const configAfter = json(project.root, configPath);
    // The released 1.4.4 config already has the 2.0 shape (2.0 keeps the stored keys), so the user's values stay as they are.
    assert.deepEqual(configAfter, configBefore, 'update keeps the current 1.4.4 config');
    assert.equal((configAfter.full_suite_validation as { command: string }).command, BROAD_COMMAND);
    assert.deepEqual(fs.readFileSync(history), historyBefore);
    const closed = cli(project, ['gate', 'task-events-summary', '--repo-root', project.root, '--task-id', 'T-HISTORY', '--as-json']);
    succeeds(closed);
    assert.ok(isAuthenticatedTaskHistoryStatus(JSON.parse(closed.stdout).integrity.status));
    assert.match(closed.stdout, /STATUS_CHANGED/u);
});

for (const shape of ['python', 'opaque'] as const) {
    test(`P4/T-406,T-408: ${shape} project shape resumes an old active task through native own-test execution`, { timeout: 180_000 }, () => {
        if (shape === 'python') succeeds(command('python', ['--version'], root));
        const project = createProject(root, old(), `shape-${shape}`, false, shape);
        prepare(project, candidate().readerCli);
        // Independent fixture sanity, never offered to Garda as execution evidence.
        succeeds(shape === 'python' ? command('python', ['-m', 'unittest', 'tests/test_total.py'], project.root)
            : command(process.execPath, ['tooling/orbit.cjs', 'specs/total.case'], project.root));
        const entryBefore = fs.readFileSync(path.join(project.root, BUNDLE, `runtime/reviews/${TASK}-task-mode.json`));
        succeeds(select(project, project.ownCommand, candidate().readerCli));
        succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT], candidate().readerCli));
        succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT], candidate().readerCli));
        const passed = events(project).filter(event => event.event_type === 'FULL_SUITE_VALIDATION_PASSED');
        assert.equal(passed.length, 1);
        assert.equal((passed[0].details as Record<string, unknown>).command, project.ownCommand);
        assert.deepEqual(fs.readFileSync(path.join(project.root, BUNDLE, `runtime/reviews/${TASK}-task-mode.json`)), entryBefore);
        const next = navigate(project, candidate().readerCli);
        assert.notEqual(next.status, 'ERROR', JSON.stringify(next));
        assert.doesNotMatch(routeText(next), /ask (?:the )?operator|unknown stack|unsupported stack/iu);
        assert.ok((next.commands as unknown[]).length, 'continuation must expose an executable next step');
    });
}

test('P4/T-441 §8.1,7: update refuses after an old failed test review', { timeout: 420_000 }, async () => {
    const project = createProject(root, release(), 'failed-review');
    prepare(project);
    succeeds(select(project));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]));
    succeeds(await review(project, 'code', 'PASS'));
    const failed = await review(project, 'test', 'FAIL');
    assert.doesNotMatch(failed.output, /GARDA_CLI_FAILED|REVIEW_RESULT_REFUSED/u);
    const recorded = events(project).filter(event => event.event_type === 'REVIEW_RECORDED');
    assert.equal(recorded.length, 2, 'both old review verdicts must come from native receipt publication');
    const failedRecord = recorded.find(event => (event.details as Record<string, unknown>).review_type === 'test')!;
    const failedDetails = failedRecord.details as { review_findings_disposition: { verdict: string }; review_artifact_sha256: string };
    assert.equal(failedDetails.review_findings_disposition.verdict, 'fail_for_fix_now', 'the old failed review must really be recorded');
    const failedArtifact = fs.readFileSync(path.join(project.root, BUNDLE, `runtime/reviews/${TASK}-test.md`));
    assert.equal(digest(failedArtifact), failedDetails.review_artifact_sha256);
    assertUpdateRefused(project, () => upgrade(project, candidate()));
});

test('P4/T-450-1-F1: update refuses the owner accepted by native legacy entry', { timeout: 180_000 }, () => {
    const project = createProject(root, release(), 'legacy-update', true);
    enter(project);
    assertUpdateRefused(project, () => upgrade(project, candidate()));
});

test('P4: update refuses unknown active task discovery and explains how to recover', { timeout: 180_000 }, () => {
    const project = createProject(root, release(), 'unknown-update');
    const queue = path.join(project.root, 'TASK.md');
    fs.renameSync(queue, path.join(project.root, 'original-task-queue.md'));
    fs.mkdirSync(queue);
    assertUpdateRefused(project, () => {
        const result = upgrade(project, candidate(), ['check-update', '--apply']);
        assert.match(result.output, /task queue TASK[.]md: is not a regular file .*Restore TASK[.]md as a regular file[.] Restore readable, project-local task state/u);
        assert.match(result.output, /Then rerun garda update[.]/u);
        return result;
    }, [/Active task discovery is unknown/u]);
});


// T-441 idle states created by the real 1.4.4 release candidate, and its remaining active-task refusals.
const DECISION_1_4_4 = ['--estimated-changed-files', '2'];
const NEW_TASK = 'T-P4-NEXT';

/** Finish the task through the real 1.4.4 lifecycle; after the reviews, follow its own navigator to DONE. */
async function finishTask(project: Project): Promise<void> {
    prepare(project, project.cli, DECISION_1_4_4);
    succeeds(select(project));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]));
    succeeds(await review(project, 'code', 'PASS'));
    succeeds(await review(project, 'test', 'PASS'));
    let next = navigate(project);
    for (let step = 0; step < 6 && next.status !== 'DONE'; step += 1) {
        succeeds(follow(project, (next.commands as Array<{ command: string }>)[0].command, project.cli));
        next = navigate(project);
    }
    assert.equal(next.status, 'DONE', routeText(next));
    assert.ok(events(project).some(event => event.event_type === 'COMPLETION_GATE_PASSED'));
    assert.match(fs.readFileSync(path.join(project.root, 'TASK.md'), 'utf8'), new RegExp(`\\| ${TASK} \\| 🟩 DONE \\|`, 'u'));
}

/** After the update, a new queue row routes to normal task entry and enters through the updated launcher. */
function startNewTask(project: Project): void {
    const queuePath = path.join(project.root, 'TASK.md');
    const queue = fs.readFileSync(queuePath, 'utf8');
    const historyRow = queue.split('\n').find(line => line.startsWith('| T-HISTORY |'))!;
    assert.ok(historyRow, queue);
    fs.writeFileSync(queuePath, queue.replace(historyRow, `${historyRow}\n| ${NEW_TASK} | TODO | P2 | billing | Follow-up total | unassigned | 2026-12-05 | balanced | Started after the update |`));
    const newGate = (name: string, args: string[] = []) => cli(project, ['gate', name, '--task-id', NEW_TASK, '--repo-root', project.root, ...args]);
    const route = newGate('next-step', ['--as-json']);
    succeeds(route);
    const before = JSON.parse(route.output) as Record<string, unknown>;
    assert.equal(before.next_gate, 'enter-task-mode', routeText(before));
    succeeds(newGate('enter-task-mode', ['--entry-mode', 'EXPLICIT_TASK_EXECUTION', '--task-summary', 'Follow-up total',
        '--provider', 'Codex', '--routed-to', 'AGENTS.md', '--start-banner', 'Garda captures my mind',
        '--planned-changed-file', project.sourcePath, '--planned-changed-file', project.testPath]));
    const entered = newGate('next-step', ['--as-json']);
    succeeds(entered);
    const after = JSON.parse(entered.output) as Record<string, unknown>;
    assert.equal(after.next_gate, 'load-rule-pack', 'the new task continues with its ordinary entry rules: ' + routeText(after));
}

/**
 * A finished task opens no lifecycle gate after the update: it is DONE or blocked on later workspace drift without a
 * command. A task compacted into its verified ledger has no workspace binding left and must read as DONE.
 */
function assertFinishedStaysClosed(project: Project, compacted = false): void {
    const result = gate(project, 'next-step', ['--as-json']);
    assert.equal(result.code, 0, result.output);
    const route = JSON.parse(result.output) as Record<string, unknown>;
    assert.ok(route.status === 'DONE' || (!compacted && route.next_gate === 'post-done-drift'), routeText(route));
    assert.deepEqual(route.commands, [], routeText(route));
}

test('P4/T-441 idle 1.4.4: linked worktree with user edits, custom profile, skill pack, Octopus hook and a finished task updates from the pack and starts a new task', { timeout: 900_000 }, async () => {
    const packed = packedCandidate ??= packRuntime(root, candidate());
    const project = createProject(root, release(), 'idle-linked', false, 'node', { linkedWorktree: true, agentFiles: ['AGENTS.md', 'CLAUDE.md'] });
    const primary = `${project.root}-primary`;
    const bundle = path.join(project.root, BUNDLE);
    assert.equal(fs.readFileSync(path.join(bundle, 'VERSION'), 'utf8').trim(), '1.4.4');
    await finishTask(project);
    // Ordinary user edits: text after Garda's managed blocks and the user-owned project memory.
    const userNotes = new Map<string, string>();
    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
        const filePath = path.join(project.root, file);
        const text = fs.readFileSync(filePath, 'utf8');
        assert.match(text, /garda-agent-orchestrator:managed-end/u, file);
        const note = `\n## Team notes (${file})\n\nUser-owned instruction that must survive the update.\n`;
        fs.writeFileSync(filePath, text + note);
        userNotes.set(file, note);
    }
    const memory = path.join(bundle, 'live/docs/project-memory/context.md');
    fs.appendFileSync(memory, '\n## Team context\n\nBilling totals are reviewed by the finance team.\n');
    const memoryBytes = fs.readFileSync(memory);
    succeeds(cli(project, ['profile', 'create', 'p4-custom', '--copy-from', 'strict', '--description', 'P4 custom review profile', '--target-root', project.root]));
    succeeds(cli(project, ['profile', 'use', 'p4-custom', '--target-root', project.root]));
    succeeds(cli(project, ['skills', 'add', 'docs-process', '--target-root', project.root]));
    const profilesPath = `${BUNDLE}/live/config/profiles.json`;
    const customProfile = (json(project.root, profilesPath).user_profiles as Record<string, unknown>)['p4-custom'];
    assert.ok(customProfile);
    const packSkill = path.join(bundle, 'live/skills/adr-writer/SKILL.md');
    const packSkillBytes = fs.readFileSync(packSkill);
    // A hook left by an Octopus-era install in the Git directory that the linked worktree shares.
    const hookPath = path.join(primary, '.git/hooks/pre-commit');
    const userHook = '#!/usr/bin/env bash\n# Team lint hook\necho "team pre-commit"\n';
    fs.writeFileSync(hookPath, `${userHook}\n# Octopus-agent-orchestrator:commit-guard-start\necho "legacy guard"\n# Octopus-agent-orchestrator:commit-guard-end\n`);
    const primaryHead = command('git', ['rev-parse', 'HEAD'], primary).output;
    const retained = retainedBytes(project);

    succeeds(upgrade(project, packed));

    assert.equal(fs.readFileSync(path.join(bundle, 'VERSION'), 'utf8').trim(), fs.readFileSync(path.join(packed.root, 'VERSION'), 'utf8').trim());
    assert.deepEqual(fs.readFileSync(project.cli), fs.readFileSync(packed.cli));
    for (const [file, note] of userNotes) assert.ok(fs.readFileSync(path.join(project.root, file), 'utf8').endsWith(note), `${file} keeps its user section`);
    assert.deepEqual(fs.readFileSync(memory), memoryBytes, 'user-owned project memory is preserved byte-for-byte');
    const profilesAfter = json(project.root, profilesPath);
    assert.equal(profilesAfter.active_profile, 'p4-custom');
    assert.deepEqual((profilesAfter.user_profiles as Record<string, unknown>)['p4-custom'], customProfile);
    assert.deepEqual(json(project.root, `${BUNDLE}/live/config/skill-packs.json`).installed_packs, ['docs-process']);
    assert.deepEqual(fs.readFileSync(packSkill), packSkillBytes);
    const skills = cli(project, ['skills', 'list', '--target-root', project.root]);
    succeeds(skills);
    assert.match(skills.output, /InstalledPacks: docs-process/u);
    for (const retired of ['orchestration', 'orchestration-depth1']) {
        assert.ok(!fs.existsSync(path.join(bundle, 'live/skills', retired)), `the released 1.4.4 ${retired} skill is recognised and retired`);
    }
    assert.equal(fs.readFileSync(hookPath, 'utf8'), userHook, 'the legacy block is removed and the user hook lines are kept');
    assert.equal(command('git', ['rev-parse', 'HEAD'], primary).output, primaryHead);
    assertRetained(project, retained, true);
    const closed = cli(project, ['gate', 'task-events-summary', '--repo-root', project.root, '--task-id', TASK, '--as-json']);
    succeeds(closed);
    assert.ok(isAuthenticatedTaskHistoryStatus(JSON.parse(closed.stdout).integrity.status));
    assert.match(closed.stdout, /COMPLETION_GATE_PASSED/u);
    assertFinishedStaysClosed(project);
    startNewTask(project);
});

test('P4/T-441 idle 1.4.4: an archived DONE task keeps its verified ledger history through the packed update and a new task starts', { timeout: 900_000 }, async () => {
    const packed = packedCandidate ??= packRuntime(root, candidate());
    const project = createProject(root, release(), 'idle-archived');
    const bundle = path.join(project.root, BUNDLE);
    await finishTask(project);
    // The operator shortens healthy-DONE retention so 1.4.4's own cleanup archives the task now.
    const policyPath = path.join(bundle, 'live/config/runtime-retention.json');
    const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8')) as { healthy_done: { compact_after_days: number } };
    policy.healthy_done.compact_after_days = 0;
    fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2) + '\n');
    const archived = cli(project, ['cleanup', '--target-root', project.root, '--confirm']);
    succeeds(archived);
    assert.match(archived.output, /RuntimeRetentionSample: T-P4:healthy_done->compact_ledger_candidate:VERIFIED:eligible/u);
    const ledgerPath = path.join(bundle, `runtime/task-ledger/${TASK}.json`);
    assert.ok(!fs.existsSync(path.join(bundle, `runtime/task-events/${TASK}.jsonl`)), 'archiving compacts the task to its ledger history');
    const ledgerBytes = fs.readFileSync(ledgerPath);
    const ledger = JSON.parse(ledgerBytes.toString('utf8')) as { verification: { status: string }; lifecycle: { queue_status: string } };
    assert.equal(ledger.verification.status, 'VERIFIED');
    assert.equal(ledger.lifecycle.queue_status, 'DONE');
    const retained = retainedBytes(project);

    const updated = upgrade(project, packed);
    succeeds(updated);
    assert.match(updated.output, /orchestration: removed[\s\S]*orchestration-depth1: removed/u);

    assert.deepEqual(fs.readFileSync(ledgerPath), ledgerBytes, 'the archived ledger is preserved byte-for-byte');
    // No timeline remains after archiving, so every retained review, receipt and audit byte must stay identical.
    assertRetained(project, retained);
    // The updated runtime reads and verifies the 1.4.4 ledger and keeps it as the task's history.
    const preview = cli(project, ['cleanup', '--target-root', project.root, '--dry-run']);
    succeeds(preview);
    assert.match(preview.output, /RuntimeRetentionLedgerStatus: verified=1, missing=0, incomplete=0, contradictory=0, invalid=0/u);
    assert.match(preview.output, /Nothing to clean up[.]/u);
    assertFinishedStaysClosed(project, true);
    startNewTask(project);
});

test('P4/T-441: update refuses a 1.4.4 task with saved split-required WIP', { timeout: 300_000 }, () => {
    const project = createProject(root, release(), 'saved-wip');
    enterAndCheckShell(project);
    const contractPath = `${BUNDLE}/runtime/${TASK}-work-package-contract.json`;
    const workPackage = (taskId: string, area: string) => ({ task_id: taskId, profile: 'balanced', root_cause_area: area,
        objective: `Implement the ${area} behavior on its own.`, scope_obligations: [`Change only the ${area} code path and its regression.`],
        validation_contract: [`Run the own total regression test for the ${area} behavior.`], finding_obligation_ids: [], required_review_types: ['code'] });
    write(project.root, contractPath, JSON.stringify({ schema_version: 2, finding_obligations: [],
        work_packages: [workPackage(`${TASK}-1`, 'sum-path'), workPackage(`${TASK}-2`, 'sign-path')] }, null, 2));
    succeeds(gate(project, 'record-strict-decomposition-decision', ['--decision', 'split-required', '--task-profile', 'balanced',
        '--task-summary', 'Continue total', '--reason', 'Summation and sign handling are independent behaviors that need separate review cycles.',
        '--scope-risk', 'Two independent arithmetic behaviors.', '--expected-review-type', 'code',
        '--atomicity-constraint', 'Each child keeps its source and regression together.',
        '--proposed-child-task-id', `${TASK}-1`, '--proposed-child-task-id', `${TASK}-2`, '--work-package-contract-path', contractPath]));
    fs.appendFileSync(path.join(project.root, project.sourcePath), project.sourceEdit);
    succeeds(gate(project, 'classify-change', ['--task-intent', 'Continue total', '--changed-file', project.sourcePath, '--output-path', PREFLIGHT]));
    const next = navigate(project);
    assert.equal(next.next_gate, 'strict-decomposition-split-routing', routeText(next));
    const wipRoot = path.join(project.root, BUNDLE, `runtime/wip/${TASK}/split-required`);
    const captures = fs.readdirSync(wipRoot);
    assert.equal(captures.length, 1);
    assert.ok(fs.existsSync(path.join(wipRoot, captures[0], 'manifest.json')));
    assert.match(fs.readFileSync(path.join(wipRoot, captures[0], 'unstaged.patch'), 'utf8'), /task implementation/u);
    assert.equal(command('git', ['status', '--porcelain', '--', project.sourcePath], project.root).output, '', 'the WIP is saved and suspended from the worktree');
    assertUpdateRefused(project, () => upgrade(project, candidate()));
});

test('P4/T-441: update refuses a 1.4.4 task held by the review-cycle guard', { timeout: 420_000 }, async () => {
    const project = createProject(root, release(), 'held');
    succeeds(cli(project, ['workflow', 'set', '--target-root', project.root, '--review-cycle-max-failed-non-test-reviews', '1',
        '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]));
    prepare(project, project.cli, DECISION_1_4_4);
    succeeds(select(project));
    succeeds(gate(project, 'compile-gate', ['--preflight-path', PREFLIGHT]));
    succeeds(gate(project, 'full-suite-validation', ['--preflight-path', PREFLIGHT]));
    const failed = await review(project, 'code', 'FAIL');
    assert.doesNotMatch(failed.output, /GARDA_CLI_FAILED|REVIEW_RESULT_REFUSED/u);
    const held = navigate(project);
    assert.equal(held.next_gate, 'split-required-latch', routeText(held));
    assertUpdateRefused(project, () => upgrade(project, candidate()), [
        new RegExp(`Update refused because a task is held in SPLIT_REQUIRED and may hold saved work in progress[.]\\r?\\n- ${TASK} — Continue total \\(SPLIT_REQUIRED\\)[.] It is held in SPLIT_REQUIRED because the review-cycle or scope-budget guard requires a split, and it may hold saved work in progress[.]`, 'u'),
        new RegExp(`Run garda next-step "${TASK}" to split it into linked child tasks`, 'u'),
        new RegExp(`gate list-split-required-wip --task-id "${TASK}" --repo-root "[.]"`, 'u'),
        new RegExp(`gate task-reset --task-id "${TASK}" --reopen --confirm --repo-root "[.]"`, 'u'),
        /Then rerun garda update[.]/u
    ]);
});
