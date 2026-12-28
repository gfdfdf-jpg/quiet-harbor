import * as path from 'node:path';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import {
    applyDeclaredValidation,
    readDeclaredValidationRequirement
} from './next-step-declared-validation-readiness';
import { createNextStepEffectPlanner, type NextStepEffectController } from './next-step-effects';
import type { QualityChecklistTarget } from './next-step-quality-checklist-answers';
import { normalizeChecklistStatus, readJsonRecordOrNull } from './next-step-quality-checklist-artifact';
import { readReviewFailureCadence, skipChecklistByCadence } from './next-step-quality-checklist-cadence';
import { decideRecordedChecklist, isUsableChecklistRecord } from './next-step-quality-checklist-recorded';
import { requireFirstChecklistAnswers, requireFreshChecklistAnswers } from './next-step-quality-checklist-required-answers';
import {
    buildQualityChecklistReadiness,
    countArray,
    type NextStepQualityChecklistReadiness,
    type QualityChecklistDecision
} from './next-step-quality-checklist-result';
import {
    readQualityChecklistPolicy,
    resolveQualityChecklistScope,
    type QualityChecklistPolicy,
    type QualityChecklistScope
} from './next-step-quality-checklist-scope';
import { fileExists } from './next-step-review-artifact-files';

export { TRUST_BOUNDARY_CITED_CASE_RUN_NOTE } from './next-step-quality-checklist-question-reference';
export {
    buildNextStepQualityChecklistSummary,
    markQualityChecklistReadinessStaleForWorkspace
} from './next-step-quality-checklist-result';
export type {
    NextStepQualityChecklistEffect,
    NextStepQualityChecklistEvidenceStatus,
    NextStepQualityChecklistReadiness,
    NextStepQualityChecklistSummary
} from './next-step-quality-checklist-result';
export {
    readInspectionFailureFacts,
    VALIDATION_INSPECTION_RETRY_LIMIT,
    type NextStepValidationRejectionFacts
} from './next-step-validation-inspection-failure';

export interface QualityChecklistReadinessOptions {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    preflight: Record<string, unknown> | null;
    preflightPath: string;
    preflightSha256: string | null;
    workflowConfig: Record<string, unknown> | null;
    inspection?: ValidationEvidenceInspection;
    effects?: NextStepEffectController;
    /** `--inspection-retry` of this invocation: the bound of a typed validation inspection race. */
    inspectionRetry?: string | null;
}

/** The answers that need no checklist evidence; null when the current scope has to be checked. */
function decideWithoutEvidence(scope: QualityChecklistScope, cadenceViolation: string | null): QualityChecklistDecision | null {
    if (cadenceViolation && scope.required) {
        return {
            ready: true,
            status: 'CONFIG_ERROR',
            evidenceStatus: 'invalid',
            effect: 'invalid',
            reason: `Quality checklist workflow configuration is invalid. ${cadenceViolation}`
        };
    }
    if (!scope.enabled) {
        return {
            ready: true,
            evidenceStatus: 'disabled',
            effect: 'disabled',
            reason: 'Optional quality checks are disabled for the effective workflow configuration.'
        };
    }
    return scope.required ? null : {
        ready: true,
        evidenceStatus: 'not_required',
        effect: 'not_required',
        reason: 'The current preflight has no changed files, so optional quality checks are not required for this cycle.'
    };
}

function decideFromEvidence(
    target: QualityChecklistTarget,
    policy: QualityChecklistPolicy,
    scope: QualityChecklistScope,
    declaredRequired: boolean,
    { reviewsRoot, preflightSha256 }: Pick<QualityChecklistReadinessOptions, 'reviewsRoot' | 'preflightSha256'>
): QualityChecklistDecision {
    const interval = policy.cadenceInterval.value;
    const artifactPath = path.join(reviewsRoot, `${target.taskId}-quality-checklist.json`);
    const artifactExists = fileExists(artifactPath);
    const existingArtifact = artifactExists ? readJsonRecordOrNull(artifactPath) : null;
    const previousStatus = normalizeChecklistStatus(existingArtifact?.status);
    const forceChecklistRun = (artifactExists && !isUsableChecklistRecord(existingArtifact, target.taskId))
        || previousStatus === 'ACTION_REQUIRED'
        || previousStatus === 'CONFIG_ERROR'
        || countArray(existingArtifact?.actions_required) > 0
        || !!policy.ruleSetDiagnostic;
    const cadence = readReviewFailureCadence(target.repoRoot, target.taskId, interval, declaredRequired);
    if (cadence.skip && !forceChecklistRun && !scope.trustBoundaryRequired && !declaredRequired) {
        return skipChecklistByCadence(target, existingArtifact,
            { artifactPath, preflightSha256, failureCount: cadence.failureCount, interval });
    }
    if (cadence.due && artifactExists && !forceChecklistRun) {
        return requireFreshChecklistAnswers(target, scope.activeRules, {
            artifactPath,
            artifact: existingArtifact,
            status: previousStatus || null,
            reason: cadence.testResetPending
                ? 'The first failed test review requires a one-time fresh quality checklist.'
                : `Quality checklist cadence requires fresh answers after review failure ${cadence.failureCount} because review_failure_cadence_interval=${interval} was reached.`
        });
    }
    if (!fileExists(artifactPath)) {
        return requireFirstChecklistAnswers(target, scope, artifactPath, policy.ruleSetDiagnostic);
    }
    return decideRecordedChecklist(target, policy, scope, artifactPath, preflightSha256);
}

export function readQualityChecklistReadiness(options: QualityChecklistReadinessOptions): NextStepQualityChecklistReadiness {
    const { repoRoot, taskId, preflight, preflightPath, preflightSha256, inspection, inspectionRetry } = options;
    const target = { repoRoot, taskId, preflightPath, effects: options.effects ?? createNextStepEffectPlanner() };
    const policy = readQualityChecklistPolicy(options.workflowConfig?.optional_quality_checks);
    const declaredValidation = readDeclaredValidationRequirement(repoRoot, preflight);
    const scope = resolveQualityChecklistScope(repoRoot, preflight, policy, declaredValidation.required);
    const decision = decideWithoutEvidence(scope, policy.cadenceInterval.violation)
        ?? decideFromEvidence(target, policy, scope, declaredValidation.required, options);
    const readiness = buildQualityChecklistReadiness(scope, decision, policy.cadenceInterval.value, target);
    return declaredValidation.required
        ? applyDeclaredValidation(readiness, decision.artifact ?? null, declaredValidation,
            { target, preflight, preflightSha256, inspection, inspectionRetry })
        : readiness;
}
