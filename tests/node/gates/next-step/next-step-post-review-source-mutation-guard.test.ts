import { isValidationEnvironmentFailure } from '../../../../src/core/validation-environment-failure';
import { failedCheckAllowsRepair } from '../../../../src/gates/next-step/next-step-validation-repair';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildDomainScopeFingerprints } from '../../../../src/gates/scope/domain-scope-fingerprints';
import { buildDefaultReviewRemediationModePolicy } from '../../../../src/policy/review-remediation-mode-policy';
import { followUpDeltaAdvice } from '../../../../src/gates/next-step/next-step-scope-change-after-review';
import {
    canTryFollowUpDelta,
    evaluatePostReviewSourceMutationGuard,
    hasAuthenticatedFixNowDisposition,
    resolveAuthenticatedFixNowRemediationState
} from '../../../../src/gates/next-step/next-step-post-review-source-mutation-guard';
import type { ReviewArtifactState } from '../../../../src/gates/next-step/next-step-review-artifact-readers';

test('a test name is not an environment failure in mandatory command output', () => {
    const output = ['✓ retries after ECONNREFUSED', 'expect(received).toBe(expected)'];
    for (const prefix of ['✓', '✕', '✖', '✗', '✘', '×', '1)', 'FAIL', '●', 'not ok 2 -', '# Subtest:']) {
        assert.equal(isValidationEnvironmentFailure(false, [prefix + ' retries after ECONNREFUSED', output[1]]), false, prefix);
    }
    assert.equal(isValidationEnvironmentFailure(false, ['1) Network', '   retries after ECONNREFUSED:', 'TypeError: bad input']), false);
    assert.equal(isValidationEnvironmentFailure(false, ["  2| test('retries after ECONNREFUSED', () => {", 'TypeError: bad input']), false);
    assert.equal(isValidationEnvironmentFailure(false, ['1) Network', '   retries after ECONNREFUSED', '     client: succeeds:', 'TypeError: bad input']), false);
    assert.equal(isValidationEnvironmentFailure(false, ['1) Network', '   Error: connect ECONNREFUSED']), true);
    assert.equal(isValidationEnvironmentFailure(false, ['1) Network', '   retries:', 'Error: connect ECONNREFUSED']), true);
    assert.equal(isValidationEnvironmentFailure(false, [...output, 'Error: connect ECONNREFUSED 127.0.0.1']), true);
    assert.equal(isValidationEnvironmentFailure(false, ['ENOSPC: no space left on device']), true);
    assert.equal(isValidationEnvironmentFailure(true, output), true);
});

test('only an executed failed check of the current classification opens repair after review', () => {
    const gate = { actor: 'gate', outcome: 'FAIL' };
    const preflight = 'a'.repeat(64);
    const details = { exit_code: 1, status: 'FAILED', cycle_binding: { preflight_sha256: preflight } };
    const failure = { ...gate, event_type: 'FULL_SUITE_VALIDATION_FAILED', details };
    assert.ok(failedCheckAllowsRepair(failure, preflight));
    const network = { ...details, violations: ['connect ECONNREFUSED'] };
    assert.equal(failedCheckAllowsRepair({ ...failure, details: network }, preflight), false);
    assert.ok(failedCheckAllowsRepair({ ...failure, details: { ...network, failure_chunks: [['AssertionError']] } }, preflight));
    assert.ok(failedCheckAllowsRepair({ ...failure, details: { ...network, in_scope_failure_detected: true } }, preflight));
    assert.ok(failedCheckAllowsRepair({ ...gate, event_type: 'COMPILE_GATE_FAILED',
        details: { exit_code: 1, preflight_hash_sha256: preflight, invocation_executions: [{ exit_code: 2 }] } }, preflight));
    assert.equal(failedCheckAllowsRepair({ ...gate, event_type: 'COMPILE_GATE_FAILED',
        details: { exit_code: 1, preflight_hash_sha256: preflight, invocation_executions: [] } }, preflight), false);
    assert.ok(failedCheckAllowsRepair({ ...gate, event_type: 'INTERMEDIATE_COMMAND_RUN', outcome: 'FAILED',
        details: { exit_code: 1, command_source: 'validation', command: 'npm test', command_executed: true,
            preflight_sha256: preflight } }, preflight, new Set(['npm test'])));
    assert.equal(failedCheckAllowsRepair({ ...gate, event_type: 'INTERMEDIATE_COMMAND_RUN', outcome: 'FAILED',
        details: { exit_code: 1, command_source: 'validation', command: 'npm test', command_executed: true,
            preflight_sha256: preflight } }, preflight), false);
    assert.ok(failedCheckAllowsRepair({ ...failure, details: { ...details, in_scope_failure_detected: true,
        out_of_scope_failure_detected: true } }, preflight));
    assert.equal(failedCheckAllowsRepair(failure, 'b'.repeat(64)), false);
    assert.equal(failedCheckAllowsRepair({ ...failure, actor: 'reviewer' }, preflight), false);
    for (const condition of [{ exit_code: 0 }, { expected_failure: true }, { timed_out: true }, { cancelled: true },
        { environment_failure: true }, { authority_refused: true },
        { command_executed: false }, { out_of_scope_failure_detected: true }]) {
        assert.equal(failedCheckAllowsRepair({ ...failure, details: { ...details, ...condition } }, preflight), false);
    }
});

const tempRoots: string[] = [];

afterEach(() => {
    for (const tempRoot of tempRoots.splice(0)) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

function makeRepo(): string {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-post-review-source-guard-'));
    tempRoots.push(repoRoot);
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'export const expected = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'config', 'settings.json'), '{"enabled":true}\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'docs', 'notes.md'), '# Notes\n', 'utf8');
    return repoRoot;
}

function acceptedDeferredState(action: 'create_follow_up' | 'ignore' = 'create_follow_up'): ReviewArtifactState {
    return {
        reviewType: 'performance',
        reviewFindingsValidationAccepted: true,
        failed: false,
        reviewFindingsDisposition: {
            blocking_count: 0,
            counts_by_action: {
                fix_now: 0,
                create_follow_up: action === 'create_follow_up' ? 1 : 0,
                ignore: action === 'ignore' ? 1 : 0
            }
        }
    } as ReviewArtifactState;
}

test('trial advice uses the full task snapshot and only suggests an open, measurable finding within the lane limit', context => {
    const state = acceptedDeferredState();
    state.receiptExists = true;
    state.reviewType = 'code';
    const disposition = state.reviewFindingsDisposition!;
    disposition.base_review_finding_policy = { try_follow_up_delta: true } as NonNullable<typeof disposition.base_review_finding_policy>;
    disposition.findings = { low: { action: 'create_follow_up', count: 2, ids: ['F-001', 'F-002'] } } as typeof disposition.findings;
    const policy = buildDefaultReviewRemediationModePolicy();
    const snapshot = { review_remediation_mode_policy: policy };
    const file = 'src/app.ts';
    const preflight = { profile_policy_snapshot: snapshot, changed_files: [file] };
    const input = { repoRoot: '.', taskId: 'T-example', taskMode: { profile_policy_snapshot: snapshot }, preflight, reviewStates: [state] };
    const origin = require('../../../../src/gates/review-remediation/review-remediation-origin');
    const lanes = new Map([['code', { depth: 0 }]]);
    const entry = { path: file, status: 'text', line_analysis: 'available' };
    context.mock.method(origin, 'iterateRemediationOriginEvidence', function* () {
        yield { reviewType: 'code', failed: false, lanes, baseline: {
            delta_base: { line_evidence_version: 2, entries: [entry] },
            accepted_findings: ['other.ts', entry.path].map((path, index) => ({
                id: 'F-00' + (index + 1), severity: 'low', evidence_locations: [path + ':1'], coverage_obligation_ids: []
            }))
        } };
    });
    assert.match(followUpDeltaAdvice(input), /code F-002.*src\/app\.ts.*try a small fix/u);
    assert.match(followUpDeltaAdvice({ ...input, taskMode: {} }), /Leave deferred findings/u);
    assert.match(followUpDeltaAdvice({ ...input, preflight: { ...preflight, changed_files: [] } }), /Leave deferred findings/u);
    lanes.set('code', { depth: policy.max_consecutive_delta_reviews });
    assert.match(followUpDeltaAdvice(input), /Leave deferred findings/u);
    lanes.set('code', { depth: 0 });
    entry.status = 'unreviewable';
    assert.match(followUpDeltaAdvice(input), /Leave deferred findings/u);
    entry.status = 'text';
    const sibling = { ...state, reviewType: 'test', reviewFindingsFollowUpSatisfied: true };
    input.reviewStates.push(sibling);
    lanes.set('test', { depth: policy.max_consecutive_delta_reviews });
    assert.match(followUpDeltaAdvice(input), /Leave deferred findings/u);
    lanes.set('test', { depth: 0 });
    assert.match(followUpDeltaAdvice(input), /try a small fix/u);
    preflight.changed_files = [entry.path = 'config/settings.json'];
    assert.match(followUpDeltaAdvice(input), /Leave deferred findings/u);
    preflight.changed_files = [entry.path = 'src/auth/login.ts'];
    sibling.reviewType = 'security';
    lanes.set('security', { depth: 0 });
    assert.match(followUpDeltaAdvice(input), /Leave deferred findings/u);
});

function acceptedFixNowState(reviewType = 'test'): ReviewArtifactState {
    return {
        reviewType,
        reviewFindingsValidationAccepted: true,
        failed: true,
        reviewFindingsDisposition: {
            blocking_count: 1,
            counts_by_action: {
                fix_now: 1,
                create_follow_up: 0,
                ignore: 0
            }
        }
    } as ReviewArtifactState;
}

function rejectedFailedState(reviewType = 'test'): ReviewArtifactState {
    return {
        reviewType,
        reviewFindingsValidationAccepted: false,
        failed: true,
        reviewFindingsDisposition: null
    } as ReviewArtifactState;
}

function frozenFixNowState(reviewType = 'refactor'): ReviewArtifactState {
    const disposition = acceptedFixNowState(reviewType).reviewFindingsDisposition;
    return {
        reviewType,
        reviewFindingsValidationAccepted: false,
        frozenReviewFindingsValidationAccepted: true,
        failed: false,
        reviewFindingsDisposition: null,
        frozenReviewFindingsDisposition: disposition
    } as ReviewArtifactState;
}

function preflightFor(repoRoot: string, changedFiles = ['src/app.ts']): Record<string, unknown> {
    return {
        detection_source: 'explicit_changed_files',
        include_untracked: true,
        metrics: {
            domain_scope_fingerprints: buildDomainScopeFingerprints({
                repoRoot,
                detectionSource: 'explicit_changed_files',
                includeUntracked: true,
                changedFiles
            })
        }
    };
}

test('only current follow-up findings qualify, regardless of severity, and older obligations stay protected', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), '// additional edit\n');
    const state = acceptedDeferredState();
    state.receiptExists = true;
    const disposition = state.reviewFindingsDisposition!;
    disposition.base_review_finding_policy = { try_follow_up_delta: true } as NonNullable<typeof disposition.base_review_finding_policy>;
    disposition.findings = { high: { action: 'create_follow_up', count: 1, ids: ['F-001'] } } as typeof disposition.findings;
    assert.equal(canTryFollowUpDelta(state), true);
    assert.equal(canTryFollowUpDelta({ ...state, previouslyBoundGroupedLane: true }), false);
    assert.equal(canTryFollowUpDelta({ ...state, reviewFindingsFollowUpSatisfied: true }), false);
    disposition.findings.high.action = 'ignore';
    assert.equal(canTryFollowUpDelta(state), false);
    disposition.findings.high.count = 0;
    disposition.counts_by_action.create_follow_up = 0;
    state.retainedPendingFollowUpCount = 1;
    assert.equal(canTryFollowUpDelta(state), false);
    assert.equal(evaluatePostReviewSourceMutationGuard({
        repoRoot, preflight, reviewStates: [state], authorizedImplementationTransition: false,
        workspaceReadiness: { ready: false, reason: 'older item', currentChangedFiles: ['src/app.ts'] }
    }).blocked, true);
});

test('allows docs-only post-review delta while source/test/config remain frozen', () => {
    const repoRoot = makeRepo();
    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight: preflightFor(repoRoot),
        workspaceReadiness: {
            ready: false,
            reason: 'docs changed after review',
            currentChangedFiles: ['src/app.ts', 'docs/notes.md']
        },
        reviewStates: [acceptedDeferredState()],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, false, result.reason);
    assert.match(result.reason, /documentation or closeout domains/);
});

test('blocks Low performance follow-up remediation in the parent while test review is pending', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source changed while test review remains pending',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState()],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, true, result.reason);
    assert.deepEqual(result.accepted_review_types, ['performance']);
    assert.deepEqual(result.mutated_domains, ['implementation']);
    assert.match(result.reason, /performance\(create_follow_up=1, ignore=0\)/);
    assert.match(result.reason, /Do not normalize these changes through classify-change/);
});

test('blocks parent source remediation for an accepted ignored finding', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 3;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source changed after ignored finding',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState('ignore')],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, true, result.reason);
    assert.match(result.reason, /performance\(create_follow_up=0, ignore=1\)/);
});

test('blocks a direct test-domain mutation after an accepted deferred finding', () => {
    const repoRoot = makeRepo();
    const testPath = path.join(repoRoot, 'tests', 'app.test.ts');
    const preflight = preflightFor(repoRoot, ['tests/app.test.ts']);
    fs.writeFileSync(testPath, 'export const expected = 2;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'test changed after deferred finding',
            currentChangedFiles: ['tests/app.test.ts']
        },
        reviewStates: [acceptedDeferredState()],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, true, result.reason);
    assert.deepEqual(result.mutated_domains, ['test']);
    assert.deepEqual(result.mutated_files, ['tests/app.test.ts']);
    const planned = {
        repoRoot, preflight, pendingTestPlan: ['tests/app.test.ts'], authorizedImplementationTransition: false,
        workspaceReadiness: { ready: false, reason: 'added coverage', currentChangedFiles: ['tests/app.test.ts'] },
        reviewStates: [acceptedDeferredState()]
    };
    assert.equal(evaluatePostReviewSourceMutationGuard(planned).blocked, false);
    const blocked = (files: string[]) => evaluatePostReviewSourceMutationGuard({
        ...planned, pendingTestPlan: files, workspaceReadiness: { ...planned.workspaceReadiness, currentChangedFiles: files }
    }).blocked;
    assert.equal(evaluatePostReviewSourceMutationGuard({ ...planned, pendingTestPlan: ['tests/other.ts'] }).blocked, true);
    assert.equal(evaluatePostReviewSourceMutationGuard({ ...planned, reviewStates: [
        ...planned.reviewStates, rejectedFailedState('test')
    ] }).blocked, true);
    fs.writeFileSync(path.join(repoRoot, 'tests/new.test.ts'), 'export const extra = 1;\n');
    assert.equal(blocked(['tests/app.test.ts', 'tests/new.test.ts']), true);
    assert.equal(blocked(['tests/app.test.ts', 'src/app.ts']), true);
    const recorded = { ...acceptedDeferredState(), reviewType: 'test', receiptExists: true };
    assert.equal(evaluatePostReviewSourceMutationGuard({ ...planned, reviewStates: [recorded] }).blocked, true);
});

test('blocks a direct config-domain mutation after an accepted deferred finding', () => {
    const repoRoot = makeRepo();
    const configPath = path.join(repoRoot, 'config', 'settings.json');
    const preflight = preflightFor(repoRoot, ['config/settings.json']);
    fs.writeFileSync(configPath, '{"enabled":false}\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'config changed after deferred finding',
            currentChangedFiles: ['config/settings.json']
        },
        reviewStates: [acceptedDeferredState()],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, true, result.reason);
    assert.deepEqual(result.mutated_domains, ['config']);
    assert.deepEqual(result.mutated_files, ['config/settings.json']);
});

test('allows legitimate authenticated fix_now source remediation', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    const fixNowState = acceptedFixNowState();
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 4;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source changed for fix_now',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [fixNowState],
        authorizedImplementationTransition: hasAuthenticatedFixNowDisposition(fixNowState)
    });

    assert.equal(result.blocked, false, result.reason);
    assert.match(result.reason, /authenticated remediation transition/);
});

test('allows mixed multi-lane dispositions when one current lane requires fix_now', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    const currentFixNowState = acceptedFixNowState('test');
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 5;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source changed for test fix_now after performance follow-up',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState(), currentFixNowState],
        authorizedImplementationTransition: hasAuthenticatedFixNowDisposition(currentFixNowState)
    });

    assert.equal(result.blocked, false, result.reason);
});

test('preserves frozen fix_now authorization after source drift invalidates the current lane view', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    const fixNowState = frozenFixNowState();
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 8;\n', 'utf8');

    const resolvedState = resolveAuthenticatedFixNowRemediationState(
        [acceptedDeferredState(), fixNowState],
        'code'
    );
    assert.equal(resolvedState?.reviewType, 'refactor');
    assert.equal(hasAuthenticatedFixNowDisposition(fixNowState), true);

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source drift invalidated the ordinary current review view',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState(), fixNowState],
        authorizedImplementationTransition: Boolean(resolvedState)
    });

    assert.equal(result.blocked, false, result.reason);
    assert.match(result.reason, /authenticated remediation transition/);
});

test('does not authorize mutation from a stale fix_now receipt outside the current remediation route', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 7;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source changed while only the deferred lane is current',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState(), acceptedFixNowState('code')],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, true, result.reason);
    assert.deepEqual(result.accepted_review_types, ['performance']);
    assert.match(result.reason, /Post-review source mutation is not authorized/);
});

test('does not authorize remediation from a failed review without accepted fix_now evidence', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    const rejectedState = rejectedFailedState();
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 6;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source changed after an unauthenticated failed review',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState(), rejectedState],
        authorizedImplementationTransition: hasAuthenticatedFixNowDisposition(rejectedState)
    });

    assert.equal(result.blocked, true, result.reason);
    assert.deepEqual(result.accepted_review_types, ['performance']);
    assert.match(result.reason, /Post-review source mutation is not authorized/);
});

test('continues unchanged-source review navigation without activating the guard', () => {
    const repoRoot = makeRepo();
    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight: preflightFor(repoRoot),
        workspaceReadiness: {
            ready: true,
            reason: 'workspace still matches preflight',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState()],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, false, result.reason);
    assert.match(result.reason, /still matches the frozen preflight/);
});

test('authenticates unchanged frozen scope when failed-review readiness reports an empty remediation delta', () => {
    const repoRoot = makeRepo();
    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight: preflightFor(repoRoot),
        workspaceReadiness: {
            ready: false,
            reason: 'rejected reviewer output produced no source remediation delta',
            currentChangedFiles: []
        },
        reviewStates: [acceptedDeferredState(), rejectedFailedState('code')],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, false, result.reason);
    assert.match(result.reason, /documentation or closeout domains/);
});

test('preserves normal stale-preflight recovery before any accepted review evidence', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'source changed before review',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [],
        authorizedImplementationTransition: false
    });

    assert.equal(result.blocked, false, result.reason);
    assert.match(result.reason, /No current accepted deferred or ignored/);
});

test('allows an explicitly authorized implementation transition outside deferred-finding recovery', () => {
    const repoRoot = makeRepo();
    const preflight = preflightFor(repoRoot);
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 3;\n', 'utf8');

    const result = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: {
            ready: false,
            reason: 'operator-authorized source change',
            currentChangedFiles: ['src/app.ts']
        },
        reviewStates: [acceptedDeferredState()],
        authorizedImplementationTransition: true
    });

    assert.equal(result.blocked, false, result.reason);
    assert.match(result.reason, /authenticated remediation transition/);
});
