import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isProjectIgnoreFile } from '../../../../src/cli/commands/gate-flows/task-mode/task-mode-agent-scope-candidates';
import { followUpFixProfile } from '../../../../src/gates/review/review-follow-up-queue-rows';
import { pendingFollowUps, relatedFindingsPrompt } from '../../../../src/gates/review/review-related-findings';
import { prepareFollowUpLane } from '../../../../src/gates/review/review-follow-up-lane-preparation';
import { buildCurrentFindingsLane } from '../../../../src/gates/task-audit/task-audit-summary-findings-lane';
import { readAuthenticatedRemediationLaneReceipt } from '../../../../src/gates/review-remediation/review-remediation-lane-history';
import type { FollowUpObligation } from '../../../../src/gates/review/review-follow-up-obligations';
import {
    getReviewFindingsFollowUpTasksArtifactPath, materializeReviewFindingsFollowUpTasks
} from '../../../../src/gates/review/review-findings-follow-up-tasks';
import { resolveAuthenticatedGroupedReviewFollowUpScope } from '../../../../src/gates/next-step/next-step-review-artifact-readers';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import {
    buildTaskCriteria, buildTaskCriteriaMarkdown
} from '../../../../src/gates/review-context/review-context-task-criteria';
import { splitCommandLine } from '../../../../src/core/command-line';
import {
    cli, createCompositeFixture, PROVIDER_ARGS, timelineEvents
} from '../../cli/commands/task-composite-test-fixture';
import type { ReviewFindingsDispositionArtifact } from '../../../../src/gates/review/review-findings-disposition-artifact';
import {
    TASK_ID, REVIEW_TYPE, normalizeForArtifact, sha256JsonPayload, fileSha256, textSha256, writeJson, readJson,
    seedTaskQueue, makeRepo, seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import {
    taskRows, rowFor, seedGroupedPreflight, seedAuthenticatedPerFindingPreflight, persistFollowUpReceiptEvent,
    restartGroupedCycleWithAcceptedReuse, seedPendingGroupedFollowUpForReuse, publishNavigationFixture,
    readGroupedFollowUpState, seedGroupedPreflightForTask
} from './review-follow-up-grouped-fixtures';

export function registerQueueTests(): void {
    it('recognizes only relative project ignore files, including on Windows', () => {
        assert.ok(isProjectIgnoreFile('project/.gitignore'));
        const absolute = path.win32.resolve('global', '.gitignore');
        for (const name of [absolute, absolute.replaceAll('\\', '/'), path.posix.resolve('/global', '.gitignore'), '../.gitignore'])
            assert.equal(isProjectIgnoreFile(name), false);
    });

    it('authenticates an individual follow-up published between two reuses of the same review', () => {
        const repoRoot = makeRepo();
        seedAuthenticatedPerFindingPreflight(repoRoot);
        const code = seedReviewArtifacts(repoRoot, { includeReuseScopeBindings: true, includeGroupedAttestation: true, nativeLaunch: true });
        const original = { ...readJson(code.receiptPath), review_output_format: 'findings_json' };
        persistFollowUpReceiptEvent(repoRoot, code, original);
        const trustedReceipts = new Set([REVIEW_TYPE + ':' + fileSha256(code.receiptPath)]);
        restartGroupedCycleWithAcceptedReuse(repoRoot, code);
        const firstHash = fileSha256(code.receiptPath);
        const snapshot = code.receiptPath.replace(/\.json$/u, '-' + firstHash + '.json');
        const published = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: code.dispositionArtifactPath });
        assert.equal(published.status, 'MATERIALIZED', published.output_lines.join('\n'));
        const reviewsRoot = path.dirname(code.receiptPath);
        const audit = () => buildCurrentFindingsLane({ repoRoot, reviewsRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            currentPreflight: readJson(path.join(reviewsRoot, TASK_ID + '-preflight.json')) });
        const initial = audit();
        assert.equal(initial?.disposition_status, 'SATISFIED', JSON.stringify(initial?.disposition_violations));
        const events = fs.readFileSync(path.join(reviewsRoot, '../task-events', TASK_ID + '.jsonl'), 'utf8')
            .trim().split('\n').map(line => JSON.parse(line));
        const details = events.find(event => event.details?.receipt_sha256 === firstHash).details;
        const recorded = () => readAuthenticatedRemediationLaneReceipt({ repoRoot, taskId: TASK_ID,
            reviewType: REVIEW_TYPE, details, timingEvents: events, trustedReceipts });
        assert.ok(recorded().passed, JSON.stringify(recorded()));
        // Both reuses take the original independent receipt as their input.
        writeJson(code.receiptPath, original);
        restartGroupedCycleWithAcceptedReuse(repoRoot, code, undefined, '2026-07-17T15:40:00.000Z');
        const next = audit();
        assert.equal(next?.disposition_status, 'SATISFIED', JSON.stringify(next?.disposition_violations));
        assert.ok(recorded().passed, 'History must use the recorded snapshot even when the working receipt has changed');
        fs.appendFileSync(snapshot, ' ');
        assert.equal(audit()?.disposition_status, 'BLOCKED');
        assert.equal(recorded().authenticated, false);
    });

    for (const mode of ['per_finding', 'grouped_by_parent']) for (const partial of [false, true]) it(
        'cross-lane evidence closes only explicitly rechecked findings ' + mode + ' partial=' + partial, () => {
        const root = makeRepo();
        if (mode === 'per_finding') seedAuthenticatedPerFindingPreflight(root);
        else seedGroupedPreflight(root);
        const dir = path.join(root, 'garda-agent-orchestrator/runtime/reviews');
        const preflight = path.join(dir, TASK_ID + '-preflight.json');
        const files = ['src/gates/review/example.ts', 'tests/node/gates/review/example.test.ts'];
        const snapshot = readJson(preflight);
        (snapshot.profile_policy_snapshot as Record<string, unknown>).review_finding_policy = {
            schema_version: 1, policy_id: 'custom',
            findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'ignore' }, residual_risk: 'ignore'
        };
        writeJson(preflight, { ...snapshot, required_reviews: { code: true, test: true }, changed_files: files,
            metrics: { domain_scope_fingerprints: { legacy: { review_scope_sha256: textSha256(''), code_scope_sha256: textSha256('') } } } });
        const compile = path.join(dir, TASK_ID + '-compile-gate.json');
        writeJson(compile, { ...readJson(compile), preflight_hash_sha256: fileSha256(preflight) });
        const settings = { includeReuseScopeBindings: true, includeGroupedAttestation: true };
        const code = seedReviewArtifacts(root, { ...settings, secondDeferredFinding: true });
        const source = readJson(code.receiptPath);
        const findings = ['F-001', 'F-002'].map(id => ({ id, title: 'Check a boundary', description: 'Verify range bounds',
            evidence: [{ location: files[0] + ':10' }] }));
        persistFollowUpReceiptEvent(root, code, { ...source, review_output_format: 'findings_json',
            review_findings_report: { findings: { medium: findings, low: [] } } });
        const tree = sha256JsonPayload({ task_id: TASK_ID, review_type: 'test' });
        restartGroupedCycleWithAcceptedReuse(root, code, tree);
        const hash = fileSha256(preflight);
        const test = seedReviewArtifacts(root, { ...settings, reviewType: 'test', emptyFindings: true });
        const token = 'code:F-001:' + fileSha256(code.receiptPath);
        assert.ok(relatedFindingsPrompt(root, dir, TASK_ID, 'test', hash).includes(token));
        const original = readJson(code.dispositionArtifactPath) as unknown as ReviewFindingsDispositionArtifact;
        const pending = () => pendingFollowUps(root, dir, original, fileSha256(code.dispositionArtifactPath))
            .items.filter(item => item.action === 'create_follow_up').map(item => item.id);
        const fresh = readJson(test.receiptPath);
        const location = files[1] + ':11';
        const confirm = (tokens: string[], override = {}, target = files[1]) => persistFollowUpReceiptEvent(root, test, {
            ...fresh, review_findings_report: {
                task_id: TASK_ID, review_type: 'test', tree_state_sha256: tree,
                review_execution: { mode: 'DELTA', covered_delta_targets: [target] },
                coverage_ledger: { entries: [{ obligation_id: 'FILE-001', evidence: [{ location }] }] },
                resolved_related_findings: tokens.map(source => ({ source, location }))
            }, ...override
        });
        const both = ['F-001', 'F-002'];
        assert.deepEqual(pending(), both);
        confirm(['code:F-001:' + '0'.repeat(64), token.replace('code:', 'test:')]);
        assert.deepEqual(pending(), both);
        confirm([token], { reused_existing_review: true });
        assert.deepEqual(pending(), both);
        confirm([token], {}, 'tests/other.ts');
        assert.deepEqual(pending(), both);
        confirm([token]);
        assert.deepEqual(pending(), ['F-002']);
        confirm([token, token.replace('F-001', 'F-002')]);
        assert.deepEqual(pending(), []);
        fs.appendFileSync(test.receiptPath, ' ');
        assert.deepEqual(pending(), both);
        confirm(partial ? [token] : [token, token.replace('F-001', 'F-002')]);
        const state = readGroupedFollowUpState(root);
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.create_follow_up, partial ? 1 : 0, JSON.stringify(state));
        const audit = () => buildCurrentFindingsLane({ repoRoot: root, reviewsRoot: dir, taskId: TASK_ID,
            reviewType: REVIEW_TYPE, currentPreflight: readJson(preflight) });
        const before = audit();
        assert.equal(before?.disposition_status, partial ? 'BLOCKED' : 'SATISFIED', JSON.stringify(before));
        assert.deepEqual(before.remaining_blocker_ids, partial ? ['F-002'] : []);
        assert.equal(before.disposition_counts.create_follow_up, partial ? 1 : 0);
        const options = { repoRoot: root, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: code.dispositionArtifactPath };
        const prepared = prepareFollowUpLane(options);
        assert.deepEqual(prepared.lane?.obligations.map(item => item.disposition_item.id), partial ? ['F-002'] : [],
            prepared.blocked?.output_lines.join('\n'));
        if (mode === 'grouped_by_parent') {
            // These seeded receipts have no real diff or completion. Confirmations cannot authorize publication.
            const result = materializeReviewFindingsFollowUpTasks(options);
            assert.equal(result.status, partial ? 'BLOCKED' : 'NOT_REQUIRED');
            if (partial) assert.match(result.violations.join(' '), /passing completion gate/u);
            assert.ok(!rowFor(root, TASK_ID + '-F1'));
            return;
        }
        if (partial) {
            const result = materializeReviewFindingsFollowUpTasks(options);
            assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
            assert.equal(readGroupedFollowUpState(root).reviewFindingsFollowUpSatisfied, true);
            confirm([token, token.replace('F-001', 'F-002')]);
            assert.deepEqual(pending(), ['F-002'], 'A later confirmation cannot orphan an existing child');
            const lane = audit();
            assert.equal(lane?.disposition_status, 'SATISFIED', JSON.stringify(lane));
            assert.deepEqual(lane.findings.map(item => item.id), ['F-002']);
            assert.equal(lane.disposition_counts.create_follow_up, 1);
            assert.deepEqual(lane.remaining_blocker_ids, []);
            assert.equal(readGroupedFollowUpState(root).reviewFindingsFollowUpSatisfied, true);
            const published = getReviewFindingsFollowUpTasksArtifactPath(code.dispositionArtifactPath);
            const child = readJson(published);
            writeJson(published, { ...child, source_receipt: { ...(child.source_receipt as object), receipt_sha256: textSha256('other receipt') } });
            const mismatch = audit();
            assert.equal(mismatch?.disposition_status, 'BLOCKED');
            assert.match(mismatch.disposition_violations.join(' '), /source receipt sha256/u);
        }
        assert.equal(Boolean(rowFor(root, TASK_ID + '-F1')), partial);
        assert.ok(!rowFor(root, TASK_ID + '-F2'));
    });

    it('rejects an F10 alias when recovering the exact F1 parent link', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot);
        const options = {
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        };
        const first = materializeReviewFindingsFollowUpTasks(options);
        assert.equal(first.status, 'MATERIALIZED', first.output_lines.join('\n'));
        assert.deepEqual(first.created_task_ids, [`${TASK_ID}-F1`]);
        const artifactPath = getReviewFindingsFollowUpTasksArtifactPath(artifacts.dispositionArtifactPath);
        assert.equal(first.artifact_path, normalizeForArtifact(artifactPath));
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace(
            `Review follow-up tasks materialized: \`${TASK_ID}-F1\`;`,
            `Review follow-up tasks materialized: \`${TASK_ID}-F10\`;`
        ), 'utf8');
        const sourceHashes = [artifacts.validationArtifactPath, artifacts.dispositionArtifactPath, artifacts.receiptPath]
            .map(fileSha256);

        const recovered = materializeReviewFindingsFollowUpTasks(options);

        assert.equal(recovered.status, 'ALREADY_MATERIALIZED', recovered.output_lines.join('\n'));
        assert.deepEqual(recovered.created_task_ids, []);
        assert.deepEqual(recovered.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.ok(rowFor(repoRoot, TASK_ID)?.notes.includes(`\`${TASK_ID}-F1\``));
        assert.ok(rowFor(repoRoot, TASK_ID)?.notes.includes(`\`${TASK_ID}-F10\``));
        assert.deepEqual([artifacts.validationArtifactPath, artifacts.dispositionArtifactPath, artifacts.receiptPath]
            .map(fileSha256), sourceHashes);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`)!);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        const recoveredTaskBytes = fs.readFileSync(taskPath, 'utf8');
        const repeated = materializeReviewFindingsFollowUpTasks(options);
        assert.equal(repeated.status, 'ALREADY_MATERIALIZED', repeated.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), recoveredTaskBytes);
    });

    it('excludes unrelated F-prefix and nested infrastructure rows from follow-up insertion', () => {
        const taskId = 'T-9';
        const repoRoot = makeRepo(taskId);
        seedGroupedPreflightForTask(repoRoot, taskId, {
            parent_profile: 'strict', profile: 'balanced', source: 'one_level_lighter',
            configured_mode: 'one_level_lighter', diagnostics: []
        });
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });
        const taskPath = path.join(repoRoot, 'TASK.md');
        const foreignIds = ['T-9-Future', 'T-9-1', 'T-9-F1-I1', 'T-90-F1'];
        const foreignRows = foreignIds.map(id =>
            `| ${id} | TODO | P2 | infrastructure | Independent work | Codex | 2026-07-13 | balanced | Preserve this row. |`
        );
        fs.appendFileSync(taskPath, `${foreignRows.join('\n')}\n`, 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, ['T-9-F1']);
        assert.deepEqual(taskRows(repoRoot).map(row => row.taskId), [taskId, 'T-9-F1', ...foreignIds]);
        assert.deepEqual(foreignIds.map(id => rowFor(repoRoot, id)?.notes), foreignIds.map(() => 'Preserve this row.'));
        assert.ok(rowFor(repoRoot, taskId)?.notes.includes('`T-9-F1`'));
        assert.equal(rowFor(repoRoot, 'T-90-F1')?.notes, 'Preserve this row.');
    });
}

export function registerProfileAndEntryTests(): void {
    it('takes the strictest fix profile across distinct findings and falls back safely', () => {
        const item = (fingerprint: string, severity: 'low' | 'medium', minimum?: string) => ({
            fingerprint, source_inventory: { kind: 'finding', finding: { severity, minimum_fix_profile: minimum } }
        } as FollowUpObligation);
        const low = item('small', 'low', 'free');
        const elevated = Array.from({ length: 5 }, (_, i) => item('low' + i, 'low', 'fast'));
        const medium = Array.from({ length: 3 }, (_, i) => item('medium' + i, 'medium', 'fast'));
        assert.equal(followUpFixProfile([low]), 'free');
        assert.equal(followUpFixProfile(elevated.slice(1)), 'fast');
        assert.equal(followUpFixProfile(elevated), 'fast');
        assert.equal(followUpFixProfile([low, medium[0], medium[1], medium[0]]), 'fast');
        assert.equal(followUpFixProfile([...medium, low]), 'fast');
        assert.equal(followUpFixProfile([medium[0], ...elevated]), 'fast');
        assert.equal(followUpFixProfile(Array(25).fill(low)), 'free');
        assert.equal(followUpFixProfile([item('m', 'medium', 'free')]), 'fast');
        const risk = (minimum?: string) => ({
            source_inventory: { kind: 'residual_risk', residual_risk: { minimum_fix_profile: minimum } }
        } as FollowUpObligation);
        assert.equal(followUpFixProfile([risk('free'), low]), 'free');
        assert.equal(followUpFixProfile([risk('fast'), low]), 'fast');
        assert.equal(followUpFixProfile([risk('balanced'), ...medium]), 'balanced');
        assert.equal(followUpFixProfile([risk(), low]), 'balanced');
        assert.equal(followUpFixProfile([item('unknown', 'low')]), 'balanced');
        assert.equal(followUpFixProfile([item('important', 'low', 'balanced')]), 'balanced');
    });

    it('writes the reviewed minimum profile to the grouped child row', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflightForTask(repoRoot, TASK_ID, {
            parent_profile: 'strict', profile: 'balanced', source: 'by_severity', configured_mode: 'by_severity', diagnostics: []
        });
        const artifacts = seedReviewArtifacts(repoRoot, { followUpSeverity: 'low', minimumFixProfile: 'free' });
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
        assert.equal(rowFor(repoRoot, TASK_ID + '-F1')?.profile, 'free');
        assert.match(rowFor(repoRoot, TASK_ID + '-F1')!.notes, /review_follow_up_task_profile=free\./u);
        assert.equal((readJson(result.artifact_path).materialization_policy as Record<string, unknown>).task_profile, 'free');
    });

    it('never downgrades a grouped follow-up when only the new review lane is supplied', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflightForTask(repoRoot, TASK_ID, {
            parent_profile: 'strict', profile: 'balanced', source: 'by_severity', configured_mode: 'by_severity', diagnostics: []
        });
        for (const reviewType of ['code', 'test']) {
            const artifacts = seedReviewArtifacts(repoRoot, {
                reviewType, followUpSeverity: 'low', minimumFixProfile: reviewType === 'code' ? 'balanced' : 'free'
            });
            const result = materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType, dispositionArtifactPath: artifacts.dispositionArtifactPath
            });
            assert.ok(['MATERIALIZED', 'ALREADY_MATERIALIZED'].includes(result.status), result.output_lines.join('\n'));
            assert.equal(rowFor(repoRoot, TASK_ID + '-F1')?.profile, 'balanced');
            assert.equal((readJson(result.artifact_path).materialization_policy as Record<string, unknown>).task_profile, 'balanced');
        }
    });

    it('assigns the confirmed parent findings to their own review or the required fallback', () => {
        const repoRoot = makeRepo(), taskId = TASK_ID + '-F1';
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot, 'api');
        const context = (reviewType: string, required: string[]) => {
            const options = { repoRoot, taskId, reviewType, taskModeEvidence: null,
                preflight: { required_reviews: Object.fromEntries(required.map(type => [type, true])) } };
            return buildTaskCriteriaMarkdown(buildTaskCriteria(options)).join('\n');
        };
        for (const [lane, required] of [['api', ['api', 'code']], ['code', ['code', 'test']], ['test', ['test']]] as const) {
            const text = context(lane, [...required]);
            assert.match(text, /F-001.*medium.*deferred workflow issue.*example\.ts:10/u);
            assert.match(text, /each.*original.*ID.*residual_risks/iu);
        }
        assert.doesNotMatch(context('code', ['api', 'code']), /deferred workflow issue/u);
        assert.doesNotMatch(context('test', ['code', 'test']), /deferred workflow issue/u);
        fs.writeFileSync(getReviewFindingsFollowUpTasksArtifactPath(artifacts.dispositionArtifactPath), '{');
        assert.doesNotMatch(context('api', ['api']), /deferred workflow issue/u);
    });

    for (const perFinding of [false, true]) it(perFinding
        ? 'guides a per-finding child through a mixed ordinary file expansion'
        : 'takes an ordinary source edit into a follow-up alongside a mixed file expansion', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone(), taskId = TASK_ID + '-F1';
            if (!perFinding) {
                fs.appendFileSync(path.join(repoRoot, '.gitignore'), '\n/dart/pubspec.lock\n');
                execFileSync('git', ['add', '--', '.gitignore'], { cwd: repoRoot });
                execFileSync('git', ['commit', '-qm', 'Ignore generated lock'], { cwd: repoRoot });
            }
            const policy = await cli(repoRoot, ['workflow', 'set', '--task-tests', 'off', '--optional-checks', 'off',
                '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
            assert.equal(policy.exitCode, 0, policy.text);
            seedTaskQueue(repoRoot);
            if (perFinding) seedAuthenticatedPerFindingPreflight(repoRoot);
            const artifacts = perFinding ? seedReviewArtifacts(repoRoot, { includeGroupedAttestation: true })
                : publishNavigationFixture(repoRoot);
            if (perFinding) {
                const result = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID,
                    reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath });
                assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
            }
            const reviews = path.dirname(artifacts.receiptPath);
            const queue = path.join(repoRoot, 'TASK.md');
            fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace(perFinding ? '| IN_PROGRESS |' : '| IN_REVIEW |', '| DONE |'));
            const start = await cli(repoRoot, ['task', taskId, 'start', ...PROVIDER_ARGS]);
            assert.equal(start.exitCode, 0, start.text);
            const next = () => resolveNextStep({ repoRoot, taskId });
            const runNext = async () => {
                const route = next();
                assert.ok(route.commands[0], route.reason);
                const argv = splitCommandLine(route.commands[0].command.replace('<yes|no>', 'yes'));
                const result = await cli(repoRoot, argv.slice(argv.indexOf('gate')));
                assert.equal(result.exitCode, 0, result.text);
            };
            for (let i = 0; i < 8 && next().next_gate !== 'materialize-planned-scope'; i++) await runNext();
            assert.equal(next().next_gate, 'materialize-planned-scope', next().reason);
            const preflight = path.join(reviews, taskId + '-preflight.json');
            const expand = (files: string[]) => cli(repoRoot, ['gate', 'restart-coherent-cycle', '--task-id', taskId,
                ...files.flatMap(file => ['--planned-changed-file', file]),
                '--allow-plan-drift-reason', JSON.stringify(Object.fromEntries(files.map(file => [file, {
                    preflight: fileSha256(preflight), reason: 'Correct the return value', change: 'Adjust the result'
                }])))]);
            const files = ['README.md', 'scripts/stack-run.test.mjs', 'dart/pubspec.lock', 'packages/other/src/app.ts'];
            if (perFinding) {
                fs.appendFileSync(path.join(repoRoot, '.git', 'info', 'exclude'), '\n/dart/pubspec.lock\n');
                fs.mkdirSync(path.join(repoRoot, 'dart'), { recursive: true });
                fs.writeFileSync(path.join(repoRoot, 'dart/pubspec.lock'), 'generated\n');
            }
            const mixed = await expand(perFinding ? files : ['dart/pubspec.lock']);
            assert.notEqual(mixed.exitCode, 0);
            if (perFinding) assert.match(mixed.text, /dart\/pubspec\.lock: ignored by Git.*Retry now.*README\.md.*stack-run\.test\.mjs/u);
            else assert.match(mixed.text, /\.gitignore:\d+:.*\/dart\/pubspec.lock/u);
            assert.doesNotMatch(mixed.text, /Ask the operator/u);
            const blocked = await expand(perFinding ? ['src/build/fix.ts'] : ['src/build/fix.ts', 'dart/pubspec.lock', 'README.md']);
            assert.notEqual(blocked.exitCode, 0);
            assert.match(blocked.text, /excluded build output|ignored by Git/u);
            if (!perFinding) assert.match(blocked.text, /Deferred dart\/pubspec.lock: ignored by Git at \.gitignore:/u);
            const accepted = await expand(perFinding ? files.filter(file => file !== 'dart/pubspec.lock') : [...files, '.gitignore']);
            assert.equal(accepted.exitCode, 0, accepted.text);
            if (perFinding) fs.appendFileSync(path.join(repoRoot, '.git', 'info', 'exclude'), '!/dart/pubspec.lock\n');
            else {
                assert.match(accepted.text, /deferred.*dart\/pubspec.lock.*\.gitignore:/iu);
                assert.ok(fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8').includes('/dart/pubspec.lock'));
                fs.appendFileSync(path.join(repoRoot, '.gitignore'), '!/dart/pubspec.lock\n');
            }
            const history = fs.readFileSync(path.join(reviews, '..', 'task-events', taskId + '.jsonl'), 'utf8');
            assert.match(history, /"follow_up_publication_sha256"\s*:\s*"[a-f0-9]{64}"/u);
            fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), 'export const value = 1;\n');
            for (const file of files) {
                fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
                fs.appendFileSync(path.join(repoRoot, file), 'updated\n');
            }
            assert.equal(next().next_gate, 'classify-change', next().reason);
            await runNext();
            const changed = readJson(preflight).changed_files;
            assert.ok(Array.isArray(changed));
            assert.deepEqual(changed.sort(), ['src/app.ts', ...files, ...(perFinding ? [] : ['.gitignore'])].sort());
        } finally { fixture.dispose(); }
    });

    it('starts a grouped follow-up without treating child lane files as parent reviews', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone();
            const policy = await cli(repoRoot, ['workflow', 'set', '--task-tests', 'off',
                '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
            assert.equal(policy.exitCode, 0, policy.text);
            seedTaskQueue(repoRoot);
            const artifacts = publishNavigationFixture(repoRoot);
            const reviews = path.dirname(artifacts.receiptPath);
            const childId = `${TASK_ID}-1`;
            const followUpId = `${TASK_ID}-F1`;
            const queue = path.join(repoRoot, 'TASK.md');
            fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace('| IN_REVIEW |', '| DONE |')
                + `\n| ${childId} | DONE | P1 | field | Component | local | 2026-12-12 | balanced | Parent: ${TASK_ID}. |\n`);
            for (const lane of ['api', 'code', 'refactor', 'test']) {
                writeJson(path.join(reviews, `${childId}-${lane}-findings-follow-ups.json`), { task_id: childId, review_type: lane });
                writeJson(path.join(reviews, `${childId}-${lane}-receipt.json`), { task_id: childId, review_type: lane });
            }
            const row = rowFor(repoRoot, followUpId);
            assert.ok(row);
            const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, row);
            assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
            assert.deepEqual(scope.files, ['src/gates/review/example.ts', 'tests/node/gates/review/example.test.ts']);
            const result = await cli(repoRoot, ['task', followUpId, 'start', ...PROVIDER_ARGS]);
            assert.equal(result.exitCode, 0, result.text);
            assert.ok(timelineEvents(repoRoot, followUpId).includes('TASK_MODE_ENTERED:PASS'), result.text);
            assert.deepEqual(timelineEvents(repoRoot, childId), []);
        } finally {
            fixture.dispose();
        }
    });

    it('ignores descendant artifacts before the candidate limit but rejects an unreadable parent lane', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const reviews = path.dirname(artifacts.receiptPath);
        const row = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(row);
        for (let i = 1; i <= 130; ++i) {
            fs.writeFileSync(path.join(reviews, `${TASK_ID}-sub-${i}-api-findings-follow-ups.json`), '{');
        }
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, row);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        fs.writeFileSync(path.join(reviews, `${TASK_ID}-api-findings-follow-ups.json`), '{');
        const blocked = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, row);
        assert.equal(blocked.status, 'invalid');
        assert.match(blocked.diagnostics.join('\n'), /Native grouped api lane/u);
    });
}
