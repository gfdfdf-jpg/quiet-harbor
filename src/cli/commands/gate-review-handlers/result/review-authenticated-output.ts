import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { quoteCommandValue } from '../../../../core/command-quoting';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, signedTaskHistoryEvents } from '../../../../gate-runtime/task-events';
import { withTaskTimelineFileReadSnapshot } from '../../../../gate-runtime/timeline/task-timeline-read-snapshot';
import {
    computeRawReviewOutputSha256,
    computeReviewFindingsSemanticFingerprint,
    getReviewOutputCorrectionArtifactPath,
    readReviewOutputCorrectionArtifact
} from '../../../../gates/review/review-output-correction';
import { readBoundReviewerOutput, restoreReviewerOutput } from '../../../../gates/review/review-output-copy';
import { parseReviewReportJson } from '../../../../gates/review/review-report-json';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { buildGateCommandPrefix } from '../../gate-flows/task-mode/task-mode-command-format';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { resolveReviewerLaunchArtifactPathForWrite } from '../launch/review-artifact-path-support';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { isCompletedReviewerLaunchAttemptConsumed } from '../launch/reviewer-handoff-support';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import {
    findCompletedReviewerLaunchAttempt,
    getReviewTaskTimelinePath,
    normalizeArtifactPathForComparison
} from './review-launch-history';
import { resolveReviewOutputInput, type ResolvedReviewOutputInput } from './review-output-input';

/** What the completed launch proves about the reviewer output. A null digest means a legacy launch without that proof. */
interface CompletedReviewerOutput {
    sha256: string | null;
    lost: boolean;
    authenticatedMtimeUtc?: string;
    authenticatedMtimeMs?: number;
    authenticatedOutputPath?: string;
}

interface BoundReviewLane { repoRoot: string; taskId: string; reviewType: string }

function parseReport(content: string): unknown {
    try { return parseReviewReportJson(content); } catch { return undefined; }
}

/** Transport may change the byte order mark, line endings or JSON layout. Any other difference is another report. */
function isSameReport(left: string, right: string): boolean {
    const text = (content: string) => content.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim();
    if (text(left) === text(right)) return true;
    const report = parseReport(left);
    return report !== undefined && isDeepStrictEqual(report, parseReport(right));
}

const DIGEST_MISMATCH = 'Completed reviewer output does not match its authenticated digest. Run next-step for recovery.';

/**
 * A readable different report in the bound file is the reviewer's own later version. It is neither overwritten nor
 * accepted, and it also withdraws the bound one: the digest mismatch repeats the review. Only a damaged file is restored.
 */
function isBoundFileRewritten(bound: BoundReviewLane & { outputPath: string; sha256: string }): boolean {
    const present = fs.existsSync(bound.outputPath) ? fs.readFileSync(bound.outputPath, 'utf8') : '';
    if (computeRawReviewOutputSha256(present) === bound.sha256 || parseReport(present) === undefined) return false;
    const original = readBoundReviewerOutput(bound);
    return original !== null && !isSameReport(present, original);
}

function buildDifferentReportError(lane: BoundReviewLane, submitted: string, bound: { sha256: string; path: string }): Error {
    const boundPath = gateHelpers.normalizePath(path.relative(lane.repoRoot, bound.path));
    const restart = [
        `${buildGateCommandPrefix(lane.repoRoot)} gate restart-review-cycle`,
        `--task-id ${quoteCommandValue(lane.taskId)}`,
        `--preflight-path ${quoteCommandValue(gateHelpers.normalizePath(path.relative(lane.repoRoot,
            gateHelpers.joinOrchestratorPath(lane.repoRoot, `runtime/reviews/${lane.taskId}-preflight.json`))))}`,
        `--review-type ${quoteCommandValue(lane.reviewType)} --review-evidence-only --repo-root "."`
    ].join(' ');
    return new Error(
        `The submitted '${lane.reviewType}' report differs from the report the completed launch bound `
        + `(submitted SHA-256 ${computeRawReviewOutputSha256(submitted)}, bound SHA-256 ${bound.sha256}). `
        + 'Nothing was recorded, and Garda does not choose between two reports. '
        + `If the reviewer stands by the bound report, submit it unchanged with --review-output-path ${quoteCommandValue(boundPath)}; `
        + 'if it is then rejected, the same reviewer corrects it through the route next-step prints. '
        + `If the reviewer retracted the bound report, repeat only this review with a fresh reviewer: ${restart}`
    );
}

/** An open correction package of this launch asks for changed bytes, so the bound ones no longer decide. */
function isCorrectionPending(launch: Record<string, unknown>, lane: {
    taskId: string; reviewType: string; reviewArtifactPath: string; reviewerIdentity: string; contextSha256: string;
}): boolean {
    const correctionPath = getReviewOutputCorrectionArtifactPath(lane.reviewArtifactPath);
    if (!fs.existsSync(correctionPath)) return false;
    const { artifact, violations } = readReviewOutputCorrectionArtifact(correctionPath);
    return violations.length === 0 && artifact?.state === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
        && artifact.task_id === lane.taskId && artifact.review_type === lane.reviewType
        && artifact.binding.reviewer_identity === lane.reviewerIdentity
        && artifact.binding.reviewer_attempt_id === getStringField(launch, 'reviewer_launch_attempt_id')
        && artifact.binding.review_context_sha256 === lane.contextSha256;
}

/**
 * The read-only counterpart of the recording: the report text it would record for this completed launch. It refuses
 * whatever the recording refuses, so a passed self-check never precedes a substituted or rejected report.
 */
export function resolveCheckedReportContent(lane: BoundReviewLane & {
    launch: Record<string, unknown>; reviewArtifactPath: string; contextSha256: string; submitted: ResolvedReviewOutputInput;
}): string {
    const { launch, submitted } = lane;
    const sha256 = getStringField(launch, 'review_output_sha256').toLowerCase();
    const boundPath = getStringField(launch, 'review_output_path');
    const reviewerIdentity = getStringField(launch, 'reviewer_identity');
    if (!/^[a-f0-9]{64}$/u.test(sha256) || isCorrectionPending(launch, { ...lane, reviewerIdentity })) return submitted.reviewContent;
    const outputPath = boundPath ? gateHelpers.resolvePathInsideRepo(boundPath, lane.repoRoot, { allowMissing: true }) : null;
    if (outputPath && isBoundFileRewritten({ ...lane, outputPath, sha256 })) throw new Error(DIGEST_MISMATCH);
    if (computeRawReviewOutputSha256(submitted.reviewContent) === sha256) return submitted.reviewContent;
    const bound = outputPath ? readBoundReviewerOutput({ ...lane, outputPath, sha256 }) : null;
    if (!outputPath || bound === null) throw new Error(DIGEST_MISMATCH);
    // The caller accepts only the bound file as a path; not rewritten, it is damaged and restored by the recording.
    if (submitted.reviewOutputMode === 'stdin' && !isSameReport(submitted.reviewContent, bound)) {
        throw buildDifferentReportError(lane, submitted.reviewContent, { sha256, path: outputPath });
    }
    return bound;
}

/** The launch artifact is authenticated by the completed event, not by the disposable copy. */
export function restoreCompletedReviewerOutput(options: {
    repoRoot: string; taskId: string; reviewType: string; contextPath: string;
    reviewArtifactPath: string; reviewerIdentity: string; requestedOutputPath: string;
}): CompletedReviewerOutput | null {
    const timelinePath = getReviewTaskTimelinePath(options.repoRoot, options.taskId);
    return withTaskTimelineFileReadSnapshot(timelinePath, () => {
    const authenticatedHistory = isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timelinePath, options.taskId).status);
    // An unauthenticated history is refused below; reading all its events keeps that refusal for a digest-bound launch.
    const allEvents = readDependencyTimelineEvents(timelinePath, { fromSnapshot: true });
    const events = authenticatedHistory ? signedTaskHistoryEvents(allEvents) : allEvents;
    const contextSha256 = fileSha256(options.contextPath) || '';
    const invocation = [...events].reverse().find(event => event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
        && getStringField(event.details || {}, 'task_id') === options.taskId
        && getStringField(event.details || {}, 'review_type').toLowerCase() === options.reviewType
        && getStringField(event.details || {}, 'reviewer_identity') === options.reviewerIdentity
        && getStringField(event.details || {}, 'review_context_sha256').toLowerCase() === contextSha256);
    const launchPathValue = getStringField(invocation?.details || {}, 'reviewer_launch_artifact_path');
    if (!launchPathValue) return null;
    const launchPath = resolveReviewerLaunchArtifactPathForWrite({ ...options, artifactPathValue: launchPathValue });
    if (!fs.existsSync(launchPath)) return null;
    let launch: Record<string, unknown>;
    try { launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as Record<string, unknown>; } catch { return null; }
    const sha256 = getStringField(launch, 'review_output_sha256').toLowerCase();
    const hasOutputDigest = /^[a-f0-9]{64}$/u.test(sha256);
    const launchHash = fileSha256(launchPath) || '';
    const completion = findCompletedReviewerLaunchAttempt(events, launch, launchPath, launchHash);
    if (!completion || completion.task_id !== options.taskId || completion.actor !== 'orchestrator' || completion.outcome !== 'INFO'
        || getStringField(invocation?.details || {}, 'reviewer_launch_artifact_sha256').toLowerCase() !== launchHash
        || isCompletedReviewerLaunchAttemptConsumed(events, launch)
        || !authenticatedHistory) {
        if (hasOutputDigest) throw new Error('Cannot authenticate the completed reviewer output binding. Run next-step for recovery.');
        return null;
    }
    if (isCorrectionPending(launch, { ...options, contextSha256 })) return null;
    if (!hasOutputDigest) return { sha256: null, lost: false }; // A legacy completed launch has no byte-authentication proof.
    return matchCompletedReviewerOutput({ ...options, launch, sha256 });
    });
}

/** Compare the requested output with the digest-bound one and restore a changed bound output from its verified copy. */
function matchCompletedReviewerOutput(options: {
    repoRoot: string; taskId: string; reviewType: string; requestedOutputPath: string;
    launch: Record<string, unknown>; sha256: string;
}): CompletedReviewerOutput {
    const { launch, sha256 } = options;
    const boundPath = getStringField(launch, 'review_output_path');
    const requested = options.requestedOutputPath
        ? gateHelpers.resolvePathInsideRepo(options.requestedOutputPath, options.repoRoot, { allowMissing: true }) : null;
    const bound = boundPath ? gateHelpers.resolvePathInsideRepo(boundPath, options.repoRoot, { allowMissing: true }) : null;
    const sourceMtimeUtc = getStringField(launch, 'review_output_source_mtime_utc');
    const sourceMtimeMs = launch.review_output_source_mtime_ms;
    const authenticatedMtime = Number.isFinite(Date.parse(sourceMtimeUtc))
        && typeof sourceMtimeMs === 'number' && Number.isFinite(sourceMtimeMs)
        ? { authenticatedMtimeUtc: sourceMtimeUtc, authenticatedMtimeMs: sourceMtimeMs } : null;
    if (bound && isBoundFileRewritten({ ...options, outputPath: bound, sha256 })) return { sha256, lost: true };
    if (!requested || !bound || normalizeArtifactPathForComparison(requested) !== normalizeArtifactPathForComparison(bound)) {
        // Stdin or another path may carry transport-changed bytes (CRLF, a stripped or added newline). The bound
        // output, intact or restored from its verified copy, still holds the bytes the completed launch authenticated.
        // The caller restores it only when the submitted bytes do not match.
        return bound && (!!authenticatedMtime || fileSha256(bound) === sha256)
            ? { sha256, lost: false, ...authenticatedMtime, authenticatedOutputPath: bound } : { sha256, lost: false };
    }
    const presentHash = fileSha256(bound);
    if (presentHash === sha256) return { sha256, lost: false, ...authenticatedMtime };
    if (!authenticatedMtime) return { sha256, lost: true };
    const restored = restoreReviewerOutput({ ...options, outputPath: bound, sha256 });
    return { sha256, lost: restored === 'lost', ...(restored !== 'lost' ? authenticatedMtime : {}) };
}

/** Read the submitted output, or the bytes the completed launch authenticated when transport changed the submitted copy. */
export async function readAuthenticatedReviewOutput(input: {
    options: ParsedOptionsRecord;
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    readStdin: () => Promise<string>;
    completedOutput: CompletedReviewerOutput | null;
}): Promise<{
    reviewOutput: ResolvedReviewOutputInput;
    completedOutput: CompletedReviewerOutput | null;
    submittedOutputMode: ResolvedReviewOutputInput['reviewOutputMode'];
}> {
    const { options, repoRoot, reviewsRoot, taskId, reviewType, readStdin } = input;
    let completedOutput = input.completedOutput;
    let reviewOutput = await resolveReviewOutputInput(
        options, repoRoot, reviewsRoot, taskId, reviewType, readStdin, completedOutput !== null
    );
    const authenticatedOutputPath = completedOutput?.authenticatedOutputPath;
    const authenticatedSha256 = completedOutput?.sha256 || '';
    const submittedOutputMode = reviewOutput.reviewOutputMode;
    const submittedMatches = computeRawReviewOutputSha256(reviewOutput.reviewContent) === authenticatedSha256;
    // Compare before anything is restored: a refused submission changes no file.
    const boundContent = authenticatedOutputPath && !submittedMatches ? readBoundReviewerOutput(
        { repoRoot, taskId, reviewType, outputPath: authenticatedOutputPath, sha256: authenticatedSha256 }) : null;
    if (authenticatedOutputPath && boundContent !== null && !isSameReport(reviewOutput.reviewContent, boundContent)) {
        throw buildDifferentReportError({ repoRoot, taskId, reviewType }, reviewOutput.reviewContent,
            { sha256: authenticatedSha256, path: authenticatedOutputPath });
    }
    if (authenticatedOutputPath && !submittedMatches
        && (fileSha256(authenticatedOutputPath) === authenticatedSha256 || (!!completedOutput?.authenticatedMtimeUtc
            && restoreReviewerOutput({ repoRoot, taskId, reviewType, outputPath: authenticatedOutputPath, sha256: authenticatedSha256 }) !== 'lost'))) {
        // Record the completed launch's authenticated bytes, not the submitted copy; they are re-hashed by the caller.
        reviewOutput = await resolveReviewOutputInput({ ...options, reviewOutputStdin: false, reviewOutputPath: authenticatedOutputPath },
            repoRoot, reviewsRoot, taskId, reviewType, readStdin, true);
    } else if (authenticatedOutputPath && completedOutput) {
        completedOutput = { sha256: completedOutput.sha256, lost: false };
    }
    if (completedOutput?.authenticatedMtimeUtc) reviewOutput.reviewOutputSourceMtimeUtc = completedOutput.authenticatedMtimeUtc;
    return { reviewOutput, completedOutput, submittedOutputMode };
}

export type UntrustedOutputReason = 'unpinned_legacy_findings' | 'digest_mismatch';

/** Why the bytes to record cannot be credited to the completed launch, or null when they can. */
export function resolveUntrustedOutputReason(
    completedOutput: CompletedReviewerOutput | null,
    reviewContent: string,
    expectsFindingsReport: boolean
): UntrustedOutputReason | null {
    if (!completedOutput) {
        return null;
    }
    if (completedOutput.sha256 === null) {
        return (expectsFindingsReport || !reviewContent.trim()) && !computeReviewFindingsSemanticFingerprint(reviewContent)
            ? 'unpinned_legacy_findings'
            : null;
    }
    return completedOutput.lost || computeRawReviewOutputSha256(reviewContent) !== completedOutput.sha256
        ? 'digest_mismatch'
        : null;
}
