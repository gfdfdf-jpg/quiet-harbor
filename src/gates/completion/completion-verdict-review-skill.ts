import * as fs from 'node:fs';
import * as path from 'node:path';
import { readReviewArtifactTextFile } from '../../gate-runtime/review-artifacts';
import {
    DEFAULT_REVIEW_EXECUTION_POLICY_MODE,
    type EffectiveReviewExecutionPolicyMode
} from '../../core/review-execution-policy';
import type { CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import { REVIEW_TRIVIAL_OUTPUT_THRESHOLD_MESSAGE } from '../../core/orchestration-constants';
import { toPlainRecord } from '../shared/hashing-metrics';
import { normalizePath } from '../shared/helpers';
import { resolveReviewerRoutingPolicy } from '../review/reviewer-routing';
import type { TimelineEventEntry } from './completion-evidence';
import {
    routingTelemetryMismatchViolations,
    validateReviewContextRouting,
    type ActiveReviewRuntimeIdentity
} from './completion-review-context-routing';
import { validateRequiredReviewReceipt } from './completion-review-receipt';
import {
    createEmptyReviewSkillEvidenceResult,
    getRequiredReviewKeys,
    type ReviewSkillArtifact,
    type ReviewSkillCandidatesByType,
    type ReviewSkillEvidenceResult
} from './completion-review-skill-contracts';
import {
    findRequiredReviewLane,
    readReviewCycleTimeline,
    validateReviewLaneTelemetry,
    validateUpstreamReviewOrder,
    type RequiredReviewLane,
    type ReviewCycleTimeline
} from './completion-review-skill-telemetry';
import { isTrivialReview } from './completion-verdict-findings';

function resolveTaskIdFromTimelinePath(timelinePath: string): string | null {
    const basename = path.basename(timelinePath, path.extname(timelinePath));
    return basename.trim() || null;
}

function trivialReviewViolations(key: string, artifact: ReviewSkillArtifact, timelinePath: string): string[] {
    let artifactPath = (artifact as any).path;
    if (!artifactPath && timelinePath) {
        artifactPath = path.join(path.dirname(timelinePath.replace('task-events', 'reviews')), `${path.basename(timelinePath, '.jsonl')}-${key}.md`);
    }
    if (!artifactPath || !fs.existsSync(artifactPath)) return [];
    return isTrivialReview(artifact.content || readReviewArtifactTextFile(artifactPath))
        ? [
            `Review artifact '${normalizePath(artifactPath)}' is trivial or obviously synthetic. ` +
            REVIEW_TRIVIAL_OUTPUT_THRESHOLD_MESSAGE
        ]
        : [];
}

function validateRequiredReviewArtifact(
    lane: RequiredReviewLane,
    artifact: ReviewSkillArtifact,
    timeline: ReviewCycleTimeline,
    taskId: string,
    activeIdentity: ActiveReviewRuntimeIdentity,
    repoRoot: string | null,
    result: ReviewSkillEvidenceResult
): void {
    const { key } = lane;
    if (!result.artifact_keys.includes(key)) {
        result.artifact_keys.push(key);
    }
    const reviewContext = toPlainRecord(artifact.reviewContext);
    const reviewerRouting = toPlainRecord(reviewContext?.reviewer_routing);
    if (!reviewContext || !reviewerRouting) {
        result.violations.push(
            `Required review '${key}' is missing a valid review-context artifact with reviewer_routing metadata.`
        );
    } else {
        const { receipt } = artifact;
        const routingPolicy = resolveReviewerRoutingPolicy(
            activeIdentity.executionProvider,
            activeIdentity.executionProviderSource
        );
        const contextRouting = validateReviewContextRouting(
            key,
            reviewContext,
            reviewerRouting,
            receipt?.reused_existing_review === true,
            activeIdentity,
            routingPolicy,
            result
        );
        if (receipt) {
            result.violations.push(...validateRequiredReviewReceipt({
                lane, artifact, receipt, reviewContext, contextRouting, routingPolicy, timeline, taskId, repoRoot
            }));
        }
        result.violations.push(...routingTelemetryMismatchViolations(lane, contextRouting, receipt?.task_id));
    }
    result.violations.push(...trivialReviewViolations(key, artifact, timeline.path));
}

/**
 * Validate review-skill evidence for code-changing tasks.
 * When code changed but the review-gate artifact does not carry evidence
 * of actual review-skill invocations (review_checks with non-NOT_REQUIRED verdicts),
 * the completion gate fails.
 */
export function validateReviewSkillEvidence(
    events: TimelineEventEntry[],
    requiredReviews: Record<string, unknown>,
    reviewArtifacts: Record<string, ReviewSkillArtifact>,
    codeChanged: boolean,
    timelinePath: string,
    sourceOfTruth: string | null = null,
    canonicalSourceOfTruth: string | null = null,
    executionProviderSource: string | null = null,
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode = DEFAULT_REVIEW_EXECUTION_POLICY_MODE,
    repoRoot: string | null = null,
    reviewSkillCandidatesByType: ReviewSkillCandidatesByType | null = null,
    reviewDependencyGraph: CompiledReviewDependencyGraph | null = null
): ReviewSkillEvidenceResult {
    const result = createEmptyReviewSkillEvidenceResult();
    if (!codeChanged) return result;

    const timeline = readReviewCycleTimeline(events, timelinePath);
    const taskId = resolveTaskIdFromTimelinePath(timeline.normalizedPath) || '';
    const lanes = getRequiredReviewKeys(requiredReviews).map((key) => findRequiredReviewLane(timeline, key));
    if (lanes.length > 0 && timeline.reviewPhaseSequence == null) {
        result.violations.push(
            `Task timeline '${timeline.normalizedPath}' is missing REVIEW_PHASE_STARTED. ` +
            'Required review skills must be prepared before review gate completion.'
        );
    }

    for (const lane of lanes) {
        validateReviewLaneTelemetry(lane, reviewSkillCandidatesByType?.[lane.key] || [], timeline, result);
    }
    result.violations.push(...validateUpstreamReviewOrder(
        lanes, timeline, taskId, requiredReviews, reviewExecutionPolicyMode, reviewDependencyGraph
    ));

    const activeIdentity: ActiveReviewRuntimeIdentity = {
        canonicalSourceOfTruth,
        executionProvider: sourceOfTruth,
        executionProviderSource
    };
    for (const lane of lanes) {
        const artifact = reviewArtifacts[lane.key];
        if (!artifact) {
            result.violations.push(
                `Code-changing task is missing review artifact for required review '${lane.key}'. ` +
                'Review skill must be invoked and produce a review artifact before completion.'
            );
            continue;
        }
        validateRequiredReviewArtifact(lane, artifact, timeline, taskId, activeIdentity, repoRoot, result);
    }
    return result;
}
