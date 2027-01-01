import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { readStartupEvidenceRecovery, startupEvidenceFileMayBeLost } from '../diagnostics/startup-evidence-recovery';
import { collectLostRecordedReviewEvidenceTypes } from '../review-remediation/review-evidence-only-restart-scope';
import { hasAuthenticatedPassedReceiptForLostContext } from '../review-remediation/reviewed-tree-upstream-reviews';
import { getReviewLifecycleGuard } from '../review/review-lifecycle-guard';
import { attachNextStepCommandExecution, attachReturnedReviewOperation } from './next-step-command-execution';
import { buildCommand, quoteCommandValue } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { findFinishedReviewToRecord } from './next-step-finished-review';
import { readIntermediateAttempt, resolveTimedOutIntermediateRoute } from './next-step-intermediate-timeout';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewContextRecovery } from './next-step-review-context-recovery';
import type { ReviewCycleState } from './next-step-review-cycle-state';
import { buildTaskCoherentRestartCommand } from './next-step-scope-restart-commands';
import type { StartupDiagnosticCommands } from './next-step-startup-diagnostics';
import { readUnsignedPreparedLaunchRoute } from './next-step-unsigned-launch-route';

/** Review-phase gates the review lifecycle guard refuses once the current cycle passed its review gate. */
const CLOSED_CYCLE_REVIEW_PHASE_GATES: ReadonlySet<string> = new Set([
    'build-review-context', 'record-review-routing', 'prepare-reviewer-launch', 'record-reviewer-delegation-started',
    'complete-reviewer-launch', 'record-reviewer-launch-failed', 'record-review-result', 'restart-review-cycle'
]);
/** Gates that verify the startup evidence files (handshake and shell smoke) before they act. */
const STARTUP_EVIDENCE_VERIFYING_GATES: ReadonlySet<string> = new Set(['classify-change', 'compile-gate', 'completion-gate']);

interface ClosedReviewCycleInputs {
    reviews: ReviewCycleState;
    recordedContextSha256: ReviewContextRecovery['recordedSha256'];
    /** The coherent restart that replaces a review-phase route the named event closed. */
    buildClosedReviewCycleRoute: (route: NextStepDecisionRoutePayload, closingEvent: string) => NextStepDecisionRoutePayload;
}

interface OfferedRouteInputs extends ClosedReviewCycleInputs {
    taskIntent: string;
    diagnostics: StartupDiagnosticCommands;
}

/** The step the selected route can really offer: a gate that would refuse gives way to the step that recovers it. */
export function resolveOfferedRoute(
    context: NextStepResolutionContext,
    candidate: NextStepDecisionRoutePayload,
    inputs: OfferedRouteInputs
): NextStepDecisionRoutePayload {
    const { repoRoot, taskId, cliPrefix, taskEventsPath, preflightCommandPath } = context;
    // Never offer prepare-reviewer-launch over an unsigned prepared attempt the handler keeps immutable.
    const signed = readUnsignedPreparedLaunchRoute({
        repoRoot, taskId, timelinePath: taskEventsPath, cliPrefix, route: candidate,
        eventsRoot: context.eventsRoot, reviewsRoot: context.reviewsRoot
    }) ?? candidate;
    const selected = resolveLostStartupEvidenceRoute(
        context, resolveClosedReviewCycleRoute(context, signed, inputs), inputs.diagnostics, inputs.taskIntent, inputs.reviews);
    return resolveTimedOutIntermediateRoute({
        route: selected, readAttempt: () => readIntermediateAttempt(repoRoot, taskId, selected), cliPrefix, taskId, preflightCommandPath
    });
}

/**
 * After REVIEW_GATE_PASSED the review lifecycle guard refuses every review-phase write until a fresh cycle
 * starts. Recovering lost review evidence there must not suggest a command that refuses: the existing way
 * out is restart-coherent-cycle, which rebuilds ordered evidence and fresh reviews. Only evaluated when a
 * review-phase route is about to be returned after the gate passed, so ordinary routing does no extra work.
 */
function resolveClosedReviewCycleRoute(
    context: NextStepResolutionContext,
    route: NextStepDecisionRoutePayload,
    { reviews, recordedContextSha256, buildClosedReviewCycleRoute }: ClosedReviewCycleInputs
): NextStepDecisionRoutePayload {
    const { repoRoot, taskId, preflight } = context;
    const boundary = reviews.closedBoundary;
    if (!route.nextGate || !CLOSED_CYCLE_REVIEW_PHASE_GATES.has(route.nextGate) || !preflight) return route;
    const closedRestart = route.nextGate === 'restart-review-cycle' && boundary;
    if (!reviews.gatePassed && !closedRestart) return route;
    const guard = getReviewLifecycleGuard(repoRoot, taskId, route.nextGate, 'review_phase');
    if (guard.status !== 'BLOCK' && !closedRestart) return route;
    if (guard.status === 'BLOCK' && route.nextGate === 'restart-review-cycle'
        && isRestartAcceptedAfterReviewGate(context, route, reviews, recordedContextSha256)) return route;
    return buildClosedReviewCycleRoute(route, guard.blocking_event || boundary?.event_type || 'REVIEW_GATE_PASSED');
}

function isRestartAcceptedAfterReviewGate(
    { repoRoot, reviewsRoot, taskId }: NextStepResolutionContext,
    { commands }: NextStepDecisionRoutePayload,
    { lanes: { reviewStates } }: ReviewCycleState,
    recordedContextSha256: ReviewContextRecovery['recordedSha256']
): boolean {
    // For a proven lost context or recorded result, the narrow restart reruns compile before opening any review-phase
    // gate. The restart itself rechecks this evidence and the unchanged workspace; the lifecycle guard is unchanged.
    if (commands.some(entry => entry.command.includes('--review-evidence-only'))
        && reviewStates.some(candidate => {
            if (!commands.some(entry => entry.command.includes(`--review-type "${candidate.reviewType}"`))) return false;
            const recorded = recordedContextSha256.get(candidate.reviewType);
            return Boolean(candidate.receiptExists && recorded && readReviewArtifactFileSha256(candidate.contextPath) !== recorded
                && hasAuthenticatedPassedReceiptForLostContext({ repoRoot, reviewsRoot, taskId,
                    reviewType: candidate.reviewType, contextSha256: recorded }))
                || collectLostRecordedReviewEvidenceTypes({ repoRoot, reviewsRoot, taskId }).includes(candidate.reviewType);
        })) return true;
    // The user-approved restart-review-cycle reopens the closed gate itself: it reruns
    // preflight and compile before any review-phase write, so the guard no longer refuses its reviews.
    return commands.some((entry) => /\s--review-restart-approved\s/u.test(entry.command));
}

/**
 * classify-change, compile-gate and completion-gate verify the startup evidence files. Lost or corrupt startup
 * evidence is rebuilt by Garda instead of letting that gate refuse. Evaluated only when one of these gates is about
 * to be named, so other routes do no extra work.
 */
export function resolveLostStartupEvidenceRoute(
    context: NextStepResolutionContext,
    route: NextStepDecisionRoutePayload,
    diagnostics: StartupDiagnosticCommands,
    taskIntent: string,
    reviews?: ReviewCycleState
): NextStepDecisionRoutePayload {
    const { repoRoot, reviewsRoot, taskId, cliPrefix, taskEventsPath } = context;
    if (!route.nextGate || !(STARTUP_EVIDENCE_VERIFYING_GATES.has(route.nextGate) || route.nextGate === 'restart-coherent-cycle')
        || !startupEvidenceFileMayBeLost(reviewsRoot, taskId, taskEventsPath)) return route;
    const recovery = readStartupEvidenceRecovery({ repoRoot, taskId, timelinePath: taskEventsPath });
    if (!recovery) return route;
    if (recovery.nextGate === 'restart-coherent-cycle' && route.nextGate === recovery.nextGate
        && route.commands.some(entry => /\s--review-restart-approved\s/u.test(entry.command))) return route;
    const reason = `${recovery.violations.join(' ')} ${recovery.guidance} `
        + `('${route.nextGate}' would refuse on this startup evidence.)`;
    if (!recovery.recoverable) {
        // Only the operator can continue; the command is the side-effect-free preview of that reset.
        return {
            status: 'BLOCKED', nextGate: 'startup-evidence-recovery',
            title: 'Recover lost or corrupt startup evidence with the operator.', reason,
            commands: [buildCommand('Preview task reset after preserving evidence',
                `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`)]
        };
    }
    // A restart preserves registered reviews only. Let the ordinary result gate validate a finished launch first.
    if (recovery.nextGate === 'restart-coherent-cycle' && route.nextGate === 'compile-gate'
        && reviews && !reviews.gatePassed && !reviews.closedBoundary) {
        const finished = findFinishedReviewToRecord(context, reviews.lanes);
        if (finished) return {
            status: 'BLOCKED', nextGate: 'record-review-result',
            title: `Record the finished '${finished.reviewType}' review before rebuilding startup evidence.`,
            reason: 'Record the result against its original context before restarting the cycle. Then rerun next-step.',
            commands: [attachReturnedReviewOperation(buildCommand('Record the finished review', finished.command), finished.operation)]
        };
    }
    // A missing or corrupt classified preflight never yields the restart here: readStartupEvidenceRecovery then
    // rebuilds the startup chain first and classify-change classifies the preflight again after it.
    const command = recovery.nextGate === 'restart-coherent-cycle'
        ? buildCommand('Restart coherent cycle',
            buildTaskCoherentRestartCommand(context, { requiresReviewRestartApproval: false, taskIntent }))
        : recovery.nextGate === 'handshake-diagnostics'
            ? attachNextStepCommandExecution(buildCommand('Run handshake diagnostics', diagnostics.handshake),
                'mechanical', { operation_id: 'handshake-diagnostics', arguments: diagnostics.arguments })
            : attachNextStepCommandExecution(buildCommand('Run shell smoke preflight', diagnostics.shellSmoke),
                'mechanical', { operation_id: 'shell-smoke-preflight', arguments: diagnostics.arguments });
    return {
        status: 'BLOCKED', nextGate: recovery.nextGate,
        title: 'Rebuild lost or corrupt startup evidence.', reason, commands: [command]
    };
}
