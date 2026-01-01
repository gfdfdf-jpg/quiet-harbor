import * as path from 'node:path';
import { readValidationFile, validationDigest } from '../../core/project-validation-identity';
import type { ValidationAttempt } from '../../core/project-validation-contract';
import { isPlainRecord } from '../../core/records';
import type { QualityValidationObligation } from '../quality-checklist/quality-checklist-validation-phases';
import { validationPaths } from '../project-validation/authority';
import { iterateRemediationOriginCandidates } from '../review-remediation/review-remediation-origin';
import { collectRemediationLaneHistory } from '../review-remediation/review-remediation-scope-review-types';
import { validateReviewRemediationBaselineArtifact } from '../review-remediation/review-remediation-baseline';
import { resolveFailedReviewTaskCriteriaChange } from '../review-remediation/review-remediation-task-criteria';
import { isDocumentFixPreservingReview } from '../review-remediation/review-remediation-execution-authority';
import { retainedNativeCaseOutput, withoutElapsedTimes } from './native-case-output';

export interface ReviewedSemanticBindingOptions {
    repoRoot: string; taskId: string; preflightPath: string; preflightSha256: string;
    scopeContentSha256: string;
}

/** Callers authenticate current execution before looking up the reviewed semantic binding. */
export function readReviewedSemanticBindings(options: ReviewedSemanticBindingOptions, reviewTypes: string[], taskIntent: string,
    acceptsBinding = (binding: Record<string, unknown>) => isPlainRecord(binding.case_execution) && !binding.case_execution.expected_failure) {
    if (!reviewTypes.length) return { bindings: [], preservesDocuments: false };
    const { repoRoot, taskId } = options;
    const candidates = iterateRemediationOriginCandidates({ repoRoot, taskId, requiredReviewTypes: reviewTypes,
        mayIncludeBaseline: baseline => {
            const coverage = isPlainRecord(baseline) && isPlainRecord(baseline.origin_coverage_contract)
                ? baseline.origin_coverage_contract : null;
            return Array.isArray(coverage?.obligations) && coverage.obligations.some(obligation =>
                isPlainRecord(obligation) && isPlainRecord(obligation.validation_binding) && acceptsBinding(obligation.validation_binding));
        } });
    const history = collectRemediationLaneHistory({ repoRoot, taskId });
    for (const candidate of candidates) {
        if (candidate.failed) continue;
        const details = history.lanes.get(candidate.reviewType)?.details;
        const hash = String(details?.remediation_baseline_snapshot_sha256 ?? '');
        const baseline = validateReviewRemediationBaselineArtifact({
            artifactPath: path.resolve(repoRoot, String(details?.remediation_baseline_snapshot_path ?? '')),
            expectedArtifactSha256: hash, expectedTaskId: taskId, expectedReviewType: candidate.reviewType });
        if (!baseline.valid || !baseline.artifact || resolveFailedReviewTaskCriteriaChange({ repoRoot, taskId,
            baseline: baseline.artifact, baselineSha256: hash, currentTaskIntent: taskIntent }) !== false) continue;
        const bindings = baseline.artifact.origin_coverage_contract?.obligations.flatMap(({ validation_binding: binding }) =>
            isPlainRecord(binding) && acceptsBinding(binding) ? [binding] : []) ?? [];
        if (bindings.length) return { bindings, preservesDocuments: bindings.some(binding =>
            binding.case_execution?.scope_content_sha256 !== options.scopeContentSha256)
            && isDocumentFixPreservingReview({ taskId, reviewType: candidate.reviewType,
                reviewsRoot: path.dirname(options.preflightPath), preflightSha256: options.preflightSha256,
                reviewTreeSha256: baseline.artifact.bindings.tree.review_tree_state_sha256 }) };
    }
    return { bindings: [], preservesDocuments: false };
}

function retainedRecipeSemantics(repoRoot: string, taskId: string, binding: QualityValidationObligation) {
    if (!binding.attempt_id || !binding.result_sha256) return null;
    const directory = `${validationPaths(repoRoot, taskId).attempts}/${binding.attempt_id}`;
    const resultFile = readValidationFile(repoRoot, directory + '/result.json');
    if (resultFile.identity.sha256 !== binding.result_sha256) return null;
    const result: unknown = JSON.parse(resultFile.bytes.toString('utf8'));
    if (!isPlainRecord(result) || result.expected_failure !== false) return null;
    const attemptFile = readValidationFile(repoRoot, directory + '/attempt.json');
    if (attemptFile.identity.sha256 !== result.attempt_sha256) return null;
    const attempt = JSON.parse(attemptFile.bytes.toString('utf8')) as ValidationAttempt;
    if (attempt.snapshot.snapshot_sha256 !== binding.snapshot_sha256) return null;
    const { authority_sha256, recipe, tool, inputs } = attempt.snapshot;
    return validationDigest({ authority_sha256, recipe, tool, inputs, status: result.status, cases: result.cases,
        output: binding.case_execution ? withoutElapsedTimes(retainedNativeCaseOutput(repoRoot, binding.case_execution).text) : null });
}

export function retainDocumentRecipeObligations(options: ReviewedSemanticBindingOptions & {
    reviewType: string; taskIntent: string; obligations: QualityValidationObligation[];
}): QualityValidationObligation[] {
    if (!options.obligations.length) return options.obligations;
    const reviewed = readReviewedSemanticBindings(options, [options.reviewType], options.taskIntent,
        binding => binding.recipe_id !== 'native-task-command' && binding.execution === 'OBSERVED');
    if (!reviewed.preservesDocuments) return options.obligations;
    return options.obligations.map(current => {
        const previous = reviewed.bindings.find(binding => binding.recipe_id === current.recipe_id
            && binding.target_id === current.target_id && binding.selector === current.selector
            && binding.result_status === current.result_status && current.execution === 'OBSERVED'
            && validationDigest(binding.source_identity) === validationDigest(current.source_identity));
        if (!previous) return current;
        try {
            const previousResult = retainedRecipeSemantics(options.repoRoot, options.taskId, previous);
            return previousResult && previousResult === retainedRecipeSemantics(options.repoRoot, options.taskId, current)
                ? structuredClone(previous) : current;
        } catch { return current; }
    });
}
