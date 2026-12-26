import { sha256RedactedJsonPayload } from '../../core/redaction';
import {
    buildReviewRemediationReviewContract,
    getReviewRemediationReviewContractViolations,
    type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractValidationAuthority
} from '../review-remediation/review-remediation-review-contract';

/** An initial full review needs no remediation decision: the current preflight alone authorizes it. */
function buildInitialFullReviewAuthority(options: Pick<ReviewRemediationReviewContractValidationAuthority,
    'taskId' | 'reviewType' | 'preflightSha256' | 'mode' | 'fullReviewScope'>): ReviewRemediationReviewContractValidationAuthority {
    return {
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256: options.preflightSha256,
        mode: options.mode,
        fullReviewScope: options.fullReviewScope,
        persistedDecisionSha256: null,
        authoritativeDecisionSha256: null,
        authoritativeClassificationSha256: null,
        authoritativeDecision: null,
        authoritativeClassification: null
    };
}

export interface AuthorizedReviewExecution {
    contract: ReviewRemediationReviewContract;
    validationAuthority: ReviewRemediationReviewContractValidationAuthority | null;
}

/** The review execution a new context is built for: the supplied remediation contract, or an initial full review. */
export function resolveAuthorizedReviewExecution(options: {
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    fullReviewScope: string[];
    suppliedContract?: ReviewRemediationReviewContract | null;
    suppliedValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
}): AuthorizedReviewExecution {
    const { taskId, reviewType, preflightSha256, fullReviewScope } = options;
    const contract = options.suppliedContract
        ?? buildReviewRemediationReviewContract({ taskId, reviewType, preflightSha256, fullReviewScope });
    const validationAuthority = contract.source === 'initial_full'
        ? buildInitialFullReviewAuthority({ taskId, reviewType, preflightSha256, mode: contract.mode, fullReviewScope })
        : options.suppliedValidationAuthority ?? null;
    const violations = validationAuthority
        ? getReviewRemediationReviewContractViolations(contract, validationAuthority)
        : ['remediation review_execution validation authority is required before coverage can be narrowed.'];
    if (violations.length > 0) {
        throw new Error(
            `Review context cannot be built because review execution lineage is invalid. `
            + violations.join(' ')
        );
    }
    return { contract, validationAuthority };
}

/** Accepts the review execution recorded in an existing context only under the authority that was allowed to order it. */
export function getRecordedReviewExecutionViolations(options: {
    reviewContext: Record<string, unknown>;
    reviewExecution: ReviewRemediationReviewContract;
    expectedTaskId: string | null;
    expectedReviewType: string;
    expectedPreflightSha256: string | null;
    fullReviewScope: string[];
    remediationValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
}): string[] {
    const { reviewContext, reviewExecution, expectedPreflightSha256 } = options;
    const validationAuthority = reviewExecution.source === 'initial_full'
        ? buildInitialFullReviewAuthority({
            taskId: options.expectedTaskId || '',
            reviewType: options.expectedReviewType,
            preflightSha256: expectedPreflightSha256 || '',
            mode: reviewExecution.mode,
            fullReviewScope: options.fullReviewScope
        })
        : options.remediationValidationAuthority ?? null;
    const violations = validationAuthority
        ? getReviewRemediationReviewContractViolations(reviewExecution, validationAuthority)
        : ['remediation review_execution validation authority is required before coverage can be trusted.'];
    const preservation = validationAuthority?.preserved_current_scope;
    if (preservation) {
        if (preservation.current_preflight_sha256 !== expectedPreflightSha256
            || sha256RedactedJsonPayload(reviewContext.review_execution_preserved_by ?? null)
                !== sha256RedactedJsonPayload(preservation)) {
            violations.push('Preserved review execution lacks its authenticated current-preflight authority.');
        }
    } else if (reviewContext.review_execution_preserved_by !== undefined
        || reviewExecution.preflight_sha256 !== expectedPreflightSha256) {
        violations.push('Review execution has a foreign preflight without authenticated preservation authority.');
    }
    return violations;
}
