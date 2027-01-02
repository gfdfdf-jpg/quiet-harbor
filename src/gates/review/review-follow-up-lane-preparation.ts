import * as path from 'node:path';
import { pendingFollowUps } from './review-related-findings';

import { isReviewFindingsFollowUpTaskId } from '../../core/task-ids';
import { readPendingDeltaFollowUps } from '../next-step/next-step-review-artifact-readers';
import { fileSha256, joinOrchestratorPath } from '../shared/helpers';
import type { ReviewFindingsDispositionArtifact } from './review-findings-disposition-artifact';
import {
    validateReviewFindingsValidationArtifact,
    type ReviewFindingsValidationArtifact,
    type ReviewFindingsValidationArtifactCheckResult
} from './review-findings-validation-artifact';
import {
    parseDispositionArtifact,
    validateDispositionArtifactShape,
    validateDispositionInventoryCompleteness,
    validateValidationInventoryShape
} from './review-follow-up-disposition-validation';
import { readJsonFile, resolveInputPathInsideRepo } from './review-follow-up-input-files';
import {
    resolveFollowUpLaneTarget,
    type FollowUpLaneTarget,
    type MaterializeReviewFindingsFollowUpTasksOptions
} from './review-follow-up-lane-target';
import { resolveFollowUpMaterializationContext } from './review-follow-up-materialization-context';
import {
    buildBlockedResult,
    buildMaterializationItems,
    hasFixNowMaterializationItems,
    type FollowUpLaneEvidence,
    type ReviewFindingsFollowUpTaskMaterializationResult
} from './review-follow-up-materialization-result';
import { buildObligations, type ReviewFindingsFollowUpTaskMaterializationItem } from './review-follow-up-obligations';
import type { FollowUpMaterializationContext, FollowUpQueueLane } from './review-follow-up-queue-rows';
import { inspectGroupedRequiredReviews } from './review-follow-up-required-reviews';
import {
    deriveReceiptPath,
    validateDispositionClosurePolicyBinding,
    validateGroupedSourceCycleEvidence,
    validateReceiptEvidence
} from './review-follow-up-source-evidence';

export interface PreparedFollowUpLane extends FollowUpQueueLane {
    suppressDiagnostic: boolean;
    taskId: string;
    dispositionArtifactPath: string;
    validationArtifactPath: string;
    validationArtifact: ReviewFindingsValidationArtifact;
    receiptPath: string | null;
    materializationContext: FollowUpMaterializationContext;
    baseItems: ReviewFindingsFollowUpTaskMaterializationItem[];
}

type FollowUpLanePreparation =
    | { blocked: ReviewFindingsFollowUpTaskMaterializationResult; lane: null }
    | { blocked: null; lane: PreparedFollowUpLane };

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function collectSourceViolations(params: {
    repoRoot: string;
    target: FollowUpLaneTarget;
    disposition: ReviewFindingsDispositionArtifact;
    validation: ReviewFindingsValidationArtifactCheckResult;
    receiptPath: string | null;
    receipt: Record<string, unknown> | null;
    receiptViolations: readonly string[];
    materializationContext: FollowUpMaterializationContext;
}): string[] {
    const { repoRoot, disposition, materializationContext } = params;
    const { reviewsRoot, taskId, reviewType } = params.target;
    const validationArtifact = params.validation.artifact;
    const canonicalReviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const canonicalGrouped = path.resolve(reviewsRoot) !== path.resolve(canonicalReviewsRoot)
        && resolveFollowUpMaterializationContext(repoRoot, canonicalReviewsRoot, taskId).mode === 'grouped_by_parent';
    const closurePolicyViolations = validateDispositionClosurePolicyBinding(
        disposition, materializationContext.review_follow_up_task_closure_policy
    );
    const groupedSourceCycleViolations = validationArtifact
        ? validateGroupedSourceCycleEvidence({
            repoRoot, reviewsRoot, taskId, reviewType, materializationContext, validationArtifact,
            receipt: params.receipt, receiptPath: params.receiptPath
        })
        : [];
    const validationInventoryViolations = validationArtifact
        ? validateValidationInventoryShape(validationArtifact)
        : [];
    const dispositionInventoryViolations = validationArtifact && validationInventoryViolations.length === 0
        ? validateDispositionInventoryCompleteness({ disposition, validation: validationArtifact })
        : [];
    const violations = [
        ...params.validation.violations,
        ...validationInventoryViolations,
        ...dispositionInventoryViolations,
        ...params.receiptViolations,
        ...closurePolicyViolations,
        ...groupedSourceCycleViolations,
        ...(canonicalGrouped ? ['Grouped follow-up publication requires the canonical reviews root.'] : [])
    ];
    if (validationArtifact && validationArtifact.validation_result.status !== 'accepted') {
        violations.push(
            `Review findings validation artifact status must be accepted before follow-up materialization; ` +
            `found ${validationArtifact.validation_result.status}.`
        );
    }
    if (validationArtifact && validationArtifact.validation_result.accepted !== true) {
        violations.push('Review findings validation artifact accepted flag must be true before follow-up materialization.');
    }
    // Lanes rejected before queue admission still report their review-readiness blockers.
    if ((violations.length > 0 || disposition.summary.fix_now_count > 0)
        && disposition.items.some(item => item.action === 'create_follow_up')) {
        violations.push(...inspectGroupedRequiredReviews({
            repoRoot, reviewsRoot, taskId, reviewTypes: [reviewType], materializationContext
        }).violations);
    }
    return violations;
}

function descendantViolation(
    taskId: string, closurePolicy: FollowUpMaterializationContext['review_follow_up_task_closure_policy']
): string | null {
    if (!isReviewFindingsFollowUpTaskId(taskId)) return null;
    if (!closurePolicy.eligible || !closurePolicy.valid) {
        return `Legacy review follow-up task '${taskId}' has no valid explicit closure-policy provenance; ` +
            'nested follow-up materialization remains fail-closed after receipt, context, and tree evidence validation.';
    }
    return closurePolicy.forbid_child_tasks
        ? `Frozen review follow-up task closure policy forbids child tasks for '${taskId}'; ` +
            'every would-be descendant remains an explicit current-task remediation blocker.'
        : null;
}

type LaneSources =
    | { lane: null; evidence: FollowUpLaneEvidence; violations: readonly string[] }
    | {
        lane: Omit<PreparedFollowUpLane, 'obligations' | 'baseItems'>;
        disposition: ReviewFindingsDispositionArtifact;
        receipt: Record<string, unknown> | null;
    };

/** Reads and validates one lane's evidence. A refusal carries exactly the evidence reached before it. */
function readLaneSources(
    repoRoot: string, options: MaterializeReviewFindingsFollowUpTasksOptions, suppressDiagnostic: boolean
): LaneSources {
    const { target, violation } = resolveFollowUpLaneTarget(repoRoot, options);
    const { reviewsRoot, taskId, reviewType, artifactPath, dispositionArtifactPath } = target;
    let evidence: FollowUpLaneEvidence = {
        suppressDiagnostic, taskId, reviewType, artifactPath, dispositionArtifactPath,
        dispositionArtifactSha256: null, dispositionResultSha256: null,
        validationArtifactPath: null, validationArtifactSha256: null, validationResultSha256: null, validationArtifact: null,
        receiptPath: null, receiptSha256: null
    };
    const refused = (violations: readonly string[]): LaneSources => ({ lane: null, evidence, violations });
    if (violation !== null) return refused([violation]);

    const dispositionRead = readJsonFile(dispositionArtifactPath, 'Review findings disposition artifact');
    const dispositionArtifactSha256 = fileSha256(dispositionArtifactPath);
    const disposition = dispositionRead.value ? parseDispositionArtifact(dispositionRead.value) : null;
    const shapeViolations = disposition
        ? validateDispositionArtifactShape({ artifact: disposition, artifactPath: dispositionArtifactPath, taskId, reviewType })
        : ['Review findings disposition artifact has invalid shape.'];
    const dispositionViolations = [
        ...dispositionRead.violations,
        ...(dispositionRead.value ? shapeViolations : [])
    ];
    evidence = {
        ...evidence,
        dispositionArtifactSha256,
        dispositionResultSha256: disposition?.disposition_result_sha256 || null,
        validationArtifactPath: disposition?.source_validation.artifact_path || null,
        validationArtifactSha256: disposition?.source_validation.artifact_sha256 || null,
        validationResultSha256: disposition?.source_validation.validation_result_sha256 || null
    };
    if (!disposition || dispositionViolations.length > 0 || !dispositionArtifactSha256) {
        return refused(dispositionViolations);
    }

    const source = disposition.source_validation;
    let validationArtifactPath: string;
    try {
        validationArtifactPath = resolveInputPathInsideRepo(repoRoot, source.artifact_path || '', 'ValidationArtifactPath');
    } catch (error: unknown) {
        return refused([errorMessage(error)]);
    }
    const validation = validateReviewFindingsValidationArtifact({
        artifactPath: validationArtifactPath,
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        requireAccepted: true,
        expectedArtifactSha256: source.artifact_sha256,
        expectedValidationResultSha256: source.validation_result_sha256
    });
    const validationArtifact = validation.artifact;
    evidence = {
        ...evidence,
        validationArtifactPath,
        validationArtifactSha256: validation.artifact_sha256,
        validationResultSha256: validationArtifact?.validation_result_sha256 || source.validation_result_sha256,
        validationArtifact
    };
    let receiptPath: string | null;
    try {
        receiptPath = deriveReceiptPath({
            repoRoot, explicitReceiptPath: options.receiptPath, validationArtifact, dispositionArtifactPath
        });
    } catch (error: unknown) {
        return refused([errorMessage(error)]);
    }
    const receiptRead = receiptPath
        ? readJsonFile(receiptPath, 'Review receipt')
        : { value: null, violations: ['Review receipt path could not be derived from validation or disposition artifact bindings.'] };
    const { receiptSha256, violations: receiptViolations } = validateReceiptEvidence({
        receipt: receiptRead.value,
        receiptPath,
        taskId,
        reviewType,
        validationArtifactPath,
        validationArtifactSha256: validation.artifact_sha256,
        validationResultSha256: validationArtifact?.validation_result_sha256 || null,
        dispositionArtifactPath,
        dispositionArtifactSha256,
        dispositionResultSha256: disposition.disposition_result_sha256
    });
    evidence = { ...evidence, receiptPath, receiptSha256 };
    const materializationContext = resolveFollowUpMaterializationContext(repoRoot, reviewsRoot, taskId);
    const violations = collectSourceViolations({
        repoRoot, target, disposition, validation, receiptPath, receipt: receiptRead.value,
        receiptViolations: [...receiptRead.violations, ...receiptViolations], materializationContext
    });
    if (!validationArtifact || violations.length > 0 || !validation.artifact_sha256 || !receiptSha256) {
        return refused(violations);
    }
    return {
        lane: {
            ...target,
            suppressDiagnostic,
            validationArtifactPath,
            validationArtifact,
            validationArtifactSha256: validation.artifact_sha256,
            validationResultSha256: validationArtifact.validation_result_sha256,
            dispositionArtifactSha256,
            dispositionResultSha256: disposition.disposition_result_sha256,
            receiptPath,
            receiptSha256,
            reusedReview: receiptRead.value?.reused_existing_review === true,
            materializationContext
        },
        disposition,
        receipt: receiptRead.value
    };
}

export function prepareFollowUpLane(
    options: MaterializeReviewFindingsFollowUpTasksOptions, suppressDiagnostic = false
): FollowUpLanePreparation {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const blocked = (
        evidence: FollowUpLaneEvidence, violations: readonly string[],
        items: readonly ReviewFindingsFollowUpTaskMaterializationItem[] = []
    ): FollowUpLanePreparation => ({ blocked: buildBlockedResult(repoRoot, evidence, items, violations), lane: null });
    const sources = readLaneSources(repoRoot, options, suppressDiagnostic);
    if (!sources.lane) return blocked(sources.evidence, sources.violations);

    const { reviewsRoot, taskId, reviewType, materializationContext, validationArtifact, dispositionArtifactSha256 } = sources.lane;
    const built = buildObligations({
        taskId, reviewType, disposition: sources.lane.reusedReview
            ? pendingFollowUps(repoRoot, reviewsRoot, sources.disposition, dispositionArtifactSha256) : sources.disposition,
        validation: validationArtifact, dispositionArtifactSha256
    });
    const lane: PreparedFollowUpLane = { ...sources.lane, obligations: built.obligations, baseItems: built.items };
    if (built.violations.length > 0) {
        return blocked(lane, built.violations, built.items);
    }
    if (materializationContext.mode === 'grouped_by_parent' && sources.receipt?.review_execution_mode === 'DELTA') {
        const retained = readPendingDeltaFollowUps({ repoRoot, reviewsRoot, taskId, reviewType,
            receiptSha256: lane.receiptSha256, currentObligations: lane.obligations });
        if (!retained) return blocked(lane, ['Pending DELTA follow-up obligations cannot be authenticated.'], built.items);
        lane.retainedReviews = retained.references;
        lane.obligations = [...lane.obligations, ...retained.obligations];
    }

    const noChildren = { created: [], reused: [] };
    const forbiddenDescendant = descendantViolation(taskId, materializationContext.review_follow_up_task_closure_policy);
    if (forbiddenDescendant && lane.obligations.length > 0) {
        return blocked(lane, [forbiddenDescendant], buildMaterializationItems(built.items, lane.obligations, noChildren));
    }
    if (hasFixNowMaterializationItems(built.items)) {
        return blocked(lane, [], buildMaterializationItems(built.items, built.obligations, noChildren));
    }
    return { blocked: null, lane };
}
