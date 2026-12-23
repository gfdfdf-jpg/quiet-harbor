import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { formatNextStepCompactText, formatNextStepText } from '../../../../src/gates/next-step/next-step-command-formatters';
import { resolveDelegatedReviewReadinessRoute, type DelegatedReviewReadinessRouteOptions } from '../../../../src/gates/next-step/next-step-review-readiness-routing';
import { REVIEWER_CALLER_OUTPUT_CHECK_NOTE } from '../../../../src/gates/review/reviewer-execution-contract';
import { buildResult } from './next-step-presentation-fixture';

function reviewOptions(reviewType: string): DelegatedReviewReadinessRouteOptions {
    const command = (name: string) => ({ label: name, command: name });
    return {
        reviewType, currentReviewReuseRecorded: false, currentReviewEvidenceSatisfied: false,
        currentReviewContextInvocationAttested: true, routingCurrent: true,
        artifactExists: true, receiptExists: true, reviewFailed: false, stateReady: true, recordedAttemptIsCurrent: true,
        stateViolationsText: '', reviewerIdentity: 'agent:reviewer', contextReviewerIdentity: 'agent:reviewer',
        reviewerIdentityIsPlanned: false, launchArtifactState: 'launched', providerLaunchTargetSummary: '',
        reviewerReadinessChain: '', reviewRoutingChain: '', launchPreparationChain: '', launchCompletionChain: '',
        reviewInvocationChain: '', reviewResultChain: '', acceptedVerdictTokens: '',
        hiddenTimingTrustRemediation: 'Review evidence is not sufficiently trustworthy.', reusedExistingReview: false,
        oneShotLaunchHint: null,
        instructions: { opaqueHandoff: '', freshContextLaunch: '', sessionReuseBoundary: '', realSubagentOrStop: '', cleanupAfterReceipt: '' },
        commands: {
            recordRouting: command('record-review-routing'), prepareLaunch: command('prepare-reviewer-launch'),
            recordDelegationStartedChoices: [command('record-reviewer-delegation-started')],
            recordDelegationStarted: command('record-reviewer-delegation-started'),
            completeLaunch: command('complete-reviewer-launch'), recoverOrphanedLaunch: command('orphan-recovery'),
            recoverFailedLaunch: command(`restart-review-cycle --review-type ${reviewType} --review-evidence-only`),
            recordInvocation: command('record-review-invocation'), recordResult: command('record-review-result')
        }
    };
}

test('both navigator formats show reviewer access requirements before long launch details', () => {
    for (const reviewType of ['code', 'security', 'test']) {
        const options = reviewOptions(reviewType);
        const route = resolveDelegatedReviewReadinessRoute({
            ...options, launchArtifactState: 'prepared', currentReviewContextInvocationAttested: false,
            receiptExists: false, stateReady: false, hiddenTimingTrustRemediation: null
        });
        assert.ok(route);
        assert.equal(route.nextGate, 'record-reviewer-delegation-started');
        assert.deepEqual(route.commands, options.commands.recordDelegationStartedChoices);
        const result = buildResult({ ...route, next_gate: route.nextGate });
        for (const format of [formatNextStepCompactText, formatNextStepText]) {
            const text = format(result);
            assert.match(text, /Run --check-only before completion/u);
            assert.match(text, /shell for --check-only and write access to ReviewOutputPath only/u);
        }
        const compact = formatNextStepCompactText(result);
        assert.match(compact, /ask the same reviewer.*Only if the reviewer cannot write and policy permits.*exact final JSON reply/u);
        assert.match(compact, /CopyPasteReviewerLaunchPrompt.*ReviewerLaunchInputArtifactPath/u);
        assert.ok(route.reason.includes(REVIEWER_CALLER_OUTPUT_CHECK_NOTE));
        assert.match(route.reason, /send them verbatim to the same reviewer conversation/u);
    }
});

test('the launcher checks the existing file and asks the original reviewer before any fallback', () => {
    const route = resolveDelegatedReviewReadinessRoute({
        ...reviewOptions('security'), launchArtifactState: 'delegation_started',
        currentReviewContextInvocationAttested: false, receiptExists: false, stateReady: false,
        hiddenTimingTrustRemediation: null, providerLaunchTargetSummary: 'provider '.repeat(180)
    });
    assert.ok(route);
    assert.equal(route.nextGate, 'complete-reviewer-launch');
    const result = buildResult({ ...route, next_gate: route.nextGate });
    for (const format of [formatNextStepCompactText, formatNextStepText]) {
        assert.match(format(result), /ReviewOutputPath with --check-only\. Do not rewrite it.*ask the same reviewer/u);
    }
    assert.match(formatNextStepCompactText(result), /If denied, stop and report the write denial/u);
    assert.doesNotMatch(route.reason, /Save it unchanged to ReviewOutputPath/u);
    const rules = readFileSync('template/docs/agent-rules/80-task-workflow.md', 'utf8');
    assert.match(rules, /checks the existing file without rewriting it.*ask the same reviewer to save/u);
});

test('security review refusal notice survives compact output and must be relayed to the user', () => {
    const options = reviewOptions('security');
    const notice = 'If the reviewer declines or cannot start, another model can perform the required security review.';
    for (const launchArtifactState of ['prepared', 'provider_failed'] as const) {
        const route = resolveDelegatedReviewReadinessRoute({
            ...options, launchArtifactState, currentReviewContextInvocationAttested: false,
            receiptExists: false, stateReady: false, hiddenTimingTrustRemediation: null
        });
        assert.ok(route);
        assert.equal(route.status, 'BLOCKED');
        const prepared = launchArtifactState === 'prepared';
        assert.equal(route.nextGate, prepared ? 'record-reviewer-delegation-started' : 'restart-review-cycle');
        assert.deepEqual(route.commands, prepared ? options.commands.recordDelegationStartedChoices : [options.commands.recoverFailedLaunch]);
        const result = buildResult({ ...route, next_gate: route.nextGate });
        for (const format of [formatNextStepCompactText, formatNextStepText]) {
            assert.ok(format(result).includes(notice), launchArtifactState);
        }
    }
    const rules = readFileSync('template/docs/agent-rules/80-task-workflow.md', 'utf8');
    assert.ok(rules.includes('If the reviewer declines the security review or the review does not start, the executor must relay '
        + 'the `next-step` message to the user that another model can perform the required security review.'));
});

test('other reviews and a running security review omit the refusal notice', () => {
    for (const reviewType of ['code', 'test', 'security']) {
        for (const launchArtifactState of ['prepared', 'provider_failed', 'delegation_started'] as const) {
            if (reviewType === 'security' && launchArtifactState !== 'delegation_started') continue;
            const route = resolveDelegatedReviewReadinessRoute({
                ...reviewOptions(reviewType), launchArtifactState, currentReviewContextInvocationAttested: false,
                receiptExists: false, stateReady: false, hiddenTimingTrustRemediation: null
            });
            assert.ok(route);
            assert.doesNotMatch(route.reason, /another model/u);
        }
    }
});

test('timing-untrusted receipt starts fresh evidence recovery once and then permits a new launch', () => {
    const options = reviewOptions('test');
    const restart = resolveDelegatedReviewReadinessRoute(options);
    assert.equal(restart?.nextGate, 'restart-review-cycle');
    assert.match(restart?.commands[0]?.command || '', /--review-evidence-only/u);
    const afterRestart = { ...options, currentReviewContextInvocationAttested: false,
        routingCurrent: false, launchArtifactState: 'missing_or_invalid' as const };
    assert.equal(resolveDelegatedReviewReadinessRoute(afterRestart)?.nextGate, 'record-review-routing');
    assert.equal(resolveDelegatedReviewReadinessRoute({ ...afterRestart, routingCurrent: true })?.nextGate, 'prepare-reviewer-launch');
    assert.equal(resolveDelegatedReviewReadinessRoute({ ...options, recordedAttemptIsCurrent: false })?.nextGate, 'record-review-result',
        'a fresh invocation must record its result before the old receipt can cause another restart');
    const started = resolveDelegatedReviewReadinessRoute({ ...options, hiddenTimingTrustRemediation: null,
        currentReviewContextInvocationAttested: false, receiptExists: false, stateReady: false,
        launchArtifactState: 'delegation_started' });
    assert.equal(started?.nextGate, 'complete-reviewer-launch');
    assert.ok(started?.reason.includes(REVIEWER_CALLER_OUTPUT_CHECK_NOTE),
        'before completion the caller checks the returned draft and sends diagnostics back to the same reviewer');
});
