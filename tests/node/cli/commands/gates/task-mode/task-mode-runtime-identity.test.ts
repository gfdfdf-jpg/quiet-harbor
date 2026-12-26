import test from 'node:test';
import assert from 'node:assert/strict';

import {
    assertLaunchableReviewerSubagents,
    assertResolvedRuntimeIdentityForDependentPreflightGate,
    assertTaskModeRuntimeIdentity,
    buildTaskModeIdentitySuggestionCommand,
    resolveTaskModeReviewerRoutingFields
} from '../../../../../../src/cli/commands/gate-flows/task-mode/task-mode-runtime-identity';

const REPO_ROOT = process.cwd();
const TASK_ID = 'T-101';

function routingDecision(overrides: Record<string, unknown> = {}): never {
    return {
        provider: 'Codex',
        canonicalSourceOfTruth: 'Codex',
        identityStatus: 'resolved',
        violations: [],
        reviewerSubagentLaunchStatus: 'launchable',
        reviewerSubagentLaunchRoute: 'AGENTS.md',
        ...overrides
    } as never;
}

test('runtime identity exposes routing policy only for a resolved provider', () => {
    assert.deepEqual(resolveTaskModeReviewerRoutingFields(null), {
        reviewerCapabilityLevel: null,
        reviewerExpectedExecutionMode: null,
        reviewerFallbackAllowed: null,
        reviewerFallbackReasonRequired: null
    });
    assert.equal(resolveTaskModeReviewerRoutingFields('Codex').reviewerExpectedExecutionMode, 'delegated_subagent');
});

test('task-mode identity allows launchable routing and blocks missing or contradictory identity', () => {
    assert.doesNotThrow(() => assertTaskModeRuntimeIdentity(REPO_ROOT, TASK_ID, routingDecision()));
    assert.throws(() => assertTaskModeRuntimeIdentity(
        REPO_ROOT,
        TASK_ID,
        routingDecision({ canonicalSourceOfTruth: null })
    ), /Canonical SourceOfTruth is missing/u);
    assert.throws(() => assertTaskModeRuntimeIdentity(
        REPO_ROOT,
        TASK_ID,
        routingDecision({ identityStatus: 'contradictory', violations: ['Provider route mismatch.'] })
    ), /Provider route mismatch/u);
    assert.throws(() => assertTaskModeRuntimeIdentity(
        REPO_ROOT,
        TASK_ID,
        routingDecision({ reviewerSubagentLaunchStatus: 'unavailable' })
    ), /Reviewer subagent launchability is 'unavailable'/u);
});

test('dependent preflight gates reject unavailable reviewer launch and retain rerun guidance', () => {
    assert.doesNotThrow(() => assertResolvedRuntimeIdentityForDependentPreflightGate(
        REPO_ROOT,
        TASK_ID,
        'compile-gate',
        routingDecision()
    ));
    assert.throws(() => assertResolvedRuntimeIdentityForDependentPreflightGate(
        REPO_ROOT,
        TASK_ID,
        'compile-gate',
        routingDecision({ reviewerSubagentLaunchStatus: 'unavailable' })
    ), /Reviewer subagent launchability is 'unavailable'.*Suggested commands:/u);
    assert.throws(() => assertLaunchableReviewerSubagents(
        REPO_ROOT,
        TASK_ID,
        'during test',
        routingDecision({ reviewerSubagentLaunchStatus: 'unavailable' })
    ), /Suggested command:/u);
});

test('dependent preflight gates reject missing or contradictory identity with both recovery commands', () => {
    const taskModePath = 'runtime/task-mode.json';
    for (const [decision, diagnostic] of [
        [routingDecision({ canonicalSourceOfTruth: null }), /Canonical SourceOfTruth is missing/u],
        [routingDecision({ identityStatus: 'contradictory', violations: ['Provider route mismatch.'], routedTo: 'untrusted-route', reviewerSubagentLaunchRoute: 'untrusted-route' }), /Provider route mismatch/u]
    ] as const) {
        assert.throws(() => assertResolvedRuntimeIdentityForDependentPreflightGate(
            REPO_ROOT,
            TASK_ID,
            'compile-gate',
            decision,
            taskModePath
        ), (error: unknown) => {
            if (!(error instanceof Error)) return false;
            assert.match(error.message, diagnostic);
            assert.match(error.message, /Suggested commands: .*gate enter-task-mode.* ; .*gate compile-gate/u);
            assert.match(error.message, /--task-mode-path 'runtime\/task-mode\.json'/u);
            assert.doesNotMatch(error.message, /--routed-to ['"]?untrusted-route/u);
            return true;
        });
    }
});

test('contradictory identity does not copy an untrusted route into the suggested command', () => {
    const command = buildTaskModeIdentitySuggestionCommand(
        REPO_ROOT,
        TASK_ID,
        routingDecision({ identityStatus: 'contradictory', routedTo: 'untrusted-route', reviewerSubagentLaunchRoute: 'untrusted-route' })
    );
    assert.match(command, /--provider/u);
    assert.doesNotMatch(command, /--routed-to/u);
    assert.match(buildTaskModeIdentitySuggestionCommand(REPO_ROOT, TASK_ID, routingDecision({ routedTo: 'AGENTS.md' })), /--routed-to/u);
});

test('missing provider does not suggest a route only some providers accept', () => {
    const command = buildTaskModeIdentitySuggestionCommand(
        REPO_ROOT,
        TASK_ID,
        routingDecision({
            provider: null,
            routedTo: 'AGENTS.md',
            canonicalSourceOfTruth: 'Claude',
            canonicalEntrypoint: 'AGENTS.md',
            identityStatus: 'missing',
            reviewerSubagentLaunchRoute: null
        })
    );
    assert.match(command, /--provider "<provider>"/u);
    assert.doesNotMatch(command, /--routed-to/u);
});

test('identity suggestion repeats a requested route and never pins a derived one', () => {
    const blockedDot = routingDecision({
        provider: 'Dot',
        reviewerSubagentLaunchStatus: 'blocked',
        reviewerSubagentLaunchRoute: null,
        executionEntrypoint: null,
        canonicalEntrypoint: 'AGENTS.md'
    });
    const command = buildTaskModeIdentitySuggestionCommand(REPO_ROOT, TASK_ID, blockedDot);
    assert.match(command, /--provider ['"]?Dot['"]?/u);
    assert.doesNotMatch(command, /--routed-to/u);
    assert.throws(() => assertLaunchableReviewerSubagents(REPO_ROOT, TASK_ID, 'at task-mode entry', blockedDot),
        (error: Error) => !/--routed-to/u.test(error.message) && /--provider ['"]?Dot['"]?/u.test(error.message));
    // A registered provider follows the same rule: its launch route is derived, not requested.
    for (const provider of ['Codex', 'Dot']) {
        const blocked = { provider, reviewerSubagentLaunchStatus: 'blocked', executionEntrypoint: 'AGENTS.md' };
        assert.doesNotMatch(buildTaskModeIdentitySuggestionCommand(REPO_ROOT, TASK_ID, routingDecision(blocked)), /--routed-to/u);
        assert.match(
            buildTaskModeIdentitySuggestionCommand(REPO_ROOT, TASK_ID, routingDecision({ ...blocked, routedTo: 'AGENTS.md' })),
            /--routed-to ['"]?AGENTS\.md['"]?/u
        );
    }
});
