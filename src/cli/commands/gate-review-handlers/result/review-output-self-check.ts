import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { withReviewArtifactReadBarrier } from '../../../../gate-runtime/review-artifacts';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, signedTaskHistoryEvents } from '../../../../gate-runtime/task-events';
import type { ReviewRemediationReviewContract } from '../../../../gates/review-remediation/review-remediation-review-contract';
import { resolveReviewCoverageEvidenceSnapshotCommit, type ReviewCoverageContract } from '../../../../gates/review/review-coverage-ledger';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import { formatReviewBlockingCountLines } from '../../../../gates/review/review-finding-disposition';
import {
    resolveReviewerHandoffArtifactBindings,
    resolveReviewerPromptArtifactBinding
} from '../../../../gates/review/review-prompt-artifact';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { resolveReviewerLaunchArtifactPathForWrite } from '../launch/review-artifact-path-support';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { assertPreparedReviewerLaunchArtifact } from '../launch/review-launch-prepared-artifact';
import { isCompletedReviewerLaunchAttemptConsumed } from '../launch/reviewer-handoff-support';
import { resolveAuthenticatedReviewLaneContract } from '../review-lane-contract';
import { resolveCheckedReportContent } from './review-authenticated-output';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { evaluateReviewFindingsReportDispositionsFromPreflight } from './review-findings-evidence';
import { validateFindingsOnlyReviewOutput } from './review-findings-output-validation';
import {
    findCompletedReviewerLaunchAttempt,
    getReviewTaskTimelinePath,
    normalizeArtifactPathForComparison
} from './review-launch-history';
import { resolveReviewOutputInput, type ResolvedReviewOutputInput } from './review-output-input';
import { type ReviewResultHandlersDependencies } from './review-result-handler-contract';
import { assertReviewTreeStateFreshOrHistoricalFailure } from './review-result-output-safety';

interface SelfCheckLane {
    repoRoot: string;
    taskId: string;
    reviewType: string;
}

/** Keep validation failures distinct from unavailable evidence in a restricted reviewer workspace. */
export function reviewSelfCheckAccessDiagnostic(error: unknown): string | null {
    if (!(error instanceof Error)) return null;
    const message = error.message;
    const retry = 'Have the launcher retry --check-only with the unchanged report in the task workspace before correcting coverage.';
    if (/Timed out acquiring file lock:|(?:EACCES|EPERM|EROFS).*\.lock\b/iu.test(message)) {
        return 'Review self-check lock is unavailable. ' + retry;
    }
    if (/Task timeline read failed|task timeline snapshot changed or became unavailable/iu.test(message)
        || (['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? ''))) {
        return 'Review self-check cannot read the required workspace evidence. ' + retry;
    }
    return null;
}

function readSelfCheckHistory(repoRoot: string, taskId: string): ReviewDependencyTimelineEvent[] {
    const timelinePath = getReviewTaskTimelinePath(repoRoot, taskId);
    const history = inspectTaskEventFile(timelinePath, taskId);
    if (!isAuthenticatedTaskHistoryStatus(history.status)) {
        if (history.status === 'MISSING' || history.violations.some(reason =>
            /Task timeline read failed|snapshot changed or became unavailable/iu.test(reason))) {
            throw new Error('Task timeline read failed during reviewer self-check.');
        }
        throw new Error('Reviewer self-check requires an intact task event history.');
    }
    return signedTaskHistoryEvents(readDependencyTimelineEvents(timelinePath));
}

function assertCompletedSelfCheckLaunch(
    { taskId, reviewType }: SelfCheckLane,
    events: ReviewDependencyTimelineEvent[],
    launch: Record<string, unknown>,
    launchPath: string,
    contextSha256: string,
    output: ResolvedReviewOutputInput
): void {
    const launchHash = fileSha256(launchPath) || '';
    const completed = findCompletedReviewerLaunchAttempt(events, launch, launchPath, launchHash);
    const invocation = events.find(event => event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
        && getStringField(event.details || {}, 'reviewer_launch_artifact_sha256').toLowerCase() === launchHash
        && getStringField(event.details || {}, 'review_context_sha256').toLowerCase() === contextSha256);
    if (!completed || completed.task_id !== taskId || completed.actor !== 'orchestrator' || completed.outcome !== 'INFO'
        || !invocation || isCompletedReviewerLaunchAttemptConsumed(events, launch)
        || getStringField(launch, 'task_id') !== taskId || getStringField(launch, 'review_type') !== reviewType
        || getStringField(launch, 'review_context_sha256').toLowerCase() !== contextSha256
        || (output.reviewOutputMode === 'path'
            && normalizeArtifactPathForComparison(getStringField(launch, 'review_output_path'))
                !== normalizeArtifactPathForComparison(output.reviewOutputSourcePath || ''))) {
        throw new Error('Reviewer self-check requires the intact, unconsumed completed launch and its matching invocation.');
    }
}

/**
 * The draft belongs to a launch prepared for this context that is still open, or completed but not consumed.
 * Returns the report text the recording would use.
 */
function assertSelfCheckLaunch(
    lane: SelfCheckLane,
    events: ReviewDependencyTimelineEvent[],
    reviewContext: { path: string; sha256: string; value: Record<string, unknown>; treeStateSha256: string },
    output: ResolvedReviewOutputInput,
    reviewArtifactPath: string
): string {
    const { repoRoot, taskId, reviewType } = lane;
    const prepared = [...events].reverse().find(event => event.event_type === 'REVIEWER_LAUNCH_PREPARED'
        && getStringField(event.details || {}, 'task_id') === taskId
        && getStringField(event.details || {}, 'review_type').toLowerCase() === reviewType
        && getStringField(event.details || {}, 'review_context_sha256').toLowerCase() === reviewContext.sha256);
    const launchPathValue = getStringField(prepared?.details || {}, 'reviewer_launch_artifact_path');
    if (!launchPathValue) throw new Error('Reviewer self-check requires a prepared launch bound to this review context.');
    const launchPath = resolveReviewerLaunchArtifactPathForWrite({ repoRoot, taskId, reviewType, artifactPathValue: launchPathValue });
    const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as Record<string, unknown>;
    const bindingOptions = { repoRoot, contextPath: reviewContext.path, reviewContext: reviewContext.value, gateName: 'record-review-result' };
    const prompt = resolveReviewerPromptArtifactBinding(bindingOptions);
    const handoff = resolveReviewerHandoffArtifactBindings(bindingOptions);
    if (getStringField(launch, 'attestation_state') === 'launched') {
        assertCompletedSelfCheckLaunch(lane, events, launch, launchPath, reviewContext.sha256, output);
        return resolveCheckedReportContent({ ...lane, launch, reviewArtifactPath, contextSha256: reviewContext.sha256, submitted: output });
    }
    const plannedIdentity = getStringField(launch, 'planned_reviewer_identity', 'reviewer_identity');
    const resolvedIdentity = getStringField(launch, 'reviewer_identity');
    assertPreparedReviewerLaunchArtifact({ artifactPath: launchPath, taskId, reviewType,
        reviewerExecutionMode: 'delegated_subagent', reviewerIdentity: plannedIdentity,
        ...(resolvedIdentity !== plannedIdentity ? { resolvedReviewerIdentity: resolvedIdentity } : {}),
        reviewContextSha256: reviewContext.sha256, routingEventSha256: getStringField(launch, 'routing_event_sha256'),
        reviewerPromptSha256: prompt.reviewerPromptSha256,
        rolePromptSha256: handoff.rolePrompt?.artifactSha256, promptTemplateSha256: handoff.promptTemplate.artifactSha256,
        outputTemplateSha256: handoff.outputTemplate.artifactSha256, evidenceManifestSha256: handoff.evidenceManifest.artifactSha256,
        reviewTreeStateSha256: reviewContext.treeStateSha256, reviewOutputPath: output.reviewOutputSourcePath,
        allowedAttestationStates: ['prepared', 'delegation_started'], timelineEvents: events });
    return output.reviewContent;
}

/** Run the result checks on a reviewer draft without writing anything (`--check-only`). */
export async function runReviewOutputSelfCheck(
    lane: SelfCheckLane,
    options: ParsedOptionsRecord,
    dependencies: Pick<ReviewResultHandlersDependencies, 'resolveCanonicalReviewPaths' | 'readReviewOutputFromStdin'
        | 'assertReviewContextContractOrThrow' | 'getReviewTreeStateSha256'>,
    quiet = false
): Promise<void> {
    const { repoRoot, taskId, reviewType } = lane;
    const paths = dependencies.resolveCanonicalReviewPaths(
        repoRoot, taskId, reviewType,
        options.preflightPath || gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-preflight.json`)),
        options.reviewContextPath
    );
    const output = await resolveReviewOutputInput(options, repoRoot, path.dirname(paths.preflightPath),
        taskId, reviewType, dependencies.readReviewOutputFromStdin);
    // Git status may otherwise refresh the index as an optimization. The draft
    // check must not write even optional Git metadata.
    const optionalLocks = process.env.GIT_OPTIONAL_LOCKS;
    process.env.GIT_OPTIONAL_LOCKS = '0';
    try {
        const preflight = JSON.parse(fs.readFileSync(paths.preflightPath, 'utf8')) as Record<string, unknown>;
        const context = JSON.parse(fs.readFileSync(paths.contextPath, 'utf8')) as Record<string, unknown>;
        const contextSha256 = fileSha256(paths.contextPath) || '';
        const validateContext = () => dependencies.assertReviewContextContractOrThrow({ taskId, reviewType, contextPath: paths.contextPath,
            reviewContext: context, preflightPath: paths.preflightPath, preflightSha256: fileSha256(paths.preflightPath),
            preflightPayload: preflight, requireStrictBindingMetadata: !!options.reviewContextPath, repoRoot });
        // A failed receipt read is normally treated as unauthenticated evidence. Open the read barrier
        // first so the reviewer sees the actual lock error and the nested receipt reads stay read-only.
        const isDelta = isPlainRecord(context.review_execution) && context.review_execution.mode === 'DELTA';
        const readReviews = <T>(read: () => T): T => isDelta
            ? withReviewArtifactReadBarrier(gateHelpers.joinOrchestratorPath(repoRoot, 'runtime/reviews'), read, { readOnly: true })
            : read();
        readReviews(validateContext);
        const reviewTreeStateSha256 = dependencies.getReviewTreeStateSha256(context);
        const reviewContent = assertSelfCheckLaunch(lane, readSelfCheckHistory(repoRoot, taskId), {
            path: paths.contextPath, sha256: contextSha256, value: context, treeStateSha256: reviewTreeStateSha256
        }, output, paths.artifactPath);
        assertReviewTreeStateFreshOrHistoricalFailure({ repoRoot, reviewContext: context, contextPath: paths.contextPath,
            gateName: 'record-review-result', allowHistoricalFailedReviewResult: false });
        const validation = readReviews(() => validateFindingsOnlyReviewOutput({ reviewContent, taskId, reviewType,
            reviewContextSha256: contextSha256, reviewTreeStateSha256: reviewTreeStateSha256 || null,
            coverageContract: context.coverage_contract as ReviewCoverageContract | null | undefined,
            reviewContext: context,
            expectedReviewExecutionContract: context.review_execution as ReviewRemediationReviewContract,
            repoRoot, evidenceSnapshotCommit: resolveReviewCoverageEvidenceSnapshotCommit(preflight),
            preflight, artifactPath: paths.artifactPath }));
        if (!validation.detected || !validation.valid || !validation.report) {
            throw new Error('Review output self-check failed:\n' +
                (validation.violations.length ? validation.violations : ['Return exactly one findings-only JSON object.'])
                    .map(violation => `- ${violation}`).join('\n'));
        }
        const disposition = evaluateReviewFindingsReportDispositionsFromPreflight(validation.report, preflight);
        const laneContract = resolveAuthenticatedReviewLaneContract({ preflight, reviewContext: context, reviewType });
        if (quiet) return;
        console.log(`REVIEW_OUTPUT_SELF_CHECK_PASSED: ${reviewType}`);
        console.log(`VerdictToken: ${disposition.blocking_count > 0 ? laneContract.failVerdict : laneContract.passVerdict}`);
        console.log(`ReviewFindingsDisposition: ${disposition.verdict}`);
        formatReviewBlockingCountLines(disposition).forEach((line) => console.log(line));
    } catch (error) {
        const diagnostic = reviewSelfCheckAccessDiagnostic(error);
        if (diagnostic) throw new Error(diagnostic, { cause: error });
        throw error;
    } finally {
        if (optionalLocks === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
        else process.env.GIT_OPTIONAL_LOCKS = optionalLocks;
    }
}
