import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import { buildRulePackArtifact } from '../../../../src/gates/rule-pack/rule-pack-artifact-build';
import { buildCompatibleRulePackBindings, buildRulePackBindingSha256 } from '../../../../src/gates/rule-pack/rule-pack-binding';
import { getLegacyPostPreflightRulePackFiles, getRulePackRequiredFilesFromPreflight } from '../../../../src/gates/rule-pack/rule-pack-selection';
import { buildTaskModeArtifact } from '../../../../src/gates/task-mode';
import { createTempRepo, getReviewsRoot } from '../../cli/commands/gate-test-repo-bootstrap';
import { bindFixtureEffectiveReviewSnapshot } from '../../cli/commands/gate-test-seed-helpers';

const TASK_ID = 'T-040-TEST';
const REQUIRED_ENTRY_FILES = [
    '00-core.md', '15-project-memory.md', '40-commands.md',
    '80-task-workflow.md', '90-skill-catalog.md'
];

function seedTaskEntry(repoRoot: string, depth = 2): void {
    const taskModePath = path.join(getReviewsRoot(repoRoot), `${TASK_ID}-task-mode.json`);
    fs.mkdirSync(path.dirname(taskModePath), { recursive: true });
    fs.writeFileSync(taskModePath, JSON.stringify(buildTaskModeArtifact({
        taskId: TASK_ID,
        entryMode: 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: depth,
        effectiveDepth: depth,
        taskSummary: 'Build rule-pack test artifact',
        startBanner: 'Garda captures my mind',
        provider: 'Codex',
        canonicalSourceOfTruth: 'Codex',
        executionProviderSource: 'explicit_provider',
        runtimeIdentityStatus: 'resolved'
    })), 'utf8');
    appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), TASK_ID, 'TASK_MODE_ENTERED', 'PASS', 'Task mode entered', {
        artifact_path: taskModePath.replace(/\\/gu, '/')
    });
}

function seedPostPreflight(repoRoot: string): string {
    const preflightPath = path.join(getReviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
    const changedFile = 'tests/node/rule-pack-fixture.test.ts';
    fs.mkdirSync(path.join(repoRoot, 'tests', 'node'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, changedFile), 'export {};\n', 'utf8');
    const requiredReviews = Object.fromEntries([
        'code', 'db', 'security', 'refactor', 'api', 'test', 'performance', 'infra', 'dependency'
    ].map((lane) => [lane, lane === 'test']));
    fs.writeFileSync(preflightPath, JSON.stringify({
        task_id: TASK_ID,
        mode: 'FULL_PATH',
        scope_category: 'test-only',
        changed_files: [changedFile],
        risk_aware_depth: { effective_depth: 2 },
        required_reviews: requiredReviews
    }), 'utf8');
    bindFixtureEffectiveReviewSnapshot(repoRoot, TASK_ID, 'test', preflightPath, '');
    appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), TASK_ID, 'PREFLIGHT_CLASSIFIED', 'INFO', 'Preflight classified', {
        output_path: preflightPath.replace(/\\/gu, '/')
    });
    return preflightPath;
}

test('rule-pack builder records a valid task-entry stage and hashes the selected files', (t) => {
    const repoRoot = createTempRepo(t);
    seedTaskEntry(repoRoot);
    const artifact = buildRulePackArtifact({
        repoRoot,
        taskId: TASK_ID,
        stage: 'TASK_ENTRY',
        loadedRuleFiles: REQUIRED_ENTRY_FILES
    });
    const entry = artifact.stages.task_entry;
    assert.equal(artifact.status, 'PASSED');
    assert.equal(artifact.latest_stage, 'TASK_ENTRY');
    assert.equal(entry?.effective_depth, 2);
    assert.deepEqual(entry?.missing_rule_files, []);
    assert.deepEqual(entry?.extra_rule_files, []);
    assert.equal(entry?.required_rule_count, REQUIRED_ENTRY_FILES.length);
    assert.ok(entry?.required_rule_files.every((file) => {
        const expectedHash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        return entry.required_rule_hashes[file] === expectedHash
            && entry.loaded_rule_hashes[file] === expectedHash;
    }));
});

test('one binding decision hashes each changed file once for current and legacy rule lists', t => {
    const repoRoot = createTempRepo(t);
    const changed = 'binding-sample.ts';
    fs.writeFileSync(path.join(repoRoot, changed), 'export const value = 1;');
    const hashing = require('../../../../src/core/file-hashing') as typeof import('../../../../src/core/file-hashing');
    const hash = t.mock.method(hashing, 'fileSha256');
    const digest = t.mock.method(hashing, 'stringSha256');
    const requiredReviews = { code: true };
    for (const effectiveDepth of [1, 2, 3]) {
        const options = { repoRoot, preflightPath: path.join(getReviewsRoot(repoRoot), 'binding.json'),
            preflightPayload: { changed_files: [changed, changed] }, requiredReviews, effectiveDepth,
            requiredRuleFiles: getRulePackRequiredFilesFromPreflight(repoRoot, requiredReviews, effectiveDepth) };
        const current = buildRulePackBindingSha256(options);
        const legacy = buildRulePackBindingSha256({ ...options,
            requiredRuleFiles: getLegacyPostPreflightRulePackFiles(repoRoot, requiredReviews, effectiveDepth) });
        hash.mock.resetCalls();
        digest.mock.resetCalls();
        const result = buildCompatibleRulePackBindings(options);
        assert.equal(hash.mock.callCount(), 1);
        assert.equal(digest.mock.calls.filter(call => String(call.arguments[0]).startsWith('{"preflight_path":')).length,
            effectiveDepth === 1 ? 2 : 1);
        assert.equal(result.bindingSha256, current);
        assert.deepEqual(result.compatibleBindingSha256s, [...new Set([current, legacy])]);
    }
});

test('memory aliases keep the same timestamp policy at load and revalidation', t => {
    const repoRoot = createTempRepo(t);
    const selection = require('../../../../src/gates/rule-pack/rule-pack-selection') as typeof import('../../../../src/gates/rule-pack/rule-pack-selection');
    const root = selection.getRulePackRulesRoot(repoRoot);
    const memory = path.join(root, '15-project-memory.md');
    const alias = path.join(root, '15-PROJECT-MEMORY.md');
    const summary = (day: string) => `# 15 · Project Memory Summary\n\nGenerated at: 2026-10-${day}T10:00:00.000Z\n\nBody\n`;
    fs.writeFileSync(memory, summary('24'));
    // On case-sensitive systems a hard link exercises the same device/inode path as a case alias.
    if (!fs.existsSync(alias)) fs.linkSync(memory, alias);
    for (const files of [[memory, alias], [alias, memory]]) {
        const hashes = selection.buildRuleFileHashes(repoRoot, files, root);
        assert.ok(hashes[memory]);
        assert.equal(hashes[alias], hashes[memory]);
        assert.equal(selection.findStaleLoadedRuleFile(repoRoot, hashes, [alias]), null);
        fs.writeFileSync(memory, summary('25'));
        assert.equal(selection.findStaleLoadedRuleFile(repoRoot, hashes, [alias]), null);
        fs.appendFileSync(memory, 'New content\n');
        assert.equal(selection.findStaleLoadedRuleFile(repoRoot, hashes, [alias]), alias);
        fs.writeFileSync(memory, summary('24'));
    }
});

test('hashes case aliases once without conflating distinct files on case-sensitive directories', t => {
    const repoRoot = createTempRepo(t);
    seedTaskEntry(repoRoot);
    const selection = require('../../../../src/gates/rule-pack/rule-pack-selection') as typeof import('../../../../src/gates/rule-pack/rule-pack-selection');
    const root = selection.getRulePackRulesRoot(repoRoot);
    const canonical = path.join(root, '00-core.md');
    const alternate = path.join(root, '00-CORE.md');
    const alias = fs.existsSync(alternate);
    if (!alias) fs.writeFileSync(alternate, '# Different content');
    const hashing = require('../../../../src/core/file-hashing') as typeof import('../../../../src/core/file-hashing');
    const hash = t.mock.method(hashing, 'fileSha256');
    // On a case-sensitive filesystem a distinct spelling can intervene before another alias.
    const last = path.join(root, '00-Core.md');
    if (!alias) fs.linkSync(canonical, last);
    const hashes = selection.buildRuleFileHashes(repoRoot, [canonical, alternate, last], root);
    assert.equal(hashes[last], hashes[canonical]);
    assert.ok(hashes[canonical] && hashes[alternate]);
    assert.equal(hashes[canonical] === hashes[alternate], alias);
    assert.equal(hash.mock.callCount(), alias ? 1 : 2);
});

test('one build hashes the union of required and opened files once and keeps the two maps distinct', t => {
    const repoRoot = createTempRepo(t);
    seedTaskEntry(repoRoot);
    const selection = require('../../../../src/gates/rule-pack/rule-pack-selection') as typeof import('../../../../src/gates/rule-pack/rule-pack-selection');
    const isolation = require('../../../../src/gates/isolation/isolation-sandbox') as typeof import('../../../../src/gates/isolation/isolation-sandbox');
    const resolveRoot = t.mock.method(isolation, 'resolveGateExecutionPath');
    const hash = t.mock.method(selection, 'buildRuleFileHashes');
    const artifact = buildRulePackArtifact({
        repoRoot, taskId: TASK_ID, stage: 'TASK_ENTRY',
        loadedRuleFiles: ['00-core.md', '00-core.md', '30-code-style.md']
    });
    const entry = artifact.stages.task_entry;
    assert.ok(entry);
    assert.equal(resolveRoot.mock.calls.filter(call => call.arguments[1] === path.join('live', 'docs', 'agent-rules')).length, 1);
    assert.equal(hash.mock.callCount(), 1);
    assert.deepEqual(hash.mock.calls[0].arguments[1], [...new Set([...entry.required_rule_files, ...entry.loaded_rule_files])]);
    assert.deepEqual(Object.keys(entry.required_rule_hashes), entry.required_rule_files);
    assert.deepEqual(Object.keys(entry.loaded_rule_hashes), entry.loaded_rule_files);
    assert.equal(entry.status, 'FAILED');
});

test('rule-pack builder reports missing and extra rules while deduplicating loaded paths', (t) => {
    const repoRoot = createTempRepo(t);
    seedTaskEntry(repoRoot);
    const artifact = buildRulePackArtifact({
        repoRoot,
        taskId: TASK_ID,
        stage: 'TASK_ENTRY',
        loadedRuleFiles: [
            '00-core.md', '00-core.md', '40-commands.md',
            '80-task-workflow.md', '90-skill-catalog.md', '30-code-style.md'
        ]
    });
    const entry = artifact.stages.task_entry;
    assert.equal(artifact.status, 'FAILED');
    assert.equal(entry?.loaded_rule_count, 5);
    assert.match(entry?.missing_rule_files.join(' ') || '', /15-project-memory\.md/u);
    assert.match(entry?.extra_rule_files.join(' ') || '', /30-code-style\.md/u);
    assert.match(entry?.violations.join(' ') || '', /Missing required downstream rule files/u);
    assert.throws(() => buildRulePackArtifact({
        repoRoot,
        taskId: TASK_ID,
        stage: 'POST_PREFLIGHT',
        loadedRuleFiles: REQUIRED_ENTRY_FILES
    }), /PreflightPath is required for POST_PREFLIGHT/u);
});

test('rule-pack builder binds post-preflight selection to the classified task', (t) => {
    const repoRoot = createTempRepo(t);
    seedTaskEntry(repoRoot, 1);
    const entryArtifact = buildRulePackArtifact({
        repoRoot,
        taskId: TASK_ID,
        stage: 'TASK_ENTRY',
        loadedRuleFiles: ['00-core.md', '40-commands.md', '80-task-workflow.md']
    });
    fs.writeFileSync(path.join(getReviewsRoot(repoRoot), `${TASK_ID}-rule-pack.json`),
        JSON.stringify(entryArtifact), 'utf8');
    const preflightPath = seedPostPreflight(repoRoot);
    const artifact = buildRulePackArtifact({
        repoRoot,
        taskId: TASK_ID,
        stage: 'POST_PREFLIGHT',
        preflightPath,
        loadedRuleFiles: REQUIRED_ENTRY_FILES
    });
    const post = artifact.stages.post_preflight;
    assert.equal(artifact.latest_stage, 'POST_PREFLIGHT');
    assert.equal(artifact.status, 'PASSED', post?.violations.join('\n'));
    assert.deepEqual(artifact.stages.task_entry, entryArtifact.stages.task_entry);
    assert.equal(post?.effective_depth, 2);
    assert.equal(artifact.stages.task_entry?.required_rule_count, 3);
    assert.equal(post?.required_rule_count, 5);
    assert.equal(post?.preflight_path, preflightPath.replace(/\\/gu, '/'));
    assert.equal(post?.required_reviews?.test, true);
    assert.equal(post?.missing_rule_files.length, 0);
    assert.ok(post?.preflight_rule_pack_binding_sha256);
});

test('rule-pack builder propagates empty loaded files and missing task evidence', (t) => {
    const repoRoot = createTempRepo(t);
    const artifact = buildRulePackArtifact({
        repoRoot,
        taskId: TASK_ID,
        stage: 'TASK_ENTRY',
        loadedRuleFiles: []
    });
    assert.equal(artifact.status, 'FAILED');
    assert.equal(artifact.stages.task_entry?.loaded_rule_count, 0);
    assert.equal(artifact.stages.task_entry?.missing_rule_files.length, REQUIRED_ENTRY_FILES.length);
    assert.match(artifact.stages.task_entry?.violations.join(' ') || '', /Explicit loaded rule file list is required/u);
    assert.match(artifact.stages.task_entry?.violations.join(' ') || '', /Task-mode entry evidence missing/u);
});
