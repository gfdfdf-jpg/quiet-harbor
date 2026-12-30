import type { WalkResult, WalkScenario } from './navigator-walk';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_BUNDLE_NAME } from '../../../../src/core/constants';
import { runHumanCommitCommand } from '../../../../src/cli/commands/gates';
import { buildTaskAuditSummary } from '../../../../src/gates/task-audit/task-audit-summary';
import { getNoOpEvidence, getCurrentNoOpEventSha256 } from '../../../../src/gates/task-mode/no-op';
import { readPreflightRecordedFailureRecheck } from '../../../../src/gates/full-suite/recorded-out-of-scope-follow-ups';
import { isLocalControlPlaneCommitPath } from '../../../../src/gates/task-audit/task-audit-summary-drift';
import type { FinalCloseoutArtifact } from '../../../../src/gates/task-audit/task-audit-summary-types';
import { runGit } from '../../cli/commands/gate-test-helpers';

export function readTaskEvents(repoRoot: string, taskId: string): WalkResult['events'] {
    const eventsPath = join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime', 'task-events', taskId + '.jsonl');
    if (!existsSync(eventsPath)) return [];
    return readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((line) => {
        const event = JSON.parse(line) as { event_type: string; details?: Record<string, unknown> };
        return { type: event.event_type, details: event.details ?? {} };
    });
}

// A recorded failure recheck has a compile binding even with no code changes.
// Verify the no-op and the rerun of the original command against that same preflight.
function verifiedRecheck(root: string, closeout: FinalCloseoutArtifact): boolean {
    const binding = closeout.cycle_binding;
    if (!binding?.compile_gate_timestamp || !binding.preflight_sha256) return false;
    const id = closeout.task_id, prefix = join(root, DEFAULT_BUNDLE_NAME, 'runtime/reviews', id);
    const preflight = prefix + '-preflight.json';
    const evidence = getNoOpEvidence(root, id, prefix + '-no-op.json', preflight);
    if (evidence.preflight_sha256 !== binding.preflight_sha256 || !getCurrentNoOpEventSha256(root, id, evidence)) return false;
    const plan = readPreflightRecordedFailureRecheck(JSON.parse(readFileSync(preflight, 'utf8')));
    const run = readTaskEvents(root, id).filter(event => event.type === 'FULL_SUITE_VALIDATION_PASSED').at(-1)?.details;
    return !!plan && run?.command === plan.command && run.exit_code === 0
        && (run.cycle_binding as { preflight_sha256?: string } | undefined)?.preflight_sha256 === binding.preflight_sha256;
}

/** Check what the agent actually received, before a fresh audit can replace it. */
export function checkWalkCloseout(closeout: FinalCloseoutArtifact, report: string, root?: string): string[] {
    assert.equal(closeout.audit_status, 'PASS');
    assert.equal(closeout.status, 'READY');
    const audit = closeout.review_findings_audit;
    if (audit) {
        assert.equal(audit.status, 'CLEAR', audit.visible_summary_line);
        assert.equal(audit.remaining_blocker_count, 0);
        for (const lane of audit.lanes) {
            assert.deepEqual(lane.remaining_blocker_ids, []);
            for (const item of lane.findings) {
                if (item.action !== 'create_follow_up') continue;
                assert.ok(item.follow_up_task_id && item.materialization_status === 'MATERIALIZED',
                    'Missing follow-up for ' + lane.review_type + '/' + item.id);
            }
        }
    }
    assert.match(report, /^Status: DONE\s*$/mu);
    assert.match(report, /^Unresolved blockers:\s*none\s*$/mu);
    const files = closeout.implementation_summary.changed_files ?? [];
    assert.ok(files.length || closeout.cycle_binding?.no_op_sha256 || (root && verifiedRecheck(root, closeout)),
        'Empty completion without audited no-op');
    for (const doc of closeout.docs.docs_updated) {
        if (!isLocalControlPlaneCommitPath(doc)) assert.ok(files.includes(doc), 'Missing accepted document: ' + doc);
    }
    return files.filter(file => !isLocalControlPlaneCommitPath(file)).sort();
}

export function readWalkCloseout(root: string, taskId: string): string[] {
    const prefix = join(root, DEFAULT_BUNDLE_NAME, 'runtime/reviews', taskId);
    const closeout: FinalCloseoutArtifact = JSON.parse(readFileSync(prefix + '-final-closeout.json', 'utf8'));
    assert.equal(closeout.task_id, taskId);
    return checkWalkCloseout(closeout, readFileSync(prefix + '-final-user-report.md', 'utf8'), root);
}

/** Git can pair only some of the recorded additions and deletions as renames. */
export function checkCommittedPaths(files: string[], paths: string[], expanded: string[]): void {
    const expected = new Set(files);
    const all = new Set(expanded);
    for (const path of paths) assert.ok(expected.has(path), 'Unexpected committed file: ' + path);
    for (const file of files) assert.ok(all.has(file), 'Missing committed file: ' + file);
}

/** Only called in the disposable walk repository, after scenario-specific checks and outside measured gates. */
async function verifyWalkCommit(root: string, taskId: string, files: string[], drift: boolean): Promise<void> {
    if (!files.length) return;
    const git = (...args: string[]) => runGit(root, args).stdout;
    const acceptedHead = () => readTaskEvents(root, taskId).reverse()
        .find(event => event.type === 'TASK_SOURCE_COMMIT_ACCEPTED')?.details.commit_sha;
    const before = git('rev-parse', 'HEAD').trim();
    // Some field scenarios already exercise their own task-bound commit, including renames and recovery.
    if (acceptedHead() !== before) {
        git('--literal-pathspecs', 'add', '--', ...files);
        const commit = () => runHumanCommitCommand(['--task-id', taskId, '--operator-confirmed', 'yes',
            '--operator-confirmed-at-utc', new Date().toISOString(), '-m', 'test: accept walk result'], { cwd: root });
        if (drift) {
            await assert.rejects(commit, /requires completion and task audit PASS.*Work after completion changed/su);
            assert.equal(git('rev-parse', 'HEAD').trim(), before);
            return;
        }
        assert.equal(await commit(), 0);
        assert.equal(git('rev-parse', 'HEAD^').trim(), before);
    }
    const head = git('rev-parse', 'HEAD').trim();
    assert.equal(acceptedHead(), head, 'Missing acceptance for the committed tree');
    const changed = (mode: string) => git('diff-tree', mode, '--no-commit-id', '-r', '--name-only', '-z', head)
        .split('\0').filter(Boolean).sort();
    // A rename can be recorded as its destination or as a separate deletion and addition.
    const paths = changed('-M');
    checkCommittedPaths(files, paths, paths.length < files.length ? changed('--no-renames') : paths);
    const after = buildTaskAuditSummary({ repoRoot: root, taskId });
    assert.equal(after.status, 'PASS', JSON.stringify(after.blockers));
    const finished = readTaskEvents(root, taskId).reverse().find(event => event.type === 'COMPLETION_GATE_PASSED');
    const owned = Object.keys(finished?.details.finished_files ?? {}).filter(file => !isLocalControlPlaneCommitPath(file));
    assert.ok(owned.length, 'Completion did not record its finished files');
    assert.equal(git('--literal-pathspecs', 'status', '--porcelain', '-z', '--', ...owned), '',
        'Completed files still have uncommitted changes');
}

type GateRunner = (args: string[]) => Promise<{ exitCode: number; output: string }>;

/** Reuse a committed path so that stale task ownership cannot hide behind an unrelated clean file. */
async function verifyNextEntry(root: string, file: string, run: GateRunner): Promise<void> {
    appendFileSync(join(root, 'TASK.md'), '| T-NEXT | TODO | P2 | app | Check next change | fixture | 2026-10-30 | balanced | New work. |\n');
    const entry = await run(['enter-task-mode', '--task-id', 'T-NEXT', '--provider', 'Codex', '--repo-root', '.',
        '--entry-mode', 'EXPLICIT_TASK_EXECUTION', '--requested-depth', '2', '--task-summary', 'Check next change',
        '--planned-changed-file', file]);
    assert.equal(entry.exitCode, 0, 'Next task refused: ' + entry.output);
}

function acceptedChildFiles(repoRoot: string, taskId: string): string[] {
    // Child commits already carry the source. The parent closes on their aggregate proof.
    const audit = buildTaskAuditSummary({ repoRoot, taskId });
    assert.equal(audit.status, 'PASS', JSON.stringify(audit.blockers));
    const proof = audit.final_closeout.aggregate_acceptance;
    assert.equal(proof?.status, 'ACCEPTED');
    return proof.accepted_children.filter(child => child.basis !== 'audited-no-op')
        .flatMap(child => readWalkCloseout(repoRoot, child.task_id));
}

export async function inspectWalkResult(repoRoot: string, result: WalkResult, fallbackId: string,
    inspect: WalkScenario['inspectResult'], runGate: GateRunner, scenario: WalkScenario): Promise<void> {
    try {
        const drift = scenario.disturbances?.some(edit => edit.kind === 'after-done-edit') ?? false;
        const taskId = result.steps.at(-1)?.taskId ?? fallbackId;
        const aggregate = result.events.some(event => event.type === 'DECOMPOSED_PARENT_COMPLETED');
        const files = result.outcome !== 'done' ? null
            : aggregate ? acceptedChildFiles(repoRoot, taskId) : readWalkCloseout(repoRoot, taskId);
        if (inspect) {
            await inspect(repoRoot, result);
            if (result.outcome === 'blocked') result.oracleAcceptedBlock = true;
        }
        if (files && !aggregate) await verifyWalkCommit(repoRoot, taskId, files, drift);
        if (files?.length && !drift) {
            scenario.afterCommit?.(repoRoot);
            await verifyNextEntry(repoRoot, files[0], runGate);
        }
    } catch (error) {
        result.outcome = 'exception';
        result.detail = [result.detail, 'Fixture oracle: ' + String(error)].filter(Boolean).join('\n');
    }
}
