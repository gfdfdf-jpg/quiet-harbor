import * as path from 'node:path';
import { assertRequiredTaskValidation } from '../completion/completion-full-suite-evidence';
import type { ReviewCoverageContract } from '../review/review-coverage-ledger';
import { joinOrchestratorPath } from '../shared/helpers';
import {
    buildFocusedIntermediateValidationEvidence,
    type ReviewContextFocusedIntermediateEvidence
} from './review-context-focused-intermediate-evidence';
import {
    buildManualValidationEvidence,
    type ReviewContextManualValidationEvidence
} from './review-context-manual-validation-evidence';
import {
    assertReviewContextTrustBoundaryAnalysisReady,
    readReviewContextTrustBoundaryAnalysis,
    type ReviewContextTrustBoundaryAnalysis
} from './review-context-trust-boundary-analysis';
import {
    buildFullSuiteValidationEvidence,
    type ReviewContextFullSuiteValidationEvidence
} from './review-context-validation-evidence';

export interface ReviewValidationRecords {
    fullSuite: ReviewContextFullSuiteValidationEvidence | null;
    manual: ReviewContextManualValidationEvidence | null;
    focusedIntermediate: ReviewContextFocusedIntermediateEvidence;
    trustBoundary: ReviewContextTrustBoundaryAnalysis;
}

/** Reads what already validated the change, and refuses a review whose required validation is missing. */
export function collectReviewValidationRecords(options: {
    repoRoot: string;
    taskId: string | null;
    reviewType: string;
    preflight: Record<string, unknown>;
    preflightPath: string;
    preflightSha256: string;
    changedFiles: readonly string[];
    taskPlan: Parameters<typeof assertRequiredTaskValidation>[0]['taskPlan'] | undefined;
    focusedRequiredTestPath: string | null;
    coverageContract: ReviewCoverageContract;
}): ReviewValidationRecords {
    const { repoRoot, taskId, reviewType, preflightPath, preflightSha256 } = options;
    const reviewsRoot = path.dirname(preflightPath);
    const fullSuite = buildFullSuiteValidationEvidence({ repoRoot, taskId, reviewType, preflightPath, preflightSha256 });
    // Direct context creation must enforce the same evidence as the navigator.
    if (taskId && options.taskPlan) {
        assertRequiredTaskValidation({
            repoRoot, taskId, taskPlan: options.taskPlan, preflightPath, preflightSha256,
            reviewsRoot, eventsRoot: joinOrchestratorPath(repoRoot, 'runtime/task-events'),
            taskTestAttempt: fullSuite?.command && fullSuite.artifact_sha256 && fullSuite.validation_plan
                ? { command: fullSuite.command, artifactSha256: fullSuite.artifact_sha256,
                    selectedAt: fullSuite.validation_plan.binding?.selected_at ?? null,
                    passed: fullSuite.status === 'PASSED' && fullSuite.cycle_binding_valid === true }
                : null
        });
    }
    const manual = buildManualValidationEvidence({ repoRoot, taskId, reviewType });
    const focusedIntermediate = buildFocusedIntermediateValidationEvidence({
        repoRoot,
        reviewsRoot,
        taskId,
        reviewType,
        changedFiles: options.changedFiles,
        focusedRequiredTestPath: options.focusedRequiredTestPath,
        preflightPath,
        preflightSha256,
        coverageContract: options.coverageContract
    });
    const trustBoundary = readReviewContextTrustBoundaryAnalysis({
        repoRoot,
        taskId,
        preflight: options.preflight,
        preflightSha256
    });
    assertReviewContextTrustBoundaryAnalysisReady(trustBoundary);
    return { fullSuite, manual, focusedIntermediate, trustBoundary };
}
