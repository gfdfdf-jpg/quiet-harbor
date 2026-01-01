import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import {
    readReviewArtifactFileSha256,
    readReviewArtifactFileSnapshot,
    readReviewArtifactJsonFile
} from '../../gate-runtime/review-artifacts';
import * as gateHelpers from '../shared/helpers';
import { reviewContextLaneScopeMatchesCurrentPreflight } from '../scope/domain-scope-fingerprints';
import { REVIEW_CONTRACTS, validateReviewArtifactGateEligibility } from '../required-reviews/required-reviews-check';
import { resolveCanonicalReviewContextPath } from '../review-context/review-context-paths';
import {
    parseJsonReviewFindingsArtifact,
    reviewContextRequiresFindingsOnlyArtifact,
    resolveReviewFindingsArtifactVerdictToken,
    validateReviewFindingsContract
} from './review-findings-artifact-verdict';
import { isEmptyReviewCoverageContract, type ReviewCoverageContract } from './review-coverage-ledger';
import type { ReviewRemediationReviewContract } from '../review-remediation/review-remediation-review-contract';
import { resolveRuntimeReviewerIdentity, type RuntimeReviewerIdentity } from './reviewer-routing';
import type { ReviewDependencyTimelineEvent } from './review-dependencies';
import {
    blockedDependencyStatus,
    resolveValidatedUpstreamReviewDependencyStatus,
    type ReviewDependencyStatus
} from './review-dependency-status';

function resolveReviewFailToken(reviewType: string): string | null {
    const passToken = REVIEW_CONTRACTS.find(([candidate]) => candidate === reviewType)?.[1] || null;
    if (!passToken) {
        return null;
    }
    return passToken.replace(/\bPASSED\b/g, 'FAILED');
}

function resolveReviewContextPath(
    preflightPath: string,
    reviewType: string,
    recordedReviewEvent: ReviewDependencyTimelineEvent
): string {
    const explicitPath = gateHelpers.normalizePath(
        recordedReviewEvent.details?.review_context_path ?? recordedReviewEvent.details?.reviewContextPath
    );
    const reviewsRoot = path.dirname(preflightPath);
    const taskId = path.basename(preflightPath, path.extname(preflightPath)).replace(/-preflight$/, '');
    return resolveCanonicalReviewContextPath({
        reviewsRoot,
        taskId,
        reviewType,
        explicitPath
    });
}

export function resolveRepoRootFromPreflightPath(preflightPath: string): string {
    return path.resolve(path.dirname(preflightPath), '..', '..', '..');
}

function getReviewTreeStateSha256(reviewContext: Record<string, unknown>): string | null {
    const treeState = reviewContext.tree_state
        && typeof reviewContext.tree_state === 'object'
        && !Array.isArray(reviewContext.tree_state)
        ? reviewContext.tree_state as Record<string, unknown>
        : null;
    return typeof treeState?.tree_state_sha256 === 'string'
        ? treeState.tree_state_sha256.trim().toLowerCase() || null
        : null;
}

function readUpstreamArtifact(artifactPath: string): Buffer {
    const artifactSnapshot = readReviewArtifactFileSnapshot(artifactPath);
    if (!artifactSnapshot.active) {
        return fs.readFileSync(artifactPath);
    }
    if (!artifactSnapshot.valid || !artifactSnapshot.content) {
        throw new Error('review artifact snapshot unavailable');
    }
    return artifactSnapshot.content;
}

/** The upstream report and the receipt that vouches for its exact bytes, or the status that blocks on them. */
function readReceiptBoundUpstreamArtifact(artifactPath: string, taskId: string, reviewType: string) {
    let artifactBuffer: Buffer;
    try {
        artifactBuffer = readUpstreamArtifact(artifactPath);
    } catch {
        return {
            blocked: blockedDependencyStatus(
                reviewType,
                'missing_upstream_pass',
                `missing or unreadable review artifact at ${gateHelpers.normalizePath(artifactPath)}`
            )
        };
    }
    const receiptPath = artifactPath.replace(/\.md$/, '-receipt.json');
    let receipt: ReviewReceipt;
    try {
        receipt = readReviewArtifactJsonFile(receiptPath) as ReviewReceipt;
    } catch {
        return {
            blocked: blockedDependencyStatus(
                reviewType,
                'missing_receipt',
                `missing or invalid review receipt JSON at ${gateHelpers.normalizePath(receiptPath)}`
            )
        };
    }
    const stale = (reason: string) => ({ blocked: blockedDependencyStatus(reviewType, 'stale_freshness', reason) });
    if (receipt.task_id !== taskId) {
        return stale(`review receipt belongs to task '${receipt.task_id || 'unknown'}'`);
    }
    if (receipt.review_type !== reviewType) {
        return stale(`review receipt type is '${receipt.review_type || 'unknown'}'`);
    }

    const content = artifactBuffer.toString('utf8');
    const verifiedArtifactSnapshot = readReviewArtifactFileSnapshot(artifactPath);
    const sha256 = verifiedArtifactSnapshot.active
        ? (verifiedArtifactSnapshot.valid ? verifiedArtifactSnapshot.sha256 : null)
        : createHash('sha256').update(artifactBuffer).digest('hex').trim().toLowerCase();
    if (!sha256) {
        return stale('review artifact changed or became unreadable during verification');
    }
    if (String(receipt.review_artifact_sha256 || '').trim().toLowerCase() !== sha256) {
        return stale('review artifact hash no longer matches its receipt');
    }
    return { blocked: null, content, sha256, receipt };
}

/** Why the upstream report carries no usable PASS, or null. Active findings are judged later by the full validation. */
function getUpstreamVerdictRejection(options: {
    taskId: string;
    reviewType: string;
    artifactContent: string;
    reviewContext: Record<string, unknown>;
    reviewContextSha256: string | null;
}): string | null {
    const { taskId, reviewType, artifactContent, reviewContext, reviewContextSha256 } = options;
    const passToken = REVIEW_CONTRACTS.find(([candidate]) => candidate === reviewType)?.[1] || null;
    const failToken = resolveReviewFailToken(reviewType);
    if (reviewContextRequiresFindingsOnlyArtifact(reviewContext)) {
        const coverageContract = reviewContext.coverage_contract as ReviewCoverageContract | null | undefined;
        const findingsReport = isEmptyReviewCoverageContract(coverageContract)
            ? validateReviewFindingsContract({
                content: artifactContent,
                expectedTaskId: taskId,
                expectedReviewType: reviewType,
                expectedReviewContextSha256: reviewContextSha256,
                expectedTreeStateSha256: getReviewTreeStateSha256(reviewContext),
                coverageContract,
                expectedReviewExecutionContract: reviewContext.review_execution as ReviewRemediationReviewContract | undefined
            }).report
            : parseJsonReviewFindingsArtifact(artifactContent, undefined, coverageContract);
        return findingsReport ? null : `review artifact verdict is 'missing' instead of '${passToken || 'unknown'}'`;
    }
    const reviewVerdict = resolveReviewFindingsArtifactVerdictToken({
        content: artifactContent,
        passToken,
        failToken,
        reviewType,
        expectedTaskId: taskId,
        expectedReviewContextSha256: reviewContextSha256,
        expectedTreeStateSha256: getReviewTreeStateSha256(reviewContext),
        coverageContract: reviewContext.coverage_contract as ReviewCoverageContract | null | undefined
    });
    if (failToken && reviewVerdict === failToken) {
        return `upstream review failed with '${failToken}'; fix implementation and rerun compile plus ` +
            `'${reviewType}' review before launching dependent reviews`;
    }
    return passToken && reviewVerdict === passToken
        ? null
        : `review artifact verdict is '${reviewVerdict || 'missing'}' instead of '${passToken || 'unknown'}'`;
}

export function assessUpstreamReviewDependencyStatus(options: {
    taskId: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    preflightHashSha256: string | null;
    latestRecordedReviewByType: ReadonlyMap<string, ReviewDependencyTimelineEvent>;
    latestAnyRecordedReviewByType?: ReadonlyMap<string, ReviewDependencyTimelineEvent>;
    upstreamReviewType: string;
    timelineEvents?: readonly ReviewDependencyTimelineEvent[];
    taskModePath?: string | null;
    runtimeReviewerIdentity?: RuntimeReviewerIdentity | null;
}): ReviewDependencyStatus {
    const currentCycleRecordedEvent = options.latestRecordedReviewByType.get(options.upstreamReviewType) ?? null;
    const recordedEvent = currentCycleRecordedEvent
        ?? options.latestAnyRecordedReviewByType?.get(options.upstreamReviewType)
        ?? null;
    if (!recordedEvent) {
        return blockedDependencyStatus(
            options.upstreamReviewType,
            'missing_upstream_pass',
            'no REVIEW_RECORDED evidence after the latest COMPILE_GATE_PASSED'
        );
    }

    const artifactPath = path.join(path.dirname(options.preflightPath), `${options.taskId}-${options.upstreamReviewType}.md`);
    const artifact = readReceiptBoundUpstreamArtifact(artifactPath, options.taskId, options.upstreamReviewType);
    if (artifact.blocked) {
        return artifact.blocked;
    }

    const reviewContextPath = resolveReviewContextPath(
        options.preflightPath,
        options.upstreamReviewType,
        recordedEvent
    );
    let reviewContext: Record<string, unknown>;
    try {
        reviewContext = readReviewArtifactJsonFile(reviewContextPath) as Record<string, unknown>;
    } catch {
        return blockedDependencyStatus(
            options.upstreamReviewType,
            'missing_context',
            `missing or invalid review-context artifact at ${gateHelpers.normalizePath(reviewContextPath)}`
        );
    }
    const reviewContextSha256 = String(readReviewArtifactFileSha256(reviewContextPath) || '').trim().toLowerCase() || null;
    const verdictRejection = getUpstreamVerdictRejection({
        taskId: options.taskId,
        reviewType: options.upstreamReviewType,
        artifactContent: artifact.content,
        reviewContext,
        reviewContextSha256
    });
    if (verdictRejection) {
        return blockedDependencyStatus(options.upstreamReviewType, 'missing_upstream_pass', verdictRejection);
    }
    const domainScopeCurrent = reviewContextLaneScopeMatchesCurrentPreflight(
        options.upstreamReviewType,
        reviewContext,
        options.preflightPayload
    );
    const receiptPreflightMatchesCurrent = String(artifact.receipt.preflight_sha256 || '').trim().toLowerCase()
        === String(options.preflightHashSha256 || '').trim().toLowerCase();
    if (!receiptPreflightMatchesCurrent && !domainScopeCurrent) {
        return blockedDependencyStatus(
            options.upstreamReviewType,
            'stale_freshness',
            'review receipt is not bound to the current preflight artifact and review-context lane-domain evidence is not current'
        );
    }
    if (!currentCycleRecordedEvent) {
        return blockedDependencyStatus(
            options.upstreamReviewType,
            'missing_upstream_pass',
            domainScopeCurrent
                ? 'historical review-context lane-domain evidence is current, but current-cycle REVIEW_RECORDED reuse telemetry is required before dependent reviews'
                : 'no current-cycle REVIEW_RECORDED evidence and historical review-context lane-domain evidence is not current'
        );
    }

    const repoRoot = resolveRepoRootFromPreflightPath(options.preflightPath);
    const runtimeIdentity = options.runtimeReviewerIdentity || resolveRuntimeReviewerIdentity({
        repoRoot,
        taskId: options.taskId,
        taskModePath: String(options.taskModePath || '').trim()
    });
    const validation = validateReviewArtifactGateEligibility({
        resolvedTaskId: options.taskId,
        reviewKey: options.upstreamReviewType,
        required: true,
        preflightPath: options.preflightPath,
        preflightSha256: options.preflightHashSha256,
        preflightPayload: options.preflightPayload,
        canonicalSourceOfTruth: runtimeIdentity.canonical_source_of_truth,
        executionProvider: runtimeIdentity.execution_provider,
        executionProviderSource: runtimeIdentity.execution_provider_source,
        reviewArtifact: {
            path: artifactPath,
            content: artifact.content,
            reviewContext,
            reviewContextPath,
            reviewContextSha256,
            artifactSha256: artifact.sha256,
            receipt: artifact.receipt
        },
        allowLaneDomainPreflightBinding: false,
        requireFindingsDispositionEvidence: false,
        timelineEvents: options.timelineEvents,
        repoRoot
    });
    return resolveValidatedUpstreamReviewDependencyStatus(options.upstreamReviewType, validation);
}
