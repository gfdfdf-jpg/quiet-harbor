import * as path from 'node:path';

import { readPersistedRemediationReviewContextRefusal } from '../../cli/commands/gate-flows/review-context/review-context-flow';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { collectUnpassedRestartInvalidatedReviewTypes } from '../review-remediation/review-evidence-only-restart-scope';
import { attachNextStepCommandExecution, attachReturnedReviewOperation } from './next-step-command-execution';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { FinishedReviewToRecord } from './next-step-finished-review';
import { buildReviewContextArguments, buildReviewContextCommand } from './next-step-lifecycle-command-builders';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import { buildRestartReviewCycleCommand } from './next-step-review-command-builders';
import { resolveReviewLaunchableLanePreparationRoute } from './next-step-review-cycle-routing';
import { buildReviewGateChainStatusSummary } from './next-step-review-evidence';
import { finalizeReviewEvidenceOnlyRestartRoute } from './next-step-review-evidence-only-restart';
import type { ReviewScopedDiff } from './next-step-review-scoped-diff';

/** The selected review lane, whose review context may be missing, stale or lost. */
interface ReviewContextLane {
    reviewType: string;
    state: ReviewArtifactState | undefined;
    contextPrepared: boolean;
    /** The authenticated context digest, known only when the lane's context needed a recovery check. */
    recordedContextSha256: string | undefined;
    /** A reviewer launch was already prepared on the recorded context. */
    attemptPrepared: boolean;
    reviewDepth: number;
    scopedDiff: ReviewScopedDiff;
    reviewerReadinessChain: string;
}

interface ReviewContextRouteOptions {
    integrityStatus: string;
    requiredReviewTypes: readonly string[];
    reviewPolicyMode: string;
    taskIntent: string;
    navigatorCommand: string;
    /** Called only for a lost context: another lane's finished review that must be recorded first. */
    findFinishedReview: () => FinishedReviewToRecord | null;
    /** Called only when the chosen route offers an evidence-only restart of this review. */
    buildEvidenceOnlyRestartOptions: Parameters<typeof finalizeReviewEvidenceOnlyRestartRoute>[1];
    buildCoherentRestartCommand: () => string;
}

/** Why a context file that still looks usable must not be taken as the current one. */
interface ReviewContextInvalidation {
    pinnedContextChanged: boolean;
    restartAlreadyInvalidatedLane: boolean;
}

/** Routes a lane to recovery of its lost review context, or to preparation of a missing or stale one. */
export function resolveReviewContextPreparationRoute(
    context: NextStepResolutionContext,
    lane: ReviewContextLane,
    options: ReviewContextRouteOptions
): NextStepDecisionRoutePayload | null {
    const { repoRoot, reviewsRoot, taskId, preflight, preflightPath, taskEventsPath } = context;
    const { reviewType, state, contextPrepared, recordedContextSha256 } = lane;
    const { requiredReviewTypes } = options;
    const pinnedContextChanged = Boolean(state && recordedContextSha256
        && (!state.receiptExists || state.receiptReviewContextSha256 === recordedContextSha256)
        && readReviewArtifactFileSha256(state.contextPath) !== recordedContextSha256);
    // The old context may still parse and satisfy the shape contract after being changed. Once a restart
    // invalidates its lane, do not mistake that old file for preparation of the fresh reviewer.
    // The builder publishes files before appending REVIEW_PHASE_STARTED. If interrupted, the
    // new file can look current while the invalidated lane still lacks its preparation and skill events.
    const restartAlreadyInvalidatedLane = Boolean(state && (contextPrepared || (state.contextCurrent && !lane.attemptPrepared))
        && (!state.receiptExists || !state.receiptContractCurrent) && !recordedContextSha256 && options.integrityStatus === 'PASS'
        && collectUnpassedRestartInvalidatedReviewTypes({ reviewsRoot, taskId, requiredReviewTypes }).includes(reviewType));
    // An evidence-only restart already invalidated this lane. Its old receipt and preparation event
    // are not a second loss: let the ordinary context builder prepare the new attempt.
    if (state && (state.receiptExists || lane.attemptPrepared) && contextPrepared
        && (!state.contextExists || state.violations.includes('review context artifact is invalid JSON') || pinnedContextChanged)
        && !restartAlreadyInvalidatedLane) {
        return resolveLostReviewContextRoute(context, reviewType, options);
    }
    const contextRoute = resolveReviewContextBuildRoute(context, lane, options, {
        pinnedContextChanged, restartAlreadyInvalidatedLane
    });
    if (contextRoute?.nextGate !== 'build-review-context' || !preflight) {
        return contextRoute;
    }
    // Never offer a context build that its persisted remediation authority refuses: for the same state
    // it fails again. A fresh coherent cycle rebuilds the classification and contexts instead.
    const remediationAuthorityRefusal = readPersistedRemediationReviewContextRefusal({
        repoRoot, taskId, reviewType, preflightPath, preflightPayload: preflight,
        reviewContextPath: state?.contextPath || path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`),
        timelinePath: taskEventsPath
    });
    if (!remediationAuthorityRefusal) {
        return contextRoute;
    }
    return {
        status: 'BLOCKED',
        nextGate: 'restart-coherent-cycle',
        title: `Restart the coherent cycle: the '${reviewType}' review context cannot be built for this state.`,
        reason: `build-review-context refuses the '${reviewType}' lane: ${remediationAuthorityRefusal} `
            + 'Running it again fails the same way until the authenticated remediation state changes. '
            + 'Restart the coherent cycle to rebuild classification and review contexts from the current workspace; '
            + 'if that is not wanted, report this refusal to the operator.',
        commands: [buildCommand('Restart coherent cycle', options.buildCoherentRestartCommand())]
    };
}

/** Records another lane's finished review first; otherwise repeats only the review whose context is lost. */
function resolveLostReviewContextRoute(
    context: NextStepResolutionContext,
    reviewType: string,
    options: ReviewContextRouteOptions
): NextStepDecisionRoutePayload | null {
    const { repoRoot, cliPrefix, taskId, taskModePath, preflightCommandPath } = context;
    const { taskIntent } = options;
    const finished = options.findFinishedReview();
    if (finished) return {
        status: 'BLOCKED', nextGate: 'record-review-result',
        title: `Record the finished '${finished.reviewType}' review before recovering '${reviewType}'.`,
        reason: `The '${finished.reviewType}' reviewer finished on its authenticated reviewed tree. `
            + `Record that result before recovering the lost '${reviewType}' context.`,
        commands: [attachReturnedReviewOperation(buildCommand('Record the finished review', finished.command), finished.operation)]
    };
    return finalizeReviewEvidenceOnlyRestartRoute({
        status: 'BLOCKED', nextGate: 'restart-review-cycle',
        title: `Recover the lost '${reviewType}' review context.`,
        reason: `The authenticated '${reviewType}' context is missing or corrupt and no verified copy is available. `
            + 'The review cannot be authenticated without that context.',
        commands: [buildCommand('Recover review evidence', buildRestartReviewCycleCommand(
            repoRoot, cliPrefix, taskId, taskIntent, preflightCommandPath, taskModePath, [],
            { includeChangedFileScope: false, reviewType, reviewEvidenceOnly: true }
        ))]
    }, options.buildEvidenceOnlyRestartOptions);
}

/** The scoped-diff or context build the lane still needs; null when its context is current. */
function resolveReviewContextBuildRoute(
    context: NextStepResolutionContext,
    lane: ReviewContextLane,
    options: ReviewContextRouteOptions,
    { pinnedContextChanged, restartAlreadyInvalidatedLane }: ReviewContextInvalidation
): NextStepDecisionRoutePayload | null {
    const { repoRoot, eventsRoot, cliPrefix, taskId, taskModePath, preflightCommandPath } = context;
    const { reviewType, state, reviewDepth, scopedDiff, reviewerReadinessChain } = lane;
    const { navigatorCommand } = options;
    const reviewContextChain = buildReviewGateChainStatusSummary({
        repoRoot,
        eventsRoot,
        taskId,
        edgeId: 'compile-to-review-context',
        reason: `latest compile evidence is current before '${reviewType}' review-context preparation`
    });
    const contextDetails = state?.violations
        .filter((violation) => violation.includes('review context'))
        .join(' ');
    // A new or stale lane context derives everything from the current preflight: mechanical.
    const buildContextCommand = attachNextStepCommandExecution(buildCommand(
        'Build review context',
        buildReviewContextCommand(repoRoot, cliPrefix, taskId, reviewType, reviewDepth, preflightCommandPath, taskModePath)
    ), 'mechanical', {
        operation_id: 'build-review-context',
        arguments: buildReviewContextArguments(repoRoot, taskId, reviewType, reviewDepth, preflightCommandPath, taskModePath)
    });
    return resolveReviewLaunchableLanePreparationRoute({
        reviewPolicyMode: options.reviewPolicyMode,
        reviewType,
        dependencies: [],
        dependencyDetails: '',
        reviewerReadinessChain,
        reviewContextChain,
        scopedDiffReadiness: scopedDiff.readiness,
        stateExists: Boolean(state),
        contextExists: Boolean(state?.contextExists && !restartAlreadyInvalidatedLane),
        contextCurrent: Boolean(state?.contextCurrent && !restartAlreadyInvalidatedLane
            && !(pinnedContextChanged && !state.receiptExists)),
        contextDetailsSuffix: contextDetails ? ` ${contextDetails}` : '',
        commands: {
            finishUpstreamReview: attachNextStepCommandExecution(buildCommand(
                'Finish upstream review first',
                navigatorCommand
            ), 'agent'),
            buildScopedDiff: scopedDiff.buildCommand(),
            buildReviewContext: buildContextCommand
        }
    });
}
