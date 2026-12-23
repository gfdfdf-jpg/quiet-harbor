import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { buildReviewReceiptReviewerInvocationProvenance } from '../../../../src/gate-runtime/review-context';
import { buildEventIntegrityHash } from '../../../../src/gate-runtime/task-events';
import { collectRemediationLaneHistory, readRemediationLaneEventTiming } from '../../../../src/gates/review-remediation/review-remediation-scope-review-types';
import { createTempRepo } from '../../cli/commands/gate-test-repo-bootstrap';

function historyInvocation(taskId: string, reviewType: string) {
    return { task_id: taskId, review_type: reviewType, reviewer_execution_mode: 'delegated_subagent',
        reviewer_identity: 'agent:history', reviewer_session_id: 'agent:history',
        review_context_sha256: 'c'.repeat(64), review_tree_state_sha256: 'd'.repeat(64),
        routing_event_sha256: 'e'.repeat(64), reviewer_launch_artifact_path: 'runtime/history-launch.json',
        reviewer_launch_artifact_sha256: 'f'.repeat(64), provider_invocation_id: 'history-provider',
        reviewer_launch_tool: 'test-subagent-spawn', reviewer_launch_attestation_source: 'test-subagent-spawn',
        launch_prepared_at_utc: '2026-04-28T00:00:00.000Z', delegation_started_at_utc: '2026-04-28T00:00:01.000Z',
        launched_at_utc: '2026-04-28T00:00:01.000Z', launch_completed_at_utc: '2026-04-28T00:00:12.000Z',
        invocation_attested_at_utc: '2026-04-28T00:00:13.000Z' };
}

test('DELTA history requires the exact earlier invocation and cannot invent timing trust from missing provenance', () => {
    const integrity = { schema_version: 1, task_sequence: 4, prev_event_sha256: 'a'.repeat(64), event_sha256: 'b'.repeat(64) };
    const invocation = historyInvocation('T-HISTORY', 'test');
    const provenance = buildReviewReceiptReviewerInvocationProvenance('REVIEWER_INVOCATION_ATTESTED', integrity, invocation);
    const options = { repoRoot: '.', taskId: 'T-HISTORY', reviewType: 'test', trustedReceipts: new Set<string>(),
        timingEvents: [{ event_type: 'REVIEWER_INVOCATION_ATTESTED', integrity, details: invocation }],
        details: { ...invocation, receipt_sha256: '1'.repeat(64), review_execution_mode: 'FULL',
            reviewer_provenance: provenance, review_result_recorded_at_utc: '2026-04-28T00:00:14.000Z' } };
    assert.equal(readRemediationLaneEventTiming(options).authenticated, true);
    assert.equal(readRemediationLaneEventTiming({ ...options, timingEvents: [] }).authenticated, false,
        'an invocation beyond the decision prefix must not authorize an earlier DELTA');
    assert.equal(readRemediationLaneEventTiming({ ...options, timingEvents: [{ ...options.timingEvents[0],
        event_type: 'REVIEWER_DELEGATION_ROUTED' }] }).authenticated, false);
    assert.equal(readRemediationLaneEventTiming({ ...options, details: { ...options.details, reviewer_provenance: null } }).authenticated, false);
    assert.equal(readRemediationLaneEventTiming({ ...options, details: { ...options.details,
        reviewer_provenance: { ...provenance, task_sequence: 5 } } }).authenticated, false);
    assert.equal(readRemediationLaneEventTiming({ ...options, details: { ...options.details,
        review_tree_state_sha256: '2'.repeat(64) } }).authenticated, false);
    assert.equal(readRemediationLaneEventTiming({ ...options, timingEvents: [{ ...options.timingEvents[0],
        details: { ...invocation, reviewer_launch_artifact_sha256: '3'.repeat(64) } }] }).authenticated, false);
    const reused = { ...options, details: { ...options.details, reused_existing_review: true,
        reused_from_receipt_sha256: '1'.repeat(64), reused_from_review_tree_state_sha256: invocation.review_tree_state_sha256 } };
    assert.equal(readRemediationLaneEventTiming(reused).authenticated, false);
    assert.equal(readRemediationLaneEventTiming({ ...reused, trustedReceipts: new Set(['test:' + '1'.repeat(64)]) }).authenticated, true);
});

function signedTimeline(repoRoot: string, taskId: string) {
    const dir = path.join(repoRoot, 'garda-agent-orchestrator/runtime/task-events');
    fs.mkdirSync(dir, { recursive: true });
    let sequence = 0;
    let previous: string | null = null;
    const append = (type: string, details: Record<string, unknown>, actor = 'gate', outcome = 'PASS') => {
        const integrity = { schema_version: 1, task_sequence: ++sequence, prev_event_sha256: previous, event_sha256: '' };
        const event = { task_id: taskId, event_type: type, timestamp_utc: new Date().toISOString(),
            actor, outcome, details, message: type, integrity };
        previous = buildEventIntegrityHash(event);
        assert.ok(previous);
        integrity.event_sha256 = previous;
        fs.appendFileSync(path.join(dir, taskId + '.jsonl'), JSON.stringify(event) + '\n');
        return event;
    };
    let serial = 0;
    const nextHash = () => (++serial).toString(16).padStart(64, '0');
    const criteria = nextHash();
    const review = (mode: 'FULL' | 'DELTA', reviewType = 'test') => {
        const identity = 'agent:history-' + sequence;
        const invocation = { ...historyInvocation(taskId, reviewType), review_context_sha256: nextHash(),
            reviewer_identity: identity, reviewer_session_id: identity, provider_invocation_id: 'invoke-' + sequence,
            review_tree_state_sha256: nextHash(), reviewer_launch_artifact_sha256: nextHash(), routing_event_sha256: nextHash() };
        const { integrity } = append('REVIEWER_INVOCATION_ATTESTED', invocation);
        const details = { ...invocation, receipt_sha256: nextHash(), review_execution_mode: mode, task_criteria_binding_sha256: criteria,
            reviewer_provenance: buildReviewReceiptReviewerInvocationProvenance('REVIEWER_INVOCATION_ATTESTED', integrity, invocation),
            review_result_recorded_at_utc: '2026-04-28T00:00:14.000Z' };
        append('REVIEW_RECORDED', details);
        return details;
    };
    const reuse = (prior: ReturnType<typeof review>) => append('REVIEW_RECORDED', { ...prior, receipt_sha256: nextHash(),
        reused_existing_review: true, reused_from_receipt_sha256: prior.receipt_sha256,
        reused_from_review_tree_state_sha256: prior.review_tree_state_sha256 });
    const enter = () => append('TASK_MODE_ENTERED', { artifact_path: 'task-mode.json' });
    const compile = (taskCriteria = criteria, fail = false) => {
        const preflight = nextHash();
        append('PREFLIGHT_CLASSIFIED', { output_path: 'preflight.json', output_sha256: preflight,
            task_criteria_sha256: taskCriteria }, 'gate', 'INFO');
        append(fail ? 'COMPILE_GATE_FAILED' : 'COMPILE_GATE_PASSED',
            { task_id: taskId, preflight_path: 'preflight.json', preflight_hash_sha256: preflight }, 'gate', fail ? 'FAIL' : 'PASS');
        return preflight;
    };
    const complete = (preflight: string, overrides: Record<string, unknown> = {}, actor = 'orchestrator') =>
        append('COHERENT_CYCLE_RESTARTED', { task_id: taskId, event_type: 'COHERENT_CYCLE_RESTARTED', status: 'PASSED',
            task_mode_path: 'task-mode.json', preflight_sha256: preflight, ...overrides }, actor);
    const inherited = () => {
        const classification = nextHash();
        append('REVIEW_CYCLE_RESTARTED', { authoritative_review_decision: { classification_sha256: classification } }, 'orchestrator');
        const history = collectRemediationLaneHistory({ repoRoot, taskId, coverageReviewType: 'test',
            untilClassificationSha256: classification });
        assert.equal(history.integrity.status, 'PASS', history.integrity.violations.join(' '));
        return history.coverageChain.map(item => item.receipt_sha256);
    };
    return { append, review, reuse, enter, compile, complete, inherited };
}

test('DELTA keeps earlier FULL coverage across completed coherent re-entries', context => {
    const task = signedTimeline(createTempRepo(context), 'T-REENTRY');
    const full = task.review('FULL');
    task.enter();
    task.complete(task.compile());
    task.review('FULL', 'code');
    assert.deepEqual(task.inherited(), [full.receipt_sha256]);
    const delta = task.review('DELTA');
    task.enter();
    task.complete(task.compile());
    task.review('FULL', 'code');
    assert.deepEqual(task.inherited(), [full.receipt_sha256, delta.receipt_sha256]);
    task.reuse(full);
    assert.deepEqual(task.inherited(), [full.receipt_sha256], 'kept reviews still resolve their original coverage');
});

test('retrying a coherent restart after a failed compile retains FULL only once the retry completes', context => {
    const task = signedTimeline(createTempRepo(context), 'T-RETRY');
    const full = task.review('FULL');
    task.enter();
    task.compile(undefined, true);
    task.enter();
    task.complete(task.compile());
    assert.deepEqual(task.inherited(), [full.receipt_sha256]);
});

test('only a completed coherent re-entry for the same task and criteria restores coverage', context => {
    const repoRoot = createTempRepo(context);
    const cases: Record<string, (task: ReturnType<typeof signedTimeline>) => void> = {
        'plain entry': task => { task.enter(); task.compile(); },
        'entry without classification and compile': task => { task.enter(); task.complete('a'.repeat(64)); },
        'different preflight': task => { task.enter(); task.compile(); task.complete('a'.repeat(64)); },
        'changed criteria': task => { task.enter(); task.complete(task.compile('a'.repeat(64))); },
        'different task': task => { task.enter(); task.complete(task.compile(), { task_id: 'T-FOREIGN' }); },
        'different mode file': task => { task.enter(); task.complete(task.compile(), { task_mode_path: 'other.json' }); },
        'different actor': task => { task.enter(); task.complete(task.compile(), {}, 'gate'); },
        'earlier entry never completed': task => { task.enter(); task.compile(); task.enter(); task.complete(task.compile()); },
        'failed compile with different criteria': task => {
            task.enter(); task.compile('a'.repeat(64), true); task.enter(); task.complete(task.compile());
        },
        'failed compile without a successful retry': task => { task.enter(); task.complete(task.compile(undefined, true)); },
        'review before completion': task => {
            task.enter();
            const preflight = task.compile();
            task.review('FULL', 'code');
            task.complete(preflight);
        },
        'reset': task => { task.enter(); task.append('TASK_RESET', {}); task.complete(task.compile()); },
        'discard': task => { task.append('TASK_DISCARDED', {}); task.enter(); task.complete(task.compile()); }
    };
    Object.entries(cases).forEach(([name, reenter], index) => {
        const task = signedTimeline(repoRoot, 'T-REENTRY-' + index);
        const full = task.review('FULL');
        assert.deepEqual(task.inherited(), [full.receipt_sha256], name);
        reenter(task);
        task.review('DELTA');
        assert.deepEqual(task.inherited(), [], name);
    });
});
