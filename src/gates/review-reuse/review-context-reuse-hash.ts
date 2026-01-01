import { DOMAIN_SCOPE_NAMES } from '../../core/domain-scope-contracts';
import { readTaskCriteriaBinding } from '../review-context/review-context-task-criteria-reader';
import { normalizePath, stringSha256 } from '../shared/helpers';
import { resolveReviewContextReuseContractBindings } from './review-context-reuse-contract';
import { toLowerHash, toRecord, toSourceFileSummary, toStringList } from './review-reuse-value-readers';

function toSectionList(value: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .map((entry) => toRecord(entry))
        .filter((entry) => Object.keys(entry).length > 0)
        .map((entry) => ({
            section: String(entry.section || '').trim() || null,
            reason: String(entry.reason || '').trim() || null,
            details: String(entry.details || '').trim() || null
        }));
}

function toBoolean(value: unknown): boolean | null {
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = String(value || '').trim().toLowerCase();
    if (normalized === 'true') {
        return true;
    }
    if (normalized === 'false') {
        return false;
    }
    return null;
}

function toNumberOrNull(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

export function resolveDocumentationReviewScopeHash(value: unknown): string | null {
    const domains = toRecord(toRecord(value).domains);
    const documentation = toRecord(domains.docs);
    if (toStringList(documentation.changed_files).length === 0
        || DOMAIN_SCOPE_NAMES.some((domain) => domain !== 'docs' && domain !== 'test'
            && toStringList(toRecord(domains[domain]).changed_files).length > 0)) {
        return null;
    }
    return toLowerHash(documentation.scope_sha256);
}

function resolveTestOnlyReviewScopeHash(value: unknown): string | null {
    const domains = toRecord(toRecord(value).domains);
    const tests = toRecord(domains.test);
    if (toStringList(tests.changed_files).length === 0
        || DOMAIN_SCOPE_NAMES.some((domain) => domain !== 'test' && domain !== 'closeout'
            && toStringList(toRecord(domains[domain]).changed_files).length > 0)) {
        return null;
    }
    return toLowerHash(tests.scope_sha256);
}

function toNormalizedPathList(value: unknown): string[] {
    return toStringList(value)
        .map((entry) => normalizePath(entry))
        .filter(Boolean)
        .sort();
}

function buildScopedDiffReuseMetadata(value: unknown): Record<string, unknown> {
    const metadata = toRecord(value);
    if (Object.keys(metadata).length === 0) {
        return {};
    }
    const hunkFilter = toRecord(metadata.hunk_filter);
    return {
        review_type: String(metadata.review_type || '').trim().toLowerCase() || null,
        changed_files: toNormalizedPathList(metadata.changed_files),
        matched_files: toNormalizedPathList(metadata.matched_files),
        changed_files_sha256: toLowerHash(metadata.changed_files_sha256),
        scope_content_sha256: toLowerHash(metadata.scope_content_sha256),
        use_staged: toBoolean(metadata.use_staged),
        include_untracked: toBoolean(metadata.include_untracked),
        untracked_files: toNormalizedPathList(metadata.untracked_files),
        untracked_diff_truncated: toBoolean(metadata.untracked_diff_truncated),
        full_diff_source: String(metadata.full_diff_source || '').trim() || null,
        fallback_to_full_diff: toBoolean(metadata.fallback_to_full_diff),
        output_diff_sha256: toLowerHash(metadata.output_diff_sha256),
        scoped_diff_line_count: toNumberOrNull(metadata.scoped_diff_line_count),
        output_diff_line_count: toNumberOrNull(metadata.output_diff_line_count),
        hunk_level: toBoolean(metadata.hunk_level),
        hunk_filter: Object.keys(hunkFilter).length > 0
            ? {
                total_file_blocks: toNumberOrNull(hunkFilter.total_file_blocks),
                included_file_blocks: toNumberOrNull(hunkFilter.included_file_blocks),
                total_hunks: toNumberOrNull(hunkFilter.total_hunks),
                included_hunks: toNumberOrNull(hunkFilter.included_hunks),
                hunk_level_filtered: toBoolean(hunkFilter.hunk_level_filtered)
            }
            : null,
        parse_error: String(metadata.parse_error || '').trim() || null
    };
}

function buildReviewerRoutingReuseSnapshot(reviewerRouting: Record<string, unknown>): Record<string, unknown> {
    return {
        source_of_truth: String(reviewerRouting.source_of_truth || '').trim() || null,
        canonical_source_of_truth: String(reviewerRouting.canonical_source_of_truth || '').trim() || null,
        canonical_entrypoint: String(reviewerRouting.canonical_entrypoint || '').trim() || null,
        execution_provider: String(reviewerRouting.execution_provider || '').trim() || null,
        execution_provider_source: String(reviewerRouting.execution_provider_source || '').trim() || null,
        routed_to: String(reviewerRouting.routed_to || '').trim() || null,
        provider_bridge: String(reviewerRouting.provider_bridge || '').trim() || null,
        identity_status: String(reviewerRouting.identity_status || '').trim() || null,
        identity_violations: toStringList(reviewerRouting.identity_violations),
        capability_level: String(reviewerRouting.capability_level || '').trim() || null,
        delegation_required: reviewerRouting.delegation_required === true,
        expected_execution_mode: String(reviewerRouting.expected_execution_mode || '').trim() || null,
        fallback_allowed: reviewerRouting.fallback_allowed !== false,
        fallback_reason_required: reviewerRouting.fallback_reason_required === true,
        reviewer_execution_mode_required: reviewerRouting.reviewer_execution_mode_required === true,
        reviewer_identity_required: reviewerRouting.reviewer_identity_required === true,
        note: String(reviewerRouting.note || '').trim() || null
    };
}

function buildReviewContextReuseHashSnapshot(
    reviewContext: Record<string, unknown>,
    schemaVersion: number | null,
    includeReviewExecution: boolean
): Record<string, unknown> {
    const rulePack = toRecord(reviewContext.rule_pack);
    const tokenEconomy = toRecord(reviewContext.token_economy);
    const ruleContext = toRecord(reviewContext.rule_context);
    const scopedDiff = toRecord(reviewContext.scoped_diff);
    const reviewerRouting = toRecord(reviewContext.reviewer_routing);
    const plan = toRecord(reviewContext.plan);
    const contractBindings = resolveReviewContextReuseContractBindings(reviewContext);
    const documentationScopeSha256 = resolveDocumentationReviewScopeHash(
        toRecord(reviewContext.tree_state).domain_scope_fingerprints
    );
    const testOnlyScopeSha256 = resolveTestOnlyReviewScopeHash(
        toRecord(reviewContext.tree_state).domain_scope_fingerprints
    );

    return {
        schema_version: schemaVersion,
        review_type: String(reviewContext.review_type || '').trim().toLowerCase() || null,
        depth: typeof reviewContext.depth === 'number' ? reviewContext.depth : null,
        token_economy_active: reviewContext.token_economy_active === true,
        required_review: reviewContext.required_review === true,
        rule_pack: {
            selected_rule_files: toStringList(rulePack.selected_rule_files),
            omitted_rule_files: toStringList(rulePack.omitted_rule_files),
            omission_reason: String(rulePack.omission_reason || '').trim() || null
        },
        token_economy: {
            active: tokenEconomy.active === true,
            flags: toRecord(tokenEconomy.flags),
            omitted_sections: toSectionList(tokenEconomy.omitted_sections),
            omission_reason: String(tokenEconomy.omission_reason || '').trim() || null
        },
        rule_context: {
            reuse_contract_sha256: contractBindings.ruleContextSha256,
            source_file_count: typeof ruleContext.source_file_count === 'number' ? ruleContext.source_file_count : null,
            strip_examples_applied: ruleContext.strip_examples_applied === true,
            strip_code_blocks_applied: ruleContext.strip_code_blocks_applied === true,
            source_files: toSourceFileSummary(ruleContext.source_files)
        },
        coverage_contract: {
            contract_sha256: contractBindings.coverageContractSha256
        },
        ...(documentationScopeSha256 ? { documentation_scope_sha256: documentationScopeSha256 } : {}),
        ...(testOnlyScopeSha256 ? { test_only_scope_sha256: testOnlyScopeSha256 } : {}),
        ...(includeReviewExecution
            ? {
                review_execution: {
                    mode: contractBindings.reviewExecutionMode,
                    ...(contractBindings.reviewExecutionMode === 'DELTA'
                        ? { full_review_scope_sha256: contractBindings.reviewExecutionFullScopeSha256 }
                        : {})
                }
            }
            : {}),
        scoped_diff: {
            expected: scopedDiff.expected === true,
            metadata: buildScopedDiffReuseMetadata(scopedDiff.metadata)
        },
        reviewer_routing: buildReviewerRoutingReuseSnapshot(reviewerRouting),
        plan: {
            plan_guided: plan.plan_guided === true,
            plan_sha256: String(plan.plan_sha256 || '').trim().toLowerCase() || null,
            plan_summary: String(plan.plan_summary || '').trim() || null
        },
        // A review judged against other task criteria never matches (operator rule: criteria changed, all FULL).
        ...(reviewContext.task_criteria_binding !== undefined
            ? { task_criteria_binding_sha256: readTaskCriteriaBinding(reviewContext.task_criteria_binding)?.sha256 || 'invalid' }
            : {})
    };
}

export function computeSchema3ReviewContextReuseCompatibilityHash(
    reviewContext: Record<string, unknown>
): string | null {
    if (!reviewContext || typeof reviewContext !== 'object' || Array.isArray(reviewContext)) {
        return null;
    }
    return stringSha256(JSON.stringify(buildReviewContextReuseHashSnapshot(reviewContext, 3, false)));
}

export function computeReviewContextReuseHash(reviewContext: Record<string, unknown>): string | null {
    if (!reviewContext || typeof reviewContext !== 'object' || Array.isArray(reviewContext)) {
        return null;
    }

    const schemaVersion = typeof reviewContext.schema_version === 'number'
        ? reviewContext.schema_version
        : null;
    if (schemaVersion === 3) {
        return computeSchema3ReviewContextReuseCompatibilityHash(reviewContext);
    }

    return stringSha256(JSON.stringify(
        buildReviewContextReuseHashSnapshot(reviewContext, schemaVersion, true)
    ));
}
