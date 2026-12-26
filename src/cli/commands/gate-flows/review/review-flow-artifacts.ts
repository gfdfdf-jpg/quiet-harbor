import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    readReviewArtifactJsonSnapshot,
    readReviewArtifactTextSnapshot,
    withReviewArtifactReadBarrier
} from '../../../../gate-runtime/review-artifacts';
import { type ReviewReceipt } from '../../../../gate-runtime/review-context';
import { type ReviewArtifactEntry } from '../../../../gates/required-reviews/required-reviews-check';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { requireResolvedPath } from '../../shared-command-utils';
import { isPlainObject } from '../compile/gate-flow-helpers';
import {
    formatReviewArtifactPathEscapeViolation,
    formatReviewArtifactRootEscapeViolation,
    isReviewArtifactPathInsideRoots,
    testReviewArtifacts,
    type ReviewArtifactCheckEntry,
    type ReviewArtifactsAuditResult
} from './review-flow-support';

export interface ReviewGateArtifacts {
    audit: ReviewArtifactsAuditResult;
    /** Artifacts that could be read as one consistent snapshot, by review type. */
    entries: Record<string, ReviewArtifactEntry>;
    violations: string[];
}

function readCheckedReviewArtifact(
    repoRoot: string,
    artifactReviewsRoot: string,
    entry: ReviewArtifactCheckEntry,
    errors: string[]
): ReviewArtifactEntry | null {
    let reviewContext: Record<string, unknown> | undefined;
    let reviewContextPath: string | null = null;
    let reviewContextSha256: string | null = null;
    const artifactPath = path.resolve(entry.path);
    if (!isReviewArtifactPathInsideRoots(repoRoot, artifactReviewsRoot, artifactPath)) {
        errors.push(formatReviewArtifactPathEscapeViolation('Review artifact path', artifactPath));
        return null;
    }
    const artifactSnapshot = readReviewArtifactTextSnapshot(artifactPath);
    if (!artifactSnapshot.valid || artifactSnapshot.value === null || !artifactSnapshot.sha256) {
        errors.push(`Review artifact changed or became unavailable during validation: ${gateHelpers.normalizePath(artifactPath)}.`);
        return null;
    }
    const receiptPath = artifactPath.replace(/\.md$/, '-receipt.json');
    let receipt: ReviewReceipt | null = null;
    let receiptReadError: string | null = null;
    if (fs.existsSync(receiptPath) && fs.statSync(receiptPath).isFile()) {
        if (!isReviewArtifactPathInsideRoots(repoRoot, artifactReviewsRoot, receiptPath)) {
            errors.push(formatReviewArtifactPathEscapeViolation('Review receipt path', receiptPath));
            return null;
        }
        try {
            const receiptSnapshot = readReviewArtifactJsonSnapshot(receiptPath);
            if (!receiptSnapshot.valid || !isPlainObject(receiptSnapshot.value)) {
                throw new Error('invalid receipt snapshot');
            }
            receipt = receiptSnapshot.value as unknown as ReviewReceipt;
        } catch {
            receiptReadError = `Review receipt for '${entry.review}' is invalid JSON: ${gateHelpers.normalizePath(receiptPath)}.`;
            receipt = null;
        }
    }
    if (entry.review_context_present && entry.review_context_path) {
        reviewContextPath = path.resolve(entry.review_context_path);
        if (!isReviewArtifactPathInsideRoots(repoRoot, artifactReviewsRoot, reviewContextPath)) {
            errors.push(formatReviewArtifactPathEscapeViolation('Review context artifact path', reviewContextPath));
            reviewContextPath = null;
        } else if (fs.existsSync(reviewContextPath) && fs.statSync(reviewContextPath).isFile()) {
            const reviewContextSnapshot = readReviewArtifactJsonSnapshot(reviewContextPath);
            if (reviewContextSnapshot.valid && isPlainObject(reviewContextSnapshot.value)) {
                reviewContext = reviewContextSnapshot.value;
                reviewContextSha256 = reviewContextSnapshot.sha256;
            }
        }
    }
    return {
        path: artifactPath,
        content: artifactSnapshot.value,
        reviewContext,
        reviewContextPath,
        reviewContextSha256,
        artifactSha256: artifactSnapshot.sha256,
        receipt,
        receiptReadError
    };
}

/** Audits the claimed review artifacts and reads them for validation inside one read barrier. */
export function readReviewGateArtifacts(options: {
    repoRoot: string;
    taskId: string | null;
    requiredReviews: Record<string, boolean>;
    verdicts: Record<string, string>;
    reviewsRoot?: string;
}): ReviewGateArtifacts {
    const { repoRoot } = options;
    const entries: Record<string, ReviewArtifactEntry> = {};
    const violations: string[] = [];
    const artifactReviewsRoot = options.reviewsRoot
        ? requireResolvedPath(
            gateHelpers.resolvePathInsideRepo(String(options.reviewsRoot || '').trim(), repoRoot, { allowMissing: true }),
            'ReviewsRoot'
        )
        : gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    if (!gateHelpers.isPathRealpathInsideRoot(artifactReviewsRoot, repoRoot, { allowMissing: true })) {
        const audit = {
            reviews_root: gateHelpers.normalizePath(artifactReviewsRoot),
            checked: [],
            violations: [formatReviewArtifactRootEscapeViolation(artifactReviewsRoot)],
            compaction_warnings: [],
            compaction_warning_count: 0
        };
        return { audit, entries, violations };
    }
    const audit = withReviewArtifactReadBarrier(artifactReviewsRoot, () => {
        const evidence = testReviewArtifacts(
            repoRoot,
            options.taskId,
            options.requiredReviews,
            options.verdicts,
            options.reviewsRoot || ''
        );
        const evidenceReviewsRoot = evidence.reviews_root ? path.resolve(evidence.reviews_root) : artifactReviewsRoot;
        if (evidenceReviewsRoot !== artifactReviewsRoot) {
            violations.push(
                `Review artifact evidence root changed during validation: expected ${gateHelpers.normalizePath(artifactReviewsRoot)}, got ${gateHelpers.normalizePath(evidenceReviewsRoot)}.`
            );
            return evidence;
        }

        for (const entry of evidence.checked) {
            if (!entry.present || !entry.path) continue;
            try {
                const artifact = readCheckedReviewArtifact(repoRoot, artifactReviewsRoot, entry, violations);
                if (artifact) entries[entry.review] = artifact;
            } catch {
                // Leave unreadable entries out of the evidence map.
            }
        }
        return evidence;
    });
    return { audit, entries, violations };
}
