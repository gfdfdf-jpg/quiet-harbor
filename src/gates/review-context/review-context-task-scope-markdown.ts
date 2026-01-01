import { buildReviewerOutputContractMarkdown, type ReviewerInstructionArtifacts } from './review-context-artifacts';
import { formatTaskStubSignal, type TaskStubSignal } from '../../core/task-stub-signals';
import {
    REVIEW_CONTEXT_DIFF_MAX_CHARS,
    REVIEW_CONTEXT_NON_CODE_PROMPT_DIFF_MAX_CHARS,
    type GitDiffSummary
} from './review-context-diff';
import { buildTaskCriteriaMarkdown, type ReviewContextTaskCriteria } from './review-context-task-criteria';
import {
    buildFullSuiteValidationEvidenceMarkdown,
    type ReviewContextFullSuiteValidationEvidence
} from './review-context-validation-evidence';
import {
    buildManualValidationEvidenceMarkdown,
    type ReviewContextManualValidationEvidence
} from './review-context-manual-validation-evidence';
import { prioritizePromptDiffForReview } from './review-context-prompt-diff';
import { type ReviewTreeState } from '../review/review-tree-state';
import { normalizePath } from '../shared/helpers';
import {
    buildFocusedIntermediateValidationEvidenceMarkdown,
    type ReviewContextFocusedIntermediateEvidence
} from './review-context-focused-intermediate-evidence';
import {
    buildTrustBoundaryAnalysisMarkdown,
    type ReviewContextTrustBoundaryAnalysis
} from './review-context-trust-boundary-analysis';

export function buildBuildOutputExclusionMarkdown(preflight: Record<string, unknown>): string[] {
    const count = preflight.build_output_excluded_untracked_count;
    const files = preflight.build_output_excluded_untracked_files;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 || !Array.isArray(files)) return [];
    const sample = files.slice(0, 20).filter((file): file is string => typeof file === 'string')
        .map(file => JSON.stringify(file).replace(/[\\`*_{}[\]()<>!|]/gu, '\\$&'));
    return [`Excluded as build output: ${count} untracked files (first ${sample.length}: ${sample.join(', ')}).`, ''];
}

function buildTreeStateMarkdown(treeState: ReviewTreeState | null): string[] {
    if (!treeState) {
        return ['- unavailable'];
    }
    return [
        `- Detection source: ${treeState.detection_source}`,
        `- Use staged snapshot: ${treeState.use_staged}`,
        `- Include untracked files: ${treeState.include_untracked}`,
        `- Tree state sha256: ${treeState.tree_state_sha256 || 'unknown'}`,
        `- Scope sha256: ${treeState.scope_sha256 || 'unknown'}`,
        `- Stale staged snapshot files: ${treeState.stale_staged_snapshot_files.length > 0 ? treeState.stale_staged_snapshot_files.join(', ') : 'none'}`
    ];
}

function buildDiffStatMarkdown(gitDiff: GitDiffSummary): string[] {
    if (!gitDiff.stat) {
        return [gitDiff.error ? `Unavailable: ${gitDiff.error}` : 'none'];
    }
    const statFence = buildMarkdownFence(gitDiff.stat, 'text');
    return [statFence.open, gitDiff.stat, statFence.close];
}

/** The part of the scoped diff that fits this review type's prompt, with a note when anything was left out. */
function buildScopedDiffMarkdown(gitDiff: GitDiffSummary, reviewType: string): string[] {
    const promptDiffSourceText = prioritizePromptDiffForReview(reviewType, gitDiff.diff || '');
    const promptDiffMaxChars = reviewType === 'code' || reviewType === 'api'
        ? REVIEW_CONTEXT_DIFF_MAX_CHARS
        : REVIEW_CONTEXT_NON_CODE_PROMPT_DIFF_MAX_CHARS;
    const promptDiffText = promptDiffSourceText.slice(0, promptDiffMaxChars);
    if (!promptDiffText) {
        return [gitDiff.error ? `Unavailable: ${gitDiff.error}` : 'none'];
    }
    const promptDiffExcerptTruncated = promptDiffSourceText.length > promptDiffMaxChars;
    const diffFence = buildMarkdownFence(promptDiffText, 'diff');
    const lines = [diffFence.open, promptDiffText];
    if (gitDiff.diff_truncated || promptDiffExcerptTruncated) {
        lines.push('');
        if (reviewType === 'code' && !promptDiffExcerptTruncated) {
            lines.push(`[diff truncated at ${REVIEW_CONTEXT_DIFF_MAX_CHARS} chars from ${gitDiff.diff_char_count} chars]`);
        } else {
            const fullBoundedNote = gitDiff.diff_truncated
                ? ` from ${gitDiff.diff_char_count} chars`
                : '';
            const cacheNote = gitDiff.cache_path
                ? `; full bounded scoped diff cache: ${gitDiff.cache_path}`
                : '';
            lines.push(`[diff excerpt truncated at ${promptDiffMaxChars} chars${fullBoundedNote}${cacheNote}]`);
        }
    }
    lines.push(diffFence.close);
    return lines;
}

interface TaskScopeMarkdownOptions {
    taskId: string | null;
    reviewType: string;
    depth: number;
    preflightPath: string;
    preflightSha256: string | null;
    preflight: Record<string, unknown>;
    changedFiles: string[];
    requiredReviews: string[];
    activeTriggers: string[];
    gitDiff: GitDiffSummary;
    treeState: ReviewTreeState | null;
    stubSignals?: readonly TaskStubSignal[];
    fullSuiteValidation: ReviewContextFullSuiteValidationEvidence | null;
    manualValidation: ReviewContextManualValidationEvidence | null;
    focusedIntermediateValidation: ReviewContextFocusedIntermediateEvidence;
    trustBoundaryAnalysis: ReviewContextTrustBoundaryAnalysis;
    taskCriteria: ReviewContextTaskCriteria;
    rolePromptArtifactPath: string;
    promptTemplateArtifactPath: string;
    outputTemplateArtifactPath: string;
    evidenceManifestArtifactPath: string;
    instructionArtifacts: Pick<ReviewerInstructionArtifacts,
        'rolePromptArtifactSha256' | 'promptTemplateArtifactSha256' | 'outputTemplateArtifactSha256'>;
}

export function buildTaskScopeMarkdown(options: TaskScopeMarkdownOptions): string {
    const lines: string[] = [];
    lines.push(`# Review Context: ${options.taskId || '<unknown>'} ${options.reviewType}`);
    lines.push('');
    lines.push('## Task Scope');
    lines.push(`- Review type: ${options.reviewType}`);
    lines.push(`- Path mode: ${String(options.preflight.mode || 'unknown')}`);
    lines.push(`- Scope category: ${String(options.preflight.scope_category || 'unknown')}`);
    lines.push(`- Preflight path: ${normalizePath(options.preflightPath)}`);
    lines.push(`- Preflight sha256: ${options.preflightSha256 || 'unknown'}`);
    lines.push(`- Required reviews: ${options.requiredReviews.length > 0 ? options.requiredReviews.join(', ') : 'none'}`);
    lines.push(`- Active triggers: ${options.activeTriggers.length > 0 ? options.activeTriggers.join(', ') : 'none'}`);
    lines.push('');
    lines.push(...buildTaskCriteriaMarkdown(options.taskCriteria));
    lines.push('');
    lines.push('## Changed Files');
    if (options.changedFiles.length === 0) {
        lines.push('- none');
    } else {
        for (const changedFile of options.changedFiles) {
            lines.push(`- ${changedFile}`);
        }
    }
    lines.push('');
    lines.push(...buildBuildOutputExclusionMarkdown(options.preflight));
    lines.push('## Review Tree State');
    lines.push(...buildTreeStateMarkdown(options.treeState));
    lines.push('');
    lines.push('## Current Diff Stat');
    lines.push(...buildDiffStatMarkdown(options.gitDiff));
    lines.push('');
    lines.push('## Current Scoped Diff');
    lines.push(...buildScopedDiffMarkdown(options.gitDiff, options.reviewType));
    lines.push('');
    if (options.stubSignals?.length) {
        lines.push('## Compile Stub Signals', '',
            ...options.stubSignals.map(signal => '- ' + formatTaskStubSignal(signal)
                .replace(/[\\`*_{}[\]()<>!|]/gu, '\\$&')), '');
    }
    if (options.fullSuiteValidation) {
        lines.push(...buildFullSuiteValidationEvidenceMarkdown(options.fullSuiteValidation));
        lines.push('');
    }
    if (options.manualValidation) {
        lines.push(...buildManualValidationEvidenceMarkdown(options.manualValidation));
        lines.push('');
    }
    lines.push(...buildFocusedIntermediateValidationEvidenceMarkdown(options.focusedIntermediateValidation));
    lines.push('');
    const trustBoundaryAnalysisLines = buildTrustBoundaryAnalysisMarkdown(options.trustBoundaryAnalysis);
    if (trustBoundaryAnalysisLines.length > 0) {
        lines.push(...trustBoundaryAnalysisLines);
        lines.push('');
    }
    lines.push(...buildReviewerOutputContractMarkdown({
        rolePromptArtifactPath: options.rolePromptArtifactPath,
        rolePromptArtifactSha256: options.instructionArtifacts.rolePromptArtifactSha256,
        promptTemplateArtifactPath: options.promptTemplateArtifactPath,
        promptTemplateArtifactSha256: options.instructionArtifacts.promptTemplateArtifactSha256,
        outputTemplateArtifactPath: options.outputTemplateArtifactPath,
        outputTemplateArtifactSha256: options.instructionArtifacts.outputTemplateArtifactSha256,
        evidenceManifestArtifactPath: options.evidenceManifestArtifactPath
    }));
    lines.push('## Rule Context');
    return lines.join('\n');
}

function buildMarkdownFence(content: string, info: string): { open: string; close: string } {
    const longestFence = [...content.matchAll(/`{3,}/g)]
        .reduce((maxLength, match) => Math.max(maxLength, match[0].length), 2);
    const fence = '`'.repeat(longestFence + 1);
    return {
        open: `${fence}${info}`,
        close: fence
    };
}
