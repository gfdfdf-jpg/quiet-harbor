import * as fs from 'node:fs';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { emitReviewerLaunchFailedEventAsync } from '../../../../gate-runtime/lifecycle-events';
import { inspectTaskEventFile, taskEventAppendHasBlockingFailure } from '../../../../gate-runtime/task-events';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import { parseReviewReportJson } from '../../../../gates/review/review-report-json';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import {
    assertReviewExecutionRuntimeBindings,
    readReviewExecutionRuntimeBindings,
    resolveReviewExecutionRuntimeBindings
} from '../context/review-context-runtime-validation';
import { resolveReviewerLaunchArtifactPathForWrite } from '../launch/review-artifact-path-support';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { isCompletedReviewerLaunchAttemptConsumed } from '../launch/reviewer-handoff-support';
import { reviewerLaunchPathsEqual } from '../launch/reviewer-launch-lane-transaction';
import { captureReviewArtifactFamily, restoreReviewArtifactFamily } from './review-artifact-family-rollback';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { type ReviewFindingsValidationEvidence } from './review-findings-evidence';
import { writeRejectedReviewFindingsValidationEvidence } from './review-findings-output-validation';
import {
    findCompletedReviewerLaunchAttempt,
    getReviewTaskTimelinePath,
    hasRecordedReviewerLaunchFailure,
    isLaunchFailedByFindingsValidation,
    normalizeArtifactPathForComparison
} from './review-launch-history';
import { persistReviewOutputCorrectionRequired } from './review-output-correction-required';
import {
    assertReviewOutputNotOlderThanDelegation,
    getReviewWorkStartAnchorUtc
} from './review-result-output-safety';

const REVIEW_OUTPUT_COMPLETION_TIMESTAMP_TOLERANCE_MS = 1;

interface RejectedReviewOutput {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    reviewContextPath: string;
    rawReviewOutputContent: string;
    findingsUntrusted?: boolean;
    reviewOutputSourcePath?: string | null;
    reviewOutputSourceMtimeUtc?: string | null;
    validationEvidence: ReviewFindingsValidationEvidence;
}

/** A launch artifact read from disk together with the hash of the bytes it was read from. */
interface ReviewerLaunchArtifactFile {
    artifact: Record<string, unknown>;
    path: string;
    sha256: string;
}

export function buildInvalidFindingsReportError(reviewType: string, violations: string[]): Error {
    return new Error(
        `Verdict-free findings JSON report is invalid for '${reviewType}': ` +
        violations.join(' ') + ' Ask the delegated reviewer to correct the findings JSON report; do not fabricate review output. '
        + 'Run next-step for the authenticated correction or fresh-review route.'
    );
}

async function emitFindingsValidationLaunchFailure(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    reviewContextSha256: string;
    launch: ReviewerLaunchArtifactFile;
    rejectedLaunchArtifactSha256: string;
    validationArtifactPath: string;
    validationArtifactSha256: string;
}): Promise<Awaited<ReturnType<typeof emitReviewerLaunchFailedEventAsync>>> {
    const launchArtifact = options.launch.artifact;
    const rejectedAtUtc = getStringField(
        launchArtifact,
        'launch_failed_at_utc',
        'launchFailedAtUtc'
    ) || new Date().toISOString();
    const validationReason = getStringField(
        launchArtifact,
        'launch_failure_reason',
        'launchFailureReason'
    ) || 'Review findings validation rejected the delegated reviewer output.';
    const reviewExecutionBindings = readReviewExecutionRuntimeBindings(launchArtifact, 'Reviewer launch artifact');
    return emitReviewerLaunchFailedEventAsync(
        gateHelpers.joinOrchestratorPath(options.repoRoot, ''),
        options.taskId,
        options.reviewType,
        'delegated_subagent',
        options.reviewerIdentity,
        options.reviewContextSha256,
        getStringField(launchArtifact, 'routing_event_sha256', 'routingEventSha256'),
        {
            launchDetails: {
                reviewer_launch_attempt_id: getStringField(
                    launchArtifact,
                    'reviewer_launch_attempt_id',
                    'reviewerLaunchAttemptId'
                ) || null,
                reviewer_launch_artifact_path: normalizePath(options.launch.path),
                reviewer_launch_artifact_sha256: options.launch.sha256,
                rejected_reviewer_launch_artifact_sha256: options.rejectedLaunchArtifactSha256,
                provider_invocation_id: getStringField(
                    launchArtifact,
                    'provider_invocation_id',
                    'providerInvocationId'
                ) || null,
                controller_invocation_id: getStringField(
                    launchArtifact,
                    'controller_invocation_id',
                    'controllerInvocationId'
                ) || null,
                delegation_started_at_utc: getStringField(
                    launchArtifact,
                    'delegation_started_at_utc',
                    'delegationStartedAtUtc'
                ) || null,
                launch_failed_at_utc: rejectedAtUtc,
                launch_failure_stage: 'review_findings_validation',
                launch_failure_reason: validationReason,
                review_findings_validation_artifact_path: normalizePath(options.validationArtifactPath),
                review_findings_validation_artifact_sha256: options.validationArtifactSha256,
                ...reviewExecutionBindings
            }
        }
    );
}

/** The launch artifact already carries this rejection, but its REVIEWER_LAUNCH_FAILED event was never recorded. */
async function replayRejectedFindingsLaunchFailure(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    reviewContextSha256: string;
    timelineEvents: ReviewDependencyTimelineEvent[];
    launch: ReviewerLaunchArtifactFile;
    invocationLaunchArtifactSha256: string;
    validationEvidence: ReviewFindingsValidationEvidence;
}): Promise<void> {
    const { reviewType, timelineEvents, launch } = options;
    const launchArtifact = launch.artifact;
    const rejectedLaunchArtifactSha256 = getStringField(
        launchArtifact,
        'rejected_reviewer_launch_artifact_sha256',
        'rejectedReviewerLaunchArtifactSha256'
    ).toLowerCase();
    if (
        !rejectedLaunchArtifactSha256
        || rejectedLaunchArtifactSha256 !== options.invocationLaunchArtifactSha256
        || !findCompletedReviewerLaunchAttempt(
            timelineEvents,
            launchArtifact,
            launch.path,
            rejectedLaunchArtifactSha256
        )
        || isCompletedReviewerLaunchAttemptConsumed(timelineEvents, launchArtifact)
    ) {
        throw new Error(
            `Rejected findings recovery cannot authenticate the original completed launch for '${reviewType}'.`
        );
    }
    const storedValidationArtifactPath = gateHelpers.resolvePathInsideRepo(
        getStringField(
            launchArtifact,
            'review_findings_validation_artifact_path',
            'reviewFindingsValidationArtifactPath'
        ),
        options.repoRoot,
        { allowMissing: true }
    );
    const storedValidationArtifactSha256 = getStringField(
        launchArtifact,
        'review_findings_validation_artifact_sha256',
        'reviewFindingsValidationArtifactSha256'
    ).toLowerCase();
    if (
        !storedValidationArtifactPath
        || !storedValidationArtifactSha256
        || normalizeArtifactPathForComparison(storedValidationArtifactPath)
            !== normalizeArtifactPathForComparison(options.validationEvidence.artifactPath)
        || storedValidationArtifactSha256 !== options.validationEvidence.artifactSha256.toLowerCase()
        || fileSha256(storedValidationArtifactPath)?.toLowerCase() !== storedValidationArtifactSha256
    ) {
        throw new Error(
            `Rejected findings recovery cannot authenticate persisted validation evidence for '${reviewType}'.`
        );
    }
    const replayedFailureEvent = await emitFindingsValidationLaunchFailure({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType,
        reviewerIdentity: options.reviewerIdentity,
        reviewContextSha256: options.reviewContextSha256,
        launch,
        rejectedLaunchArtifactSha256,
        validationArtifactPath: storedValidationArtifactPath,
        validationArtifactSha256: storedValidationArtifactSha256
    });
    if (!replayedFailureEvent || taskEventAppendHasBlockingFailure(replayedFailureEvent, false)) {
        throw new Error(
            `Rejected findings recovery requires REVIEWER_LAUNCH_FAILED telemetry for '${reviewType}'.`
        );
    }
}

/** The rejected file is the output the launch declared and, unless it is broken or untrusted, predates the completion. */
function isRejectedOutputFromCompletedLaunch(
    output: Pick<RejectedReviewOutput, 'rawReviewOutputContent' | 'findingsUntrusted'> & {
        sourcePath: string | null;
        sourceMtimeUtc: string;
    },
    boundOutputPath: string | null,
    completedLaunchAttempt: ReviewDependencyTimelineEvent
): boolean {
    if (!boundOutputPath || !output.sourcePath || !reviewerLaunchPathsEqual(boundOutputPath, output.sourcePath)) {
        return false;
    }
    const reviewOutputSourceMtimeMs = Date.parse(output.sourceMtimeUtc);
    const completionEventTimestampMs = Date.parse(getStringField(
        completedLaunchAttempt.details || {},
        'launch_completed_at_utc',
        'launchCompletedAtUtc'
    ));
    // A broken file may have been damaged after the reviewer returned. Its bytes
    // cannot prove authorship or preserve findings, but they can identify the
    // failed input for a continuation authenticated by the original provider.
    // Never use this route for a parseable replacement report: that would let
    // later, unauthenticated findings constrain or substitute the review.
    let malformedOutput = false;
    try {
        parseReviewReportJson(output.rawReviewOutputContent);
    } catch {
        malformedOutput = true;
    }
    return Number.isFinite(reviewOutputSourceMtimeMs)
        && Number.isFinite(completionEventTimestampMs)
        && (malformedOutput || !!output.findingsUntrusted || reviewOutputSourceMtimeMs
            <= completionEventTimestampMs + REVIEW_OUTPUT_COMPLETION_TIMESTAMP_TOLERANCE_MS);
}

function findLaunchBoundInvocation(
    timelineEvents: ReviewDependencyTimelineEvent[],
    output: Pick<RejectedReviewOutput, 'taskId' | 'reviewType' | 'reviewerIdentity'>,
    reviewContextSha256: string
): Record<string, unknown> | null {
    return [...timelineEvents].reverse().find((event) => {
        if (event.event_type !== 'REVIEWER_INVOCATION_ATTESTED' || !event.details || !event.integrity) {
            return false;
        }
        return getStringField(event.details, 'task_id', 'taskId') === output.taskId
            && getStringField(event.details, 'review_type', 'reviewType').toLowerCase() === output.reviewType
            && getStringField(event.details, 'reviewer_identity', 'reviewerIdentity') === output.reviewerIdentity
            && getStringField(event.details, 'review_context_sha256', 'reviewContextSha256').toLowerCase() === reviewContextSha256
            && !!getStringField(
                event.details,
                'reviewer_launch_artifact_sha256',
                'reviewerLaunchArtifactSha256'
            );
    })?.details || null;
}

function isLaunchArtifactForRejectedOutput(
    launchArtifact: Record<string, unknown>,
    output: Pick<RejectedReviewOutput, 'taskId' | 'reviewType' | 'reviewerIdentity'>,
    reviewContextSha256: string
): boolean {
    return getStringField(launchArtifact, 'task_id', 'taskId') === output.taskId
        && getStringField(launchArtifact, 'review_type', 'reviewType').toLowerCase() === output.reviewType
        && getStringField(launchArtifact, 'reviewer_execution_mode', 'reviewerExecutionMode') === 'delegated_subagent'
        && getStringField(launchArtifact, 'reviewer_identity', 'reviewerIdentity') === output.reviewerIdentity
        && getStringField(launchArtifact, 'review_context_sha256', 'reviewContextSha256').toLowerCase() === reviewContextSha256;
}

/** Validation evidence is restored when the correction package of an authenticated launch cannot be recorded. */
async function recordCompletedLaunchRejection(
    options: RejectedReviewOutput,
    launchArtifact: Record<string, unknown>,
    completedLaunchAttempt: ReviewDependencyTimelineEvent
): Promise<void> {
    const { repoRoot, taskId, reviewType, validationEvidence } = options;
    const validationArtifactSnapshots = captureReviewArtifactFamily(repoRoot, validationEvidence.artifactPath);
    const boundOutputPath = gateHelpers.resolvePathInsideRepo(
        getStringField(launchArtifact, 'review_output_path', 'reviewOutputPath'),
        repoRoot,
        { allowMissing: true }
    );
    const sourcePath = gateHelpers.resolvePathInsideRepo(
        String(options.reviewOutputSourcePath || ''),
        repoRoot,
        { allowMissing: true }
    );
    const hasOutputSource = !!String(options.reviewOutputSourcePath || '').trim();
    if (hasOutputSource) {
        if (
            !options.reviewOutputSourceMtimeUtc
            || !isRejectedOutputFromCompletedLaunch({
                rawReviewOutputContent: options.rawReviewOutputContent,
                findingsUntrusted: options.findingsUntrusted,
                sourcePath,
                sourceMtimeUtc: options.reviewOutputSourceMtimeUtc
            }, boundOutputPath, completedLaunchAttempt)
        ) {
            await writeRejectedReviewFindingsValidationEvidence(validationEvidence, false);
            return;
        }
        assertReviewOutputNotOlderThanDelegation({
            taskId,
            reviewType,
            repoRoot,
            reviewOutputSourceMtimeUtc: options.reviewOutputSourceMtimeUtc,
            workStartedAtUtc: getReviewWorkStartAnchorUtc(launchArtifact)
        });
    }
    try {
        await persistReviewOutputCorrectionRequired({
            repoRoot,
            taskId,
            reviewType,
            reviewerIdentity: options.reviewerIdentity,
            reviewContextPath: options.reviewContextPath,
            rawReviewOutputContent: options.rawReviewOutputContent,
            findingsUntrusted: options.findingsUntrusted,
            reviewOutputSourcePath: hasOutputSource ? options.reviewOutputSourcePath : null,
            validationEvidence
        });
    } catch (error: unknown) {
        restoreReviewArtifactFamily(repoRoot, validationEvidence.artifactPath, validationArtifactSnapshots);
        throw error;
    }
}

/**
 * Record a rejected findings report. An intact, unconsumed completed launch gets a correction package bound to its
 * reviewer; anything that cannot be tied to such a launch only keeps the rejected validation evidence.
 */
export async function terminalizeCompletedLaunchAfterFindingsRejection(options: RejectedReviewOutput): Promise<void> {
    const { repoRoot, taskId, reviewType, reviewerIdentity, validationEvidence } = options;
    const persistUnboundRejection = () => writeRejectedReviewFindingsValidationEvidence(validationEvidence, false);
    const reviewContextSha256 = fileSha256(options.reviewContextPath) || '';
    const reviewExecutionBindings = resolveReviewExecutionRuntimeBindings(
        JSON.parse(fs.readFileSync(options.reviewContextPath, 'utf8')) as Record<string, unknown>
    );
    const timelinePath = getReviewTaskTimelinePath(repoRoot, taskId);
    if (!inspectTaskEventFile(timelinePath, taskId).status.startsWith('PASS')) {
        await persistUnboundRejection();
        return;
    }
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    const invocationDetails = findLaunchBoundInvocation(timelineEvents, options, reviewContextSha256);
    if (!invocationDetails) {
        await persistUnboundRejection();
        return;
    }
    const launchArtifactPath = resolveReviewerLaunchArtifactPathForWrite({
        repoRoot,
        taskId,
        reviewType,
        artifactPathValue: getStringField(
            invocationDetails,
            'reviewer_launch_artifact_path',
            'reviewerLaunchArtifactPath'
        ) || undefined
    });
    if (!fs.existsSync(launchArtifactPath) || !fs.statSync(launchArtifactPath).isFile()) {
        await persistUnboundRejection();
        return;
    }

    const originalArtifactText = fs.readFileSync(launchArtifactPath, 'utf8');
    let launchArtifact: Record<string, unknown>;
    try {
        const parsed = JSON.parse(originalArtifactText) as unknown;
        if (!isPlainRecord(parsed)) {
            await persistUnboundRejection();
            return;
        }
        launchArtifact = parsed;
    } catch {
        await persistUnboundRejection();
        return;
    }

    const launchArtifactSha256 = fileSha256(launchArtifactPath) || '';
    if (!isLaunchArtifactForRejectedOutput(launchArtifact, options, reviewContextSha256)) {
        await persistUnboundRejection();
        return;
    }
    assertReviewExecutionRuntimeBindings(
        launchArtifact,
        reviewExecutionBindings,
        'Reviewer launch artifact'
    );
    const invocationLaunchArtifactSha256 = getStringField(
        invocationDetails,
        'reviewer_launch_artifact_sha256',
        'reviewerLaunchArtifactSha256'
    ).toLowerCase();
    if (isLaunchFailedByFindingsValidation(launchArtifact)) {
        if (!hasRecordedReviewerLaunchFailure(timelineEvents, launchArtifact, launchArtifactPath, launchArtifactSha256)) {
            await replayRejectedFindingsLaunchFailure({
                repoRoot,
                taskId,
                reviewType,
                reviewerIdentity,
                reviewContextSha256,
                timelineEvents,
                launch: { artifact: launchArtifact, path: launchArtifactPath, sha256: launchArtifactSha256 },
                invocationLaunchArtifactSha256,
                validationEvidence
            });
        }
        return;
    }
    if (
        getStringField(launchArtifact, 'attestation_state', 'attestationState') !== 'launched'
        || invocationLaunchArtifactSha256 !== launchArtifactSha256
        || !launchArtifactSha256
    ) {
        await persistUnboundRejection();
        return;
    }
    const completedLaunchAttempt = findCompletedReviewerLaunchAttempt(
        timelineEvents,
        launchArtifact,
        launchArtifactPath,
        launchArtifactSha256
    );
    if (!completedLaunchAttempt) {
        await persistUnboundRejection();
        return;
    }
    if (isCompletedReviewerLaunchAttemptConsumed(timelineEvents, launchArtifact)) {
        return;
    }
    await recordCompletedLaunchRejection(options, launchArtifact, completedLaunchAttempt);
}
