import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { it, mock } from 'node:test';
import * as gateReviewHandlers from '../../../../../../src/cli/commands/gate-review-handlers';
import * as findingsVerdict from '../../../../../../src/gates/review/review-findings-artifact-verdict';
import { readReviewOutputCorrectionArtifact } from '../../../../../../src/gates/review/review-output-correction';
import {
    createTempRepo, seedPromptBoundReviewFixture, prepareReviewerLaunchForTest,
    recordReviewerDelegationStartedForTest, launchArtifactInputArgsForTest,
    runCliWithCapturedOutput, readTaskTimelineEvents
} from '../review-launch/gates-command-review-launch-fixtures';
import { buildNoFindingsJsonReviewReport } from './gates-command-review-result-fixtures';

it('preserves the attested controller invocation when a Codex report requires correction', async () => {
    const repoRoot = createTempRepo();
    const taskId = 'T-CONTROLLER-CORRECTION';
    // These launches are isolated CLI fixtures, never production review evidence.
    const controllerId = '/root/unit-controller-correction';
    try {
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Codex' });
        const { launchArtifactPath, reviewerIdentity } = fixture;
        await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
        await recordReviewerDelegationStartedForTest({
            repoRoot, taskId, reviewerIdentity, launchArtifactPath,
            controllerInvocationId: controllerId, attestationSource: 'collaboration.spawn_agent'
        });
        const prepared = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
        const outputPath = String(prepared.review_output_path);
        assert.ok(path.isAbsolute(outputPath));
        const report = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
        report.unexpected = true;
        const rejectedBytes = `${JSON.stringify(report, null, 2)}\n`;
        fs.writeFileSync(outputPath, rejectedBytes, 'utf8');
        const complete = await runCliWithCapturedOutput([
            'gate', 'complete-reviewer-launch', '--task-id', taskId, '--review-type', 'code',
            '--repo-root', repoRoot, '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', reviewerIdentity, '--reviewer-launch-artifact-path', launchArtifactPath,
            '--controller-invocation-id', controllerId, '--attestation-source', 'collaboration.spawn_agent',
            ...launchArtifactInputArgsForTest(launchArtifactPath), '--fork-context', 'false', '--record-invocation'
        ], { cwd: repoRoot });
        assert.equal(complete.exitCode, 0, complete.errors.join('\n'));
        const launch = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
        assert.equal(launch.controller_invocation_id, controllerId);
        assert.equal(launch.provider_invocation_id, undefined);
        const invocation = [...readTaskTimelineEvents(repoRoot, taskId)]
            .reverse().find((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED');
        assert.equal((invocation?.details as Record<string, unknown>).provider_invocation_id, controllerId);
        const rejected = await runCliWithCapturedOutput([
            'gate', 'record-review-result', '--task-id', taskId, '--review-type', 'code',
            '--preflight-path', fixture.preflightPath, '--review-output-path', outputPath,
            '--repo-root', repoRoot, '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', reviewerIdentity
        ], { cwd: repoRoot });
        assert.notEqual(rejected.exitCode, 0);
        const correction = readReviewOutputCorrectionArtifact(
            path.join(fixture.reviewsRoot, `${taskId}-code-output-correction.json`)
        );
        assert.ok(correction.artifact, [...rejected.errors, ...rejected.logs].join('\n'));
        assert.deepEqual(correction.violations, []);
        assert.equal(correction.artifact?.transport_binding?.provider_invocation_id, controllerId);
        assert.equal(correction.artifact?.transport_binding?.session_availability, 'pending');
        assert.equal(correction.artifact?.recovery.selected_transport, 'live_reviewer_continuation');
        assert.equal(correction.artifact?.recovery.available_transports.includes('live_reviewer_continuation'), true);
        assert.equal(fs.readFileSync(outputPath, 'utf8'), rejectedBytes);
        assert.equal(fs.existsSync(path.join(fixture.reviewsRoot, `${taskId}-code-receipt.json`)), false);
        fs.writeFileSync(outputPath, JSON.stringify(buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId)));
        const check = await runCliWithCapturedOutput(['gate', 'record-review-result', '--check-only', '--task-id', taskId,
            '--review-type', 'code', '--review-output-path', outputPath, '--repo-root', repoRoot], { cwd: repoRoot });
        assert.equal(check.exitCode, 0, check.errors.join('\n'));
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

it('lets the launching agent check and correct a returned draft before completing the launch, then records it normally', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-CALLER-CHECK';
    const providerInvocationId = 'provider-caller-check';
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    await recordReviewerDelegationStartedForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath,
        providerInvocationId, attestationSource: 'provider.spawn_agent' });
    const launchBytes = fs.readFileSync(launchArtifactPath);
    const outputPath = String((JSON.parse(launchBytes.toString('utf8')) as Record<string, unknown>).review_output_path);
    const eventsBefore = JSON.stringify(readTaskTimelineEvents(repoRoot, taskId));
    const checkArgs = ['gate', 'record-review-result', '--check-only', '--task-id', taskId, '--review-type', 'code',
        '--review-context-path', fixture.reviewContextPath, '--review-output-path', outputPath, '--repo-root', repoRoot];

    // The reviewer could not run the check itself; the caller saves its returned JSON unchanged and checks it.
    const report = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
    report.unexpected = true;
    fs.writeFileSync(outputPath, JSON.stringify(report));
    const rejected = await runCliWithCapturedOutput(checkArgs, { cwd: repoRoot });
    assert.notEqual(rejected.exitCode, 0);
    assert.match(rejected.errors.join('\n'), /unknown field 'unexpected'/u);
    // The same reviewer returns a corrected object for the diagnostics.
    delete report.unexpected;
    fs.writeFileSync(outputPath, JSON.stringify(report));
    const passed = await runCliWithCapturedOutput(checkArgs, { cwd: repoRoot });
    assert.equal(passed.exitCode, 0, passed.errors.join('\n'));
    assert.deepEqual(fs.readFileSync(launchArtifactPath), launchBytes, 'check-only must not consume or change the launch');
    assert.equal(JSON.stringify(readTaskTimelineEvents(repoRoot, taskId)), eventsBefore, 'check-only must not append task events');

    const complete = await runCliWithCapturedOutput([
        'gate', 'complete-reviewer-launch', '--task-id', taskId, '--review-type', 'code',
        '--repo-root', repoRoot, '--reviewer-execution-mode', 'delegated_subagent',
        '--reviewer-identity', reviewerIdentity, '--reviewer-launch-artifact-path', launchArtifactPath,
        '--provider-invocation-id', providerInvocationId, '--attestation-source', 'provider.spawn_agent',
        ...launchArtifactInputArgsForTest(launchArtifactPath), '--fork-context', 'false', '--record-invocation'
    ], { cwd: repoRoot });
    assert.equal(complete.exitCode, 0, complete.errors.join('\n'));
    const recorded = await runCliWithCapturedOutput([
        'gate', 'record-review-result', '--task-id', taskId, '--review-type', 'code',
        '--preflight-path', fixture.preflightPath, '--review-output-path', outputPath,
        '--repo-root', repoRoot, '--reviewer-execution-mode', 'delegated_subagent',
        '--reviewer-identity', reviewerIdentity
    ], { cwd: repoRoot });
    assert.equal(recorded.exitCode, 0, [...recorded.errors, ...recorded.logs].join('\n'));
    assert.equal(fs.existsSync(path.join(fixture.reviewsRoot, `${taskId}-code-receipt.json`)), true);
    assert.equal(fs.existsSync(path.join(fixture.reviewsRoot, `${taskId}-code-output-correction.json`)), false);
    assert.deepEqual(readTaskTimelineEvents(repoRoot, taskId)
        .filter((event) => String(event.event_type).startsWith('REVIEW_OUTPUT_CORRECTION')), []);
});

it('delivers an unchanged piped reply only to its started reviewer and records a normal receipt', async t => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-PIPE-RETURN';
    const providerInvocationId = 'provider-pipe-return';
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    await recordReviewerDelegationStartedForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath,
        providerInvocationId, attestationSource: 'provider.spawn_agent' });
    const started = fs.readFileSync(launchArtifactPath, 'utf8');
    const output = JSON.parse(started).review_output_path;
    const events = JSON.stringify(readTaskTimelineEvents(repoRoot, taskId));
    const draft = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
    const reply = JSON.stringify(draft, null, 2) + '\r\n';
    const handlers = gateReviewHandlers as { readReviewOutputFromStdin: () => Promise<string> };
    const original = handlers.readReviewOutputFromStdin;
    t.after(() => { handlers.readReviewOutputFromStdin = original; });
    const reviewer = ['--task-id', taskId, '--review-type', 'code', '--repo-root', repoRoot,
        '--reviewer-execution-mode', 'delegated_subagent', '--reviewer-identity', reviewerIdentity];
    const send = async (input: string, id = providerInvocationId) => {
        handlers.readReviewOutputFromStdin = async () => input;
        return runCliWithCapturedOutput(['gate', 'complete-reviewer-launch', ...reviewer,
            '--reviewer-launch-artifact-path', launchArtifactPath, '--provider-invocation-id', id,
            '--attestation-source', 'provider.spawn_agent', ...launchArtifactInputArgsForTest(launchArtifactPath),
            '--fork-context', 'false', '--record-invocation', '--review-output-stdin'], { cwd: repoRoot });
    };
    for (const invalid of ['', 'EVIDENCE_REQUEST', JSON.stringify({ ...draft, task_id: 'T-OTHER' })]) {
        assert.notEqual((await send(invalid)).exitCode, 0);
    }
    assert.notEqual((await send(reply, 'unrelated-invocation')).exitCode, 0);
    assert.equal(fs.existsSync(output), false);
    fs.writeFileSync(output, 'existing reviewer draft');
    assert.notEqual((await send(reply)).exitCode, 0);
    assert.equal(fs.readFileSync(output, 'utf8'), 'existing reviewer draft');
    fs.unlinkSync(output);
    assert.equal(fs.readFileSync(launchArtifactPath, 'utf8'), started);
    assert.equal(JSON.stringify(readTaskTimelineEvents(repoRoot, taskId)), events);
    const completed = await send(reply);
    assert.equal(completed.exitCode, 0, completed.errors.join('\n'));
    assert.equal(fs.readFileSync(output, 'utf8'), reply);
    const recorded = await runCliWithCapturedOutput(['gate', 'record-review-result', ...reviewer,
        '--preflight-path', fixture.preflightPath, '--review-output-path', output], { cwd: repoRoot });
    assert.equal(recorded.exitCode, 0, recorded.errors.join('\n'));
    assert.ok(fs.existsSync(path.join(fixture.reviewsRoot, taskId + '-code-receipt.json')));
});

it('checks a reviewer draft without writing evidence or changing any task files', async () => {
    const repoRoot = createTempRepo();
    const taskId = 'T-SELF-CHECK';
    try {
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
        const { launchArtifactPath, reviewerIdentity } = fixture;
        await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
        await recordReviewerDelegationStartedForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath,
            providerInvocationId: 'provider-self-check', attestationSource: 'provider.spawn_agent' });
        const launch = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
        const outputPath = String(launch.review_output_path);
        const report = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
        const args = ['gate', 'record-review-result', '--check-only', '--task-id', taskId, '--review-type', 'code',
            '--review-output-path', outputPath, '--repo-root', repoRoot];
        const snapshot = (directory: string): string[] => fs.readdirSync(directory, { withFileTypes: true })
            .flatMap(entry => entry.isDirectory() ? snapshot(path.join(directory, entry.name))
                : [path.relative(repoRoot, path.join(directory, entry.name)) + ':' +
                    fs.readFileSync(path.join(directory, entry.name)).toString('base64')]).sort();
        fs.writeFileSync(outputPath, '{ malformed json');
        const beforeMalformed = snapshot(repoRoot);
        const malformed = await runCliWithCapturedOutput(args, { cwd: repoRoot });
        assert.notEqual(malformed.exitCode, 0);
        assert.match(malformed.errors.join('\n'), /Invalid JSON:/u);
        assert.deepEqual(snapshot(repoRoot), beforeMalformed);
        report.unexpected = true;
        fs.writeFileSync(outputPath, JSON.stringify(report));
        const beforeInvalid = snapshot(repoRoot);
        const invalid = await runCliWithCapturedOutput(args, { cwd: repoRoot });
        assert.notEqual(invalid.exitCode, 0);
        assert.match(invalid.errors.join('\n'), /unknown field 'unexpected'/u);
        assert.deepEqual(snapshot(repoRoot), beforeInvalid);
        delete report.unexpected;
        report.tree_state_sha256 = 'a'.repeat(64);
        fs.writeFileSync(outputPath, JSON.stringify(report));
        const beforeWrongBinding = snapshot(repoRoot);
        const wrongBinding = await runCliWithCapturedOutput(args, { cwd: repoRoot });
        assert.notEqual(wrongBinding.exitCode, 0);
        assert.match(wrongBinding.errors.join('\n'), /tree_state_sha256/iu);
        assert.deepEqual(snapshot(repoRoot), beforeWrongBinding);
        report.tree_state_sha256 = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId).tree_state_sha256;
        fs.writeFileSync(outputPath, JSON.stringify(report));
        const beforeValid = snapshot(repoRoot);
        const valid = await runCliWithCapturedOutput(args, { cwd: repoRoot });
        assert.equal(valid.exitCode, 0, valid.errors.join('\n'));
        assert.match(valid.logs.join('\n'), /REVIEW_OUTPUT_SELF_CHECK_PASSED/u);
        assert.match(valid.logs.join('\n'), /VerdictToken: REVIEW PASSED/u);
        assert.match(valid.logs.join('\n'), /ReviewFindingsBlockingCount: 0/u);
        assert.deepEqual(snapshot(repoRoot), beforeValid);
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

it('accepts every spelling of the assigned report path in a self-check and refuses another file', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-SELF-CHECK-PATHS';
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    const launch = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
    const outputPath = path.resolve(String(launch.review_output_path));
    const report = JSON.stringify(buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId));
    fs.writeFileSync(outputPath, report);
    const otherPath = path.join(path.dirname(outputPath), 'other-output.md');
    fs.writeFileSync(otherPath, report);
    const check = (reviewOutputPath: string, root = repoRoot) => runCliWithCapturedOutput(['gate', 'record-review-result',
        '--check-only', '--task-id', taskId, '--review-type', 'code', '--review-output-path', reviewOutputPath,
        '--repo-root', root], { cwd: repoRoot });
    const relative = path.relative(repoRoot, outputPath);
    const spellings: Array<[string, string?]> = [[outputPath], [outputPath.replaceAll('\\', '/')], [relative],
        [relative.replaceAll('\\', '/')], ['./' + relative.replaceAll('\\', '/')]];
    if (process.platform === 'win32') {
        const swapDriveCase = (value: string) => (value[0] === value[0].toLowerCase()
            ? value[0].toUpperCase() : value[0].toLowerCase()) + value.slice(1);
        spellings.push([swapDriveCase(outputPath)], [relative, swapDriveCase(repoRoot)]);
    }
    for (const [reviewOutputPath, root] of spellings) {
        const accepted = await check(reviewOutputPath, root);
        assert.equal(accepted.exitCode, 0, [reviewOutputPath, root, ...accepted.errors].join('\n'));
    }
    const refused = await check(otherPath);
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.errors.join('\n'), /review_output_path must match the prepared reviewer output path/u);
});

it('takes no lock in the project when a self-check reads a follow-up review context', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-SELF-CHECK-LOCK';
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    const launch = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
    const outputPath = String(launch.review_output_path);
    fs.writeFileSync(outputPath, JSON.stringify(buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId)));
    // Only the declared mode decides whether the check opens the review read barrier; the refusal that follows is expected.
    const context = JSON.parse(fs.readFileSync(fixture.reviewContextPath, 'utf8')) as { review_execution: { mode: string } };
    context.review_execution.mode = 'DELTA';
    fs.writeFileSync(fixture.reviewContextPath, JSON.stringify(context));
    const created = mock.method(require('node:fs') as typeof fs, 'mkdirSync');
    t.after(() => created.mock.restore());
    const check = await runCliWithCapturedOutput(['gate', 'record-review-result', '--check-only', '--task-id', taskId,
        '--review-type', 'code', '--review-output-path', outputPath, '--repo-root', repoRoot], { cwd: repoRoot });
    assert.notEqual(check.exitCode, 0);
    assert.match(check.errors.join('\n'), /review_execution/u);
    assert.deepEqual(created.mock.calls.map(call => String(call.arguments[0])).filter(target => target.startsWith(repoRoot)), []);
});

it('self-checks a custom launch path before and after resolving its planned reviewer identity', async () => {
    const repoRoot = createTempRepo();
    const taskId = 'T-SELF-CHECK-CUSTOM';
    const plannedIdentity = `agent:pending:${taskId}-code`;
    try {
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude', reviewerIdentity: plannedIdentity });
        const launchArtifactPath = path.join(path.dirname(fixture.launchArtifactPath), 'custom-reviewer-launch.json');
        await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity: plannedIdentity, launchArtifactPath });
        const launch = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
        const outputPath = String(launch.review_output_path);
        fs.writeFileSync(outputPath, JSON.stringify(buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId)));
        const args = ['gate', 'record-review-result', '--check-only', '--task-id', taskId, '--review-type', 'code',
            '--review-output-path', outputPath, '--repo-root', repoRoot];
        const prepared = await runCliWithCapturedOutput(args, { cwd: repoRoot });
        assert.equal(prepared.exitCode, 0, prepared.errors.join('\n'));
        await recordReviewerDelegationStartedForTest({ repoRoot, taskId, reviewerIdentity: 'agent:resolved-reviewer',
            launchArtifactPath, providerInvocationId: 'custom-provider-invocation', attestationSource: 'provider.spawn_agent' });
        const started = await runCliWithCapturedOutput(args, { cwd: repoRoot });
        assert.equal(started.exitCode, 0, started.errors.join('\n'));
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

it('self-checks piped JSON without writing any repository or runtime state after launch completion', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-STDIN-SELF-CHECK';
    const controllerId = '/root/unit-stdin-self-check';
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Codex' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    await recordReviewerDelegationStartedForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath,
        controllerInvocationId: controllerId, attestationSource: 'collaboration.spawn_agent' });
    const commonArgs = ['--task-id', taskId, '--review-type', 'code', '--repo-root', repoRoot];
    const complete = await runCliWithCapturedOutput([
        'gate', 'complete-reviewer-launch', ...commonArgs,
        '--reviewer-execution-mode', 'delegated_subagent', '--reviewer-identity', reviewerIdentity,
        '--reviewer-launch-artifact-path', launchArtifactPath, '--controller-invocation-id', controllerId,
        '--attestation-source', 'collaboration.spawn_agent', ...launchArtifactInputArgsForTest(launchArtifactPath),
        '--fork-context', 'false', '--record-invocation'
    ], { cwd: repoRoot });
    assert.equal(complete.exitCode, 0, complete.errors.join('\n'));

    const handlers = gateReviewHandlers as { readReviewOutputFromStdin: () => Promise<string> };
    const originalReader = handlers.readReviewOutputFromStdin;
    t.after(() => { handlers.readReviewOutputFromStdin = originalReader; });
    const report = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
    handlers.readReviewOutputFromStdin = async () => JSON.stringify(report);
    const wrongPath = path.join(repoRoot, 'unbound-review.json');
    fs.writeFileSync(wrongPath, JSON.stringify(report));
    const snapshot = () => fs.readdirSync(repoRoot, { recursive: true, withFileTypes: true }).map(entry => {
        const filePath = path.join(entry.parentPath, entry.name);
        const stat = fs.lstatSync(filePath);
        return [path.relative(repoRoot, filePath), stat.mtimeMs, stat.ctimeMs,
            stat.isFile() ? fs.readFileSync(filePath).toString('base64') : null];
    }).sort(([left], [right]) => String(left).localeCompare(String(right)));
    const before = snapshot();

    const checkArgs = ['gate', 'record-review-result', '--check-only', ...commonArgs];
    const check = await runCliWithCapturedOutput([...checkArgs, '--review-output-stdin'], { cwd: repoRoot });
    assert.equal(check.exitCode, 0, check.errors.join('\n'));
    assert.match(check.logs.join('\n'), /REVIEW_OUTPUT_SELF_CHECK_PASSED/u);
    assert.deepEqual(snapshot(), before);

    report.unexpected = true;
    const invalid = await runCliWithCapturedOutput([...checkArgs, '--review-output-stdin'], { cwd: repoRoot });
    assert.notEqual(invalid.exitCode, 0);
    assert.match(invalid.errors.join('\n'), /unknown field 'unexpected'/u);
    assert.deepEqual(snapshot(), before);

    const unbound = await runCliWithCapturedOutput([...checkArgs, '--review-output-path', wrongPath], { cwd: repoRoot });
    assert.notEqual(unbound.exitCode, 0);
    assert.match(unbound.errors.join('\n'), /intact, unconsumed completed launch/u);
    assert.deepEqual(snapshot(), before);
});

it('refuses a self-check without its review context and writes nothing', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-LEGACY-SELF-CHECK';
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    const launch = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
    const outputPath = String(launch.review_output_path);
    fs.writeFileSync(outputPath, JSON.stringify(buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId)));
    fs.unlinkSync(fixture.reviewContextPath);
    const snapshot = () => fs.readdirSync(repoRoot, { recursive: true, withFileTypes: true }).map(entry => {
        const filePath = path.join(entry.parentPath, entry.name);
        const stat = fs.lstatSync(filePath);
        return [path.relative(repoRoot, filePath), stat.mtimeMs,
            stat.isFile() ? fs.readFileSync(filePath).toString('base64') : null];
    }).sort(([left], [right]) => String(left).localeCompare(String(right)));
    const before = snapshot();
    const args = ['gate', 'record-review-result', '--check-only', '--task-id', taskId, '--review-type', 'code',
        '--review-output-path', outputPath, '--repo-root', repoRoot];
    for (const contextArgs of [[], ['--review-context-path', fixture.reviewContextPath]]) {
        const check = await runCliWithCapturedOutput([...args, ...contextArgs], { cwd: repoRoot });
        assert.notEqual(check.exitCode, 0, contextArgs.join(' '));
        assert.match(check.errors.join('\n'), /Review context artifact not found: .*Run next-step to recover/su);
        assert.equal(fs.existsSync(fixture.reviewContextPath), false);
        assert.deepEqual(snapshot(), before);
    }
});

it('names the expected report shape when an invalid self-check lists no violations', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-SELF-CHECK-NO-VIOLATIONS';
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    const launch = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
    const outputPath = String(launch.review_output_path);
    fs.writeFileSync(outputPath, JSON.stringify(buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId)));
    const validator = mock.method(findingsVerdict, 'validateReviewFindingsContract',
        () => ({ detected: true, valid: false, report: null, violations: [], coverage_validation: null }));
    t.after(() => validator.mock.restore());
    const check = await runCliWithCapturedOutput(['gate', 'record-review-result', '--check-only', '--task-id', taskId,
        '--review-type', 'code', '--review-output-path', outputPath, '--repo-root', repoRoot], { cwd: repoRoot });
    assert.notEqual(check.exitCode, 0);
    assert.ok(validator.mock.callCount() > 0);
    assert.match(check.errors.join('\n'), /self-check failed:\n- Return exactly one findings-only JSON object\./u);
});

async function seedStartedReview(repoRoot: string, taskId: string, providerInvocationId: string) {
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider: 'Claude' });
    const { launchArtifactPath, reviewerIdentity } = fixture;
    await prepareReviewerLaunchForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath });
    await recordReviewerDelegationStartedForTest({ repoRoot, taskId, reviewerIdentity, launchArtifactPath,
        providerInvocationId, attestationSource: 'provider.spawn_agent' });
    const outputPath = String((JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>).review_output_path);
    const lane = ['--task-id', taskId, '--review-type', 'code', '--repo-root', repoRoot];
    const reviewer = ['--reviewer-execution-mode', 'delegated_subagent', '--reviewer-identity', reviewerIdentity];
    const launch = [...reviewer, '--reviewer-launch-artifact-path', launchArtifactPath, '--provider-invocation-id', providerInvocationId];
    const complete = () => runCliWithCapturedOutput(['gate', 'complete-reviewer-launch', ...lane, ...launch,
        '--attestation-source', 'provider.spawn_agent', ...launchArtifactInputArgsForTest(launchArtifactPath),
        '--fork-context', 'false', '--record-invocation'], { cwd: repoRoot });
    return { fixture, outputPath, lane, reviewer, launch, complete };
}

it('records the original piped reply after standalone completion without a draft, without another launch', async t => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-PIPE-LATE';
    const { fixture, outputPath, lane, reviewer, complete } = await seedStartedReview(repoRoot, taskId, 'provider-late');
    assert.equal(fs.existsSync(outputPath), false);
    const done = await complete();
    assert.equal(done.exitCode, 0, done.errors.join('\n'));
    const handlers = gateReviewHandlers as { readReviewOutputFromStdin: () => Promise<string> };
    const original = handlers.readReviewOutputFromStdin;
    t.after(() => { handlers.readReviewOutputFromStdin = original; });
    const report = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
    handlers.readReviewOutputFromStdin = async () => JSON.stringify(report);
    const recorded = await runCliWithCapturedOutput(['gate', 'record-review-result', ...lane, ...reviewer,
        '--preflight-path', fixture.preflightPath, '--review-output-stdin'], { cwd: repoRoot });
    assert.equal(recorded.exitCode, 0, recorded.errors.join('\n'));
    assert.ok(fs.existsSync(path.join(fixture.reviewsRoot, taskId + '-code-receipt.json')));
    assert.equal(readTaskTimelineEvents(repoRoot, taskId).filter(e => e.event_type === 'REVIEWER_LAUNCH_COMPLETED').length, 1);
});

it('checks and records a submitted report alike: transport damage passes, another report is refused by both', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-SUBSTITUTED-REPORT';
    const { fixture, outputPath, lane, reviewer, complete } = await seedStartedReview(repoRoot, taskId, 'provider-substituted');
    const bound = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
    const boundBytes = `${JSON.stringify(bound, null, 2)}\n`;
    fs.writeFileSync(outputPath, boundBytes);
    const completed = await complete();
    assert.equal(completed.exitCode, 0, completed.errors.join('\n'));
    const handlers = gateReviewHandlers as { readReviewOutputFromStdin: () => Promise<string> };
    const originalReader = handlers.readReviewOutputFromStdin;
    t.after(() => { handlers.readReviewOutputFromStdin = originalReader; });
    const submit = async (content: string, checkOnly: boolean) => {
        handlers.readReviewOutputFromStdin = async () => content;
        const result = await runCliWithCapturedOutput(['gate', 'record-review-result', ...(checkOnly ? ['--check-only'] : []), ...lane,
            '--preflight-path', fixture.preflightPath, '--review-output-stdin', ...reviewer], { cwd: repoRoot });
        return { ...result, output: [...result.errors, ...result.logs].join('\n') };
    };

    const corrected = structuredClone(bound) as { validation_notes: Array<{ note: string }> };
    corrected.validation_notes[0].note += ' The earlier statement about the reviewed lines was wrong.';
    const eventsBefore = JSON.stringify(readTaskTimelineEvents(repoRoot, taskId));
    for (const checkOnly of [true, false]) {
        const refused = await submit(JSON.stringify(corrected, null, 2), checkOnly);
        assert.notEqual(refused.exitCode, 0, refused.output);
        assert.match(refused.output, /differs from the report the completed launch bound/u);
        assert.match(refused.output, /nothing was recorded/iu);
        assert.match(refused.output, /--review-output-path/u);
        assert.match(refused.output, /--review-evidence-only/u);
    }
    assert.equal(JSON.stringify(readTaskTimelineEvents(repoRoot, taskId)), eventsBefore, 'a refused substitute changes no evidence');
    assert.equal(fs.readFileSync(outputPath, 'utf8'), boundBytes);

    const mangled = `\uFEFF${JSON.stringify(bound).replace(/\n/gu, '\r\n')}\r\n\r\n`;
    const checked = await submit(mangled, true);
    assert.equal(checked.exitCode, 0, checked.output);
    const recorded = await submit(mangled, false);
    assert.equal(recorded.exitCode, 0, recorded.output);
    assert.equal(fs.readFileSync(path.join(fixture.reviewsRoot, `${taskId}-code-review-output.md`), 'utf8'), boundBytes);
});

it('never restores the bound report over a different one the reviewer saved after completion', async (t) => {
    const handlers = gateReviewHandlers as { readReviewOutputFromStdin: () => Promise<string> };
    const originalReader = handlers.readReviewOutputFromStdin;
    t.after(() => { handlers.readReviewOutputFromStdin = originalReader; });
    for (const source of ['bound path', 'stdin with the rewritten report', 'stdin with the bound report']) {
        await t.test(source, async () => {
            const repoRoot = createTempRepo(t);
            const taskId = 'T-REWRITTEN-REPORT';
            const { fixture, outputPath, lane, reviewer, complete } = await seedStartedReview(repoRoot, taskId, 'provider-rewritten');
            const report = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
            const bound = JSON.stringify(report);
            fs.writeFileSync(outputPath, bound);
            const completed = await complete();
            assert.equal(completed.exitCode, 0, completed.errors.join('\n'));
            (report.validation_notes as Array<{ note: string }>)[0].note += ' The first saved report is retracted and this one replaces it.';
            const rewritten = JSON.stringify(report);
            fs.writeFileSync(outputPath, rewritten);
            handlers.readReviewOutputFromStdin = async () => source === 'stdin with the bound report' ? bound : rewritten;
            const args = [...lane, '--preflight-path', fixture.preflightPath,
                ...(source === 'bound path' ? ['--review-output-path', outputPath] : ['--review-output-stdin']), ...reviewer];
            const check = await runCliWithCapturedOutput(['gate', 'record-review-result', '--check-only', ...args], { cwd: repoRoot });
            assert.notEqual(check.exitCode, 0, check.logs.join('\n'));
            const recorded = await runCliWithCapturedOutput(['gate', 'record-review-result', ...args], { cwd: repoRoot });
            assert.notEqual(recorded.exitCode, 0, recorded.logs.join('\n'));
            assert.equal(fs.readFileSync(outputPath, 'utf8'), rewritten);
            const events = readTaskTimelineEvents(repoRoot, taskId).map(event => event.event_type);
            assert.equal(events.includes('REVIEW_RECORDED'), false);
            assert.equal(events.includes('REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED'), true, 'the lane repeats with a fresh reviewer');
        });
    }
});

it('keeps the digest of an unused draft in the failed launch event and never completes that draft', async (t) => {
    const repoRoot = createTempRepo(t);
    for (const [taskId, draft] of [['T-RETRACTED-DRAFT', 'report'], ['T-BROKEN-DRAFT', 'broken'], ['T-NO-DRAFT', null]] as const) {
        const { fixture, outputPath, lane, launch, complete } = await seedStartedReview(repoRoot, taskId, `provider-${taskId}`);
        const report = draft === 'broken' ? '{"schema_version": 2,\n'
            : `${JSON.stringify(buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId))}\n`;
        if (draft) fs.writeFileSync(outputPath, report);
        const failed = await runCliWithCapturedOutput(['gate', 'record-reviewer-launch-failed', ...lane, ...launch,
            '--failure-reason', 'The reviewer retracted its saved report and may not overwrite it.'], { cwd: repoRoot });
        assert.equal(failed.exitCode, 0, failed.errors.join('\n'));
        const details = readTaskTimelineEvents(repoRoot, taskId)
            .find(event => event.event_type === 'REVIEWER_LAUNCH_FAILED')?.details as Record<string, unknown>;
        if (draft) {
            const { createHash } = await import('node:crypto');
            const sha256 = createHash('sha256').update(report).digest('hex');
            assert.equal(details.unused_review_output_sha256, sha256);
            assert.equal(details.unused_review_output_status, draft === 'report' ? 'valid_report' : 'unusable');
            assert.equal(details.unused_review_output_verdict, draft === 'report' ? 'pass_no_findings' : undefined);
            assert.ok(failed.logs.join('\n').includes(sha256));
            assert.equal(fs.readFileSync(outputPath, 'utf8'), report, 'the reviewer draft is left untouched');
        } else {
            assert.equal('unused_review_output_sha256' in details, false);
            assert.equal('unused_review_output_status' in details, false);
        }
        const completed = await complete();
        assert.notEqual(completed.exitCode, 0);
        const events = readTaskTimelineEvents(repoRoot, taskId).map(event => event.event_type);
        assert.equal(events.includes('REVIEWER_LAUNCH_COMPLETED'), false);
    }
});

it('names every category a report leaves out, and the same open reviewer completes it', async (t) => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-MISSING-CATEGORY';
    const { fixture, outputPath, lane, reviewer, complete } = await seedStartedReview(repoRoot, taskId, 'provider-missing-category');
    const report = buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId);
    const completeReport = `${JSON.stringify(report)}\n`;
    const ledger = report.coverage_ledger as { entries: Array<Record<string, unknown>> };
    ledger.entries = ledger.entries.filter(entry => entry.obligation_id !== 'CATEGORY-INPUT-VALIDATION');
    fs.writeFileSync(outputPath, `${JSON.stringify(report)}\n`);
    const check = () => runCliWithCapturedOutput(['gate', 'record-review-result', '--check-only', ...lane, '--review-output-path', outputPath], { cwd: repoRoot });
    const refused = await check();
    assert.notEqual(refused.exitCode, 0);
    assert.match([...refused.errors, ...refused.logs].join('\n'), /'CATEGORY-INPUT-VALIDATION' is omitted\. Read the changed code .*does the changed code check/u);
    fs.writeFileSync(outputPath, completeReport);
    const checked = await check();
    assert.equal(checked.exitCode, 0, checked.errors.join('\n'));
    const completed = await complete();
    assert.equal(completed.exitCode, 0, completed.errors.join('\n'));
    const recorded = await runCliWithCapturedOutput(['gate', 'record-review-result', ...lane,
        '--preflight-path', fixture.preflightPath, '--review-output-path', outputPath, ...reviewer], { cwd: repoRoot });
    assert.equal(recorded.exitCode, 0, recorded.errors.join('\n'));
});
