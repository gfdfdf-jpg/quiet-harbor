import * as path from 'node:path';

import { matchAnyRegex } from '../../../../gate-runtime/text-utils';
import type { ResolvedClassificationConfig } from '../../../../gates/preflight/classify-change';
import type { computeReviewReuseCodeScopeFingerprint } from '../../../../gates/review-reuse/review-reuse';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { DEFAULT_REFACTOR_PATH_REGEXES } from '../../../../policy/default-path-regexes';
import type { TimelineEventsSummaryResult } from './review-context-command-binding';
import { tryAcceptCurrentPassReviewEvidence } from './review-context-flow-current-pass-reuse';
import { hasFullDiffFallbackScopedDiff, normalizeLowerText } from './review-context-flow-json';

const TEST_DELTA_DOMAIN_REUSE_REVIEW_TYPES = new Set([
    'db',
    'security',
    'refactor',
    'api',
    'performance',
    'infra',
    'dependency'
]);

function getCandidateTestDeltaFiles(
    codeScopeFingerprint: ReturnType<typeof computeReviewReuseCodeScopeFingerprint>
): string[] {
    const nonTestOrDocFiles = new Set([
        ...codeScopeFingerprint.non_test_changed_files,
        ...codeScopeFingerprint.docs_only_changed_files
    ]);
    return codeScopeFingerprint.all_changed_files
        .filter((filePath) => !nonTestOrDocFiles.has(filePath))
        .sort();
}

function findSensitiveTestDeltaFiles(
    classificationConfig: ResolvedClassificationConfig,
    testDeltaFiles: readonly string[]
): string[] {
    if (testDeltaFiles.length === 0) {
        return [];
    }
    const sensitiveRegexes = [
        ...classificationConfig.db_trigger_regexes,
        ...classificationConfig.security_trigger_regexes,
        ...classificationConfig.api_trigger_regexes,
        ...classificationConfig.dependency_trigger_regexes,
        ...classificationConfig.infra_trigger_regexes,
        ...classificationConfig.performance_trigger_regexes,
        ...classificationConfig.fast_path_sensitive_regexes,
        ...DEFAULT_REFACTOR_PATH_REGEXES
    ];
    return testDeltaFiles.filter((filePath) => (
        gateHelpers.testPathPrefix(filePath, classificationConfig.protected_control_plane_roots)
        || matchAnyRegex(filePath, sensitiveRegexes, {
            skipInvalidRegex: true,
            caseInsensitive: true
        })
    ));
}

export function evaluateTestOnlyDeltaReuseEligibility(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    currentReviewContext: Record<string, unknown>;
    codeScopeFingerprint: ReturnType<typeof computeReviewReuseCodeScopeFingerprint>;
    classificationConfig: ResolvedClassificationConfig;
    timelineEventsSummary?: TimelineEventsSummaryResult | null;
}): { allowed: boolean; reason: string } {
    const reviewType = normalizeLowerText(options.reviewType);
    if (!TEST_DELTA_DOMAIN_REUSE_REVIEW_TYPES.has(reviewType)) {
        return { allowed: false, reason: 'review type is not eligible for test-only delta domain reuse' };
    }
    if (!hasFullDiffFallbackScopedDiff(options.currentReviewContext)) {
        return { allowed: false, reason: 'current review context is not a full-diff fallback scoped context' };
    }
    if (options.codeScopeFingerprint.non_test_changed_files.length === 0) {
        return { allowed: false, reason: 'current preflight has no non-test code scope to compare with prior review evidence' };
    }
    const testDeltaFiles = getCandidateTestDeltaFiles(options.codeScopeFingerprint);
    if (testDeltaFiles.length === 0) {
        return { allowed: false, reason: 'current preflight has no test-only delta files' };
    }
    const sensitiveTestDeltaFiles = findSensitiveTestDeltaFiles(options.classificationConfig, testDeltaFiles);
    if (sensitiveTestDeltaFiles.length > 0) {
        return {
            allowed: false,
            reason: `test-only delta includes sensitive path(s): ${sensitiveTestDeltaFiles.slice(0, 8).join(', ')}`
        };
    }
    const reviewsRoot = path.dirname(options.preflightPath);
    const codeReviewContextPath = path.join(reviewsRoot, `${options.taskId}-code-review-context.json`);
    const currentCodeReviewEvidence = tryAcceptCurrentPassReviewEvidence({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: 'code',
        preflightPath: options.preflightPath,
        preflightPayload: options.preflightPayload,
        reviewContextPath: codeReviewContextPath,
        timelineEventsSummary: options.timelineEventsSummary
    });
    if (!currentCodeReviewEvidence.accepted) {
        return {
            allowed: false,
            reason: `current-cycle code review reuse evidence is not accepted: ${currentCodeReviewEvidence.reason}`
        };
    }
    if (!currentCodeReviewEvidence.reusedExistingReview) {
        return {
            allowed: false,
            reason: 'current-cycle code review evidence is fresh rather than reused'
        };
    }
    return {
        allowed: true,
        reason: `only test files changed after accepted code scope; current code reuse receipt=${currentCodeReviewEvidence.receiptPath || 'unknown'}; test files=${testDeltaFiles.join(', ')}`
    };
}
