import {
    resolveReviewDependencyDownstreamReachability,
    reviewDependenciesInvalidateDownstream,
    type CompiledReviewDependencyGraph
} from '../../../../core/review-dependency-graph';
import { isPlainRecord } from '../../../../core/records';
import { normalizeChangedFiles } from './recovery-flow-shared';
import {
    getReviewRemediationSemanticSignals,
    groupReviewRemediationFiles,
    type ReviewRemediationSemanticSignals
} from './recovery-flow-remediation-semantics';
import { assessTestRefactorInvalidation, pathsReferToSameRelativeFile } from './recovery-flow-remediation-test-refactor';
import { resolveReviewEvidenceOnlyRestartScope } from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import type {
    ReviewRemediationFixClassification,
    ReviewRemediationScopeBoundary,
    ReviewRemediationScopeCategory
} from './recovery-flow-types';

/** Which required reviews a classified fix repeats and which it lets stand. */
type ReviewReuseDecision = Pick<ReviewRemediationFixClassification, 'non_test_review_reuse_candidate'
    | 'test_review_reuse_candidate' | 'blocked_before_reuse' | 'invalidated_review_types' | 'preserved_review_types'>;

function getPreflightReuseBlockReason(
    preflightPayload?: unknown,
    remediationChangedFiles: readonly string[] = []
): string | null {
    if (!isPlainRecord(preflightPayload) || !isPlainRecord(preflightPayload.triggers)) {
        return null;
    }
    const changedProtectedFiles = Array.isArray(preflightPayload.triggers.changed_protected_files)
        ? normalizeChangedFiles(preflightPayload.triggers.changed_protected_files)
        : [];
    if (preflightPayload.triggers.protected_control_plane_changed === true || changedProtectedFiles.length > 0) {
        const remediationFileSet = new Set(normalizeChangedFiles(remediationChangedFiles));
        if (remediationFileSet.size > 0 && changedProtectedFiles.length > 0) {
            const protectedRemediationFiles = changedProtectedFiles.filter((protectedFile) => (
                [...remediationFileSet].some((remediationFile) => (
                    pathsReferToSameRelativeFile(protectedFile, remediationFile)
                ))
            ));
            if (protectedRemediationFiles.length === 0) {
                return null;
            }
            return `remediation delta includes protected-control-plane changes: ${protectedRemediationFiles.join(', ')}`;
        }
        return changedProtectedFiles.length > 0
            ? `refreshed preflight includes protected-control-plane changes: ${changedProtectedFiles.join(', ')}`
            : 'refreshed preflight includes protected-control-plane changes';
    }
    return null;
}

function orderRequiredReviewTypes(
    requiredReviewTypes: readonly string[],
    dependencyGraph?: CompiledReviewDependencyGraph | null
): string[] {
    const normalized = [...new Set(
        requiredReviewTypes.map((entry) => String(entry || '').trim().toLowerCase()).filter(Boolean)
    )];
    if (!dependencyGraph) {
        return normalized.sort();
    }
    const requiredSet = new Set(normalized);
    const missingFromGraph = normalized.filter((reviewType) => !dependencyGraph.nodes.includes(reviewType));
    if (missingFromGraph.length > 0) {
        throw new Error(
            `Required remediation review lanes are missing from the frozen dependency graph: ${missingFromGraph.join(', ')}.`
        );
    }
    return dependencyGraph.preparation_order.filter((reviewType) => requiredSet.has(reviewType));
}

function expandInvalidatedReviewTypes(
    seedReviewTypes: readonly string[],
    requiredReviewTypes: readonly string[],
    dependencyGraph?: CompiledReviewDependencyGraph | null
): string[] {
    const requiredSet = new Set(requiredReviewTypes);
    const normalizedSeeds = [...new Set(
        seedReviewTypes.map((entry) => String(entry || '').trim().toLowerCase()).filter((entry) => requiredSet.has(entry))
    )];
    if (!dependencyGraph || normalizedSeeds.length === 0) {
        return normalizedSeeds.sort();
    }
    if (!reviewDependenciesInvalidateDownstream(dependencyGraph)) {
        return dependencyGraph.preparation_order.filter((reviewType) => normalizedSeeds.includes(reviewType));
    }
    return resolveReviewDependencyDownstreamReachability(
        dependencyGraph,
        normalizedSeeds
    ).affected_review_ids.filter((reviewType) => requiredSet.has(reviewType));
}

function repeatEveryReview(requiredReviewTypes: string[], blockedBeforeReuse = false): ReviewReuseDecision {
    return {
        non_test_review_reuse_candidate: false,
        test_review_reuse_candidate: false,
        blocked_before_reuse: blockedBeforeReuse,
        invalidated_review_types: requiredReviewTypes,
        preserved_review_types: []
    };
}

/** Repeats the test review, the refactor review when the fix reshaped tests, and what depends on them. */
function repeatTestReviews(
    requiredReviewTypes: readonly string[],
    repeatsRefactor: boolean,
    dependencyGraph?: CompiledReviewDependencyGraph | null
): ReviewReuseDecision {
    const invalidatedReviewTypes = expandInvalidatedReviewTypes(
        repeatsRefactor ? ['test', 'refactor'] : ['test'], requiredReviewTypes, dependencyGraph
    );
    return {
        non_test_review_reuse_candidate: true,
        test_review_reuse_candidate: false,
        blocked_before_reuse: false,
        invalidated_review_types: invalidatedReviewTypes,
        preserved_review_types: requiredReviewTypes.filter((entry) => !invalidatedReviewTypes.includes(entry))
    };
}

/** Repeats the review whose reviewer evidence failed or was lost, and what that restart brings along. */
function repeatReviewEvidence(options: {
    reviewType: string;
    rationale: string;
    requiredReviewTypes: string[];
    carriedReviewTypes?: readonly string[];
    dependencyGraph?: CompiledReviewDependencyGraph | null;
}): ReviewReuseDecision & Pick<ReviewRemediationFixClassification, 'rationale' | 'reason'> {
    const { reviewType, rationale, requiredReviewTypes, carriedReviewTypes, dependencyGraph } = options;
    if (!requiredReviewTypes.includes(reviewType)) {
        const reason = `${rationale}; review type is missing or not required, so fail closed`;
        return { rationale: reason, reason, ...repeatEveryReview(requiredReviewTypes) };
    }
    const restartScope = resolveReviewEvidenceOnlyRestartScope({
        reviewType, requiredReviewTypes, carriedReviewTypes, dependencyGraph
    });
    const reason = restartScope.carriedReviewTypes.length > 0
        ? `${rationale}; ${restartScope.carriedReviewTypes.join(', ')} stay invalidated by an earlier restart and have not passed since`
        : rationale;
    return {
        rationale: reason,
        reason,
        non_test_review_reuse_candidate: true,
        test_review_reuse_candidate: true,
        blocked_before_reuse: false,
        invalidated_review_types: restartScope.reviewTypes,
        preserved_review_types: requiredReviewTypes.filter((entry) => !restartScope.reviewTypes.includes(entry))
    };
}

function getReviewEvidenceOnlySignals(reviewType: string): ReviewRemediationSemanticSignals {
    return {
        category: 'review_evidence_only',
        matchedSignals: ['provider review evidence only'],
        rationale: `delegated reviewer evidence failed for '${reviewType || 'unknown'}' without a source remediation delta`,
        changedFiles: [],
        scopeSource: 'current_changed_files'
    };
}

function getScopeCategory(scopeBoundary: ReviewRemediationScopeBoundary): ReviewRemediationScopeCategory {
    if (scopeBoundary.status === 'BLOCKED') return 'expanded_non_test_blocked';
    return scopeBoundary.allowedTestOnlyExpansionFiles.length > 0 ? 'test_only_expansion' : 'previous_scope_only';
}

export function classifyReviewRemediationFix(
    scopeBoundary: ReviewRemediationScopeBoundary,
    requiredReviewTypes: readonly string[] = [],
    testTriggerRegexes: readonly string[] = [],
    preflightPayload?: unknown,
    options: {
        testRefactorChangedLinesThreshold?: number;
        testRefactorStructuralPathRegexes?: readonly string[];
        refactorPathRegexes?: readonly string[];
        changedFileStats?: unknown;
        reviewEvidenceOnly?: boolean;
        remediationReviewType?: string;
        /** Reviews an earlier restart invalidated that have not passed since: evidence-only recovery cannot release them. */
        carriedInvalidatedReviewTypes?: readonly string[];
        reviewDependencyGraph?: CompiledReviewDependencyGraph | null;
    } = {}
): ReviewRemediationFixClassification {
    const requiredTypes = orderRequiredReviewTypes(requiredReviewTypes, options.reviewDependencyGraph);
    const remediationReviewType = String(options.remediationReviewType || '').trim().toLowerCase();
    const semantic = options.reviewEvidenceOnly === true
        ? getReviewEvidenceOnlySignals(remediationReviewType)
        : getReviewRemediationSemanticSignals(scopeBoundary, testTriggerRegexes);
    const testFixFiles = semantic.category === 'test_coverage_only' ? semantic.changedFiles : [];
    const affectedFileGroups = groupReviewRemediationFiles(scopeBoundary.currentChangedFiles, testTriggerRegexes, scopeBoundary.fileRoles);
    const preflightReuseBlockReason = getPreflightReuseBlockReason(preflightPayload, testFixFiles);
    const classificationReason = preflightReuseBlockReason
        ? `${semantic.rationale}; ${preflightReuseBlockReason}; fail closed before reuse`
        : semantic.rationale;
    const testRefactorInvalidation = assessTestRefactorInvalidation({
        semanticChangedFiles: testFixFiles,
        addedTestFiles: scopeBoundary.allowedTestOnlyExpansionFiles,
        preflightPayload,
        changedLinesThreshold: options.testRefactorChangedLinesThreshold,
        structuralPathRegexes: options.testRefactorStructuralPathRegexes,
        refactorPathRegexes: options.refactorPathRegexes,
        changedFileStats: options.changedFileStats
    });
    const base = {
        status: 'CLASSIFIED' as const,
        category: semantic.category,
        scope_category: getScopeCategory(scopeBoundary),
        rationale: classificationReason,
        reason: classificationReason,
        affected_file_groups: affectedFileGroups,
        evidence: {
            scope_boundary_status: scopeBoundary.status,
            matched_signals: semantic.matchedSignals,
            semantic_changed_files: semantic.changedFiles,
            semantic_scope_source: semantic.scopeSource,
            test_refactor_trigger_reason: testRefactorInvalidation.reason,
            test_refactor_trigger_files: testRefactorInvalidation.triggerFiles,
            test_refactor_changed_lines_threshold: testRefactorInvalidation.changedLinesThreshold,
            test_refactor_changed_lines_total: testRefactorInvalidation.changedLinesTotal
        },
        review_reuse_decision_order: 'classification_before_reuse' as const
    };
    if (scopeBoundary.status === 'BLOCKED') {
        const reason = `${semantic.rationale}; remediation changed non-test files outside the failed-review scope`;
        return { ...base, rationale: reason, reason, ...repeatEveryReview(requiredTypes, true) };
    }
    if (semantic.category === 'review_evidence_only') {
        return { ...base, ...repeatReviewEvidence({
            reviewType: remediationReviewType,
            rationale: semantic.rationale,
            requiredReviewTypes: requiredTypes,
            carriedReviewTypes: options.carriedInvalidatedReviewTypes,
            dependencyGraph: options.reviewDependencyGraph
        }) };
    }
    // Only a fix of tests alone lets a review stand; every other class repeats them all.
    if (preflightReuseBlockReason || semantic.category !== 'test_coverage_only') {
        return { ...base, ...repeatEveryReview(requiredTypes) };
    }
    return { ...base, ...repeatTestReviews(requiredTypes, testRefactorInvalidation.invalidatesRefactor, options.reviewDependencyGraph) };
}
