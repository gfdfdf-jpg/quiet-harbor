import { createInvocationReadMemoKey } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { readReviewValidationNode } from './review-validation-invocation';
import * as path from 'node:path';
import { readPreservedReviewCoverage } from '../review-remediation/test-only-review-preservation';
import type { ResolvedClassificationConfig } from '../preflight/classify-change';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewRelevantScopeWithoutCloseout,
    computeReviewReuseCodeScopeFingerprint
} from '../review-reuse/review-reuse';

interface CoverageChangedFileOptions {
    reviewType: string;
    preflight: Record<string, unknown>;
    repoRoot: string;
}
const COVERAGE_CHANGED_FILES = createInvocationReadMemoKey<string[]>('review-coverage-changed-files');

export function resolveReviewCoverageChangedFiles(options: CoverageChangedFileOptions): string[] {
    return readReviewValidationNode(COVERAGE_CHANGED_FILES, () => options, () => {
        countNextStepWork('derive:review_coverage_changed_files');
        const files = deriveReviewCoverageChangedFiles(options);
        countNextStepWork('visit:review_coverage_selected_file', files.length);
        return files;
    });
}

function deriveReviewCoverageChangedFiles(options: CoverageChangedFileOptions): string[] {
    const reviewType = String(options.reviewType || '').trim().toLowerCase();
    if (reviewType !== 'test' && options.preflight.task_id) {
        const taskId = String(options.preflight.task_id);
        const reviewsRoot = path.join(options.repoRoot, 'garda-agent-orchestrator/runtime/reviews');
        const preserved = readPreservedReviewCoverage({ ...options, taskId, reviewsRoot,
            preflightPath: path.join(reviewsRoot, `${taskId}-preflight.json`) });
        if (preserved) return preserved.obligations.filter(item => item.kind === 'file').map(item => item.target).sort();
    }
    return resolveInitialReviewCoverageChangedFiles({ ...options, reviewType });
}

export function resolveInitialReviewCoverageChangedFiles(
    options: CoverageChangedFileOptions,
    classificationConfig?: ResolvedClassificationConfig
): string[] {
    const { reviewType, preflight, repoRoot } = options;
    if (reviewType === 'test') {
        const scope = computeReviewRelevantScopeFingerprint(preflight, repoRoot, classificationConfig);
        return scope.documentation_review ? [...scope.all_changed_files].sort() : scope.review_relevant_changed_files;
    }
    const scope = computeReviewReuseCodeScopeFingerprint(reviewType, preflight, repoRoot, classificationConfig);
    // Documentation work can include tests; fresh review evidence must cover the authored documentation.
    if (scope.documentation_review) {
        return scope.docs_only_changed_files;
    }
    if (scope.test_only && scope.all_changed_files.length > 0) {
        return computeReviewRelevantScopeWithoutCloseout(preflight, repoRoot, classificationConfig).review_relevant_changed_files;
    }
    return scope.non_test_changed_files;
}
