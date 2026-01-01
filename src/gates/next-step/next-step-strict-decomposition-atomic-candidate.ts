import { isPlainRecord } from '../../core/records';
import { hasLowRiskClassifiedScope } from '../preflight/classify-change-advice';
import {
    getPreflightMetricNumber,
    TINY_SCOPE_CHANGED_LINE_LIMIT,
    type StrictDecompositionDecisionRequirement
} from './next-step-strict-decomposition-requirement';

/** An atomic decision the current small, classified diff already justifies; the agent accepts or edits it. */
export interface AtomicCandidate {
    fileCount: number;
    reason: string;
    constraint: string;
}

export function buildAtomicCandidate(
    preflight: Record<string, unknown> | null | undefined,
    requirement: StrictDecompositionDecisionRequirement,
    requiredReviewTypes: string[],
    plannedFiles: string[]
): AtomicCandidate | null {
    if (!preflight || !hasLowRiskClassifiedScope(preflight.triggers)
        || !isPlainRecord(preflight.zero_diff_guard) || preflight.zero_diff_guard.status !== 'DIFF_PRESENT'
        || !requiredReviewTypes.includes('code') || requiredReviewTypes.some(lane => lane !== 'code' && lane !== 'test')
        || requirement.riskSignals.some(signal => signal !== 'scope_category=mixed' && !signal.startsWith('required_reviews='))) {
        return null;
    }

    const files = preflight.changed_files;
    const changedLines = getPreflightMetricNumber(preflight, 'changed_lines_total');
    if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || !file)
        || new Set(files).size !== files.length || getPreflightMetricNumber(preflight, 'changed_files_count') !== files.length
        || getPreflightMetricNumber(preflight, 'runtime_code_like_changed_count') !== 1
        || getPreflightMetricNumber(preflight, 'rename_count') !== 0
        || getPreflightMetricNumber(preflight, 'ignored_generated_runtime_files_count') !== 0
        || changedLines === null || !Number.isInteger(changedLines) || changedLines < 1 || changedLines > TINY_SCOPE_CHANGED_LINE_LIMIT
        || plannedFiles.some(file => !files.includes(file))
        || (Array.isArray(preflight.authorized_files) && preflight.authorized_files.some(file => !files.includes(file)))) {
        return null;
    }
    const gitScope = preflight.git_change_classification;
    const gitFiles = isPlainRecord(gitScope) ? gitScope.file_classifications : null;
    if (!Array.isArray(gitFiles)
        || !files.every(file => gitFiles.some((entry: unknown) =>
            isPlainRecord(entry) && entry.path === file && entry.content_classification === 'content'))
        || gitFiles.some((entry: unknown) => !isPlainRecord(entry)
            || !['content', 'eol_only'].includes(String(entry.content_classification))
            || !['added', 'modified', 'untracked'].includes(String(entry.change_kind)))) {
        return null;
    }
    if (files.length === 1 && preflight.scope_category === 'code') {
        return {
            fileCount: 1,
            reason: `Current preflight records one source file and ${changedLines} changed lines.`,
            constraint: 'none'
        };
    }
    const declaredTests = preflight.declared_test_paths;
    const reasons = preflight.scope_category_reasons;
    if (files.length === 2 && preflight.scope_category === 'mixed' && requiredReviewTypes.includes('test')
        && Array.isArray(reasons) && reasons.includes('code=1') && reasons.includes('tests=1')
        && Array.isArray(declaredTests) && files.filter(file => declaredTests.includes(file)).length === 1) {
        return {
            fileCount: 2,
            reason: `Current preflight records one source file, one declared regression test and ${changedLines} changed lines in total.`,
            constraint: 'Keep the source change and its regression test together.'
        };
    }
    return null;
}
