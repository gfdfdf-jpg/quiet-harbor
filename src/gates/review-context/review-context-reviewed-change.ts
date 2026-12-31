import { stringSha256 } from '../../gate-runtime/hash';
import { isPlainRecord } from '../../core/records';
import { validateReviewTriggerPolicy, type ReviewTriggerPolicy } from '../../policy/review-trigger-policy';
import { getClassificationConfig } from '../preflight/classify-change';
import {
    buildReviewTreeState,
    getReviewTreeStateBlockingViolations,
    type ReviewTreeState
} from '../review/review-tree-state';
import { buildDomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import {
    buildGitDiffSummary,
    REVIEW_CONTEXT_DIFF_MAX_CHARS,
    REVIEW_CONTEXT_NON_CODE_PROMPT_DIFF_MAX_CHARS,
    type GitDiffSummary
} from './review-context-diff';

export interface ReviewedChange {
    changedFiles: string[];
    requiredReviewTypes: string[];
    activeTriggers: string[];
    reviewTriggerPolicy: ReviewTriggerPolicy | undefined;
    treeState: ReviewTreeState;
    gitDiff: GitDiffSummary;
}

function summarizeBooleanRecord(record: unknown): string[] {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
        return [];
    }
    return Object.entries(record as Record<string, unknown>)
        .filter(([, value]) => value === true)
        .map(([key]) => key)
        .sort();
}

function shouldIncludeUntrackedForReviewTreeState(preflight: Record<string, unknown>): boolean {
    const detectionSource = String(preflight.detection_source || '').trim().toLowerCase();
    return detectionSource === 'git_staged_plus_untracked'
        || detectionSource === 'git_auto'
        || detectionSource === 'explicit_changed_files';
}

/** Captures the tree and the diff that the reviewer will see; an incoherent tree state is refused. */
export function captureReviewedChange(
    repoRoot: string,
    preflight: Record<string, unknown>,
    preflightPath: string,
    changedFiles: string[]
): ReviewedChange {
    const requiredReviewTypes = summarizeBooleanRecord(preflight.required_reviews);
    const activeTriggers = summarizeBooleanRecord(preflight.triggers);
    const frozenTriggerPolicy = isPlainRecord(preflight.profile_policy_snapshot)
        ? preflight.profile_policy_snapshot.review_trigger_policy
        : undefined;
    const reviewTriggerPolicy = frozenTriggerPolicy === undefined
        ? undefined
        : validateReviewTriggerPolicy(frozenTriggerPolicy);
    const treeState = buildReviewTreeState({
        repoRoot,
        detectionSource: preflight.detection_source,
        includeUntracked: shouldIncludeUntrackedForReviewTreeState(preflight),
        changedFiles,
        metrics: isPlainRecord(preflight.metrics) ? preflight.metrics : null,
        reviewTriggerPolicy
    });
    const treeStateViolations = getReviewTreeStateBlockingViolations(treeState);
    if (treeStateViolations.length > 0) {
        throw new Error(
            `Review context cannot be built because reviewer-visible tree state is incoherent. ` +
            treeStateViolations.join(' ')
        );
    }
    const gitDiff = buildGitDiffSummary(repoRoot, changedFiles, preflight, preflightPath);
    return { changedFiles, requiredReviewTypes, activeTriggers, reviewTriggerPolicy, treeState, gitDiff };
}

/** The task_scope section of the review context. */
export function buildTaskScopeSection(
    repoRoot: string,
    reviewType: string,
    preflight: Record<string, unknown>,
    change: ReviewedChange
) {
    const { changedFiles, gitDiff, reviewTriggerPolicy } = change;
    return {
        changed_files: changedFiles,
        changed_file_count: changedFiles.length,
        domain_scope_fingerprints: buildDomainScopeFingerprints({
            repoRoot,
            detectionSource: String(preflight.detection_source || 'git_auto'),
            includeUntracked: preflight.include_untracked !== false,
            changedFiles,
            classificationConfig: reviewTriggerPolicy ? getClassificationConfig(repoRoot, { reviewTriggerPolicy }) : undefined
        }),
        required_reviews: change.requiredReviewTypes,
        active_triggers: change.activeTriggers,
        diff_stat: gitDiff.stat,
        diff: {
            available: !!gitDiff.diff,
            source: gitDiff.source,
            char_count: gitDiff.diff_char_count,
            truncated: gitDiff.diff_truncated,
            max_chars: REVIEW_CONTEXT_DIFF_MAX_CHARS,
            prompt_max_chars: reviewType === 'code' || reviewType === 'api'
                ? REVIEW_CONTEXT_DIFF_MAX_CHARS
                : REVIEW_CONTEXT_NON_CODE_PROMPT_DIFF_MAX_CHARS,
            command_status: gitDiff.command_status,
            error: gitDiff.error,
            cache_path: gitDiff.cache_path,
            diff_sha256: stringSha256(gitDiff.diff || '') || null
        }
    };
}
