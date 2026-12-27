import { normalizeExecutionProviderId } from '../../core/provider/execution-provider';
import {
    formatReviewerAttempt,
    REVIEWER_PROVIDER_HINT,
    REVIEWER_PROVIDER_PLACEHOLDER
} from '../../gate-runtime/review/reviewer-provider-model';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import type { DelegatedReviewLaunchArtifactState } from './next-step-review-readiness-routing';

/** What was found for each step a delegated review passes before its result counts. */
export interface ReviewerReadinessChain {
    contextStatus: 'missing' | 'current' | 'stale';
    reviewerIdentity: string;
    routingCurrent: boolean;
    launchArtifactState: DelegatedReviewLaunchArtifactState;
    /** The review once its invocation is attested. */
    invokedReview: ReviewArtifactState | null;
}

/** How each launch state is reported, and what an invocation that is not attested waits for in it. */
const LAUNCH_STATE_STATUSES: Record<DelegatedReviewLaunchArtifactState, { launch: string; invocation: string }> = {
    missing_or_invalid: { launch: 'missing or stale', invocation: 'blocked until launch artifact' },
    prepared: { launch: 'prepared', invocation: 'blocked until launch completion' },
    delegation_start_recovery: {
        launch: 'delegation start telemetry recovery',
        invocation: 'blocked until delegation start telemetry recovery'
    },
    delegation_started: { launch: 'delegation started', invocation: 'blocked until launch completion' },
    completion_recovery: {
        launch: 'completion telemetry recovery',
        invocation: 'blocked until completion telemetry recovery'
    },
    provider_failed: { launch: 'provider failed', invocation: 'blocked until launch recovery' },
    orphaned: { launch: 'orphaned', invocation: 'blocked until launch recovery' },
    launched: { launch: 'launched', invocation: 'missing current-cycle attestation' }
};

function describeReviewResult(
    state: ReviewArtifactState,
    reviewStateHasSatisfiedEvidence: (state: ReviewArtifactState) => boolean
): string {
    if (!state.artifactExists && !state.receiptExists) {
        return 'review output and receipt missing';
    }
    if (!state.artifactExists) {
        return 'review output missing';
    }
    if (!state.receiptExists) {
        return 'receipt missing';
    }
    if (!state.ready) {
        return 'receipt invalid or stale';
    }
    return reviewStateHasSatisfiedEvidence(state) ? 'ready' : 'receipt missing current-cycle provenance';
}

export function formatReviewerReadinessChain(
    { contextStatus, reviewerIdentity, routingCurrent, launchArtifactState, invokedReview }: ReviewerReadinessChain,
    reviewStateHasSatisfiedEvidence: (state: ReviewArtifactState) => boolean
): string {
    const routingStatus = routingCurrent
        ? 'current'
        : contextStatus !== 'current'
            ? 'blocked until current context'
            : reviewerIdentity
                ? 'missing current-cycle telemetry'
                : 'missing reviewer identity';
    const { launch, invocation } = LAUNCH_STATE_STATUSES[launchArtifactState];
    const resultStatus = invokedReview
        ? describeReviewResult(invokedReview, reviewStateHasSatisfiedEvidence)
        : 'blocked until invocation';
    return `Reviewer readiness chain: ${[
        'preflight scope=current',
        `review context=${contextStatus}`,
        `routing=${routingStatus}`,
        `launch artifact=${routingCurrent ? launch : 'blocked until routing'}`,
        `invocation=${invokedReview ? 'attested' : invocation}`,
        `review output/receipt=${resultStatus}.`
    ].join(' -> ')}`;
}

export function buildProviderNativeReviewerLaunchTargetSummary(
    taskMode: Record<string, unknown> | null,
    state?: DelegatedReviewLaunchArtifactState
): string {
    const provider = normalizeExecutionProviderId(taskMode?.provider);
    const label = provider || 'unresolved';
    const target = `ControllerLaunchTarget: ${label}.`;
    if (state === 'delegation_started' || state === 'delegation_start_recovery' || state === 'completion_recovery') {
        return target;
    }
    const instruction = 'Launch a fresh reviewer with isolated context using your own subagent tool. Stop only when no reviewer can be started at all.';
    if (state === 'prepared') return `${target} ${REVIEWER_PROVIDER_HINT} ${instruction}`;
    return state === 'provider_failed'
        ? `Next attempt — ${target} ${REVIEWER_PROVIDER_HINT} ${instruction}`
        : `${target} ${instruction}`;
}

/** Only the caller knows which client actually starts the reviewer. */
export function describeOwnReviewerProvider(): string {
    return REVIEWER_PROVIDER_PLACEHOLDER;
}

export function buildReviewerAttemptSummary(
    { state, reviewerProvider, attestationSource }: {
        state: DelegatedReviewLaunchArtifactState;
        reviewerProvider?: string;
        attestationSource: string | null;
    }
): string {
    const fields = formatReviewerAttempt(reviewerProvider, attestationSource);
    if (!fields || state === 'prepared' || state === 'missing_or_invalid') return '';
    const label = state === 'provider_failed' ? 'Previous failed attempt' : 'Reviewer attempt';
    return `${label}: ${fields}.`;
}
