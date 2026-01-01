import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { formatNextStepCompactText, formatNextStepText } from '../../../../src/gates/next-step/next-step-command-formatters';
import { resolveDelegatedReviewReadinessRoute, type DelegatedReviewReadinessRouteOptions } from '../../../../src/gates/next-step/next-step-review-readiness-routing';
import { REVIEWER_CALLER_OUTPUT_CHECK_NOTE } from '../../../../src/gates/review/reviewer-execution-contract';
import {
    LOST_LAUNCH_CONTROL_ORPHANED_REASON, readLaunchFailuresWithoutResult, requireOperatorBeforeAnotherLaunch
} from '../../../../src/gates/next-step/next-step-reviewer-launch-failures';
import type { ReviewDependencyTimelineEvent } from '../../../../src/gates/review/review-dependencies';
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
            completeLaunch: command('complete-reviewer-launch'),
            recordLaunchFailed: command('record-reviewer-launch-failed'), recoverOrphanedLaunch: command('orphan-recovery'),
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
        const result = buildResult({ ...route, status: 'READY', next_gate: route.nextGate });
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
    const result = buildResult({ ...route, status: 'READY', next_gate: route.nextGate });
    for (const format of [formatNextStepCompactText, formatNextStepText]) {
        assert.match(format(result), /ReviewOutputPath with --check-only\. Do not rewrite it.*ask the same reviewer/u);
        assert.match(format(result), /coordinator launched.*records the review directly.*original launch IDs.*exact final JSON reply/u);
        assert.match(format(result), /EVIDENCE_REQUEST is not a report/u);
        assert.match(format(result), /Keep the printed path for completion.*record-review-result --check-only with --review-output-stdin instead of --review-output-path/u);
        assert.match(format(result), /refuses.*without a usable final report.*record-reviewer-launch-failed/u);
    }
    assert.match(formatNextStepCompactText(result), /If denied, stop and report the write denial/u);
    assert.match(formatNextStepCompactText(result), /completion command with --review-output-stdin/u);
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
        const result = buildResult({ ...route, status: 'READY', next_gate: route.nextGate });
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

test('a started launch offers completion for the final report and the failed-launch record for every other outcome', () => {
    const route = resolveDelegatedReviewReadinessRoute({
        ...reviewOptions('code'), launchArtifactState: 'delegation_started',
        currentReviewContextInvocationAttested: false, receiptExists: false, stateReady: false, hiddenTimingTrustRemediation: null
    });
    assert.ok(route);
    assert.deepEqual(route.commands.map(entry => entry.command), ['complete-reviewer-launch', 'record-reviewer-launch-failed']);
    const compact = formatNextStepCompactText(buildResult({ ...route, status: 'READY', next_gate: route.nextGate }));
    assert.match(compact, /never complete a retracted report/iu);
    assert.match(compact, /same reviewer.*cannot.*record-reviewer-launch-failed.*real reason/su);
});

test('a second failed launch without a result stops for the operator instead of launching again', () => {
    const options = { ...reviewOptions('code'), launchArtifactState: 'provider_failed' as const,
        currentReviewContextInvocationAttested: false, receiptExists: false, stateReady: false, hiddenTimingTrustRemediation: null };
    const first = resolveDelegatedReviewReadinessRoute({ ...options, launchFailuresWithoutResult: 1 });
    assert.equal(first?.decision, undefined);
    assert.doesNotMatch(first?.reason ?? '', /ask the operator/iu);
    for (const launchFailuresWithoutResult of [2, 3]) {
        const stopped = resolveDelegatedReviewReadinessRoute({ ...options, launchFailuresWithoutResult });
        assert.equal(stopped?.nextGate, 'restart-review-cycle');
        assert.equal(stopped?.decision, 'operator');
        assert.match(stopped?.reason ?? '', /Ask the operator/u);
        assert.deepEqual(stopped?.commands, [options.commands.recoverFailedLaunch]);
        // Losing the control files of the failed launch does not wash its failure away.
        const lost = resolveDelegatedReviewReadinessRoute({ ...options, launchFailuresWithoutResult,
            launchArtifactState: 'orphaned', launchArtifactOrphanedReason: LOST_LAUNCH_CONTROL_ORPHANED_REASON });
        assert.equal(lost?.decision, 'operator');
    }
});

test('lost launch control repeats only this review and never asks for a reset', () => {
    const options = reviewOptions('code');
    const route = resolveDelegatedReviewReadinessRoute({ ...options, launchArtifactState: 'orphaned',
        launchArtifactOrphanedReason: LOST_LAUNCH_CONTROL_ORPHANED_REASON, launchFailuresWithoutResult: 1,
        currentReviewContextInvocationAttested: false, receiptExists: false, stateReady: false, hiddenTimingTrustRemediation: null });
    assert.equal(route?.nextGate, 'restart-review-cycle');
    assert.equal(route?.decision, undefined);
    assert.deepEqual(route?.commands, [options.commands.recoverOrphanedLaunch]);
    assert.match(route?.reason ?? '', /launch control files .* Only this review is repeated, in FULL with a fresh reviewer/u);
    assert.doesNotMatch(route?.reason ?? '', /task-reset|ask the operator/iu);
});

test('launch failures are counted per review and only since its last recorded result', () => {
    const event = (event_type: string, review_type: string, details: Record<string, unknown> = {}) => ({
        event_type, task_id: 'T-1', sequence: 0, details: { review_type, ...details } }) as unknown as ReviewDependencyTimelineEvent;
    const failed = event('REVIEWER_LAUNCH_FAILED', 'code');
    const countLaunchFailuresWithoutResult = (events: ReviewDependencyTimelineEvent[], lane: string) =>
        readLaunchFailuresWithoutResult(events, lane).failures;
    assert.equal(countLaunchFailuresWithoutResult([], 'code'), 0);
    assert.equal(countLaunchFailuresWithoutResult([failed, event('REVIEWER_LAUNCH_FAILED', 'test'), failed], 'code'), 2);
    assert.equal(countLaunchFailuresWithoutResult([failed, event('REVIEW_CYCLE_RESTARTED', 'code'), failed], 'code'), 2);
    assert.equal(countLaunchFailuresWithoutResult([failed, failed, event('REVIEW_RECORDED', 'code'), failed], 'code'), 1);
    assert.equal(countLaunchFailuresWithoutResult([failed, failed, event('TASK_RESET', '')], 'code'), 0);
    // Reclassifying the same code keeps the count; another version of the code starts a new one.
    const classified = (scope_content_sha256?: string) => event('PREFLIGHT_CLASSIFIED', '', { scope_content_sha256 });
    assert.equal(countLaunchFailuresWithoutResult([classified('a'), failed, classified('a'), classified(), failed], 'code'), 2);
    assert.equal(countLaunchFailuresWithoutResult([classified('a'), failed, classified('b'), failed], 'code'), 1);
    // A launch prepared for the earlier version does not count when it fails later; one of the new version does.
    const attempt = (type: string, reviewer_launch_attempt_id: string) => event(type, 'code', { reviewer_launch_attempt_id });
    const failedLate = [classified('a'), attempt('REVIEWER_LAUNCH_PREPARED', 'old'), attempt('REVIEWER_DELEGATION_STARTED', 'old'),
        classified('b'), attempt('REVIEWER_LAUNCH_FAILED', 'old')];
    assert.equal(countLaunchFailuresWithoutResult(failedLate, 'code'), 0);
    assert.equal(countLaunchFailuresWithoutResult([...failedLate, attempt('REVIEWER_LAUNCH_PREPARED', 'new'),
        attempt('REVIEWER_DELEGATION_STARTED', 'new'), attempt('REVIEWER_LAUNCH_FAILED', 'new')], 'code'), 1);
    // A delivered report that failed validation has its own correction route and is no launch failure.
    assert.equal(countLaunchFailuresWithoutResult([failed,
        event('REVIEWER_LAUNCH_FAILED', 'code', { launch_failure_stage: 'review_findings_validation' })], 'code'), 1);
    // A started launch a restart left behind counts; a completed one brought a report.
    const started = (reviewer_launch_attempt_id: string) => event('REVIEWER_DELEGATION_STARTED', 'code', { reviewer_launch_attempt_id });
    assert.deepEqual(readLaunchFailuresWithoutResult([started('a'), started('a'), started('b')], 'code'), { failures: 1, open: true });
    assert.deepEqual(readLaunchFailuresWithoutResult([started('a'), failed, started('b')], 'code'), { failures: 1, open: true });
    assert.deepEqual(readLaunchFailuresWithoutResult([started('a'), event('REVIEWER_LAUNCH_COMPLETED', 'code'), started('b')], 'code'),
        { failures: 0, open: true });

    const prepare = { status: 'BLOCKED' as const, nextGate: 'prepare-reviewer-launch', title: 'Prepare', reason: 'Prepare the launch.',
        commands: [{ label: 'Prepare', command: 'prepare-reviewer-launch' }] };
    const route = (...events: ReviewDependencyTimelineEvent[]) => requireOperatorBeforeAnotherLaunch(prepare, 'code', () => events);
    assert.equal(route(started('a')), prepare, 'the first silent reviewer is repeated');
    assert.equal(route(failed, failed), prepare, 'a recorded failure already asked before the restart');
    for (const stopped of [route(started('a'), started('b')), route(failed, started('b'))]) {
        assert.equal(stopped?.decision, 'operator');
        assert.match(stopped?.reason ?? '', /Ask the operator/u);
        assert.deepEqual(stopped?.commands, prepare.commands);
    }
});

test('a silent reviewer found by a resumed session is recorded as a failed launch before the review repeats', () => {
    const options = { ...reviewOptions('code'), launchArtifactState: 'orphaned' as const,
        currentReviewContextInvocationAttested: false, receiptExists: false, stateReady: false, hiddenTimingTrustRemediation: null };
    const silent = resolveDelegatedReviewReadinessRoute({ ...options,
        launchArtifactOrphanedReason: 'controller_resume_after_delegation_start_with_missing_review_output' });
    assert.equal(silent?.nextGate, 'record-reviewer-launch-failed');
    assert.deepEqual(silent?.commands, [options.commands.recordLaunchFailed]);
    const lostInput = resolveDelegatedReviewReadinessRoute({ ...options,
        launchArtifactOrphanedReason: 'launch_input_changed_before_launch_completed' });
    assert.deepEqual(lostInput?.commands, [options.commands.recoverOrphanedLaunch]);
});
