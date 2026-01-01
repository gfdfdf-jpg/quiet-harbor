import { RequiredTaskValidationUnavailableError } from '../../../../gates/completion/completion-full-suite-evidence';
import { NativeCaseExecutionUnavailableError } from '../../../../gates/review/native-case-semantics';
import { ExpectedRedEvidenceError } from '../../../../gates/test-first/expected-red-evidence';

/** The refreshed preflight needs a new run of an approved check. A damaged plan is not such a prerequisite. */
export function isExecutionPrerequisite(error: unknown): boolean {
    return error instanceof NativeCaseExecutionUnavailableError || error instanceof RequiredTaskValidationUnavailableError
        || error instanceof ExpectedRedEvidenceError && error.needsGreen;
}
const TRUST_BOUNDARY_PREREQUISITE_BLOCK = 'Review context cannot be built because required trust-boundary analysis is';

export function isTrustBoundaryPrerequisiteBlock(reason: string | null): boolean {
    return reason?.includes(TRUST_BOUNDARY_PREREQUISITE_BLOCK) === true;
}

/** What a checklist of the previous files reports. Any other text names a fault and must stay visible. */
const STALE_CHECKLIST_VIOLATIONS = [
    'Latest quality-checklist timeline binding is stale for the current preflight hash.',
    'Quality-checklist artifact is missing or stale for the current preflight hash.',
    'Quality-checklist validation phases are missing, changed or stale for the current canonical obligations.',
    'Declared validation phases require bound structure and genuine current execution before review.'
];

/** After a repair the quality checklist still describes the previous files. Its renewal is the next step, not a fault. */
export function describePendingReason(reason: string | null): string | null {
    const [, violations] = (reason ?? '').split(/required trust-boundary analysis is '\w+'\. /u);
    return violations && !STALE_CHECKLIST_VIOLATIONS.reduce((text, known) => text.replace(known, ''), violations).trim()
        ? 'The repaired files are classified. The quality checklist is recorded for them next, then the remaining reviews start. '
            + 'This is the ordinary next step; nothing is damaged.'
        : reason;
}

export function getDependencyBlockReason(error: unknown, reviewType: string): string | null {
    const message = error instanceof Error ? error.message : String(error);
    const isUpstreamReviewBlock = message.includes(
        `ReviewType '${reviewType}' is blocked until upstream reviews pass for the current cycle:`
    );
    if (!isUpstreamReviewBlock && !isTrustBoundaryPrerequisiteBlock(message) && !isExecutionPrerequisite(error)) {
        return null;
    }
    return message.trim();
}
