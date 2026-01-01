import { isTestLikeRemediationPath } from '../../../../gates/review-remediation/review-remediation-scope-boundary';
import { declaredFileRole, type FileRoleBindings } from '../../../../core/file-role-bindings';
import { normalizeChangedFiles } from './recovery-flow-shared';
import type {
    ReviewRemediationScopeBoundary,
    ReviewRemediationSemanticCategory
} from './recovery-flow-types';

export interface ReviewRemediationSemanticSignals {
    category: ReviewRemediationSemanticCategory;
    matchedSignals: string[];
    rationale: string;
    changedFiles: string[];
    scopeSource: 'expanded_files' | 'current_changed_files';
}

export function groupReviewRemediationFiles(
    files: readonly string[],
    testTriggerRegexes: readonly string[],
    fileRoles?: FileRoleBindings
): Record<string, string[]> {
    const groups: Record<string, string[]> = {
        source: [],
        test: [],
        docs: [],
        config: [],
        runtime_artifact: [],
        other: []
    };
    for (const file of normalizeChangedFiles(files)) {
        if (declaredFileRole(file, fileRoles) === 'source') {
            groups.source.push(file);
        } else if (isTestLikeRemediationPath(file, testTriggerRegexes, fileRoles)) {
            groups.test.push(file);
        } else if (/^(docs|docs_local)\//iu.test(file) || /\.(md|mdx)$/iu.test(file)) {
            groups.docs.push(file);
        } else if (/^(package(-lock)?\.json|tsconfig[^/]*\.json|\.github\/|live\/config\/|garda-agent-orchestrator\/live\/config\/)/iu.test(file)) {
            groups.config.push(file);
        } else if (/^(garda-agent-orchestrator\/runtime\/|runtime\/)/iu.test(file)) {
            groups.runtime_artifact.push(file);
        } else if (/^(src|bin|template|live)\//iu.test(file) || /^garda-agent-orchestrator\/(src|bin|template|live)\//iu.test(file)) {
            groups.source.push(file);
        } else {
            groups.other.push(file);
        }
    }
    return Object.fromEntries(Object.entries(groups).filter(([, entries]) => entries.length > 0));
}

/** The class of a fix, read from its changed files and their roles alone. */
export function getReviewRemediationSemanticSignals(
    scopeBoundary: ReviewRemediationScopeBoundary,
    testTriggerRegexes: readonly string[] = []
): ReviewRemediationSemanticSignals {
    const expandedFiles = normalizeChangedFiles(scopeBoundary.expandedFiles);
    const fileScope = expandedFiles.length > 0
        ? { changedFiles: expandedFiles, scopeSource: 'expanded_files' as const }
        : { changedFiles: scopeBoundary.currentChangedFiles, scopeSource: 'current_changed_files' as const };
    const fileGroups = groupReviewRemediationFiles(fileScope.changedFiles, testTriggerRegexes, scopeBoundary.fileRoles);
    if (fileGroups.source) {
        return {
            ...fileScope,
            category: 'runtime_behavior',
            matchedSignals: ['source files'],
            rationale: 'remediation scope contains source files; classify as runtime behavior and fail closed before reuse'
        };
    }
    if (
        scopeBoundary.status === 'OK'
        && scopeBoundary.allowedTestOnlyExpansionFiles.length > 0
        && scopeBoundary.expandedNonTestFiles.length === 0
    ) {
        return {
            ...fileScope,
            category: 'test_coverage_only',
            matchedSignals: ['test-only expansion'],
            rationale: 'remediation only added classifier-recognized test coverage outside the previous failed-review scope'
        };
    }
    if (fileGroups.test && Object.keys(fileGroups).length === 1) {
        return {
            ...fileScope,
            category: 'test_coverage_only',
            matchedSignals: ['test files only'],
            rationale: 'remediation scope contains only classifier-recognized test files'
        };
    }
    return {
        ...fileScope,
        category: 'unknown',
        matchedSignals: [],
        rationale: 'remediation files do not identify a single supported class; fail closed before reuse'
    };
}
