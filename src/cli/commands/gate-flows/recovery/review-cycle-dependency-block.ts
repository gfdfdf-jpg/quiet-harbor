import { RequiredTaskValidationUnavailableError } from '../../../../gates/completion/completion-full-suite-evidence';
import { NativeCaseExecutionUnavailableError } from '../../../../gates/review/native-case-semantics';
import { ExpectedRedEvidenceError } from '../../../../gates/test-first/expected-red-evidence';

/** The refreshed preflight needs a new run of an approved check. A damaged plan is not such a prerequisite. */
export function isExecutionPrerequisite(error: unknown): boolean {
    return error instanceof NativeCaseExecutionUnavailableError || error instanceof RequiredTaskValidationUnavailableError
        || error instanceof ExpectedRedEvidenceError && error.needsGreen;
}
export function getDependencyBlockReason(error: unknown, reviewType: string): string | null {
    const message = error instanceof Error ? error.message : String(error);
    const isUpstreamReviewBlock = message.includes(
        `ReviewType '${reviewType}' is blocked until upstream reviews pass for the current cycle:`
    );
    const isTrustBoundaryPrerequisiteBlock = message.includes(
        'Review context cannot be built because required trust-boundary analysis is'
    );
    if (!isUpstreamReviewBlock && !isTrustBoundaryPrerequisiteBlock && !isExecutionPrerequisite(error)) {
        return null;
    }
    return message.trim();
}
