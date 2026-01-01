import * as fs from 'node:fs';
import { fileSha256 } from '../../../../gate-runtime/hash';
import {
    buildReviewReceiptReviewerInvocationProvenance,
    buildReviewReceiptReviewerProvenance,
    type ReviewReceiptReviewerProvenance
} from '../../../../gate-runtime/review-context';
import {
    buildPlannedReviewerIdentity,
    isPlannedReviewerIdentity,
    isResolvedReviewerIdentity
} from '../../../../gate-runtime/review/reviewer-identity-contract';
import { readReviewerProviderModel, type ReviewerProviderModel } from '../../../../gate-runtime/review/reviewer-provider-model';
import { LOST_LAUNCH_CONTROL_RECOVERY } from '../../../../gates/review/review-artifact-recovery';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import { normalizePath } from '../../../../gates/shared/helpers';
import {
    assertReviewExecutionRuntimeBindings,
    type ReviewExecutionRuntimeBindings
} from '../context/review-context-runtime-validation';
import { resolveReviewerLaunchArtifactPathForWrite } from '../launch/review-artifact-path-support';
import { getStringField, readJsonFile } from '../launch/review-launch-artifact-fields';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { getReviewTaskTimelinePath, isLaunchFailedByFindingsValidation } from './review-launch-history';
import { type ParsedReviewerIdentity, type ReviewResultHandlersDependencies } from './review-result-handler-contract';

interface ReceiptReviewer extends ParsedReviewerIdentity {
    taskId: string;
    reviewType: string;
}

/** The identity routing was recorded for: the explicit one, else the planned session of the context, else the reviewer. */
export function resolveRoutingReviewerIdentity(
    currentRouting: Record<string, unknown> | null,
    reviewerIdentity: string
): string {
    const currentReviewerSessionId = currentRouting?.reviewer_session_id != null
        ? String(currentRouting.reviewer_session_id).trim()
        : '';
    return isPlannedReviewerIdentity(currentReviewerSessionId) ? currentReviewerSessionId : reviewerIdentity;
}

function resolveReceiptRoutingProvenance(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    reviewer: ReceiptReviewer,
    routing: { explicitReviewerIdentity: string; currentRouting: Record<string, unknown> | null },
    findMatchingRoutingEvent: ReviewResultHandlersDependencies['findMatchingRoutingEvent']
): ReviewReceiptReviewerProvenance {
    const { taskId, reviewType, reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason } = reviewer;
    const routingReviewerIdentity = routing.explicitReviewerIdentity
        || resolveRoutingReviewerIdentity(routing.currentRouting, reviewerIdentity);
    const routingEvent = findMatchingRoutingEvent(
        timelineEvents,
        reviewType,
        reviewerExecutionMode,
        routingReviewerIdentity,
        reviewerFallbackReason
    ) || (
        routing.explicitReviewerIdentity && routing.explicitReviewerIdentity !== reviewerIdentity
            ? null
            : isResolvedReviewerIdentity(reviewerIdentity)
                ? findMatchingRoutingEvent(
                    timelineEvents,
                    reviewType,
                    reviewerExecutionMode,
                    buildPlannedReviewerIdentity(taskId, reviewType),
                    reviewerFallbackReason
                )
                : null
    );
    if (!routingEvent) {
        throw new Error(
            `Review receipts require pre-recorded REVIEWER_DELEGATION_ROUTED telemetry for '${reviewType}' ` +
            'in the current cycle ' +
            `with reviewer '${routingReviewerIdentity}' and execution mode '${reviewerExecutionMode}'.`
        );
    }
    const routingEventProvenance = buildReviewReceiptReviewerProvenance(routingEvent.event_type, routingEvent.integrity);
    if (!routingEventProvenance) {
        throw new Error(
            `Review receipts require controller-attested reviewer_provenance for delegated_subagent '${reviewType}' reviews. ` +
            'Matching routing telemetry is missing event integrity.'
        );
    }
    return routingEventProvenance;
}

function findReceiptInvocationEvent(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    binding: Parameters<ReviewResultHandlersDependencies['findMatchingReviewerInvocationAttestationEvent']>[1],
    findMatchingReviewerInvocationAttestationEvent:
        ReviewResultHandlersDependencies['findMatchingReviewerInvocationAttestationEvent']
): ReviewDependencyTimelineEvent | null {
    const { reviewTreeStateSha256 } = binding;
    return findMatchingReviewerInvocationAttestationEvent(timelineEvents, binding) || (
        isResolvedReviewerIdentity(binding.reviewerIdentity)
            ? [...timelineEvents].reverse().find((entry) => {
                const details = entry.details;
                const detailsReviewContextSha256 = String(details?.review_context_sha256 || details?.reviewContextSha256 || '')
                    .trim()
                    .toLowerCase();
                return entry.event_type === 'REVIEWER_INVOCATION_ATTESTED'
                    && String(details?.task_id || details?.taskId || '').trim() === binding.taskId
                    && String(details?.review_type || details?.reviewType || '').trim().toLowerCase() === binding.reviewType
                    && String(details?.reviewer_execution_mode || details?.reviewerExecutionMode || '').trim() === binding.reviewerExecutionMode
                    && String(details?.reviewer_identity || details?.reviewer_session_id || '').trim() === binding.reviewerIdentity
                    && detailsReviewContextSha256 === binding.reviewContextSha256
                    && String(details?.routing_event_sha256 || details?.routingEventSha256 || '').trim().toLowerCase() === binding.routingEventSha256
                    && (!reviewTreeStateSha256 || String(details?.review_tree_state_sha256 || details?.reviewTreeStateSha256 || '').trim().toLowerCase() === reviewTreeStateSha256)
                    && entry.integrity;
            }) || null
            : null
    );
}

/** Provider and model are read only from the launch artifact whose hash the invocation attestation binds. */
function readInvocationBoundReviewerProviderModel(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    invocationDetails: Record<string, unknown>;
    reviewExecutionBindings: ReviewExecutionRuntimeBindings;
}): ReviewerProviderModel {
    const expectedLaunchArtifactSha256 = getStringField(
        options.invocationDetails,
        'reviewer_launch_artifact_sha256',
        'reviewerLaunchArtifactSha256'
    ).toLowerCase();
    const invocationLaunchArtifactPath = getStringField(
        options.invocationDetails,
        'reviewer_launch_artifact_path',
        'reviewerLaunchArtifactPath'
    );
    const launchArtifactPath = resolveReviewerLaunchArtifactPathForWrite({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        artifactPathValue: invocationLaunchArtifactPath || undefined
    });
    if (
        !/^[0-9a-f]{64}$/u.test(expectedLaunchArtifactSha256)
        || !invocationLaunchArtifactPath
        || !fs.existsSync(launchArtifactPath)
        || !fs.statSync(launchArtifactPath).isFile()
    ) {
        throw new Error(
            `Review receipts require an invocation-bound reviewer launch artifact for '${options.reviewType}'. `
            + LOST_LAUNCH_CONTROL_RECOVERY
        );
    }
    const launchArtifact = readJsonFile(launchArtifactPath, 'Reviewer launch artifact');
    const currentLaunchArtifactSha256 = fileSha256(launchArtifactPath)?.toLowerCase() || '';
    const acceptedFindingsCorrection = isLaunchFailedByFindingsValidation(launchArtifact)
        && getStringField(
            launchArtifact,
            'rejected_reviewer_launch_artifact_sha256',
            'rejectedReviewerLaunchArtifactSha256'
        ).toLowerCase() === expectedLaunchArtifactSha256;
    if (currentLaunchArtifactSha256 !== expectedLaunchArtifactSha256 && !acceptedFindingsCorrection) {
        throw new Error(
            `Reviewer launch artifact hash does not match REVIEWER_INVOCATION_ATTESTED provenance for '${options.reviewType}'. `
            + LOST_LAUNCH_CONTROL_RECOVERY
        );
    }
    assertReviewExecutionRuntimeBindings(
        launchArtifact,
        options.reviewExecutionBindings,
        'Reviewer launch artifact'
    );
    return readReviewerProviderModel(launchArtifact);
}

/** Tie the receipt to its routed reviewer and the attested invocation of that reviewer for this context and tree. */
export function authenticateReceiptReviewer(
    reviewer: ReceiptReviewer & {
        repoRoot: string;
        contextPath: string;
        routingReviewerIdentity?: string | null;
        invocationReviewContextSha256?: string | null;
    },
    context: {
        parsedReviewContext: Record<string, unknown>;
        currentRouting: Record<string, unknown> | null;
        reviewExecutionBindings: ReviewExecutionRuntimeBindings;
    },
    dependencies: Pick<ReviewResultHandlersDependencies,
        'findMatchingRoutingEvent' | 'findMatchingReviewerInvocationAttestationEvent' | 'getReviewTreeStateSha256'>
) {
    const { repoRoot, taskId, reviewType, reviewerExecutionMode, reviewerIdentity, contextPath } = reviewer;
    const timelineEvents = readDependencyTimelineEvents(getReviewTaskTimelinePath(repoRoot, taskId));
    const routingEventProvenance = resolveReceiptRoutingProvenance(timelineEvents, reviewer, {
        explicitReviewerIdentity: String(reviewer.routingReviewerIdentity || '').trim(),
        currentRouting: context.currentRouting
    }, dependencies.findMatchingRoutingEvent);

    const contextSha256 = fileSha256(contextPath);
    if (!contextSha256) {
        throw new Error(`Review receipts require a hashable review-context artifact: ${normalizePath(contextPath)}.`);
    }
    const reviewTreeStateSha256 = dependencies.getReviewTreeStateSha256(context.parsedReviewContext) || null;
    const invocationEvent = findReceiptInvocationEvent(timelineEvents, {
        taskId,
        reviewType,
        reviewerExecutionMode,
        reviewerIdentity,
        reviewContextSha256: String(reviewer.invocationReviewContextSha256 || '').trim().toLowerCase() || contextSha256,
        reviewTreeStateSha256,
        routingEventSha256: routingEventProvenance.event_sha256
    }, dependencies.findMatchingReviewerInvocationAttestationEvent);
    const reviewerProvenance = buildReviewReceiptReviewerInvocationProvenance(
        invocationEvent?.event_type || '',
        invocationEvent?.integrity,
        invocationEvent?.details
    );
    if (reviewerExecutionMode === 'delegated_subagent' && !reviewerProvenance) {
        throw new Error(
            `Review receipts require REVIEWER_INVOCATION_ATTESTED launch provenance for delegated_subagent '${reviewType}' reviews. ` +
            'Run the real delegated reviewer launch path before recording reviewer output; local routing telemetry alone is not enough.'
        );
    }
    const reviewerProviderModel = reviewerExecutionMode === 'delegated_subagent'
        ? readInvocationBoundReviewerProviderModel({
            repoRoot,
            taskId,
            reviewType,
            invocationDetails: invocationEvent?.details || {},
            reviewExecutionBindings: context.reviewExecutionBindings
        })
        : {};
    return {
        timelineEvents, contextSha256, reviewTreeStateSha256, invocationEvent, reviewerProvenance, reviewerProviderModel
    };
}
