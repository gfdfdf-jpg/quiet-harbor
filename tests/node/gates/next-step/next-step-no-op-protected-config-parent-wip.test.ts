import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

import { startProjectPeer } from './project-workspace-peer';
import { splitCommandLine } from '../../../../src/core/command-line';
import { handleGate } from '../../../../src/cli/commands/gate-command';
import { runClassifyChangeCommand, runLoadRulePackCommand, runRecordNoOpCommand } from '../../../../src/cli/commands/gates';
import { acquireFilesystemLock, appendTaskEvent, inspectTaskEventFile, readTaskTimelineJsonlEntries, releaseFilesystemLock } from '../../../../src/gate-runtime/task-events';
import { getCurrentNoOpEventSha256, getNoOpEvidence } from '../../../../src/gates/task-mode/no-op';
import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { readWorkflowConfigState } from '../../../../src/cli/commands/workflow/workflow-command-state';
import { writeWorkflowConfig } from '../../../../src/cli/commands/workflow/workflow-command-mutation';
import { getCurrentWorkflowConfigFileHashes } from '../../../../src/gates/workflow-config/workflow-config-work';
import { resolveProtectedControlPlaneManifestPath } from '../../../../src/gates/shared/helpers';
import { findCoherentConfigAuditStart, readPreflightWorkspaceReadiness } from '../../../../src/gates/next-step/next-step-preflight-workspace-readiness';
import { getWorkspaceSnapshot, resolveNextStep } from './next-step-test-support';
import { initGitRepo, runGitFixtureCommand } from '../git-fixtures';
import { buildOperatorConfirmationArgs } from '../../cli/commands/operator-confirmation-test-helpers';
import { runHandshakeForTask, runShellSmokeForTask } from '../../cli/commands/gate-test-helpers';
import {
    TASK_ID, makeTempRepo, reviewsRoot, writeJson, fileSha256,
    seedStartedTask
} from './next-step-completion-fixtures';

const WORKFLOW_CONFIG_FILE = 'garda-agent-orchestrator/live/config/workflow-config.json';
const PARENT_FILE = 'src/parent.ts';
const CHILD_FILE = 'src/app.ts';

function setWorkflow(repoRoot: string, args: string[]): void {
    const originalLog = console.log;
    console.log = () => undefined;
    try {
        const result = handleWorkflow([
            'set', '--bundle-root', path.join(repoRoot, 'garda-agent-orchestrator'),
            ...args, ...buildOperatorConfirmationArgs()
        ], { name: 'garda-agent-orchestrator', version: '1.0.0' });
        assert.equal(result?.action, 'set');
    } finally {
        console.log = originalLog;
    }
}

function interruptCommittedPolicyMutation(repoRoot: string, enabled: boolean): void {
    const child = spawnSync(process.execPath, ['-e', `
        const audit = require(${JSON.stringify(require.resolve('../../../../src/core/workflow-config-audit'))});
        audit.bindCommittedWorkflowConfigAudit = () => process.exit(79);
        const api = require(${JSON.stringify(require.resolve('../../../../src/cli/commands/workflow/workflow-command-set'))});
        api.handleSet(${JSON.stringify({
            targetRoot: repoRoot, fullSuiteEnabled: String(enabled), operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(), json: true
        })});
    `], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(child.status, 79, child.stderr);
}

function makeChild(options: {
    recordNoOp?: boolean;
    compileChange?: boolean;
    localCommitChange?: boolean;
    policyChange?: boolean;
    policyRestore?: boolean;
    twoCommands?: boolean;
    replayAuditFromEarlierCycle?: boolean;
    interruptedPolicyRoundTrip?: boolean;
    initialFormatting?: 'compact' | 'crlf' | 'no-final-newline';
} = {}) {
    const repoRoot = makeTempRepo();
    const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const configPath = path.join(repoRoot, WORKFLOW_CONFIG_FILE);
    editJson(path.join(bundleRoot, 'live/config/profiles.json'), (profiles) => {
        const builtIns = profiles.built_in_profiles as Record<string, Record<string, unknown>>;
        builtIns.balanced.review_policy = { code: true, test: true };
    });
    const initialConfig = readWorkflowConfigState(configPath, bundleRoot).rawConfig;
    assert.ok(initialConfig);
    writeWorkflowConfig(configPath, initialConfig);
    if (options.initialFormatting) {
        const canonical = fs.readFileSync(configPath, 'utf8');
        const formatted = options.initialFormatting === 'compact'
            ? JSON.stringify(JSON.parse(canonical))
            : options.initialFormatting === 'crlf'
                ? canonical.replace(/\n/gu, '\r\n') : canonical.trimEnd();
        fs.writeFileSync(configPath, formatted);
    }
    const originalConfigBytes = fs.readFileSync(configPath);
    fs.writeFileSync(path.join(repoRoot, PARENT_FILE), 'export const parent = 1;\n');
    initGitRepo(repoRoot, { gitignoreContent: `TASK.md\ngarda-agent-orchestrator/runtime/\n${WORKFLOW_CONFIG_FILE}\n`
        + (options.localCommitChange ? 'garda-agent-orchestrator/live/config/local-commit-enablement-receipt.json\n' : '') });
    fs.appendFileSync(path.join(repoRoot, PARENT_FILE), 'export const pendingParent = 2;\n');
    const parentHash = fileSha256(path.join(repoRoot, PARENT_FILE));
    const baseline = getWorkspaceSnapshot(repoRoot, 'git_auto', true, []);
    const taskModePath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-task-mode.json`);
    const startChildCycle = () => {
        seedStartedTask(repoRoot, TASK_ID, 'Audit an already implemented child beside preserved parent changes');
        const taskMode = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as Record<string, unknown>;
        taskMode.planned_changed_files = [CHILD_FILE];
        taskMode.dirty_workspace_baseline = {
            ...baseline,
            file_hashes: { [PARENT_FILE]: fileSha256(path.join(repoRoot, PARENT_FILE)) }
        };
        taskMode.workflow_config_file_hashes = getCurrentWorkflowConfigFileHashes(repoRoot);
        writeJson(taskModePath, taskMode);
        runHandshakeForTask(repoRoot, TASK_ID);
        runShellSmokeForTask(repoRoot, TASK_ID);
        return taskMode;
    };
    const taskMode = startChildCycle();
    if (options.interruptedPolicyRoundTrip) {
        interruptCommittedPolicyMutation(repoRoot, true);
        interruptCommittedPolicyMutation(repoRoot, false);
    }
    if (options.policyChange) {
        setWorkflow(repoRoot, ['--full-suite-enabled', 'true']);
    }
    if (options.policyRestore) {
        setWorkflow(repoRoot, ['--full-suite-enabled', 'false']);
    }
    if (options.twoCommands) {
        setWorkflow(repoRoot, ['--full-suite-command', 'node --test tests/first.test.js']);
    }
    if (options.compileChange || options.localCommitChange) {
        fs.appendFileSync(path.join(repoRoot, CHILD_FILE), 'export const added = 1;\n');
        if (options.compileChange) setWorkflow(repoRoot, ['--compile-gate-command', 'node --check src/app.ts']);
        if (options.localCommitChange) setWorkflow(repoRoot, ['--local-commit-enabled', 'true']);
    } else setWorkflow(repoRoot, ['--full-suite-command', 'node --test tests/affected.test.js']);
    const auditRecords = fs.readFileSync(path.join(bundleRoot, 'runtime/workflow-config-audit.jsonl'), 'utf8')
        .trim().split(/\r?\n/u).map((line) => JSON.parse(line) as Record<string, unknown>);
    if (!options.initialFormatting) {
        assert.equal(auditRecords[0].before_sha256,
            (taskMode.workflow_config_file_hashes as Record<string, string>)[WORKFLOW_CONFIG_FILE]);
    }
    if (options.replayAuditFromEarlierCycle) {
        const auditedConfigBytes = fs.readFileSync(configPath);
        fs.writeFileSync(configPath, originalConfigBytes);
        const restartedMode = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as Record<string, unknown>;
        restartedMode.timestamp_utc = new Date().toISOString();
        writeJson(taskModePath, restartedMode);
        appendTaskEvent(bundleRoot, TASK_ID, 'TASK_MODE_ENTERED', 'PASS',
            'Start a fresh task cycle before the unaudited settings replay.', {
                artifact_path: taskModePath,
                start_banner: restartedMode.start_banner,
                canonical_source_of_truth: restartedMode.canonical_source_of_truth,
                execution_provider_source: restartedMode.execution_provider_source,
                runtime_identity_status: restartedMode.runtime_identity_status,
                profile_policy_snapshot_required: true,
                profile_policy_snapshot_hash: (restartedMode.profile_policy_snapshot as Record<string, unknown>).snapshot_hash
            }, { actor: 'gate', passThru: false });
        runHandshakeForTask(repoRoot, TASK_ID);
        runShellSmokeForTask(repoRoot, TASK_ID);
        fs.writeFileSync(configPath, auditedConfigBytes);
    }
    const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
    const classified = runClassifyChangeCommand({
        repoRoot, taskId: TASK_ID, taskIntent: 'Audit already implemented child',
        changedFiles: [CHILD_FILE], outputPath: preflightPath, emitMetrics: false
    });
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    assert.equal(preflight.task_id, TASK_ID, classified.outputText);
    if (options.compileChange || options.localCommitChange) {
        assert.ok((preflight.changed_files as string[]).includes(CHILD_FILE));
        return { repoRoot, preflightPath, preflight, taskModePath, baseline, parentHash };
    }
    assert.deepEqual(preflight.changed_files, []);
    const rules = runLoadRulePackCommand({
        repoRoot, taskId: TASK_ID, stage: 'POST_PREFLIGHT', preflightPath,
        loadedRuleFiles: ['00-core.md', '15-project-memory.md', '30-code-style.md',
            '35-strict-coding-rules.md', '40-commands.md', '50-structure-and-docs.md',
            '70-security.md', '80-task-workflow.md', '90-skill-catalog.md'],
        emitMetrics: false
    });
    assert.equal(rules.exitCode, 0, rules.outputLines.join('\n'));
    if (options.recordNoOp !== false) {
        const recorded = runRecordNoOpCommand({
            repoRoot, taskId: TASK_ID, classification: 'ALREADY_DONE', preflightPath,
            reason: 'The child source is already committed; the protected parent diff remains unchanged.',
            emitMetrics: false
        });
        assert.equal(recorded.exitCode, 0);
        const noOp = getNoOpEvidence(repoRoot, TASK_ID, '', preflightPath);
        assert.equal(noOp.evidence_status, 'PASS');
        assert.ok(getCurrentNoOpEventSha256(repoRoot, TASK_ID, noOp));
        assert.match(inspectTaskEventFile(path.join(repoRoot,
            'garda-agent-orchestrator/runtime/task-events', `${TASK_ID}.jsonl`), TASK_ID).status, /^PASS/u);
    }
    return { repoRoot, preflightPath, preflight, taskModePath, baseline, parentHash };
}

type ChildFixture = ReturnType<typeof makeChild>;

async function runNavigatorGate(fixture: ChildFixture, command: string): Promise<void> {
    const tokens = splitCommandLine(command);
    const argv = tokens.slice(tokens.indexOf('gate') + 1);
    const rootIndex = argv.indexOf('--repo-root');
    assert.ok(rootIndex >= 0, command);
    argv[rootIndex + 1] = fixture.repoRoot;
    await handleGate(argv);
}

function classifyStagedChild(fixture: ChildFixture, forceCodeReview = false) {
    runClassifyChangeCommand({
        repoRoot: fixture.repoRoot, taskId: TASK_ID,
        taskIntent: 'Audit already implemented child beside unchanged parent work',
        useStaged: true, forceCodeReview, outputPath: fixture.preflightPath, emitMetrics: false
    });
    fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(fixture.preflight.changed_files, []);
    const loaded = runLoadRulePackCommand({
        repoRoot: fixture.repoRoot, taskId: TASK_ID, stage: 'POST_PREFLIGHT',
        preflightPath: fixture.preflightPath,
        loadedRuleFiles: ['00-core.md', '15-project-memory.md', '30-code-style.md',
            '35-strict-coding-rules.md', '40-commands.md', '50-structure-and-docs.md',
            '70-security.md', '80-task-workflow.md', '90-skill-catalog.md'],
        emitMetrics: false
    });
    assert.equal(loaded.exitCode, 0, loaded.outputLines.join('\n'));
    return fixture.preflight;
}

function recordCurrentChildNoOp(fixture: ChildFixture) {
    const recorded = runRecordNoOpCommand({
        repoRoot: fixture.repoRoot, taskId: TASK_ID, classification: 'ALREADY_DONE',
        preflightPath: fixture.preflightPath,
        reason: 'The child implementation is already committed; preserve the unchanged parent work.',
        emitMetrics: false
    });
    assert.equal(recorded.exitCode, 0);
    const noOp = getNoOpEvidence(fixture.repoRoot, TASK_ID, '', fixture.preflightPath);
    assert.equal(noOp.evidence_status, 'PASS');
    assert.ok(getCurrentNoOpEventSha256(fixture.repoRoot, TASK_ID, noOp));
}

function readiness(fixture: ChildFixture) {
    return readPreflightWorkspaceReadiness(fixture.repoRoot, fixture.preflight, {
        plannedChangedFiles: [CHILD_FILE],
        dirtyWorkspaceBaselineChangedFiles: [PARENT_FILE],
        dirtyWorkspaceBaselineFileHashes: {
            [PARENT_FILE]: fixture.parentHash
        }
    });
}

function editJson(file: string, edit: (payload: Record<string, unknown>) => void): void {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    edit(payload);
    writeJson(file, payload);
}

function editAudit(fixture: ChildFixture, edit: (records: Record<string, unknown>[]) => void): void {
    const auditPath = path.join(fixture.repoRoot, 'garda-agent-orchestrator/runtime/workflow-config-audit.jsonl');
    const records = fs.readFileSync(auditPath, 'utf8').trim().split(/\r?\n/u)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    edit(records);
    fs.writeFileSync(auditPath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

describe('authenticated zero-diff closeout beside protected parent WIP', () => {
    it('rejects committed policy changes interrupted before their accepted audit binding', () => {
        const result = readiness(makeChild({ interruptedPolicyRoundTrip: true }));
        assert.equal(result.ready, false, result.reason);
    });

    it('carries the audit anchor only across a sealed same-scope coherent restart', () => {
        const fixture = makeChild({ compileChange: true });
        const bundle = path.join(fixture.repoRoot, 'garda-agent-orchestrator');
        const timeline = path.join(bundle, 'runtime/task-events', `${TASK_ID}.jsonl`);
        const mode = fixture.taskModePath;
        const restartPath = path.join(reviewsRoot(fixture.repoRoot), `${TASK_ID}-coherent-cycle-restart.json`);
        const metadata = {
            artifact_path: mode,
            profile_policy_snapshot_hash: '1'.repeat(64),
            dirty_workspace_baseline_sha256: '2'.repeat(64),
            planned_source_visibility_sha256: '3'.repeat(64)
        };
        appendTaskEvent(bundle, TASK_ID, 'TASK_MODE_ENTERED', 'PASS', 'Entry before an audited change.', metadata, { actor: 'gate', passThru: false });
        const initialIndex = readTaskTimelineJsonlEntries(timeline).length - 1;
        appendTaskEvent(bundle, TASK_ID, 'TASK_MODE_ENTERED', 'PASS', 'Coherent re-entry.', metadata, { actor: 'gate', passThru: false });
        const reentryIndex = readTaskTimelineJsonlEntries(timeline).length - 1;
        const start = () => findCoherentConfigAuditStart(fixture.repoRoot, readTaskTimelineJsonlEntries(timeline), reentryIndex);
        assert.equal(start(), reentryIndex, 'a bare re-entry must not carry a previous audit');
        const completion = {
            task_mode_path: mode, task_mode_sha256: fileSha256(mode), restart_artifact_path: restartPath
        };
        writeJson(restartPath, completion);
        appendTaskEvent(bundle, TASK_ID, 'COHERENT_CYCLE_RESTARTED', 'PASS', 'Coherent restart completed.', {
            ...completion, restart_artifact_sha256: fileSha256(restartPath)
        }, { actor: 'orchestrator', passThru: false });
        assert.equal(start(), initialIndex);
        fs.appendFileSync(restartPath, '\n');
        assert.equal(start(), reentryIndex, 'changed restart evidence cannot carry an old audit');
    });

    it('keeps unchanged excluded work outside an authenticated local commit grant', () => {
        const fixture = makeChild({ localCommitChange: true });
        const result = readiness(fixture);
        assert.equal(result.ready, true, result.reason);
        const receipt = path.join(fixture.repoRoot, 'garda-agent-orchestrator/live/config/local-commit-enablement-receipt.json');
        fs.unlinkSync(receipt);
        assert.equal(readiness(fixture).ready, false, 'a configured flag without its grant is insufficient');
    });

    it('keeps excluded work outside an audited compile-only change, also when it changes later', () => {
        const fixture = makeChild({ compileChange: true });
        const result = readiness(fixture);
        assert.equal(result.ready, true, result.reason);
        fs.appendFileSync(path.join(fixture.repoRoot, PARENT_FILE), 'export const later = 1;\n');
        const later = readiness(fixture);
        assert.equal(later.ready, true, later.reason);
        fs.appendFileSync(path.join(fixture.repoRoot, CHILD_FILE), 'export const later = 1;\n');
        assert.equal(readiness(fixture).ready, false, 'the files of the task itself stay checked');
    });

    for (const initialFormatting of ['compact', 'crlf', 'no-final-newline'] as const) {
        it(`accepts a command-only audit from a ${initialFormatting} configuration baseline`, () => {
            const fixture = makeChild({ initialFormatting });
            const result = readiness(fixture);
            assert.equal(result.ready, true, result.reason);
            const audit = JSON.parse(fs.readFileSync(path.join(fixture.repoRoot,
                'garda-agent-orchestrator/runtime/workflow-config-audit.jsonl'), 'utf8'));
            const mode = JSON.parse(fs.readFileSync(fixture.taskModePath, 'utf8'));
            assert.equal(audit.before_sha256, mode.profile_policy_snapshot.config_hashes.workflow_config);
        });
    }

    it('accepts native ALREADY_DONE with an unchanged parent and audited test-command changes', () => {
        const fixture = makeChild({ twoCommands: true });
        const parentBefore = fs.readFileSync(path.join(fixture.repoRoot, PARENT_FILE));
        const result = readiness(fixture);
        assert.equal(result.ready, true, result.reason);
        assert.deepEqual(result.currentChangedFiles, []);
        assert.deepEqual(fs.readFileSync(path.join(fixture.repoRoot, PARENT_FILE)), parentBefore);
        assert.deepEqual(getWorkspaceSnapshot(fixture.repoRoot, 'git_auto', true, []).changed_files, [PARENT_FILE]);
        const next = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.equal(next.next_gate, 'classify-change', next.reason);
        assert.ok(next.commands.some((command) => command.command.includes('--use-staged')));
        assert.ok(!next.commands.some((command) => command.command.includes(`--changed-file "${PARENT_FILE}"`)));
    });

    it('executes the first explicit-to-staged refresh and native audit-only rebind', async () => {
        const fixture = makeChild();
        const parentBytes = fs.readFileSync(path.join(fixture.repoRoot, PARENT_FILE));
        assert.equal(fixture.preflight.detection_source, 'explicit_changed_files');
        const next = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.equal(next.next_gate, 'classify-change', next.reason);
        assert.ok(next.commands.some((command) => command.command.includes('--use-staged')));
        await runNavigatorGate(fixture, next.commands[0].command);
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8')) as Record<string, unknown>;
        assert.equal(fixture.preflight.detection_source, 'git_staged_only');
        const required = fixture.preflight.required_reviews as Record<string, unknown>;
        assert.equal(required.code, false);
        assert.equal(required.test, false);
        const staleNoOp = getNoOpEvidence(fixture.repoRoot, TASK_ID, '', fixture.preflightPath);
        assert.equal(staleNoOp.evidence_status, 'EVIDENCE_PREFLIGHT_HASH_MISMATCH');
        assert.equal(getCurrentNoOpEventSha256(fixture.repoRoot, TASK_ID, staleNoOp), null);
        const ruleBinding = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.equal(ruleBinding.next_gate, 'load-rule-pack', ruleBinding.reason);
        await runNavigatorGate(fixture, ruleBinding.commands[0].command);
        const rebind = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.equal(rebind.next_gate, 'record-no-op', rebind.reason);
        assert.equal(rebind.status, 'READY', rebind.reason);
        assert.ok(rebind.commands[0].command.includes(`--rebind-no-op "${staleNoOp.evidence_hash}"`));
        assert.doesNotMatch(rebind.commands[0].command, /operator-approved|--reason/u);
        assert.match(rebind.commands[0].command, /--classification "AUDIT_ONLY"/u);
        const command = rebind.commands[0].command;
        await assert.rejects(runNavigatorGate(fixture, command + ' --reason "different decision"'), /Cannot rebind/u);
        await assert.rejects(runNavigatorGate(fixture, command.replace(String(staleNoOp.evidence_hash), '0'.repeat(64))), /Cannot rebind/u);
        fs.appendFileSync(path.join(fixture.repoRoot, PARENT_FILE), '// changed after next-step\n');
        await assert.rejects(runNavigatorGate(fixture, command), /Cannot rebind|stale/u);
        fs.writeFileSync(path.join(fixture.repoRoot, PARENT_FILE), parentBytes);
        const queue = path.join(fixture.repoRoot, 'TASK.md');
        const task = fs.readFileSync(queue, 'utf8');
        fs.writeFileSync(queue, task.replace('Test queue entry.', 'Different acceptance criteria.'));
        await assert.rejects(runNavigatorGate(fixture, command), /Cannot rebind/u);
        fs.writeFileSync(queue, task);
        const lock = acquireFilesystemLock(path.join(fixture.repoRoot, 'garda-agent-orchestrator/runtime/task-events',
            '.' + TASK_ID + '.lock'), { projectRoot: fixture.repoRoot });
        try {
            const failed = runRecordNoOpCommand({
                repoRoot: fixture.repoRoot, taskId: TASK_ID, classification: 'AUDIT_ONLY', preflightPath: fixture.preflightPath,
                rebindNoOp: String(staleNoOp.evidence_hash), emitMetrics: false
            });
            assert.notEqual(failed.exitCode, 0);
            assert.match(failed.outputLines.join('\n'), /NO_OP_RECORDING_BLOCKED/u);
        } finally { releaseFilesystemLock(lock.handle); }
        assert.equal(getNoOpEvidence(fixture.repoRoot, TASK_ID).evidence_hash, staleNoOp.evidence_hash);
        await runNavigatorGate(fixture, rebind.commands[0].command);
        const currentNoOp = getNoOpEvidence(fixture.repoRoot, TASK_ID, '', fixture.preflightPath);
        assert.equal(currentNoOp.classification, 'AUDIT_ONLY');
        assert.equal(currentNoOp.reason, staleNoOp.reason);
        assert.equal(currentNoOp.evidence_status, 'PASS');
        assert.ok(getCurrentNoOpEventSha256(fixture.repoRoot, TASK_ID, currentNoOp));
        const after = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.notEqual(after.next_gate, 'record-no-op', after.reason);
        assert.notEqual(after.next_gate, 'classify-change', after.reason);
        assert.notEqual(after.next_gate, 'build-review-context', after.reason);
        assert.notEqual(after.next_gate, 'prepare-reviewer-launch', after.reason);
        assert.deepEqual(fs.readFileSync(path.join(fixture.repoRoot, PARENT_FILE)), parentBytes);
        assert.deepEqual(getWorkspaceSnapshot(fixture.repoRoot, 'git_auto', true, []).changed_files, [PARENT_FILE]);
    });

    it('does not reuse an earlier audit after a commit changes the reviewed code', async () => {
        const fixture = makeChild();
        const next = () => resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        await runNavigatorGate(fixture, next().commands[0].command);
        await runNavigatorGate(fixture, next().commands[0].command);
        const command = next().commands[0].command;
        assert.match(command, /--rebind-no-op/u);
        fs.appendFileSync(path.join(fixture.repoRoot, CHILD_FILE), '// changed after audit\n');
        const commit = runGitFixtureCommand(fixture.repoRoot, ['commit', '-m', 'Change audited source', '--', CHILD_FILE]);
        assert.equal(commit.status, 0, commit.stderr);
        await assert.rejects(runNavigatorGate(fixture, command), /Cannot rebind/u);
        assert.doesNotMatch(next().commands[0].command, /--rebind-no-op/u);
    });

    it('keeps profile reviews until a staged no-op is genuinely recorded', () => {
        const fixture = makeChild({ recordNoOp: false });
        const preflight = classifyStagedChild(fixture);
        const required = preflight.required_reviews as Record<string, unknown>;
        assert.equal(required.code, true);
        assert.equal(required.test, true);
    });

    it('staged audit waits for a known peer without losing the unchanged parent baseline', () => {
        const fixture = makeChild();
        const { repoRoot } = fixture;
        classifyStagedChild(fixture);
        const next = () => resolveNextStep({ repoRoot, taskId: TASK_ID });
        const before = next();
        const file = startProjectPeer(repoRoot);
        const wait = next();
        assert.equal(wait.next_gate, 'await-project-workspace', wait.reason);
        assert.deepEqual(wait.commands, []);
        assert.match(wait.reason, /T-820.*separate\.ts/u);
        const queue = path.join(repoRoot, 'TASK.md');
        const active = fs.readFileSync(queue, 'utf8');
        fs.writeFileSync(queue, active.replace('| T-820 | IN_PROGRESS |', '| T-820 | DECOMPOSED |'));
        assert.notEqual(next().next_gate, 'await-project-workspace', 'never wait on a suspended parent');
        fs.writeFileSync(queue, active);
        const original = fs.readFileSync(path.join(repoRoot, PARENT_FILE));
        fs.appendFileSync(path.join(repoRoot, PARENT_FILE), 'export const different = true;\n');
        assert.notEqual(next().next_gate, 'await-project-workspace');
        assert.equal(readiness(fixture).ready, false);
        fs.writeFileSync(path.join(repoRoot, PARENT_FILE), original);
        fs.unlinkSync(path.join(repoRoot, file));
        fs.writeFileSync(queue, active.replace('| T-820 | IN_PROGRESS |', '| T-820 | DONE |'));
        const resumed = next();
        assert.equal(resumed.next_gate, 'record-no-op', resumed.reason);
        assert.deepEqual(resumed.commands, before.commands);
    });

    it('refuses native no-op rebind when refreshed parent work changes', () => {
        const fixture = makeChild();
        const preflight = classifyStagedChild(fixture);
        assert.equal((preflight.required_reviews as Record<string, unknown>).code, false);
        fs.appendFileSync(path.join(fixture.repoRoot, PARENT_FILE), 'export const laterParent = 3;\n');
        const next = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.notEqual(next.next_gate, 'record-no-op', next.reason);
        assert.equal(readiness(fixture).ready, false);
    });

    it('preserves an explicit code-review request during native no-op policy refresh', () => {
        const fixture = makeChild();
        classifyStagedChild(fixture, true);
        recordCurrentChildNoOp(fixture);
        const next = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.notEqual(next.next_gate, 'classify-change', next.reason);
        const preflight = classifyStagedChild(fixture, true);
        assert.equal((preflight.required_reviews as Record<string, unknown>).code, true);
    });

    it('rejects a forged current no-op when selecting staged audit policy', () => {
        const fixture = makeChild();
        classifyStagedChild(fixture);
        recordCurrentChildNoOp(fixture);
        editJson(path.join(reviewsRoot(fixture.repoRoot), `${TASK_ID}-no-op.json`), (payload) => {
            payload.reason = 'Forged local no-op reason without native producer evidence.';
        });
        const preflight = classifyStagedChild(fixture);
        const required = preflight.required_reviews as Record<string, unknown>;
        assert.equal(required.code, true);
        assert.equal(required.test, true);
    });

    for (const extraChange of ['unstaged child', 'untracked source', 'parent drift'] as const) {
        it(`keeps staged audit reviews when the global workspace has ${extraChange}`, () => {
            const fixture = makeChild();
            classifyStagedChild(fixture);
            recordCurrentChildNoOp(fixture);
            if (extraChange === 'untracked source') {
                fs.writeFileSync(path.join(fixture.repoRoot, 'src/unowned.ts'), 'export const unowned = true;\n');
            } else {
                const file = extraChange === 'parent drift' ? PARENT_FILE : CHILD_FILE;
                fs.appendFileSync(path.join(fixture.repoRoot, file), 'export const laterChange = true;\n');
            }
            const preflight = classifyStagedChild(fixture);
            assert.equal((preflight.required_reviews as Record<string, unknown>).code, true);
            assert.equal((preflight.required_reviews as Record<string, unknown>).test, true);
        });
    }

    it('keeps staged audit reviews after an interrupted policy round trip', () => {
        const fixture = makeChild({ interruptedPolicyRoundTrip: true });
        classifyStagedChild(fixture);
        recordCurrentChildNoOp(fixture);
        const preflight = classifyStagedChild(fixture);
        assert.equal((preflight.required_reviews as Record<string, unknown>).code, true);
        assert.equal((preflight.required_reviews as Record<string, unknown>).test, true);
    });

    it('keeps a zero-diff child blocked until the native no-op is recorded', () => {
        const result = readiness(makeChild({ recordNoOp: false }));
        assert.equal(result.ready, false);
        assert.match(result.reason, /Protected workflow-config preflight is underscoped/u);
    });

    it('rejects stale, foreign, unaudited and out-of-scope inputs', () => {
        const fixture = makeChild({ twoCommands: true });
        const guardedFiles = [
            path.join(fixture.repoRoot, CHILD_FILE), path.join(fixture.repoRoot, PARENT_FILE),
            path.join(fixture.repoRoot, 'unowned.ts'), fixture.preflightPath, fixture.taskModePath,
            path.join(reviewsRoot(fixture.repoRoot), `${TASK_ID}-no-op.json`),
            path.join(fixture.repoRoot, WORKFLOW_CONFIG_FILE),
            path.join(fixture.repoRoot, 'garda-agent-orchestrator/runtime/workflow-config-audit.jsonl'),
            path.join(fixture.repoRoot, 'garda-agent-orchestrator/runtime/task-events', `${TASK_ID}.jsonl`),
            resolveProtectedControlPlaneManifestPath(fixture.repoRoot)
        ];
        const originalFiles = new Map(guardedFiles.map((file) => [
            file, fs.existsSync(file) ? fs.readFileSync(file) : null
        ]));
        for (const [label, mutate] of [
        ['a foreign no-op', (f: ChildFixture) => editJson(path.join(reviewsRoot(f.repoRoot), `${TASK_ID}-no-op.json`), (j) => { j.task_id = 'T-FOREIGN-1'; })],
        ['a stale preflight binding', (f: ChildFixture) => {
            editJson(f.preflightPath, (j) => { j.task_intent = 'Changed after the no-op binding'; });
            f.preflight = JSON.parse(fs.readFileSync(f.preflightPath, 'utf8')) as Record<string, unknown>;
        }],
        ['a replay from an earlier task cycle', (f: ChildFixture) => {
            appendTaskEvent(path.join(f.repoRoot, 'garda-agent-orchestrator'), TASK_ID,
                'TASK_MODE_ENTERED', 'PASS', 'Start a later task cycle.', {}, { actor: 'gate', passThru: false });
        }],
        ['a corrupt native timeline', (f: ChildFixture) => {
            const timeline = path.join(f.repoRoot, 'garda-agent-orchestrator/runtime/task-events', `${TASK_ID}.jsonl`);
            fs.appendFileSync(timeline, '{invalid-json\n');
        }],
        ['an unaudited configuration', (f: ChildFixture) => editAudit(f, (records) => { records.length = 0; })],
        ['a foreign settings audit', (f: ChildFixture) => editAudit(f, (records) => { records[0].active_task_ids = ['T-FOREIGN-1']; })],
        ['an incomplete settings audit chain', (f: ChildFixture) => editAudit(f, (records) => { records.shift(); })],
        ['new child source changes', (f: ChildFixture) => { fs.appendFileSync(path.join(f.repoRoot, CHILD_FILE), 'export const child = 2;\n'); }],
        ['a new file outside the child scope', (f: ChildFixture) => { fs.writeFileSync(path.join(f.repoRoot, 'unowned.ts'), 'export const unowned = true;\n'); }],
        ['settings changed after preflight', (f: ChildFixture) => { setWorkflow(f.repoRoot, ['--full-suite-command', 'node --test tests/later.test.js']); }]
        ] as const) {
            try {
                mutate(fixture);
                const result = readiness(fixture);
                assert.equal(result.ready, false, `${label}: ${result.reason}`);
            } finally {
                for (const [file, bytes] of originalFiles) {
                    if (bytes === null) fs.rmSync(file, { force: true });
                    else fs.writeFileSync(file, bytes);
                }
                fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8')) as Record<string, unknown>;
            }
        }
    });

    it('rejects tampered no-op evidence beside protected parent WIP', () => {
        const fixture = makeChild();
        editJson(path.join(reviewsRoot(fixture.repoRoot), `${TASK_ID}-no-op.json`), (j) => {
            j.reason = 'Changed after the native event was recorded.';
        });
        const result = readiness(fixture);
        assert.equal(result.ready, false, result.reason);
    });

    it('leaves a parent mutation after an audited child no-op alone', () => {
        const fixture = makeChild();
        fs.appendFileSync(path.join(fixture.repoRoot, PARENT_FILE), 'export const drift = 3;\n');
        const result = readiness(fixture);
        assert.equal(result.ready, true, result.reason);
    });

    it('rejects an audited policy change hidden behind a later test-command-only audit', () => {
        const result = readiness(makeChild({ policyChange: true }));
        assert.equal(result.ready, false, result.reason);
        assert.match(result.reason, /Protected workflow-config preflight is underscoped/u);
    });

    it('rejects a mutable task-mode settings baseline that hides a policy change', () => {
        const fixture = makeChild({ policyChange: true });
        editJson(fixture.taskModePath, (mode) => {
            mode.workflow_config_file_hashes = getCurrentWorkflowConfigFileHashes(fixture.repoRoot);
        });
        const result = readiness(fixture);
        assert.equal(result.ready, false, result.reason);
    });

    it('rejects a policy audit relabeled as a test-command change', () => {
        const fixture = makeChild({ policyChange: true });
        editAudit(fixture, (records) => {
            records[0].changed_fields = ['full_suite_validation.command'];
        });
        const result = readiness(fixture);
        assert.equal(result.ready, false, result.reason);
    });

    it('rejects an old-cycle audit for a fresh unaudited settings change', () => {
        const fixture = makeChild({ twoCommands: true, replayAuditFromEarlierCycle: true });
        const result = readiness(fixture);
        assert.equal(result.ready, false, result.reason);
    });

    it('accepts new current-cycle command audits anchored to the frozen baseline', () => {
        const fixture = makeChild({ twoCommands: true, replayAuditFromEarlierCycle: true });
        assert.equal(readiness(fixture).ready, false);
        setWorkflow(fixture.repoRoot, ['--full-suite-command', 'npm test']);
        setWorkflow(fixture.repoRoot, ['--full-suite-command', 'node --test tests/affected.test.js']);
        const result = readiness(fixture);
        assert.equal(result.ready, true, result.reason);
    });

    it('rejects a policy change restored before a later test-command audit', () => {
        const fixture = makeChild({ policyChange: true, policyRestore: true });
        const result = readiness(fixture);
        assert.equal(result.ready, false, result.reason);
    });

    // A replaced older copy must not lend the zero-diff policy refresh its intent.
    it('a zero-diff refresh over a replaced older preflight copy never takes the copy intent', () => {
        const fixture = makeChild({ recordNoOp: false });
        const olderBytes = fs.readFileSync(fixture.preflightPath);
        const classifiedIntent = 'Audit the child with the later classified wording';
        runClassifyChangeCommand({
            repoRoot: fixture.repoRoot, taskId: TASK_ID, taskIntent: classifiedIntent,
            changedFiles: [CHILD_FILE], outputPath: fixture.preflightPath, emitMetrics: false
        });
        const rules = runLoadRulePackCommand({
            repoRoot: fixture.repoRoot, taskId: TASK_ID, stage: 'POST_PREFLIGHT', preflightPath: fixture.preflightPath,
            loadedRuleFiles: ['00-core.md', '15-project-memory.md', '30-code-style.md',
                '35-strict-coding-rules.md', '40-commands.md', '50-structure-and-docs.md',
                '70-security.md', '80-task-workflow.md', '90-skill-catalog.md'],
            emitMetrics: false
        });
        assert.equal(rules.exitCode, 0, rules.outputLines.join('\n'));
        assert.equal(runRecordNoOpCommand({
            repoRoot: fixture.repoRoot, taskId: TASK_ID, classification: 'ALREADY_DONE', preflightPath: fixture.preflightPath,
            reason: 'The child source is already committed; the protected parent diff remains unchanged.', emitMetrics: false
        }).exitCode, 0);
        const intentOf = (command: string) => { const argv = splitCommandLine(command); return argv[argv.indexOf('--task-intent') + 1]; };
        const current = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.equal(current.next_gate, 'classify-change', current.reason);
        assert.ok(current.commands[0].command.includes('--use-staged'), current.commands[0].command);
        assert.equal(intentOf(current.commands[0].command), classifiedIntent);

        // A real earlier output of the product: a valid snapshot, the earlier wording, still zero-diff refresh-eligible.
        fs.writeFileSync(fixture.preflightPath, olderBytes);
        const replaced = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        const offered = replaced.commands.filter(entry => / gate classify-change /u.test(entry.command));
        assert.ok(offered.length, `${replaced.next_gate}: ${replaced.reason}`);
        for (const entry of offered) assert.equal(intentOf(entry.command), classifiedIntent, `${replaced.title} ${replaced.reason} ${entry.command}`);
        assert.ok(offered.every(entry => !entry.command.includes('--use-staged')),
            'the classified bytes are restored before any zero-diff policy refresh');
    });
});
