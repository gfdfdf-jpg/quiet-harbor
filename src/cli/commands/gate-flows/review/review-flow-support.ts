import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    auditReviewArtifactCompaction,
    buildReviewVerdictTokenSet,
    extractReviewVerdictToken,
    formatReviewVerdictTokenList
} from '../../../../gate-runtime/review-context';
import {
    readReviewArtifactJsonSnapshot,
    readReviewArtifactTextSnapshot,
    withReviewArtifactReadBarrier
} from '../../../../gate-runtime/review-artifacts';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    REVIEW_CONTRACTS
} from '../../../../gates/required-reviews/required-reviews-check';
import {
    reviewContextRequiresFindingsOnlyArtifact,
    resolveReviewFindingsArtifactVerdictToken
} from '../../../../gates/review/review-findings-artifact-verdict';
import {
    validateReviewFindingsValidationArtifactForReceipt
} from '../../../../gates/review/review-findings-validation-artifact';
import {
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDisposition,
    reviewFindingsValidationArtifactHasBlockingFindings
} from '../../../../gates/review/review-finding-disposition';
import {
    type ReviewCoverageContract
} from '../../../../gates/review/review-coverage-ledger';
import { resolveReviewContextPath } from '../../../gate-cli/gates-artifacts';
import {
    toReviewCompactionAuditSummary
} from '../../../gate-cli/gates-formatter';
import { requireResolvedPath } from '../../shared-command-utils';
import {
    getErrorMessage,
    isPlainObject
} from '../compile/gate-flow-helpers';
import { readCurrentPreflightObject } from './review-flow-compile-evidence';

export {
    getCompileGateEvidence,
    testCompileScopeDrift,
    type CompileGateEvidenceResult,
    type CompileScopeDriftResult
} from './review-flow-compile-evidence';

type ReviewCompactionAudit = ReturnType<typeof auditReviewArtifactCompaction>;

const reviewContracts = REVIEW_CONTRACTS as Array<[string, string]>;

function getReviewContextTreeStateSha256(reviewContext: Record<string, unknown> | undefined): string | null {
    const treeState = reviewContext?.tree_state;
    if (!treeState || typeof treeState !== 'object' || Array.isArray(treeState)) {
        return null;
    }
    const sha256 = String((treeState as Record<string, unknown>).tree_state_sha256 || '').trim().toLowerCase();
    return sha256 || null;
}

function getReviewContextCoverageContract(reviewContext: Record<string, unknown> | undefined): ReviewCoverageContract | null {
    const coverageContract = reviewContext?.coverage_contract;
    if (!coverageContract || typeof coverageContract !== 'object' || Array.isArray(coverageContract)) {
        return null;
    }
    return coverageContract as ReviewCoverageContract;
}

function getReceiptString(receipt: Record<string, unknown>, key: string): string | null {
    const value = receipt[key];
    return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

export interface ReviewArtifactCheckEntry {
    review: string;
    path: string;
    pass_token: string;
    present: boolean;
    token_found: boolean;
    sha256: string | null;
    review_context_path: string | null;
    review_context_present: boolean;
    review_context_valid: boolean;
    compaction_audit: ReviewCompactionAudit | null;
}

export interface ReviewArtifactsAuditResult {
    reviews_root: string;
    checked: ReviewArtifactCheckEntry[];
    violations: string[];
    compaction_warnings: string[];
    compaction_warning_count: number;
}

export function isReviewArtifactPathInsideRoots(
    repoRoot: string,
    reviewsRoot: string,
    artifactPath: string,
    options: { allowMissing?: boolean } = {}
): boolean {
    return gateHelpers.isPathRealpathInsideRoot(reviewsRoot, repoRoot, { allowMissing: true })
        && gateHelpers.isPathRealpathInsideRoot(artifactPath, repoRoot, options)
        && gateHelpers.isPathRealpathInsideRoot(artifactPath, reviewsRoot, options);
}

export function formatReviewArtifactRootEscapeViolation(reviewsRoot: string): string {
    return `ReviewsRoot must resolve inside repo root without symlink or junction escape: ${gateHelpers.normalizePath(reviewsRoot)}`;
}

export function formatReviewArtifactPathEscapeViolation(label: string, artifactPath: string): string {
    return `${label} must resolve inside repo root and reviews root without symlink or junction escape: ${gateHelpers.normalizePath(artifactPath)}`;
}

interface AuditedReviewContext {
    path: string | null;
    value: Record<string, unknown> | undefined;
    /** Set only when the context is a valid JSON object. */
    sha256: string | null;
}

function readAuditedReviewContext(
    repoRoot: string,
    reviewsRoot: string,
    resolvedTaskId: string | null,
    entry: ReviewArtifactCheckEntry,
    result: ReviewArtifactsAuditResult
): AuditedReviewContext {
    const context: AuditedReviewContext = { path: null, value: undefined, sha256: null };
    let reviewContextPathSafe = true;
    try {
        context.path = resolveReviewContextPath(reviewsRoot, resolvedTaskId, entry.review);
        entry.review_context_path = gateHelpers.normalizePath(context.path);
        reviewContextPathSafe = isReviewArtifactPathInsideRoots(repoRoot, reviewsRoot, context.path, { allowMissing: true });
        if (!reviewContextPathSafe) {
            result.violations.push(formatReviewArtifactPathEscapeViolation('Review context artifact path', context.path));
        }
    } catch (error) {
        reviewContextPathSafe = false;
        result.violations.push(
            `Review context artifact path is invalid for claimed '${entry.pass_token}': ${getErrorMessage(error)}`
        );
    }
    if (context.path && reviewContextPathSafe && fs.existsSync(context.path) && fs.statSync(context.path).isFile()) {
        entry.review_context_present = true;
        try {
            const snapshot = readReviewArtifactJsonSnapshot(context.path);
            context.value = snapshot.valid && isPlainObject(snapshot.value) ? snapshot.value : undefined;
            context.sha256 = context.value ? snapshot.sha256 : null;
            entry.review_context_valid = context.sha256 !== null;
        } catch (error) {
            result.compaction_warnings.push(
                `Review context artifact '${entry.review_context_path}' is invalid JSON: ${getErrorMessage(error)}`
            );
        }
    }
    if (reviewContextPathSafe && !entry.review_context_present) {
        result.violations.push(
            `Review context artifact not found for claimed '${entry.pass_token}': ${entry.review_context_path}`
        );
    } else if (!entry.review_context_valid) {
        result.violations.push(
            `Review context artifact '${entry.review_context_path}' is invalid and cannot support a required review receipt.`
        );
    }
    return context;
}

/** The receipt that must back a findings-only artifact, or null with the reason when the lane cannot be judged. */
function readFindingsOnlyReceipt(
    artifactPath: string,
    content: string,
    entry: ReviewArtifactCheckEntry,
    violations: string[]
): Record<string, unknown> | null {
    if (!content.trim().startsWith('{')) {
        violations.push(
            `Review artifact '${entry.path}' must be verdict-free findings JSON for current '${entry.review}' review context; ` +
            'legacy PASS/FAIL verdict-token artifacts are readable history only and cannot satisfy current review evidence.'
        );
        return null;
    }
    const receiptPath = artifactPath.replace(/\.md$/u, '-receipt.json');
    if (!fs.existsSync(receiptPath) || !fs.statSync(receiptPath).isFile()) {
        violations.push(
            `Review receipt '${gateHelpers.normalizePath(receiptPath)}' is required for current findings validation evidence.`
        );
        return null;
    }
    try {
        const snapshot = readReviewArtifactJsonSnapshot(receiptPath);
        if (snapshot.valid && isPlainObject(snapshot.value)) {
            return snapshot.value;
        }
    } catch {
        // Reported below, like any other unreadable receipt.
    }
    violations.push(`Review receipt '${gateHelpers.normalizePath(receiptPath)}' is invalid JSON.`);
    return null;
}

function acceptsFindingsOnlyReceipt(
    artifactPath: string,
    resolvedTaskId: string | null,
    receipt: Record<string, unknown>,
    context: AuditedReviewContext,
    preflightPayload: Record<string, unknown> | null,
    entry: ReviewArtifactCheckEntry,
    violations: string[]
): boolean {
    const reusedExistingReview = receipt.reused_existing_review === true;
    const validationArtifact = validateReviewFindingsValidationArtifactForReceipt({
        receipt,
        reviewArtifactPath: artifactPath,
        expectedTaskId: resolvedTaskId || '',
        expectedReviewType: entry.review,
        expectedReviewOutputSha256: typeof receipt.review_output_sha256 === 'string'
            ? receipt.review_output_sha256
            : null,
        expectedReviewArtifactSha256: entry.sha256,
        expectedReviewContextPath: reusedExistingReview ? null : context.path,
        expectedReviewContextSha256: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_review_context_sha256')
            : context.sha256,
        expectedReviewTreeStateSha256: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_review_tree_state_sha256')
            : getReviewContextTreeStateSha256(context.value),
        expectedCoverageContractSha256: getReviewContextCoverageContract(context.value)?.contract_sha256 || null,
        requireAccepted: true
    });
    if (!validationArtifact.valid) {
        violations.push(...validationArtifact.violations);
        return false;
    }
    if (reviewFindingsValidationArtifactHasBlockingFindings(
        validationArtifact.artifact,
        reusedExistingReview
            ? resolveLockedReviewFindingPolicyFromReceiptDisposition(receipt)
            : resolveLockedReviewFindingPolicyFromPreflight(preflightPayload)
    )) {
        violations.push(
            `Review findings validation artifact for '${entry.path}' contains fix_now findings or residual risks and cannot satisfy claimed '${entry.pass_token}'.`
        );
        return false;
    }
    return true;
}

/** Artifacts without a findings-only contract pass by verdict token or by a verdict-free findings JSON. */
function hasAcceptedVerdict(
    resolvedTaskId: string | null,
    content: string,
    context: AuditedReviewContext,
    entry: ReviewArtifactCheckEntry
): boolean {
    const passToken = entry.pass_token;
    const failToken = passToken.replace(/\bPASSED\b/g, 'FAILED');
    return extractReviewVerdictToken(content, passToken, failToken, entry.review) === passToken
        || resolveReviewFindingsArtifactVerdictToken({
            content,
            passToken,
            failToken,
            reviewType: entry.review,
            expectedTaskId: resolvedTaskId || undefined,
            expectedReviewContextSha256: context.sha256,
            expectedTreeStateSha256: getReviewContextTreeStateSha256(context.value),
            coverageContract: getReviewContextCoverageContract(context.value)
        }) === passToken;
}

function auditClaimedReviewArtifact(
    repoRoot: string,
    reviewsRoot: string,
    resolvedTaskId: string | null,
    reviewKey: string,
    passToken: string,
    result: ReviewArtifactsAuditResult
): ReviewArtifactCheckEntry {
    const artifactPath = path.join(reviewsRoot, `${resolvedTaskId}-${reviewKey}.md`);
    const entry: ReviewArtifactCheckEntry = {
        review: reviewKey,
        path: gateHelpers.normalizePath(artifactPath),
        pass_token: passToken,
        present: false,
        token_found: false,
        sha256: null,
        review_context_path: null,
        review_context_present: false,
        review_context_valid: false,
        compaction_audit: null
    };

    if (!isReviewArtifactPathInsideRoots(repoRoot, reviewsRoot, artifactPath, { allowMissing: true })) {
        result.violations.push(formatReviewArtifactPathEscapeViolation('Review artifact path', artifactPath));
        return entry;
    }
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        result.violations.push(`Review artifact not found for claimed '${passToken}': ${entry.path}`);
        return entry;
    }
    const artifactSnapshot = readReviewArtifactTextSnapshot(artifactPath);
    if (!artifactSnapshot.valid || artifactSnapshot.value === null || !artifactSnapshot.sha256) {
        result.violations.push(`Review artifact changed or became unavailable while validating claimed '${passToken}': ${entry.path}`);
        return entry;
    }
    entry.present = true;
    entry.sha256 = artifactSnapshot.sha256;
    const content = artifactSnapshot.value;
    const context = readAuditedReviewContext(repoRoot, reviewsRoot, resolvedTaskId, entry, result);

    if (reviewContextRequiresFindingsOnlyArtifact(context.value)) {
        const preflightPayload = typeof context.value?.preflight_path === 'string'
            ? readCurrentPreflightObject(repoRoot, context.value.preflight_path)
            : null;
        const receipt = readFindingsOnlyReceipt(artifactPath, content, entry, result.violations);
        if (!receipt) {
            return entry;
        }
        entry.token_found = acceptsFindingsOnlyReceipt(
            artifactPath, resolvedTaskId, receipt, context, preflightPayload, entry, result.violations
        );
    } else {
        entry.token_found = hasAcceptedVerdict(resolvedTaskId, content, context, entry);
        if (!entry.token_found) {
            const { passTokens } = buildReviewVerdictTokenSet(reviewKey, passToken, passToken.replace(/\bPASSED\b/g, 'FAILED'));
            result.violations.push(
                `Review artifact '${entry.path}' does not contain an accepted pass token ` +
                `(${formatReviewVerdictTokenList(passTokens)}) or a valid verdict-free findings JSON pass artifact.`
            );
        }
    }

    entry.compaction_audit = auditReviewArtifactCompaction({
        artifactPath: entry.path,
        content,
        reviewContext: context.value
    });
    const compactionSummary = toReviewCompactionAuditSummary(entry.compaction_audit);
    if (compactionSummary.warning_count > 0) {
        result.compaction_warnings.push(...compactionSummary.warnings);
    }
    return entry;
}

export function testReviewArtifacts(
    repoRoot: string,
    resolvedTaskId: string | null,
    requiredReviews: Record<string, boolean>,
    verdicts: Record<string, string>,
    reviewsRootValue: string
): ReviewArtifactsAuditResult {
    let reviewsRoot: string;
    try {
        reviewsRoot = reviewsRootValue
            ? requireResolvedPath(
                gateHelpers.resolvePathInsideRepo(reviewsRootValue, repoRoot, { allowMissing: true }),
                'ReviewsRoot'
            )
            : gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    } catch {
        const unsafeRoot = path.resolve(repoRoot, String(reviewsRootValue || ''));
        return {
            reviews_root: gateHelpers.normalizePath(unsafeRoot),
            checked: [],
            violations: [formatReviewArtifactRootEscapeViolation(unsafeRoot)],
            compaction_warnings: [],
            compaction_warning_count: 0
        };
    }
    const result: ReviewArtifactsAuditResult = {
        reviews_root: gateHelpers.normalizePath(reviewsRoot),
        checked: [],
        violations: [],
        compaction_warnings: [],
        compaction_warning_count: 0
    };
    if (!gateHelpers.isPathRealpathInsideRoot(reviewsRoot, repoRoot, { allowMissing: true })) {
        result.violations.push(formatReviewArtifactRootEscapeViolation(reviewsRoot));
        return result;
    }

    return withReviewArtifactReadBarrier(reviewsRoot, () => {
        for (const [reviewKey, passToken] of reviewContracts) {
            if (!requiredReviews[reviewKey]) {
                continue;
            }
            const actualVerdict = verdicts[reviewKey] || 'NOT_REQUIRED';
            if (actualVerdict !== passToken) {
                continue;
            }
            result.checked.push(auditClaimedReviewArtifact(repoRoot, reviewsRoot, resolvedTaskId, reviewKey, passToken, result));
        }

        result.compaction_warning_count = result.compaction_warnings.length;
        return result;
    });
}
