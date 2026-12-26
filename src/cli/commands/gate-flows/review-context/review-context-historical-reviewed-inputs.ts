import { stringSha256 } from '../../../../gate-runtime/hash';
import { baselineCheckReviewAdmissionViolations } from '../../../../gates/full-suite/baseline-checks';
import { readPreservedReviewContextCopy } from '../../../../gates/review/review-artifact-recovery';
import { rebuiltSuiteHasOtherTestCounts } from '../../../../gates/review-context/review-context-full-suite-equivalence';
import { hasHistoricalFullSuitePass } from '../../../../gates/review-context/review-context-validation-evidence';
import type { AcceptedReviewReuseCandidateEvidence } from '../../../../gates/review-reuse/review-reuse-validation';
import { isRecord } from './review-context-flow-json';

interface OriginalReviewInputsOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewContextPath: string;
    previousReviewContextText?: string | null;
    currentReviewContext: Record<string, unknown>;
    evidence: Pick<AcceptedReviewReuseCandidateEvidence, 'expectedContextSha256' | 'historicalReviewerProvenance'>;
    /** Whether this review leaves changed performance support files to the performance review. */
    delegatesToPerformanceReview: boolean;
}

/** The context the original reviewer worked from. A rematerialized receipt still represents that reviewer's inputs. */
function readOriginalReviewContext(options: OriginalReviewInputsOptions): Record<string, unknown> | null {
    const { previousReviewContextText: previousText, evidence: { expectedContextSha256 } } = options;
    if (!expectedContextSha256) {
        return null;
    }
    const reviewedText = previousText && stringSha256(previousText) === expectedContextSha256
        ? previousText
        : readPreservedReviewContextCopy({ repoRoot: options.repoRoot, taskId: options.taskId,
            reviewType: options.reviewType, contextPath: options.reviewContextPath },
            expectedContextSha256)?.toString('utf8');
    if (!reviewedText) {
        return null;
    }
    try {
        const value: unknown = JSON.parse(reviewedText);
        return isRecord(value) ? value : null;
    } catch {
        // Invalid context cannot prove the original review's inputs.
        return null;
    }
}

function requiresPerformanceReview(reviewedContext: Record<string, unknown> | null): boolean {
    const reviewedScope = reviewedContext?.task_scope;
    return isRecord(reviewedScope) && Array.isArray(reviewedScope.required_reviews)
        && reviewedScope.required_reviews.includes('performance');
}

function hasSuiteReportEvidence(context: Record<string, unknown> | null): boolean {
    const suite = context?.full_suite_validation;
    return isRecord(suite) && suite.required_for_review === true
        && (suite.report_attempts !== undefined || suite.task_test_adapter_reports !== undefined);
}

/** Why the inputs of the original reviewer do not cover the current review, or null when they do. */
export function getOriginalReviewInputsRejection(
    options: OriginalReviewInputsOptions
): { reason: string; suiteBindingRejected: boolean } | null {
    const { repoRoot, taskId, currentReviewContext } = options;
    const reviewedContext = readOriginalReviewContext(options);
    if (options.delegatesToPerformanceReview && !requiresPerformanceReview(reviewedContext)) {
        return {
            reason: 'historical code review does not prove an existing performance review obligation; FULL code review is required',
            suiteBindingRejected: false
        };
    }
    const currentSuite = currentReviewContext.full_suite_validation;
    const currentSuiteRequired = isRecord(currentSuite) && currentSuite.required_for_review === true;
    const suiteEvidenceRequired = (!reviewedContext && currentSuiteRequired)
        || hasSuiteReportEvidence(currentReviewContext) || hasSuiteReportEvidence(reviewedContext);
    if (!suiteEvidenceRequired) {
        return rebuiltSuiteHasOtherTestCounts(reviewedContext?.full_suite_validation, currentSuite)
            ? { reason: 'the test counts of the rebuilt full suite differ from the reviewed ones', suiteBindingRejected: true } : null;
    }
    const violation = baselineCheckReviewAdmissionViolations(repoRoot, taskId)[0]
        || (hasHistoricalFullSuitePass(repoRoot, taskId, reviewedContext,
            options.evidence.historicalReviewerProvenance.task_sequence)
            ? null : 'original full-suite snapshot does not prove a valid PASS for this review');
    return violation ? { reason: violation, suiteBindingRejected: true } : null;
}
