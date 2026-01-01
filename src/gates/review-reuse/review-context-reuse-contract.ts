import { normalizePath, stringSha256 } from '../shared/helpers';
import { toLowerHash, toRecord, toSourceFileSummary, toStringList } from './review-reuse-value-readers';

export interface ReviewContextReuseContractBindings {
    coverageContractSha256: string | null;
    ruleContextSha256: string | null;
    reviewExecutionContractSha256: string | null;
    reviewExecutionMode: 'FULL' | 'DELTA' | null;
    reviewExecutionFullScopeSha256: string | null;
}

export function computeReviewRuleContextReuseHash(
    reviewContext: Record<string, unknown>
): string | null {
    const ruleContext = toRecord(reviewContext.rule_context);
    const reviewerHandoff = toRecord(reviewContext.reviewer_handoff);
    const rolePrompt = toRecord(reviewerHandoff.role_prompt);
    const promptTemplate = toRecord(reviewerHandoff.prompt_template);
    const outputTemplate = toRecord(reviewerHandoff.output_template);
    const reviewLane = toRecord(reviewContext.review_lane);
    const reviewLaneBindingSha256 = toLowerHash(reviewLane.binding_sha256);
    const selectedSkill = Object.keys(toRecord(ruleContext.selected_skill)).length > 0
        ? toRecord(ruleContext.selected_skill)
        : toRecord(rolePrompt.selected_skill);
    const sourceFiles = toSourceFileSummary(ruleContext.source_files);
    const instructionContractSha256 = toLowerHash(ruleContext.instruction_contract_sha256);
    const legacyPromptBindings = instructionContractSha256
        ? {}
        : {
            role_prompt_sha256: toLowerHash(ruleContext.role_prompt_sha256)
                || toLowerHash(rolePrompt.artifact_sha256),
            prompt_template_sha256: toLowerHash(ruleContext.prompt_template_sha256)
                || toLowerHash(promptTemplate.artifact_sha256),
            output_template_sha256: toLowerHash(ruleContext.output_template_sha256)
                || toLowerHash(outputTemplate.artifact_sha256)
        };
    const snapshot = {
        source_file_count: typeof ruleContext.source_file_count === 'number'
            ? ruleContext.source_file_count
            : null,
        strip_examples_applied: ruleContext.strip_examples_applied === true,
        strip_code_blocks_applied: ruleContext.strip_code_blocks_applied === true,
        source_files: sourceFiles,
        selected_skill: {
            skill_id: String(selectedSkill.skill_id || '').trim() || null,
            skill_path: normalizePath(String(selectedSkill.skill_path || '').trim()) || null,
            skill_sha256: toLowerHash(selectedSkill.skill_sha256),
            skill_entrypoint_exists: selectedSkill.skill_entrypoint_exists === true,
            candidate_skill_ids: toStringList(selectedSkill.candidate_skill_ids),
            ...(Object.keys(toRecord(selectedSkill.reference_binding)).length > 0
                ? { required_reference_binding_sha256: stringSha256(JSON.stringify(selectedSkill.reference_binding)) }
                : {})
        },
        ...(instructionContractSha256
            ? { instruction_contract_sha256: instructionContractSha256 }
            : legacyPromptBindings),
        ...(reviewLaneBindingSha256 ? { review_lane_binding_sha256: reviewLaneBindingSha256 } : {})
    };
    const hasInstructionBinding = sourceFiles.length > 0
        || !!snapshot.selected_skill.skill_sha256
        || !!instructionContractSha256
        || Object.values(legacyPromptBindings).some(Boolean);
    return hasInstructionBinding ? stringSha256(JSON.stringify(snapshot)) : null;
}

export function resolveReviewContextReuseContractBindings(
    reviewContext: Record<string, unknown>
): ReviewContextReuseContractBindings {
    const coverageContract = toRecord(reviewContext.coverage_contract);
    const reviewExecution = toRecord(reviewContext.review_execution);
    const reviewExecutionMode = String(reviewExecution.mode || '').trim().toUpperCase();
    return {
        coverageContractSha256: toLowerHash(coverageContract.contract_sha256),
        ruleContextSha256: computeReviewRuleContextReuseHash(reviewContext),
        reviewExecutionContractSha256: toLowerHash(reviewExecution.contract_sha256),
        reviewExecutionMode: reviewExecutionMode === 'FULL' || reviewExecutionMode === 'DELTA'
            ? reviewExecutionMode
            : null,
        reviewExecutionFullScopeSha256: toLowerHash(reviewExecution.full_review_scope_sha256)
    };
}

export function resolveReviewReceiptReuseContractBindings(
    receipt: Record<string, unknown>
): ReviewContextReuseContractBindings {
    const reviewCoverage = toRecord(receipt.review_coverage);
    const reviewOutputContract = toRecord(receipt.review_output_contract);
    const findingsReport = toRecord(receipt.review_findings_report);
    const reportReviewExecution = toRecord(findingsReport.review_execution);
    const reviewExecutionMode = String(
        receipt.review_execution_mode
        || reviewOutputContract.review_execution_mode
        || reportReviewExecution.mode
        || ''
    ).trim().toUpperCase();
    return {
        coverageContractSha256: toLowerHash(receipt.review_coverage_contract_sha256)
            || toLowerHash(reviewCoverage.coverage_contract_sha256)
            || toLowerHash(reviewOutputContract.coverage_contract_sha256),
        ruleContextSha256: toLowerHash(receipt.review_rule_context_sha256),
        reviewExecutionContractSha256: toLowerHash(receipt.review_execution_contract_sha256)
            || toLowerHash(reviewOutputContract.review_execution_contract_sha256)
            || toLowerHash(reportReviewExecution.contract_sha256),
        reviewExecutionMode: reviewExecutionMode === 'FULL' || reviewExecutionMode === 'DELTA'
            ? reviewExecutionMode
            : null,
        reviewExecutionFullScopeSha256: toLowerHash(receipt.review_execution_full_scope_sha256)
            || toLowerHash(reviewOutputContract.review_execution_full_scope_sha256)
            || toLowerHash(reportReviewExecution.full_review_scope_sha256)
    };
}

export function getReviewContextReuseContractBindingMismatch(
    historicalBindings: ReviewContextReuseContractBindings,
    currentBindings: ReviewContextReuseContractBindings
): string | null {
    const mismatches: string[] = [];
    if (
        !historicalBindings.coverageContractSha256
        || !currentBindings.coverageContractSha256
        || historicalBindings.coverageContractSha256 !== currentBindings.coverageContractSha256
    ) {
        mismatches.push(
            'reused review coverage contract does not match the current review context: ' +
            `historical coverage_contract_sha256=${historicalBindings.coverageContractSha256 || 'missing'}; ` +
            `current coverage_contract_sha256=${currentBindings.coverageContractSha256 || 'missing'}`
        );
    }
    if (
        !historicalBindings.ruleContextSha256
        || !currentBindings.ruleContextSha256
        || historicalBindings.ruleContextSha256 !== currentBindings.ruleContextSha256
    ) {
        mismatches.push(
            'reused review rule context does not match the current review context: ' +
            `historical rule_context_sha256=${historicalBindings.ruleContextSha256 || 'missing'}; ` +
            `current rule_context_sha256=${currentBindings.ruleContextSha256 || 'missing'}`
        );
    }
    if (!currentBindings.reviewExecutionMode) {
        mismatches.push('current review context is missing a valid FULL/DELTA review execution mode');
    } else if (
        historicalBindings.reviewExecutionMode
        && historicalBindings.reviewExecutionMode !== currentBindings.reviewExecutionMode
    ) {
        mismatches.push(
            'reused review execution mode does not match the current review context: '
            + `historical mode=${historicalBindings.reviewExecutionMode}; `
            + `current mode=${currentBindings.reviewExecutionMode}`
        );
    } else if (
        currentBindings.reviewExecutionMode === 'DELTA'
        && !historicalBindings.reviewExecutionMode
    ) {
        mismatches.push('reused review execution mode is missing for a current DELTA review context');
    }
    if (!currentBindings.reviewExecutionFullScopeSha256) {
        mismatches.push('current review context is missing its review execution full-scope binding');
    } else if (
        currentBindings.reviewExecutionMode === 'DELTA'
        && historicalBindings.reviewExecutionFullScopeSha256
        && historicalBindings.reviewExecutionFullScopeSha256
            !== currentBindings.reviewExecutionFullScopeSha256
    ) {
        mismatches.push(
            'reused review execution full scope does not match the current review context: '
            + `historical full_review_scope_sha256=${historicalBindings.reviewExecutionFullScopeSha256}; `
            + `current full_review_scope_sha256=${currentBindings.reviewExecutionFullScopeSha256}`
        );
    } else if (
        currentBindings.reviewExecutionMode === 'DELTA'
        && !historicalBindings.reviewExecutionFullScopeSha256
    ) {
        mismatches.push('reused review execution full-scope binding is missing for a current DELTA review context');
    }
    if (
        currentBindings.reviewExecutionMode === 'DELTA'
        && (
            !historicalBindings.reviewExecutionContractSha256
            || !currentBindings.reviewExecutionContractSha256
            || historicalBindings.reviewExecutionContractSha256
                !== currentBindings.reviewExecutionContractSha256
        )
    ) {
        mismatches.push(
            'reused DELTA review execution contract does not match the current review context: '
            + `historical contract_sha256=${historicalBindings.reviewExecutionContractSha256 || 'missing'}; `
            + `current contract_sha256=${currentBindings.reviewExecutionContractSha256 || 'missing'}`
        );
    }
    return mismatches.length > 0 ? mismatches.join('; ') : null;
}
