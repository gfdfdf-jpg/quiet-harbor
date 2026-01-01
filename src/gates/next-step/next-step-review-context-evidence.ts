import { isPlainRecord } from '../../core/records';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import {
    buildReviewContextPreflightDiffExpectations,
    getReviewContextContractViolations
} from '../review-context/review-context-contract';
import { getReviewContextFullSuiteValidationViolations } from '../review-context/review-context-validation-evidence';
import { resolvePersistedRemediationReviewExecutionAuthority } from '../review-remediation/review-remediation-execution-authority';
import type { ReviewRemediationReviewContract } from '../review-remediation/review-remediation-review-contract';
import { normalizePath } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import type { ReviewLaneReadRequest } from './next-step-review-artifact-types';

export interface ReviewContextEvidence {
    context: Record<string, unknown> | null;
    contextCurrent: boolean;
    contextReviewerIdentity: string | null;
    contextReviewTreeStateSha256: string | null;
    violations: string[];
    /** Index in violations of the stale preflight binding, which an unchanged domain scope makes irrelevant. */
    preflightBindingViolationIndex: number | null;
}

/** Read the review context of a lane and check it against the current preflight. */
export function readReviewContextEvidence(
    lane: ReviewLaneReadRequest,
    contextExists: boolean,
    inspection: ValidationEvidenceInspection
): ReviewContextEvidence {
    const context = contextExists ? safeReadJson(lane.contextPath) : null;
    if (!context) {
        return {
            context: null,
            contextCurrent: false,
            contextReviewerIdentity: null,
            contextReviewTreeStateSha256: null,
            violations: [contextExists ? 'review context artifact is invalid JSON' : 'review context artifact is missing'],
            preflightBindingViolationIndex: null
        };
    }
    const violations: string[] = [];
    const reviewerRouting = isPlainRecord(context.reviewer_routing)
        ? context.reviewer_routing
        : null;
    const contextTreeState = isPlainRecord(context.tree_state)
        ? context.tree_state
        : null;
    const contextReviewTreeStateSha256 = typeof contextTreeState?.tree_state_sha256 === 'string'
        ? contextTreeState.tree_state_sha256.trim().toLowerCase() || null
        : null;
    if (!contextReviewTreeStateSha256) {
        violations.push('review context is missing tree_state.tree_state_sha256');
    }
    const contextReviewerIdentity = typeof reviewerRouting?.reviewer_session_id === 'string'
        ? reviewerRouting.reviewer_session_id.trim() || null
        : null;
    const contextPreflightPath = typeof context.preflight_path === 'string'
        ? normalizePath(context.preflight_path)
        : '';
    const contextPreflightHash = typeof context.preflight_sha256 === 'string'
        ? context.preflight_sha256.trim().toLowerCase()
        : '';
    const expectedPreflightPath = normalizePath(lane.preflightPath);
    const expectedPreflightHash = String(lane.preflightSha256 || '').trim().toLowerCase();
    let contextCurrent = false;
    let preflightBindingViolationIndex: number | null = null;
    if (
        contextPreflightPath
        && contextPreflightHash
        && contextPreflightPath.toLowerCase() === expectedPreflightPath.toLowerCase()
        && contextPreflightHash === expectedPreflightHash
    ) {
        const contractViolations = readContextContractViolations(lane, context, expectedPreflightHash, inspection);
        contextCurrent = contractViolations.length === 0;
        violations.push(...contractViolations);
    } else {
        preflightBindingViolationIndex = violations.length;
        violations.push(
            'review context preflight binding is stale or missing ' +
            `(context preflight_path='${contextPreflightPath || 'missing'}', preflight_sha256=${contextPreflightHash || 'missing'}; ` +
            `expected preflight_path='${expectedPreflightPath || 'missing'}', preflight_sha256=${expectedPreflightHash || 'missing'})`
        );
    }
    return {
        context, contextCurrent, contextReviewerIdentity, contextReviewTreeStateSha256, violations,
        preflightBindingViolationIndex
    };
}

function readContextContractViolations(
    lane: ReviewLaneReadRequest,
    context: Record<string, unknown>,
    expectedPreflightHash: string,
    inspection: ValidationEvidenceInspection
): string[] {
    const { taskId, reviewType, preflightPath, preflightSha256, preflightPayload, repoRoot, contextPath } = lane;
    const preflightDiffExpectations = buildReviewContextPreflightDiffExpectations(preflightPayload, reviewType);
    const reviewExecution = isPlainRecord(context.review_execution)
        ? context.review_execution as unknown as ReviewRemediationReviewContract
        : null;
    const reviewExecutionValidationAuthority = reviewExecution && repoRoot
        ? resolvePersistedRemediationReviewExecutionAuthority({
            reviewsRoot: lane.reviewsRoot,
            taskId,
            reviewType,
            preflightSha256: expectedPreflightHash,
            preflightPath,
            fullReviewScope: preflightDiffExpectations.expectedChangedFiles,
            reviewExecution,
            reviewContextPath: contextPath,
            receiptPath: lane.receiptPath
        })
        : null;
    const contractViolations = getReviewContextContractViolations({
        contextPath,
        inspection,
        reviewContext: context,
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        expectedPreflightPath: preflightPath,
        expectedPreflightSha256: preflightSha256,
        requireReviewType: true,
        requireTaskId: true,
        requirePreflightPath: true,
        requirePreflightSha256: true,
        expectedPreflightPayload: preflightPayload,
        repoRoot: repoRoot || null,
        expectedReviewExecutionValidationAuthority: reviewExecutionValidationAuthority ?? undefined,
        allowFinishedReviewOfChangedFiles: true,
        ...preflightDiffExpectations
    });
    const fullSuiteBindingViolations = repoRoot
        ? getReviewContextFullSuiteValidationViolations({
            repoRoot,
            taskId,
            reviewType,
            preflightPath,
            preflightSha256,
            reviewContext: context
        })
        : [];
    return [...contractViolations, ...fullSuiteBindingViolations];
}
