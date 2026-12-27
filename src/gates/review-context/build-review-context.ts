import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringSha256 } from '../../gate-runtime/hash';
import { withReviewArtifactLock } from '../../gate-runtime/review-artifacts';
import {
    fileSha256,
    normalizePath,
    parseBool,
    resolvePathInsideRepo
} from '../shared/helpers';
import { getCanonicalReviewContextPath } from './review-context-paths';
import { preserveReviewContextCopy } from '../review/review-artifact-recovery';
import {
    buildReviewContextPreflightDiffExpectations,
    getReviewContextContractViolations,
} from './review-context-contract';
import { writeReviewedTreeDeltaBase } from '../review-remediation/reviewed-tree-delta-base';
import type { getTaskModeEvidence } from '../task-mode/task-mode';
import { writeReviewContextArtifactFiles } from './review-context-artifacts';
import { resolveReviewAssignment, type ReviewAssignment, type ReviewAssignmentOptions } from './review-context-assignment';
import { resolveReviewContextLaneBinding } from './review-context-lane';
import { buildTaskScopeSection, captureReviewedChange } from './review-context-reviewed-change';
import {
    assertArtifactRealpathInsideRepo,
    buildReviewerPackage,
    type ReviewerPackageOptions
} from './review-context-reviewer-package';
import { buildReviewerRoutingSection } from './review-context-reviewer-routing';
import {
    getRulePack,
    resolveReviewContextTokenEconomyDecision,
    selectRulePackFiles,
    toNonNegativeInt,
    type ReviewContextTokenEconomyDecision,
    type TokenEconomyConfig
} from './review-context-token-economy';
import { collectReviewValidationRecords } from './review-context-validation-records';

export { getRulePack, selectRulePackFiles, toNonNegativeInt };
export type { TokenEconomyConfig };

export interface BuildReviewContextOptions extends ReviewAssignmentOptions, ReviewerPackageOptions {
    preflightPayload?: Record<string, unknown> | null;
    taskModePath?: string | null;
    tokenEconomyConfigPath: string;
    tokenEconomyConfigData?: TokenEconomyConfig | null;
    focusedRequiredTestPath?: string | null;
}

export { resolveCatalogReviewSkillBinding } from './review-context-skill-binding';

export function resolveContextOutputPath(explicitOutputPath: string, preflightPath: string, reviewType: string, repoRoot: string): string {
    if (explicitOutputPath && explicitOutputPath.trim()) {
        return resolvePathInsideRepo(explicitOutputPath, repoRoot, { allowMissing: true }) as string;
    }
    const preflightDir = path.dirname(preflightPath);
    const baseName = path.basename(preflightPath, path.extname(preflightPath)).replace(/-preflight$/, '');
    return getCanonicalReviewContextPath(preflightDir, baseName, reviewType);
}

export function resolveScopedDiffMetadataPath(explicitPath: string, preflightPath: string, reviewType: string, repoRoot: string): string {
    if (explicitPath && explicitPath.trim()) {
        return resolvePathInsideRepo(explicitPath, repoRoot, { allowMissing: true }) as string;
    }
    const preflightDir = path.dirname(preflightPath);
    const baseName = path.basename(preflightPath, path.extname(preflightPath)).replace(/-preflight$/, '');
    return path.resolve(preflightDir, `${baseName}-${reviewType}-scoped.json`);
}

const REVIEW_CONTEXT_COMPATIBILITY = {
    note: 'Use nested rule_pack.* and token_economy.* fields. Legacy top-level duplicates were removed in schema_version=2.',
    legacy_top_level_fields_removed: {
        selected_rule_files: 'rule_pack.selected_rule_files',
        selected_rule_count: 'rule_pack.selected_rule_count',
        full_rule_pack_files: 'rule_pack.full_rule_pack_files',
        omitted_rule_files: 'rule_pack.omitted_rule_files',
        omitted_rule_count: 'rule_pack.omitted_rule_count',
        omission_reason: 'rule_pack.omission_reason',
        token_economy_flags: 'token_economy.flags',
        omitted_sections: 'token_economy.omitted_sections',
        omitted_sections_count: 'token_economy.omitted_sections_count'
    }
};

function assertInputPathsInsideRepo(options: BuildReviewContextOptions): void {
    assertArtifactRealpathInsideRepo(options.repoRoot, options.preflightPath, 'PreflightPath');
    assertArtifactRealpathInsideRepo(options.repoRoot, options.outputPath, 'OutputPath', { allowMissing: true });
    if (options.scopedDiffMetadataPath) {
        assertArtifactRealpathInsideRepo(options.repoRoot, options.scopedDiffMetadataPath, 'ScopedDiffMetadataPath', { allowMissing: true });
    }
    if (options.tokenEconomyConfigPath) {
        assertArtifactRealpathInsideRepo(options.repoRoot, options.tokenEconomyConfigPath, 'TokenEconomyConfigPath', { allowMissing: true });
    }
}

function readTokenEconomyConfig(options: BuildReviewContextOptions): TokenEconomyConfig {
    if (options.tokenEconomyConfigData) {
        return options.tokenEconomyConfigData;
    }
    const configPath = options.tokenEconomyConfigPath;
    return configPath && fs.existsSync(configPath) && fs.statSync(configPath).isFile()
        ? JSON.parse(fs.readFileSync(configPath, 'utf8')) as TokenEconomyConfig
        : {};
}

function readScopedDiffMetadata(metadataPath: string) {
    if (!metadataPath || !fs.existsSync(metadataPath) || !fs.statSync(metadataPath).isFile()) {
        return null;
    }
    try {
        return JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    } catch (exc) {
        return { metadata_path: normalizePath(metadataPath), parse_error: String(exc) };
    }
}

function resolveTaskModeSha256(taskModeEvidence: ReturnType<typeof getTaskModeEvidence> | null): string | null {
    if (!taskModeEvidence?.evidence_path) {
        return null;
    }
    return taskModeEvidence.evidence_hash || (
        fs.existsSync(taskModeEvidence.evidence_path)
            ? fileSha256(taskModeEvidence.evidence_path)
            : null
    );
}

function buildRulePackSection(tokenEconomy: ReviewContextTokenEconomyDecision) {
    return {
        selected_rule_files: tokenEconomy.selectedRulePaths,
        selected_rule_count: tokenEconomy.selectedRulePaths.length,
        full_rule_pack_files: tokenEconomy.fullRulePaths,
        omitted_rule_files: tokenEconomy.omittedRulePaths,
        omitted_rule_count: tokenEconomy.omittedRulePaths.length,
        omission_reason: tokenEconomy.rulePackOmissionReason
    };
}

function buildTokenEconomySection(tokenEconomy: ReviewContextTokenEconomyDecision) {
    return {
        active: !!tokenEconomy.tokenEconomyActive,
        flags: tokenEconomy.tokenEconomyFlags,
        omitted_sections: tokenEconomy.omittedSections,
        omitted_sections_count: tokenEconomy.omittedSections.length,
        omission_reason: tokenEconomy.tokenEconomyOmissionReason
    };
}

function buildPlanSection({ plan }: ReviewAssignment['taskCriteria']) {
    return {
        plan_guided: plan.plan_guided,
        plan_path: plan.plan_path,
        plan_sha256: plan.plan_sha256,
        plan_summary: plan.plan_summary,
        available: plan.available,
        status: plan.status,
        actual_plan_sha256: plan.actual_plan_sha256
    };
}

/** The context is held to the same contract its readers apply, so a context without its diff material is never published. */
function assertReviewContextContract(
    options: Pick<BuildReviewContextOptions, 'repoRoot' | 'reviewType' | 'preflightPath' | 'outputPath'>,
    preflight: Record<string, unknown>,
    assignment: ReviewAssignment,
    diffExpectations: ReturnType<typeof buildReviewContextPreflightDiffExpectations>,
    reviewContext: Record<string, unknown>
): void {
    const diffMaterialViolations = getReviewContextContractViolations({
        contextPath: options.outputPath,
        reviewContext,
        expectedTaskId: assignment.taskId,
        expectedReviewType: options.reviewType,
        expectedPreflightPath: options.preflightPath,
        expectedPreflightSha256: assignment.preflightSha256,
        requireReviewType: true,
        requireTaskId: true,
        requirePreflightPath: true,
        requirePreflightSha256: true,
        expectedCoverageChangedFiles: assignment.coverageChangedFiles,
        expectedPreflightPayload: preflight,
        expectedReviewExecutionValidationAuthority: assignment.reviewExecution.validationAuthority,
        repoRoot: options.repoRoot,
        ...diffExpectations
    });
    if (diffMaterialViolations.length > 0) {
        throw new Error(
            `Review context cannot be built because required diff material is missing. ` +
            diffMaterialViolations.join(' ')
        );
    }
}

function publishReviewContext(options: {
    repoRoot: string;
    taskId: string | null;
    reviewType: string;
    outputPath: string;
    artifactFiles: ReturnType<typeof buildReviewerPackage>['artifactFiles'];
    reviewContext: Record<string, unknown>;
}): void {
    const { repoRoot, taskId, reviewType, outputPath } = options;
    withReviewArtifactLock(outputPath, () => {
        // Routing/launch binding may have refined the generated context before its receipt was recorded.
        // Keep those exact old bytes before a wording update replaces the canonical context. Cached bytes
        // carry no authority by themselves; historical receipts and timeline hashes still authenticate them.
        if (taskId) {
            try {
                preserveReviewContextCopy({ repoRoot, taskId, reviewType, contextPath: outputPath }, fs.readFileSync(outputPath, 'utf8'));
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
            }
        }
        writeReviewContextArtifactFiles({
            ...options.artifactFiles,
            outputPath,
            reviewContextPayload: options.reviewContext,
            repoRoot
        });
        if (taskId) preserveReviewContextCopy({ repoRoot, taskId, reviewType, contextPath: outputPath },
            fs.readFileSync(outputPath, 'utf8'));
    });
}

/**
 * Build review context for a specific review type and depth.
 * Builds the review-context artifact shape for the Node gate runtime.
 */
export function buildReviewContext(options: BuildReviewContextOptions) {
    const { reviewType, depth, preflightPath, tokenEconomyConfigPath, scopedDiffMetadataPath, outputPath, repoRoot } = options;
    assertInputPathsInsideRepo(options);

    const preflight = options.preflightPayload ?? JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
    const reviewLaneBinding = resolveReviewContextLaneBinding(preflight, reviewType);
    const customReviewLaneBinding = reviewLaneBinding.built_in ? null : reviewLaneBinding;
    const tokenEconomy = resolveReviewContextTokenEconomyDecision({
        reviewType,
        depth,
        repoRoot,
        tokenConfig: readTokenEconomyConfig(options)
    });
    const requiredReviews = preflight.required_reviews || {};
    const requiredReview = parseBool(requiredReviews[reviewType]);
    const assignment = resolveReviewAssignment(options, preflight, customReviewLaneBinding);
    const { taskId, preflightSha256, taskCriteria, coverageChangedFiles, coverageContract } = assignment;
    const { contract: reviewExecutionContract, validationAuthority: reviewExecutionValidationAuthority } = assignment.reviewExecution;

    const diffExpectations = buildReviewContextPreflightDiffExpectations(preflight, reviewType);
    const scopedDiffMetadata = readScopedDiffMetadata(scopedDiffMetadataPath);
    const change = captureReviewedChange(repoRoot, preflight, preflightPath, assignment.changedFiles);
    const taskModeSha256 = resolveTaskModeSha256(assignment.taskModeEvidence);
    const validation = collectReviewValidationRecords({
        repoRoot,
        taskId,
        reviewType,
        preflight,
        preflightPath,
        preflightSha256,
        changedFiles: change.changedFiles,
        taskPlan: assignment.taskModeEvidence?.plan,
        focusedRequiredTestPath: options.focusedRequiredTestPath || null,
        coverageContract
    });
    const reviewerPackage = buildReviewerPackage(options, {
        preflight,
        laneBinding: reviewLaneBinding,
        assignment,
        change,
        validation,
        tokenEconomy,
        taskModeSha256,
        scopedDiffExpected: diffExpectations.expectedScopedDiff
    });

    const result = {
        schema_version: 4,
        task_id: taskId,
        review_type: reviewType,
        depth,
        token_economy_active: !!tokenEconomy.tokenEconomyActive,
        required_review: requiredReview,
        preflight_path: normalizePath(preflightPath),
        preflight_sha256: preflightSha256,
        output_path: normalizePath(outputPath),
        token_economy_config_path: normalizePath(tokenEconomyConfigPath),
        compatibility: REVIEW_CONTEXT_COMPATIBILITY,
        rule_pack: buildRulePackSection(tokenEconomy),
        token_economy: buildTokenEconomySection(tokenEconomy),
        rule_context: reviewerPackage.ruleContext,
        reviewer_handoff: reviewerPackage.reviewerHandoff,
        ...(customReviewLaneBinding ? { review_lane: customReviewLaneBinding } : {}),
        review_execution: reviewExecutionContract,
        ...(reviewExecutionValidationAuthority?.preserved_current_scope
            ? { review_execution_preserved_by: reviewExecutionValidationAuthority.preserved_current_scope } : {}),
        coverage_contract: coverageContract,
        coverage_scope: {
            changed_files: coverageChangedFiles,
            changed_file_count: coverageChangedFiles.length,
            changed_files_sha256: stringSha256(coverageChangedFiles.join('\n')) || ''
        },
        task_scope: buildTaskScopeSection(repoRoot, reviewType, preflight, change),
        tree_state: change.treeState,
        task_criteria: taskCriteria,
        task_criteria_binding: assignment.taskCriteriaBinding,
        scoped_diff: {
            expected: diffExpectations.expectedScopedDiff,
            metadata_path: normalizePath(scopedDiffMetadataPath),
            metadata: scopedDiffMetadata
        },
        full_suite_validation: validation.fullSuite,
        manual_validation: validation.manual,
        focused_intermediate_validation: validation.focusedIntermediate,
        trust_boundary_analysis: validation.trustBoundary,
        reviewer_routing: buildReviewerRoutingSection(assignment.runtimeIdentity, requiredReview),
        plan: buildPlanSection(taskCriteria)
    };

    assertReviewContextContract(options, preflight, assignment, diffExpectations, result);
    publishReviewContext({
        repoRoot, taskId, reviewType, outputPath, artifactFiles: reviewerPackage.artifactFiles, reviewContext: result
    });
    if (taskId) {
        writeReviewedTreeDeltaBase({
            repoRoot,
            taskId,
            reviewType,
            changedFiles: Array.isArray(preflight.changed_files) ? preflight.changed_files : [],
            reviewContext: result as unknown as Record<string, unknown>
        });
    }

    return result;
}
