import { isPlainRecord } from '../../core/records';
import {
    collectReviewRemediationProtectedBoundarySignals, PROTECTED_BOUNDARY_SIGNAL_OWNERS,
    resolveReviewRemediationModePolicyFromSnapshot
} from '../../policy/review-remediation-mode-policy';
import { DEFAULT_REVIEW_TRIGGER_POLICY, validateReviewTriggerPolicy } from '../../policy/review-trigger-policy';
import { hasAlignedLineEvidence } from '../review-remediation/review-remediation-delta-contract';
import { categorizeFile, compilePatterns, compileProjectRefactorPatterns } from '../review-remediation/review-remediation-file-category';
import { getReviewRemediationFindingPaths } from '../review-remediation/review-remediation-finding-scope';
import { canTryFollowUpDelta } from './next-step-post-review-source-mutation-guard';
import { collectRemediationOriginCandidates, iterateRemediationOriginEvidence } from '../review-remediation/review-remediation-origin';
import type { NextStepReviewerBookkeepingOperation } from './next-step-command-execution';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';

/** Advisory only. The restart policy measures the actual edit, including effects on other reviews. */
export function followUpDeltaAdvice(options: {
    repoRoot: string;
    taskId: string;
    preflight: Record<string, unknown> | null;
    taskMode: Record<string, unknown> | null;
    reviewStates: readonly ReviewArtifactState[];
}): string {
    const deferred = options.reviewStates.filter(canTryFollowUpDelta);
    if (!deferred.length) return '';
    const skip = 'Leave deferred findings for follow-up and continue as shown. ';
    try {
        const snapshot = options.taskMode?.profile_policy_snapshot;
        const { policy, legacy_fallback } = resolveReviewRemediationModePolicyFromSnapshot(snapshot);
        const files = options.preflight?.changed_files;
        if (legacy_fallback || !Array.isArray(files)) return skip;
        const eligible = deferred.filter(state => policy.delta_eligible_review_types.includes(state.reviewType));
        if (!eligible.length) return skip;
        const candidates = iterateRemediationOriginEvidence({
            repoRoot: options.repoRoot, taskId: options.taskId, requiredReviewTypes: eligible.map(state => state.reviewType)
        });
        const triggers = isPlainRecord(snapshot) && snapshot.review_trigger_policy
            ? validateReviewTriggerPolicy(snapshot.review_trigger_policy) : DEFAULT_REVIEW_TRIGGER_POLICY;
        const declaredTests = options.preflight?.declared_test_paths;
        const structuralPatterns = compilePatterns(triggers.test_refactor_structural_path_regexes, 'structural test path policy');
        const projectRefactorPatterns = compileProjectRefactorPatterns(triggers.refactor_path_regexes);
        for (const { baseline, reviewType, failed, lanes } of candidates) {
            const base = baseline.delta_base;
            const needsFull = (lane: string): boolean => lanes.has(lane) && options.reviewStates.some(state =>
                state.reviewType === lane && state.receiptExists) && (!policy.delta_eligible_review_types.includes(lane)
                    || lanes.get(lane)!.depth >= policy.max_consecutive_delta_reviews);
            if (failed || needsFull(reviewType) || !base || !hasAlignedLineEvidence(base)) continue;
            // Even the smallest local edit can force FULL. Only use signals from the proposed path.
            const plausible = (filePath: string): boolean => {
                const { category } = categorizeFile({
                    filePath, operation: 'modified', changedLines: 1, baselineStatus: 'text', currentStatus: 'text',
                    lineDeltaUnavailableReason: null, testPathRegexes: triggers.test_path_regexes, structuralPatterns,
                    structuralThreshold: triggers.test_refactor_changed_lines_threshold, projectRefactorPatterns,
                    fileRoles: Array.isArray(declaredTests) && declaredTests.includes(filePath)
                        ? { [filePath]: 'test' } : triggers.file_roles
                });
                if (policy.force_full_categories.includes(category)) return false;
                if (category !== 'production') return !needsFull('test');
                if (needsFull('code') || needsFull('test')) return false;
                return collectReviewRemediationProtectedBoundarySignals({ changedFiles: [filePath] }).every(signal => {
                    const owner = PROTECTED_BOUNDARY_SIGNAL_OWNERS[signal];
                    return owner && !options.reviewStates.some(state => state.reviewType === owner && state.receiptExists);
                });
            };
            const state = eligible.find(item => item.reviewType === reviewType);
            const disposition = state?.frozenReviewFindingsDisposition ?? state?.reviewFindingsDisposition;
            const editable = new Set(base.entries.filter(entry => entry.status === 'text' && entry.line_analysis === 'available')
                .map(entry => entry.path));
            for (const finding of baseline.accepted_findings) {
                const bucket = disposition?.findings[finding.severity];
                if (bucket?.action !== 'create_follow_up' || !bucket.ids.includes(finding.id)) continue;
                const paths = getReviewRemediationFindingPaths(baseline, finding);
                if (!paths?.every(file => files.includes(file)) || !paths.some(file => editable.has(file) && plausible(file))) continue;
                return 'Before closing reviews, estimate the edit for deferred ' + reviewType + ' ' + finding.id
                    + ' in ' + JSON.stringify(paths) + '. DELTA limits: ' + policy.max_delta_changed_files + ' files, '
                    + policy.max_delta_changed_lines + ' changed lines. Only try a small fix if clearly quick and local. '
                    + 'Skip new files, scope changes, generated or broad edits and uncertain cases. Preserve original contents. '
                    + 'If the fix grows, save the patch and restore only your trial edits. After editing run next-step for the '
                    + 'actual decision. If skipping, continue as shown. ';
            }
        }
    } catch {
        // Missing or unreadable optional evidence cannot prevent the normal closeout command.
    }
    return skip;
}

/**
 * Recovery when the workspace changes while reviews of the current cycle are under way (after
 * REVIEW_PHASE_STARTED, before REVIEW_GATE_PASSED) and no failed review owns a remediation.
 *
 * The operator's rules treat such a change like a fix after a failed review: a passed review the change does not
 * reach is kept, a small fix inside its scope repeats it in DELTA, a large one in FULL, and a change that cannot
 * be authenticated or classified repeats every review in FULL. A reviewer that had already finished is a passed
 * review too: its result is recorded first, against the tree it reviewed. A reviewer that is still working is not
 * abandoned for a file it does not review, such as a new document: it finishes and is recorded, then the change counts.
 */
export interface ScopeChangeAfterReviewRecovery {
    nextGate: 'complete-reviewer-launch' | 'record-review-invocation' | 'record-review-result' | 'restart-review-cycle';
    title: string;
    label: string;
    reason: string;
    command: string;
    /** The typed step of a finished review that is recorded first. */
    returnedReview?: NextStepReviewerBookkeepingOperation | null;
    /** The bound commands of a review that is still running; they replace `label` and `command`. */
    commands?: NextStepDecisionRoutePayload['commands'];
}

/**
 * The passed review whose authenticated baseline anchors the change. Only a review whose latest REVIEW_RECORDED binds
 * a baseline without fix-now items qualifies: a baseline file left by an earlier failed attempt, or a review that
 * passed without one (for example under Garda 1.4.3), would send every review to FULL. Among several, the newest
 * record wins, whatever the order of the review list. Lanes whose receipt or baseline is gone are skipped, so lost
 * evidence of one review does not make the change unauthenticated for the others; with no candidate the ordinary
 * coherent restart remains.
 */
export function resolvePassedReviewRemediationOrigin(options: {
    repoRoot: string;
    taskId: string;
    requiredReviewTypes: readonly string[];
    reviewStates: readonly ReviewArtifactState[];
}): string | null {
    const intactReviewTypes = options.requiredReviewTypes.filter((reviewType) => {
        const state = options.reviewStates.find((entry) => entry.reviewType === reviewType);
        // The change itself moves the scope fingerprints a receipt is checked against, so a reached review is not
        // `ready`; its evidence is intact when it still validates against the scope it reviewed (frozen validation).
        const intact = state?.ready === true
            || (state?.frozenReviewFindingsValidationAccepted === true && Boolean(state.frozenReviewFindingsDisposition));
        // A review kept through REUSE by an earlier restart still counts: its record keeps the reused review's baseline.
        return Boolean(state && state.receiptExists && intact && !state.failed);
    });
    if (intactReviewTypes.length === 0) return null;
    return collectRemediationOriginCandidates({
        repoRoot: options.repoRoot, taskId: options.taskId, requiredReviewTypes: intactReviewTypes
    }).find((candidate) => !candidate.failed)?.reviewType ?? null;
}

export function buildRecordFinishedReviewRecovery(options: {
    reviewType: string;
    command: string;
    operation?: NextStepReviewerBookkeepingOperation | null;
}): ScopeChangeAfterReviewRecovery {
    return {
        nextGate: 'record-review-result',
        title: `Record the finished '${options.reviewType}' review before handling the change.`,
        label: 'Record delegated review output file, then close reviewer',
        reason: `The delegated '${options.reviewType}' reviewer finished on its reviewed tree before the workspace changed. `
            + 'A finished review is a passed review followed by a fix, not a review that never ran: record its result now; '
            + 'it is bound to the tree it reviewed, not to the changed workspace. Then rerun next-step: the change is '
            + 'measured against the recorded review, which is kept when the change does not reach its scope and repeats '
            + 'in DELTA or FULL when it does.',
        command: options.command,
        returnedReview: options.operation
    };
}

export function buildFinishRunningReviewRecovery(review: {
    reviewType: string;
    gate: Exclude<ScopeChangeAfterReviewRecovery['nextGate'], 'restart-review-cycle'>;
    commands: NextStepDecisionRoutePayload['commands'];
}): ScopeChangeAfterReviewRecovery {
    return {
        // Literal gates keep the route visible to the navigator's source route inventory.
        nextGate: review.gate === 'complete-reviewer-launch' ? 'complete-reviewer-launch'
            : review.gate === 'record-review-invocation' ? 'record-review-invocation' : 'record-review-result',
        title: `Let the running '${review.reviewType}' reviewer finish before handling the change.`,
        label: review.commands[0].label,
        reason: `Files were added while the '${review.reviewType}' reviewer was working, but every file it reviews is unchanged, `
            + 'so its review stays valid. Do not start another reviewer and do not change the reviewed files. Wait for its report, '
            + 'then run the command below and record the result. After that next-step handles the added files.',
        command: review.commands[0].command,
        commands: review.commands
    };
}

export function buildPassedReviewRemediationRecovery(options: {
    originReviewType: string;
    passedReviewTypes: readonly string[];
    command: string;
}): ScopeChangeAfterReviewRecovery {
    return {
        nextGate: 'restart-review-cycle',
        title: 'Restart the review cycle for the change made after passed reviews.',
        label: 'Restart the review cycle for the change',
        reason: `Files changed after review(s) ${options.passedReviewTypes.map((reviewType) => `'${reviewType}'`).join(', ')} `
            + 'passed and before the review gate closed. restart-review-cycle measures the change against the authenticated '
            + `'${options.originReviewType}' review baseline: a review the change does not reach is kept, a small fix inside a `
            + 'review\'s scope repeats it in DELTA, a large fix in FULL, and a change that cannot be authenticated or classified '
            + 'repeats every review in FULL. It keeps the task-mode authorization, refreshes the diagnostic prefix and preflight, '
            + 'reloads POST_PREFLIGHT rules, reruns compile and prepares only the reviews that must repeat.',
        command: options.command
    };
}
