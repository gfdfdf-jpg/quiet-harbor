import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { initGitRepo, runGitFixtureCommand } from '../git-fixtures';
import { assessDocImpact } from '../../../../src/gates/doc-impact/doc-impact';
import { readAuditedChange } from '../../../../src/gates/task-audit/task-audit-summary-accepted-change';
import { readCompileReadiness } from '../../../../src/gates/next-step/next-step-compile-readiness';
import { resolveMarkdownWorkingPlanPath } from '../../../../src/gates/task-mode/task-mode-plan';
import {
    buildDomainScopeFingerprints,
    getWorkspaceSnapshot,
    resolveNextStep
} from './next-step-test-support';
import {
    TASK_ID,
    ALL_REVIEW_FLAGS,
    makeTempRepo,
    reviewsRoot,
    writeJson,
    appendEvent,
    fileSha256,
    seedStartedTask,
    seedPostPreflightRulePack,
    writePreflight,
    seedCompilePass,
    prepareSensitiveValidationFixture,
    recordSensitiveValidationFixture,
    writeGitAutoPreflight,
    seedGitAutoCompilePass,
    stageFiles,
    writeStagedPreflight,
    seedStagedCompilePass,
    writeReviewEvidence,
    seedReviewGatePass} from './next-step-doc-impact-fixtures';

import { unchangedDocumentationRoute } from '../../../../src/cli/commands/gate-flows/recovery/recovery-flow-restart-requirement';

it('field: ordinary docs at closeout preserve reviews for both new and edited README files', () => {
    for (const existing of [false, true]) {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        const source = path.join(repoRoot, 'src', 'app.ts');
        const readme = path.join(repoRoot, 'module', 'README.md');
        fs.mkdirSync(path.dirname(readme), { recursive: true });
        fs.appendFileSync(source, 'export const reviewed = 2;\n');
        if (existing) fs.writeFileSync(readme, '# Module\n');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test');
        seedReviewGatePass(repoRoot, TASK_ID);
        if (!existing) {
            assert.ok(unchangedDocumentationRoute(repoRoot, TASK_ID, ['module/README.md']));
            for (const file of ['AGENTS.md', 'src/other.ts', 'package.json']) {
                assert.equal(unchangedDocumentationRoute(repoRoot, TASK_ID, ['module/README.md', file]), null);
            }
        }
        fs.appendFileSync(readme, 'Updated module guide.\n');
        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(result.next_gate, 'doc-impact-gate', result.reason);
        assert.match(result.commands[0].command, /--docs-updated "module\/README\.md"/u);
        if (existing) {
            fs.writeFileSync(path.join(repoRoot, 'module', 'guide.md'), 'Guide.\n');
            fs.appendFileSync(path.join(repoRoot, 'TASK.md'), '\nCloseout note for reviewed implementation.\n');
            const mixed = resolveNextStep({ taskId: TASK_ID, repoRoot });
            assert.doesNotMatch(mixed.commands[0].command, /--docs-updated "TASK\.md"/u);
            assert.equal(mixed.next_gate, 'doc-impact-gate', mixed.reason);
            assert.match(mixed.commands[0].command, /--docs-updated "module\/README\.md"/u);
            assert.match(mixed.commands[0].command, /--docs-updated "module\/guide\.md"/u);
        }
        fs.appendFileSync(source, 'export const later = 3;\n');
        assert.notEqual(resolveNextStep({ taskId: TASK_ID, repoRoot }).next_gate, 'doc-impact-gate');
    }
});

it('retains the reviewed implementation when an untracked supporting document disappears or moves', () => {
    const root = makeTempRepo();
    initGitRepo(root);
    const source = path.join(root, 'src/app.ts');
    const from = path.join(root, 'README.md');
    const to = path.join(root, 'guide.md');
    fs.appendFileSync(source, 'export const reviewed = 2;\n');
    fs.writeFileSync(from, 'New guide.\n');
    seedStartedTask(root, TASK_ID);
    writeGitAutoPreflight(root, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
    seedGitAutoCompilePass(root, TASK_ID);
    writeReviewEvidence(root, TASK_ID, 'code');
    seedReviewGatePass(root, TASK_ID);
    const dir = reviewsRoot(root);
    const report = path.join(dir, TASK_ID + '-doc-impact.json');
    const preflightPath = path.join(dir, TASK_ID + '-preflight.json');
    writeJson(report, assessDocImpact({ repoRoot: root, taskId: TASK_ID, preflightPath,
        decision: 'DOCS_UPDATED', docsUpdated: ['README.md'], rationale: 'Supporting guide provided.' }));
    fs.renameSync(from, to);
    const stale = assessDocImpact({ repoRoot: root, taskId: TASK_ID, preflightPath,
        decision: 'DOCS_UPDATED', docsUpdated: ['./README.md'], rationale: 'Original path is gone.' });
    assert.equal(stale.outcome, 'FAIL');
    assert.deepEqual(stale.docs_updated, []);
    const moved = resolveNextStep({ taskId: TASK_ID, repoRoot: root });
    assert.equal(moved.next_gate, 'doc-impact-gate', moved.reason);
    assert.match(moved.commands[0].command, /--docs-updated "guide\.md"/u);
    assert.doesNotMatch(moved.commands[0].command, /--docs-updated "README\.md"/u);
    const impact = assessDocImpact({ repoRoot: root, taskId: TASK_ID, preflightPath,
        decision: 'DOCS_UPDATED', docsUpdated: ['guide.md'], rationale: 'Moved the supporting guide.' });
    assert.equal(impact.outcome, 'PASS', impact.violations.join(', '));
    writeJson(report, impact);
    assert.deepEqual(readAuditedChange(root, dir, TASK_ID, null).changedFiles.sort(), ['guide.md', 'src/app.ts']);
    fs.writeFileSync(from, 'New guide.\n');
    assert.match(readAuditedChange(root, dir, TASK_ID, null).docViolations.join(' '), /Refresh doc-impact/u);
    assert.deepEqual(readAuditedChange(root, dir, TASK_ID, null, true).docViolations, []);
    fs.unlinkSync(from);
    fs.writeFileSync(path.join(root, 'second.md'), 'Extra guide.\n');
    assert.match(readAuditedChange(root, dir, TASK_ID, null).docViolations.join(' '), /Refresh doc-impact/u);
    fs.unlinkSync(path.join(root, 'second.md'));
    fs.unlinkSync(to);
    assert.match(readAuditedChange(root, dir, TASK_ID, null).docViolations.join(' '), /Refresh doc-impact/u);
    const removed = resolveNextStep({ taskId: TASK_ID, repoRoot: root });
    assert.equal(removed.next_gate, 'doc-impact-gate', removed.reason);
    assert.doesNotMatch(removed.commands[0].command, /--docs-updated/u);
    fs.appendFileSync(source, 'export const unreviewed = true;\n');
    assert.notEqual(resolveNextStep({ taskId: TASK_ID, repoRoot: root }).next_gate, 'doc-impact-gate');
});

it('keeps an ignored supporting document in scope when unstaged but still on disk', () => {
    const root = makeTempRepo();
    initGitRepo(root);
    fs.appendFileSync(path.join(root, '.git/info/exclude'), '\ndocs/\n');
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs/guide.md'), 'Guide.\n');
    runGitFixtureCommand(root, ['add', '-f', 'docs/guide.md']);
    fs.appendFileSync(path.join(root, 'src/app.ts'), 'export const reviewed = 2;\n');
    seedStartedTask(root, TASK_ID);
    const preflightPath = writeGitAutoPreflight(root, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
    runGitFixtureCommand(root, ['restore', '--staged', '--', 'docs/guide.md']);
    const impact = assessDocImpact({ repoRoot: root, preflightPath, taskId: TASK_ID,
        decision: 'DOCS_UPDATED', docsUpdated: ['docs/guide.md'], rationale: 'Guide remains on disk.' });
    assert.equal(impact.reverted_supporting_docs, undefined);
});

it('direct audit notices a new guide after a no-document decision without invalidating the reviewed code', () => {
    const root = makeTempRepo();
    initGitRepo(root);
    fs.appendFileSync(path.join(root, 'src/app.ts'), 'export const reviewed = 2;\n');
    seedStartedTask(root, TASK_ID);
    const preflightPath = writeGitAutoPreflight(root, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
    const dir = reviewsRoot(root);
    const impact = assessDocImpact({ repoRoot: root, preflightPath, taskId: TASK_ID,
        decision: 'NO_DOC_UPDATES', rationale: 'No visible change.' });
    assert.equal(impact.outcome, 'PASS', impact.violations.join(', '));
    writeJson(path.join(dir, TASK_ID + '-doc-impact.json'), impact);
    const audit = () => readAuditedChange(root, dir, TASK_ID, null).docViolations;
    assert.deepEqual(audit(), []);
    fs.writeFileSync(path.join(root, 'guide.md'), 'Guide.\n');
    assert.match(audit().join(' '), /Refresh doc-impact/u);
});

it('distinguishes an ignored late guide still on disk from a vanished one', () => {
    const root = makeTempRepo();
    initGitRepo(root);
    fs.appendFileSync(path.join(root, '.git/info/exclude'), '\ndocs/\n');
    fs.appendFileSync(path.join(root, 'src/app.ts'), 'export const reviewed = 2;\n');
    seedStartedTask(root, TASK_ID);
    const preflightPath = writeGitAutoPreflight(root, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
    const dir = reviewsRoot(root);
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    const guide = path.join(root, 'docs/late.md');
    fs.writeFileSync(guide, 'Local guide.\n');
    const impact = assessDocImpact({ repoRoot: root, preflightPath, taskId: TASK_ID,
        decision: 'DOCS_UPDATED', docsUpdated: ['docs/late.md'], rationale: 'Local guide on disk.' });
    assert.equal(impact.outcome, 'PASS');
    writeJson(path.join(dir, TASK_ID + '-doc-impact.json'), impact);
    const audit = () => readAuditedChange(root, dir, TASK_ID, null).docViolations;
    assert.deepEqual(audit(), []);
    fs.unlinkSync(guide);
    assert.match(audit().join(' '), /Refresh doc-impact/u);
});

it('retains the deletion of a tracked supporting document in the accepted files', () => {
    const root = makeTempRepo();
    const guide = path.join(root, 'guide.md');
    fs.writeFileSync(guide, 'Original.\n');
    initGitRepo(root);
    fs.appendFileSync(path.join(root, 'src/app.ts'), 'export const reviewed = 2;\n');
    fs.appendFileSync(guide, 'More.\n');
    seedStartedTask(root, TASK_ID);
    writeGitAutoPreflight(root, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
    seedGitAutoCompilePass(root, TASK_ID);
    writeReviewEvidence(root, TASK_ID, 'code');
    seedReviewGatePass(root, TASK_ID);
    runGitFixtureCommand(root, ['mv', 'guide.md', 'reference.md']);
    const moved = resolveNextStep({ taskId: TASK_ID, repoRoot: root });
    assert.equal(moved.next_gate, 'doc-impact-gate', moved.reason);
    assert.match(moved.commands[0].command, /--docs-updated "reference\.md"/u);
    runGitFixtureCommand(root, ['mv', 'reference.md', 'guide.md']);
    runGitFixtureCommand(root, ['restore', '--staged', '--', 'guide.md']);
    fs.unlinkSync(guide);
    const result = resolveNextStep({ taskId: TASK_ID, repoRoot: root });
    assert.equal(result.next_gate, 'doc-impact-gate', result.reason);
    assert.match(result.commands[0].command, /--docs-updated "guide\.md"/u);
    const dir = reviewsRoot(root);
    const impact = assessDocImpact({ repoRoot: root, taskId: TASK_ID, preflightPath: path.join(dir, TASK_ID + '-preflight.json'),
        decision: 'DOCS_UPDATED', docsUpdated: ['guide.md'], rationale: 'Removed outdated instructions.' });
    assert.equal(impact.outcome, 'PASS', impact.violations.join(', '));
    assert.equal(impact.reverted_supporting_docs, undefined);
    writeJson(path.join(dir, TASK_ID + '-doc-impact.json'), impact);
    assert.deepEqual(readAuditedChange(root, dir, TASK_ID, null).changedFiles.sort(), ['guide.md', 'src/app.ts']);
    fs.writeFileSync(guide, 'Original.\n');
    assert.match(readAuditedChange(root, dir, TASK_ID, null).docViolations.join(' '), /Refresh doc-impact/u);
    const reverted = resolveNextStep({ taskId: TASK_ID, repoRoot: root });
    assert.equal(reverted.next_gate, 'doc-impact-gate', reverted.reason);
    assert.doesNotMatch(reverted.commands[0].command, /--docs-updated/u);
    fs.writeFileSync(path.join(root, 'peer.txt'), 'Peer.\n');
    runGitFixtureCommand(root, ['add', 'peer.txt']);
    runGitFixtureCommand(root, ['commit', '-m', 'Peer change']);
    const peer = resolveNextStep({ taskId: TASK_ID, repoRoot: root });
    assert.equal(peer.next_gate, 'doc-impact-gate', peer.reason);
    assert.doesNotMatch(peer.commands[0].command, /--docs-updated/u);
    fs.appendFileSync(guide, 'Separate edit.\n');
    runGitFixtureCommand(root, ['add', 'guide.md']);
    runGitFixtureCommand(root, ['commit', '-m', 'Separate documentation change']);
    assert.notEqual(resolveNextStep({ taskId: TASK_ID, repoRoot: root }).next_gate, 'doc-impact-gate');
});

it('keeps failed review remediation active when only the reported README defect was fixed', () => {
    const repoRoot = makeTempRepo();
    initGitRepo(repoRoot);
    fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), 'export const reviewed = 2;\n');
    const readme = path.join(repoRoot, 'README.md');
    fs.writeFileSync(readme, 'Wrong signature.\n');
    seedStartedTask(repoRoot, TASK_ID);
    writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
    seedGitAutoCompilePass(repoRoot, TASK_ID);
    writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail', body: 'REVIEW FAILED\nF-001 README.md:1 incorrect signature' });
    fs.writeFileSync(readme, 'Correct signature.\n');
    const step = resolveNextStep({ taskId: TASK_ID, repoRoot });
    assert.equal(step.next_gate, 'classify-change', step.reason);
    assert.match(step.reason, /Stale failed review detected: 'code'/u);
});

it('does not exempt the reviewed document itself, project instructions or configuration edited in place', () => {
    for (const file of ['README.md', 'AGENTS.md', 'package.json']) {
        const root = makeTempRepo();
        initGitRepo(root);
        if (file !== 'README.md') fs.appendFileSync(path.join(root, 'src/app.ts'), 'export const reviewed = 2;\n');
        const target = path.join(root, file);
        fs.writeFileSync(target, '{}\n');
        seedStartedTask(root, TASK_ID);
        const preflight = writeGitAutoPreflight(root, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedGitAutoCompilePass(root, TASK_ID);
        const dir = reviewsRoot(root);
        assert.equal(readCompileReadiness(root, dir, dir, TASK_ID, preflight).ready, true, file);
        fs.writeFileSync(target, '{"value":1}\n');
        assert.equal(readCompileReadiness(root, dir, dir, TASK_ID, preflight).ready, false, file);
    }
});

describe('gates/next-step', () => {
    it('accepts a planned README beside prior work but rejects unknown source and changes to controls', () => {
        const root = makeTempRepo();
        initGitRepo(root);
        const prior = 'src/prior.ts';
        const control = 'AGENTS.md';
        fs.appendFileSync(path.join(root, control), 'Prior instructions.\n');
        fs.writeFileSync(path.join(root, prior), 'export const prior = 1;\n');
        fs.appendFileSync(path.join(root, 'src/app.ts'), 'export const reviewed = 2;\n');
        seedStartedTask(root, TASK_ID);
        const preflight = writePreflight(root, TASK_ID, ALL_REVIEW_FLAGS, { includeDomainScopeFingerprints: true });
        const data = JSON.parse(fs.readFileSync(preflight, 'utf8'));
        writeJson(preflight, { ...data, triggers: { ...data.triggers, dirty_workspace_protected_files: [prior, control],
            dirty_workspace_protected_file_hashes: {
                [prior]: fileSha256(path.join(root, prior)), [control]: fileSha256(path.join(root, control))
            } } });
        seedCompilePass(root, TASK_ID);
        const reviews = reviewsRoot(root);
        const compile = path.join(reviews, TASK_ID + '-compile-gate.json');
        const authorized = ['README.md', 'src/app.ts'];
        writeJson(compile, { ...JSON.parse(fs.readFileSync(compile, 'utf8')), scope_authorized_files: authorized,
            scope_authorized_files_count: authorized.length,
            scope_authorized_files_sha256: createHash('sha256').update(authorized.join('\n')).digest('hex') });
        const ready = () => readCompileReadiness(root, reviews, reviews, TASK_ID, preflight).ready;
        fs.appendFileSync(path.join(root, 'README.md'), 'New example.\n');
        assert.equal(ready(), true);
        const unknown = path.join(root, 'src/unknown.ts');
        fs.writeFileSync(unknown, 'export const extra = 1;\n');
        assert.equal(ready(), false);
        fs.unlinkSync(unknown);
        fs.appendFileSync(path.join(root, prior), '// edited\n');
        assert.equal(ready(), true);
        fs.appendFileSync(path.join(root, control), 'New instructions.\n');
        assert.equal(ready(), false);
    });

    it('routes to completion when doc-impact accepted declared post-review docs and changelog updates', () => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'docs', 'cli-reference.md'), '# CLI reference\n\nUpdated doc-impact flow.\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'CHANGELOG.md'), '# Changelog\n\n- Document doc-impact follow-up scope.\n', 'utf8');
        writeJson(path.join(reviewsRoot(repoRoot), `${TASK_ID}-doc-impact.json`), {
            task_id: TASK_ID,
            decision: 'DOCS_UPDATED',
            status: 'PASSED',
            outcome: 'PASS',
            preflight_path: preflightPath,
            docs_updated: ['docs/cli-reference.md', 'CHANGELOG.md'],
            behavior_changed: false,
            changelog_updated: true
        });
        appendEvent(repoRoot, TASK_ID, 'DOC_IMPACT_ASSESSED');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'completion-gate');
        assert.ok(result.commands[0].command.includes('gate completion-gate'));
    });

    it('routes to doc-impact without refreshing preflight when changelog is added after reviews', () => {
        const repoRoot = makeTempRepo();
        fs.writeFileSync(path.join(repoRoot, 'CHANGELOG.md'), '# Changelog\n', 'utf8');
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.appendFileSync(path.join(repoRoot, 'CHANGELOG.md'), '- Documented reviewed behavior.\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(result.commands[0].command.includes('--decision "DOCS_UPDATED"'));
        assert.ok(result.commands[0].command.includes('--docs-updated "CHANGELOG.md"'));
        assert.ok(result.reason.includes('Completion requires an explicit docs decision.'));
        assert.ok(result.reason.includes('Compatible doc-impact choices:'));
        assert.ok(result.reason.includes('Decision values are exact: --decision "DOCS_UPDATED" or --decision "NO_DOC_UPDATES"'));
        assert.ok(result.reason.includes('use --docs-updated only with DOCS_UPDATED'));
        assert.ok(result.reason.includes('no user-facing docs -> --decision "NO_DOC_UPDATES"'));
        assert.ok(result.reason.includes('docs only -> --decision "DOCS_UPDATED" --behavior-changed false --changelog-updated false'));
        assert.ok(result.reason.includes('changelog/docs maintenance only -> --decision "DOCS_UPDATED" --behavior-changed false --changelog-updated true'));
        assert.ok(result.reason.includes('changelog plus implementation scope -> next-step defaults to --decision "DOCS_UPDATED" --behavior-changed true --changelog-updated true'));
        assert.ok(result.reason.includes('user-facing behavior changed -> --decision "DOCS_UPDATED" --behavior-changed true --changelog-updated true'));
        assert.ok(result.reason.includes('internal-only runtime behavior changed -> --decision "NO_DOC_UPDATES" --behavior-changed true'));
        assert.ok(result.reason.includes('--internal-changelog-updated true, --project-memory-updated true, or --project-memory-update-not-needed true'));
        assert.ok(result.commands[0].command.includes('--behavior-changed true'));
    });

    it('routes to doc-impact without refreshing preflight when a staged changelog is added after reviews', () => {
        const repoRoot = makeTempRepo();
        fs.writeFileSync(path.join(repoRoot, 'CHANGELOG.md'), '# Changelog\n', 'utf8');
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        stageFiles(repoRoot, 'src/app.ts');
        seedStartedTask(repoRoot, TASK_ID);
        writeStagedPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedStagedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.appendFileSync(path.join(repoRoot, 'CHANGELOG.md'), '- Documented staged reviewed behavior.\n', 'utf8');
        stageFiles(repoRoot, 'CHANGELOG.md');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate', result.reason);
        assert.ok(!result.commands[0].command.includes('gate classify-change'));
        assert.ok(!result.commands[0].command.includes('gate compile-gate'));
        assert.ok(!result.commands[0].command.includes('build-review-context'));
        assert.ok(result.commands[0].command.includes('--decision "DOCS_UPDATED"'));
        assert.ok(result.commands[0].command.includes('--docs-updated "CHANGELOG.md"'));
    });

    it('routes to doc-impact without refreshing preflight when task closeout is added after reviews', () => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.appendFileSync(path.join(repoRoot, 'TASK.md'), '\nCloseout note for reviewed implementation.\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(!result.commands[0].command.includes('gate classify-change'));
        assert.ok(result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
        assert.ok(!result.commands[0].command.includes('--docs-updated "TASK.md"'));
    });

    it('does not refresh preflight when explicit task closeout evidence becomes no-diff after reviews', () => {
        const repoRoot = makeTempRepo();
        const taskPath = path.join(repoRoot, 'TASK.md');
        const originalTaskMarkdown = fs.readFileSync(taskPath, 'utf8');
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        fs.appendFileSync(taskPath, '\nTransient closeout sync note.\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        const changedFiles = ['src/app.ts', 'TASK.md'];
        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles,
            includeDomainScopeFingerprints: true
        });
        const snapshot = getWorkspaceSnapshot(repoRoot, 'explicit_changed_files', true, changedFiles);
        writeJson(path.join(reviewsRoot(repoRoot), `${TASK_ID}-compile-gate.json`), {
            timestamp_utc: new Date().toISOString(),
            task_id: TASK_ID,
            event_source: 'compile-gate',
            status: 'PASSED',
            outcome: 'PASS',
            preflight_path: preflightPath.replace(/\\/g, '/'),
            preflight_hash_sha256: fileSha256(preflightPath),
            scope_detection_source: snapshot.detection_source,
            scope_include_untracked: snapshot.include_untracked,
            scope_changed_files: snapshot.changed_files,
            scope_changed_files_count: snapshot.changed_files_count,
            scope_changed_lines_total: snapshot.changed_lines_total,
            scope_changed_files_sha256: snapshot.changed_files_sha256,
            scope_content_sha256: snapshot.scope_content_sha256,
            scope_sha256: snapshot.scope_sha256,
            domain_scope_fingerprints: buildDomainScopeFingerprints({
                repoRoot,
                detectionSource: snapshot.detection_source,
                includeUntracked: snapshot.include_untracked,
                changedFiles: snapshot.changed_files
            })
        });
        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED');
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.writeFileSync(taskPath, originalTaskMarkdown, 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.notEqual(result.next_gate, 'classify-change', result.reason);
        assert.notEqual(result.next_gate, 'restart-coherent-cycle', result.reason);
        assert.ok(!result.commands[0].command.includes('gate classify-change'));
        assert.ok(['bind-rule-pack-to-preflight', 'doc-impact-gate'].includes(String(result.next_gate)), result.reason);
        if (result.next_gate === 'doc-impact-gate') {
            assert.ok(result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
        }
        assert.ok(!result.commands[0].command.includes('--docs-updated "TASK.md"'));
    });

    it('refreshes preflight when project-memory instruction docs change after reviews', () => {
        const repoRoot = makeTempRepo();
        const projectMemoryRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'project-memory');
        fs.mkdirSync(projectMemoryRoot, { recursive: true });
        fs.writeFileSync(path.join(projectMemoryRoot, 'commands.md'), '# Commands\n', 'utf8');
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.appendFileSync(path.join(projectMemoryRoot, 'commands.md'), '\nRemember closeout-only delta handling.\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'restart-coherent-cycle');
        assert.ok(result.commands[0].command.includes('gate restart-coherent-cycle'));
        assert.ok(result.reason.includes('garda-agent-orchestrator/live/docs/project-memory/commands.md'));
    });

    it('keeps changelog in docs domain while project-memory and task metadata stay closeout domain', () => {
        const repoRoot = makeTempRepo();
        const projectMemoryRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'project-memory');
        fs.mkdirSync(projectMemoryRoot, { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'CHANGELOG.md'), '# Changelog\n\n- Runtime-facing release note.\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'TASK.md'), '# Tasks\n\nCloseout metadata.\n', 'utf8');
        fs.writeFileSync(path.join(projectMemoryRoot, 'commands.md'), '# Commands\n\nCloseout memory note.\n', 'utf8');

        const fingerprints = buildDomainScopeFingerprints({
            repoRoot,
            detectionSource: 'explicit_changed_files',
            includeUntracked: true,
            changedFiles: [
                'CHANGELOG.md',
                'TASK.md',
                'garda-agent-orchestrator/live/docs/project-memory/commands.md'
            ]
        });

        assert.deepEqual(fingerprints.domains.docs.changed_files, ['CHANGELOG.md']);
        assert.deepEqual(fingerprints.domains.closeout.changed_files, [
            'TASK.md',
            'garda-agent-orchestrator/live/docs/project-memory/commands.md'
        ]);
    });

    it('uses preflight domain fingerprints for legacy compile evidence without fingerprint fields', () => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        const compileArtifact = JSON.parse(
            fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-compile-gate.json`), 'utf8')
        ) as Record<string, unknown>;
        assert.equal(compileArtifact.domain_scope_fingerprints, undefined);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.appendFileSync(path.join(repoRoot, 'TASK.md'), '\nCloseout note for reviewed implementation.\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
    });

    it('keeps post-review docs and closeout deltas separated in doc-impact', () => {
        const repoRoot = makeTempRepo();
        fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'docs', 'cli-reference.md'), '# CLI reference\n', 'utf8');
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.appendFileSync(path.join(repoRoot, 'docs', 'cli-reference.md'), '\nDocumented reviewed CLI behavior.\n', 'utf8');
        fs.appendFileSync(path.join(repoRoot, 'TASK.md'), '\nCloseout note for reviewed implementation.\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(!result.commands[0].command.includes('gate classify-change'));
        assert.ok(result.commands[0].command.includes('--decision "DOCS_UPDATED"'));
        assert.ok(result.commands[0].command.includes('--docs-updated "docs/cli-reference.md"'));
        assert.ok(!result.commands[0].command.includes('--docs-updated "TASK.md"'));
    });

    it('rechecks the reviewed source on resume without treating a pause note as a source edit', () => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        const source = path.join(repoRoot, 'src', 'app.ts');
        fs.appendFileSync(source, 'export const reviewed = 2;\n');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        const receipt = path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`);
        const originalReceipt = fs.readFileSync(receipt);
        const plan = resolveMarkdownWorkingPlanPath(repoRoot, TASK_ID);
        fs.mkdirSync(path.dirname(plan), { recursive: true });
        fs.writeFileSync(plan, 'Paused pending original inputs.\n');
        const navigate = () => resolveNextStep({ taskId: TASK_ID, repoRoot });
        const unchanged = navigate();
        assert.equal(unchanged.next_gate, 'doc-impact-gate', unchanged.reason);
        const originalSource = fs.readFileSync(source);
        fs.appendFileSync(source, 'export const afterReview = 3;\n');
        const edited = navigate();
        assert.equal(edited.next_gate, 'restart-coherent-cycle', edited.reason);
        fs.writeFileSync(source, originalSource);
        assert.equal(navigate().next_gate, unchanged.next_gate);
        assert.deepEqual(fs.readFileSync(receipt), originalReceipt);
    });

    it('routes back to preflight when closeout delta is combined with undeclared source drift', () => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const reviewed = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);
        fs.appendFileSync(path.join(repoRoot, 'TASK.md'), '\nCloseout note for reviewed implementation.\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'src', 'extra.ts'), 'export const extra = 3;\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'restart-coherent-cycle');
        assert.ok(result.reason.includes('src/extra.ts'));
        assert.ok(!result.commands[0].command.includes('gate doc-impact-gate'));
    });


    it('routes to doc-impact after required reviews pass', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(result.commands[0].command.includes('gate doc-impact-gate'));
        assert.ok(!result.commands[0].command.includes('<'));
        assert.ok(result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
        assert.ok(result.commands[0].command.includes('--behavior-changed true'));
        assert.ok(result.commands[0].command.includes('--changelog-updated false'));
        assert.ok(result.commands[0].command.includes('--project-memory-update-not-needed true'));
        assert.ok(result.commands[0].command.includes('--rationale "Implementation files changed with no user-facing documentation paths; recording internal-only behavior evidence."'));
    });

    it('infers internal-only behavior evidence for runtime webhook response scope', () => {
        const repoRoot = makeTempRepo();
        fs.mkdirSync(path.join(repoRoot, 'src', 'webhooks'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'webhooks', 'telegram.ts'), 'export const status = 204;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(
            repoRoot,
            TASK_ID,
            { ...ALL_REVIEW_FLAGS, code: true },
            { changedFiles: ['src/webhooks/telegram.ts'] }
        );
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
        assert.ok(result.commands[0].command.includes('--behavior-changed true'));
        assert.ok(result.commands[0].command.includes('--changelog-updated false'));
        assert.ok(
            result.commands[0].command.includes('--project-memory-updated true')
            || result.commands[0].command.includes('--project-memory-update-not-needed true')
        );
    });

    it('infers internal-only behavior evidence for OAuth token runtime scope', async () => {
        const repoRoot = makeTempRepo();
        fs.mkdirSync(path.join(repoRoot, 'src', 'auth'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'auth', 'oauth-token.ts'), 'export const refreshToken = true;\n', 'utf8');
        prepareSensitiveValidationFixture(repoRoot, TASK_ID);
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(
            repoRoot,
            TASK_ID,
            { ...ALL_REVIEW_FLAGS, code: true },
            { changedFiles: ['src/auth/oauth-token.ts'], nativeValidation: true }
        );
        seedCompilePass(repoRoot, TASK_ID);
        await recordSensitiveValidationFixture(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
        assert.ok(result.commands[0].command.includes('--behavior-changed true'));
        assert.ok(result.commands[0].command.includes('--changelog-updated false'));
        assert.ok(!result.commands[0].command.includes('--docs-updated'));
    });

    it('does not default pure test-only maintenance to behavior-changing doc impact', () => {
        const repoRoot = makeTempRepo();
        fs.mkdirSync(path.join(repoRoot, 'tests', 'node'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'node', 'split-maintenance.test.ts'), 'import "node:test";\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writePreflight(
            repoRoot,
            TASK_ID,
            { ...ALL_REVIEW_FLAGS, test: true },
            { changedFiles: ['tests/node/split-maintenance.test.ts'], seedPostPreflight: false }
        );
        const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        preflight.scope_category = 'test-only';
        preflight.scope_category_reasons = ['test_only_files=1'];
        writeJson(preflightPath, preflight);
        seedPostPreflightRulePack(repoRoot, TASK_ID, preflightPath);
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'test');
        seedReviewGatePass(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
        assert.ok(result.commands[0].command.includes('--behavior-changed false'));
        assert.ok(!result.commands[0].command.includes('--project-memory-updated true'));
        assert.ok(!result.commands[0].command.includes('--project-memory-update-not-needed true'));
        assert.ok(!result.commands[0].command.includes('Implementation files changed'));
        assert.ok(result.commands[0].command.includes('No user-facing documentation impact detected by next-step'));
    });

    it('suggests DOCS_UPDATED when changelog changed in the current preflight', () => {
        const repoRoot = makeTempRepo();
        fs.writeFileSync(path.join(repoRoot, 'CHANGELOG.md'), '# Changelog\n\n- Updated behavior notes.\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writePreflight(
            repoRoot,
            TASK_ID,
            { ...ALL_REVIEW_FLAGS, code: true },
            { changedFiles: ['src/app.ts', 'CHANGELOG.md'], seedPostPreflight: false }
        );
        const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        const snapshot = getWorkspaceSnapshot(repoRoot, 'explicit_changed_files', true, ['src/app.ts', 'CHANGELOG.md']);
        preflight.scope_category = 'mixed';
        preflight.changed_files = ['src/app.ts', 'CHANGELOG.md'];
        preflight.metrics = {
            changed_lines_total: snapshot.changed_lines_total,
            changed_files_sha256: snapshot.changed_files_sha256,
            scope_content_sha256: snapshot.scope_content_sha256,
            scope_sha256: snapshot.scope_sha256
        };
        writeJson(preflightPath, preflight);
        seedPostPreflightRulePack(repoRoot, TASK_ID, preflightPath);
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(!result.commands[0].command.includes('--decision "NO_DOC_UPDATES"'));
        assert.ok(result.commands[0].command.includes('--decision "DOCS_UPDATED"'));
        assert.ok(result.commands[0].command.includes('--docs-updated "CHANGELOG.md"'));
        assert.ok(result.commands[0].command.includes('--behavior-changed true'));
        assert.ok(result.commands[0].command.includes('--changelog-updated true'));
    });

    it('keeps changelog-only documentation maintenance default non-behavior-changing', () => {
        const repoRoot = makeTempRepo();
        fs.writeFileSync(path.join(repoRoot, 'CHANGELOG.md'), '# Changelog\n\n- Maintenance note.\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writePreflight(
            repoRoot,
            TASK_ID,
            { ...ALL_REVIEW_FLAGS },
            { changedFiles: ['CHANGELOG.md'], seedPostPreflight: false }
        );
        const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        preflight.scope_category = 'docs';
        writeJson(preflightPath, preflight);
        seedPostPreflightRulePack(repoRoot, TASK_ID, preflightPath);
        seedCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate');
        assert.ok(result.commands[0].command.includes('--decision "DOCS_UPDATED"'));
        assert.ok(result.commands[0].command.includes('--docs-updated "CHANGELOG.md"'));
        assert.ok(result.commands[0].command.includes('--behavior-changed false'));
        assert.ok(result.commands[0].command.includes('--changelog-updated true'));
    });

    it('includes sensitive-scope acknowledgement in doc-impact command when required', async () => {
        const repoRoot = makeTempRepo();
        prepareSensitiveValidationFixture(repoRoot, TASK_ID);
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, { nativeValidation: true });
        const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        preflight.triggers = {
            security: true
        };
        writeJson(preflightPath, preflight);
        seedPostPreflightRulePack(repoRoot, TASK_ID, preflightPath);
        seedCompilePass(repoRoot, TASK_ID);
        await recordSensitiveValidationFixture(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        seedReviewGatePass(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'doc-impact-gate', result.reason);
        assert.ok(!result.commands[0].command.includes('<'));
        assert.ok(result.commands[0].command.includes('--sensitive-scope-reviewed true'));
    });


});
