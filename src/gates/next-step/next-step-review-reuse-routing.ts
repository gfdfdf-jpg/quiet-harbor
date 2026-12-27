import { buildBundleRelativePath } from '../../core/constants';
import type {
    ReviewerResultRecoveryIdentityResolution
} from '../review/security/reviewer-result-recovery-identity';
import type {
    DelegatedReviewLaunchArtifactState
} from './next-step-review-readiness-routing';
import type {
    ReviewOutputCorrectionHandoffEvidence
} from './next-step-review-artifact-readers';
import { buildReviewOutputCorrectionRoute } from './next-step-review-output-correction-route';

export interface ReviewReuseRoutingCommand {
    label: string;
    command: string;
}

export interface ReviewReuseRoutingRoute {
    status: 'BLOCKED';
    nextGate: string;
    title: string;
    reason: string;
    commands: ReviewReuseRoutingCommand[];
}

export interface ReviewReuseScopedDiffReadiness {
    ready: boolean;
    reason: string;
}

export interface FocusedIntermediateReviewEvidence {
    available: boolean;
    reason: string | null;
}

export type ReviewReuseCandidateHint = 'current-context-candidate' | 'validation-required';

export function isReviewSatisfiedBySemanticCycleResume(options: {
    reviewType: string;
    ordinarySatisfied: boolean;
    semanticResumeReusable: boolean;
    acceptedReviewTypes: readonly string[];
}): boolean {
    return options.ordinarySatisfied || (
        options.semanticResumeReusable
        && options.acceptedReviewTypes.includes(options.reviewType)
    );
}

export function isFullSuiteSatisfiedBySemanticCycleResume(options: {
    semanticResumeReusable: boolean;
    acceptedFullSuite: boolean;
    currentConfigMatches: boolean;
}): boolean {
    return options.semanticResumeReusable
        && options.acceptedFullSuite
        && options.currentConfigMatches;
}

export interface StrictSequentialUpstreamReuseRouteOptions {
    reviewPolicyMode: string;
    downstreamReviewType: string;
    upstreamReviewType: string;
    reuseCandidateHint: ReviewReuseCandidateHint;
    upstreamScopedDiffReadiness: ReviewReuseScopedDiffReadiness;
    upstreamReviewerReadinessChain: string;
    upstreamReviewContextChain: string;
    commands: {
        buildScopedDiff: ReviewReuseRoutingCommand;
        buildReviewContext: ReviewReuseRoutingCommand;
    };
}

export function resolveStrictSequentialUpstreamReuseRoute(
    options: StrictSequentialUpstreamReuseRouteOptions
): ReviewReuseRoutingRoute {
    const validationRequired = options.reuseCandidateHint === 'validation-required';
    if (!options.upstreamScopedDiffReadiness.ready) {
        return {
            status: 'BLOCKED',
            nextGate: 'build-scoped-diff',
            title: `Prepare '${options.upstreamReviewType}' scoped diff metadata before downstream '${options.downstreamReviewType}'.`,
            reason:
                `${options.upstreamScopedDiffReadiness.reason} Configured review policy '${options.reviewPolicyMode}' ` +
                `requires lane-domain-current '${options.upstreamReviewType}' PASS evidence to be rebound before ` +
                `continuing to downstream '${options.downstreamReviewType}' after a domain-limited remediation. ` +
                `${validationRequired
                    ? 'Reuse eligibility validation is still required before treating that PASS evidence as reusable. '
                    : ''
                }` +
                `${options.upstreamReviewerReadinessChain} ${options.upstreamReviewContextChain}`,
            commands: [options.commands.buildScopedDiff]
        };
    }

    const reuseReason = validationRequired
        ? `The existing '${options.upstreamReviewType}' PASS evidence is lane-domain current after a domain-limited remediation, ` +
            'but its exact review-context/reuse hash eligibility has not been validated for the current preflight, ' +
            `so rebuild '${options.upstreamReviewType}' review context and let build-review-context validate reuse eligibility ` +
            'before treating that PASS evidence as reusable or deciding a fresh reviewer is required.'
        : `The existing '${options.upstreamReviewType}' PASS evidence is lane-domain current after a domain-limited remediation, ` +
            `so rebuild '${options.upstreamReviewType}' review context to materialize reuse instead of launching a fresh ` +
            `'${options.upstreamReviewType}' reviewer.`;

    return {
        status: 'BLOCKED',
        nextGate: 'build-review-context',
        title: `Materialize '${options.upstreamReviewType}' review reuse before downstream '${options.downstreamReviewType}'.`,
        reason:
            `Configured review policy '${options.reviewPolicyMode}' requires current-cycle '${options.upstreamReviewType}' ` +
            `binding before downstream '${options.downstreamReviewType}' review-context preparation. ${reuseReason} ` +
            `${options.upstreamReviewerReadinessChain} ${options.upstreamReviewContextChain}`,
        commands: [options.commands.buildReviewContext]
    };
}

export interface FailedReviewRemediationRouteOptions {
    taskId: string;
    reviewType: string;
    verdictToken: string;
    failureKind: string | null;
    failureReason: string | null;
    currentReviewRecordedEvidenceCurrent: boolean;
    focusedIntermediateEvidence: FocusedIntermediateReviewEvidence;
    currentReviewContextPrepared: boolean;
    scopedDiffReadiness: ReviewReuseScopedDiffReadiness;
    reviewerReadinessChain: string;
    reviewContextChain: string;
    downstreamReviewTypes: readonly string[];
    reviewerResultRecoveryIdentity: ReviewerResultRecoveryIdentityResolution | null;
    launchArtifactState: DelegatedReviewLaunchArtifactState;
    correctionHandoff?: ReviewOutputCorrectionHandoffEvidence | null;
    caseEvidenceRefreshed?: boolean;
    commands: {
        restartReviewCycle: ReviewReuseRoutingCommand;
        rerunNavigator: ReviewReuseRoutingCommand;
        compileGate: ReviewReuseRoutingCommand;
        buildScopedDiff: ReviewReuseRoutingCommand;
        buildReviewContext: ReviewReuseRoutingCommand;
        recordResult: ReviewReuseRoutingCommand;
    };
}

/** The implementation route of an authenticated failed review; a refresh it postpones is named in `postponedRefresh`. */
export function buildFailedReviewImplementationRoute(options: {
    reviewType: string;
    verdictToken: string;
    downstreamReviewTypes: readonly string[];
    rerunNavigator: ReviewReuseRoutingCommand;
    postponedRefresh?: string;
}): ReviewReuseRoutingRoute {
    const downstreamText = options.downstreamReviewTypes.length > 0
        ? ` Dependent reviews currently blocked by this failure: ${options.downstreamReviewTypes.join(', ')}.`
        : '';
    return {
        status: 'BLOCKED',
        nextGate: 'implementation',
        title: `Fix failed '${options.reviewType}' review findings before continuing.`,
        reason:
            `Recorded '${options.reviewType}' review verdict is '${options.verdictToken}'. ` +
            'You may change the implementation method without approval. Preserve explicit requirements and mandatory checks. ' +
            `Do not launch downstream reviewers or rerun '${options.reviewType}' before implementation changes are made. ` +
            `Fix the findings, rerun compile-gate, then rebuild and rerun '${options.reviewType}' review.${downstreamText}` +
            (options.postponedRefresh ? ` ${options.postponedRefresh}` : ''),
        commands: [options.rerunNavigator]
    };
}

/** A rejected findings report goes back to its reviewer; without one resolved reviewer the review cycle restarts. */
function resolveRejectedReportRoute(options: Pick<FailedReviewRemediationRouteOptions,
    'taskId' | 'reviewType' | 'failureReason' | 'reviewerResultRecoveryIdentity' | 'correctionHandoff' | 'commands'>
): ReviewReuseRoutingRoute {
    if (!options.reviewerResultRecoveryIdentity?.ready) {
        const identityReason = options.reviewerResultRecoveryIdentity?.reason || 'resolved_identity_missing';
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: `Recover '${options.reviewType}' reviewer identity before recording corrected findings.`,
            reason:
                `System validation rejected the '${options.reviewType}' review findings report, but the current delegated ` +
                `review attempt does not provide one unambiguous resolved reviewer identity (${identityReason}). ` +
                'Preserve the rejected output as audit evidence and restart the review cycle so a fresh delegated reviewer launch ' +
                're-establishes current identity and provenance before record-review-result is offered again.',
            commands: [options.commands.restartReviewCycle]
        };
    }
    return buildReviewOutputCorrectionRoute({
        taskId: options.taskId,
        reviewType: options.reviewType,
        failureReason: options.failureReason,
        handoff: options.correctionHandoff ?? null,
        recordResult: options.commands.recordResult,
        restartReviewCycle: options.commands.restartReviewCycle
    });
}

/** A current failure caused by the review evidence, not by the implementation; null when the findings need a fix. */
function resolveReviewEvidenceFailureRoute(options: Pick<FailedReviewRemediationRouteOptions,
    'taskId' | 'reviewType' | 'verdictToken' | 'failureKind' | 'failureReason' | 'focusedIntermediateEvidence' | 'commands'>
): ReviewReuseRoutingRoute | null {
    if (options.failureKind === 'launch-package') {
        return {
            status: 'BLOCKED',
            nextGate: 'reviewer-launch-retry',
            title: `Retry '${options.reviewType}' reviewer launch package.`,
            reason:
                `Recorded '${options.reviewType}' review verdict is '${options.verdictToken}', ` +
                `but the failure matches reviewer launch package or binding evidence (${options.failureReason || 'launch package mismatch'}). ` +
                'Preserve the failed review artifact and receipt as audit evidence; do not edit them by hand and do not make fake implementation changes. ' +
                `Restart the review cycle to rebuild '${options.reviewType}' launch metadata and launch a fresh reviewer before downstream reviews.`,
            commands: [options.commands.restartReviewCycle]
        };
    }

    if (options.failureKind === 'missing-focused-validation-evidence' && options.focusedIntermediateEvidence.available) {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: `Restart '${options.reviewType}' review after focused validation evidence.`,
            reason:
                `Recorded '${options.reviewType}' review verdict is '${options.verdictToken}', ` +
                `but the only failure is missing focused validation evidence (${options.failureReason || 'missing focused validation evidence'}). ` +
                `${options.focusedIntermediateEvidence.reason || 'Current task-owned focused validation evidence is available.'} ` +
                'Preserve the failed review artifact and receipt as audit evidence; do not edit them by hand and do not make fake implementation changes. ' +
                `Restart the review cycle to rebuild '${options.reviewType}' context and launch a fresh reviewer for the same scope before downstream reviews.`,
            commands: [options.commands.restartReviewCycle]
        };
    }

    if (options.failureKind === 'missing-validation-evidence') {
        const selectorPath = buildBundleRelativePath(`runtime/manual-validation/${options.taskId}/review-evidence.json`);
        return {
            status: 'BLOCKED',
            nextGate: 'review-evidence-refresh',
            title: `Refresh '${options.reviewType}' review evidence attachments.`,
            reason:
                `Recorded '${options.reviewType}' review verdict is '${options.verdictToken}', ` +
                `but the failure matches missing attached validation evidence (${options.failureReason || 'missing validation evidence'}). ` +
                'Preserve the failed review artifact and receipt as audit evidence; do not edit them by hand and do not make fake implementation changes. ' +
                `Create or update the manual-validation evidence selector '${selectorPath}' with root task_id=${JSON.stringify(options.taskId)} matching the current task and its directory, alongside selected_logs entries for the already-run validation logs; each entry must include path, command, and exit_code or status, and may set review_types to ['${options.reviewType}']. ` +
                'Manual logs are untrusted supplemental evidence; they never replace mandatory gates or review receipts. ' +
                'Do not add task-scoped runtime/manual-validation files to preflight --changed-file scope; restart-review-cycle treats them as ignored attachment evidence and refreshes only the affected review lane plus policy-required dependencies. ' +
                'After the selector is current, run restart-review-cycle, then rebuild the failed review context and launch a fresh reviewer before downstream reviews.',
            commands: [options.commands.restartReviewCycle]
        };
    }

    if (options.failureKind === 'stale-validation-evidence') {
        return {
            status: 'BLOCKED',
            nextGate: 'compile-gate',
            title: `Refresh validation evidence for '${options.reviewType}' review.`,
            reason:
                `Recorded '${options.reviewType}' review verdict is '${options.verdictToken}', ` +
                `but the failure matches stale compile/task test validation evidence (${options.failureReason || 'stale validation evidence'}). ` +
                'Preserve the failed review artifact and receipt as audit evidence; do not edit them by hand and do not make fake implementation changes. ' +
                'Rerun compile-gate for the current preflight; next-step will then require any configured task test validation before rebuilding and relaunching the failed review lane.',
            commands: [options.commands.compileGate]
        };
    }

    return null;
}

export function resolveFailedReviewRemediationRoute(
    options: FailedReviewRemediationRouteOptions
): ReviewReuseRoutingRoute | null {
    if (options.caseEvidenceRefreshed) {
        return {
            status: 'BLOCKED', nextGate: 'restart-review-cycle',
            title: `Rebuild the '${options.reviewType}' context with fresh case evidence.`,
            reason: 'A new focused execution captured the missing case. Repeat the affected review in FULL with a fresh independent reviewer. '
                + 'The prior UNRESOLVED result cannot close this case.',
            commands: [options.commands.restartReviewCycle]
        };
    }
    if (options.failureKind === 'review-correction-full-review-required') {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: `Launch a fresh full '${options.reviewType}' reviewer after correction fallback.`,
            reason:
                `The bound '${options.reviewType}' review-output correction cannot safely continue ` +
                `(${options.failureReason || 'correction provenance or semantic binding is unavailable'}). ` +
                'The rejected raw output and typed diagnostics remain audit evidence. Restart the review cycle, ' +
                'then build a fresh context and launch a full reviewer; do not edit evidence or treat this as an implementation defect.',
            commands: [options.commands.restartReviewCycle]
        };
    }
    if (options.failureKind === 'review-validation-rejected') {
        return resolveRejectedReportRoute(options);
    }

    if (options.currentReviewRecordedEvidenceCurrent) {
        return resolveReviewEvidenceFailureRoute(options) ?? buildFailedReviewImplementationRoute({
            reviewType: options.reviewType,
            verdictToken: options.verdictToken,
            downstreamReviewTypes: options.downstreamReviewTypes,
            rerunNavigator: options.commands.rerunNavigator
        });
    }

    if (options.currentReviewContextPrepared) {
        return null;
    }

    if (!options.scopedDiffReadiness.ready) {
        return {
            status: 'BLOCKED',
            nextGate: 'build-scoped-diff',
            title: `Prepare '${options.reviewType}' scoped diff metadata.`,
            reason:
                `${options.scopedDiffReadiness.reason} A previous '${options.reviewType}' review recorded ` +
                `'${options.verdictToken}', but scoped diff metadata must be refreshed ` +
                `before rebuilding '${options.reviewType}' review context. ${options.reviewerReadinessChain} ${options.reviewContextChain}`,
            commands: [options.commands.buildScopedDiff]
        };
    }

    return {
        status: 'BLOCKED',
        nextGate: 'build-review-context',
        title: `Refresh '${options.reviewType}' review context after implementation changes.`,
        reason:
            `A previous '${options.reviewType}' review recorded '${options.verdictToken}', ` +
            'but that failed-review routing is no longer current after the latest compile cycle. ' +
            `Rebuild '${options.reviewType}' review context and launch a fresh reviewer before any dependent reviews. ` +
            `${options.reviewerReadinessChain} ${options.reviewContextChain}`,
        commands: [options.commands.buildReviewContext]
    };
}

export interface DownstreamDependencyRebindRouteOptions {
    reviewPolicyMode: string;
    downstreamReviewType: string;
    upstreamReviewType: string;
    scopedDiffReadiness: ReviewReuseScopedDiffReadiness;
    reviewerReadinessChain: string;
    reviewContextChain: string;
    commands: {
        buildScopedDiff: ReviewReuseRoutingCommand;
        buildReviewContext: ReviewReuseRoutingCommand;
    };
}

export function resolveDownstreamDependencyRebindRoute(
    options: DownstreamDependencyRebindRouteOptions
): ReviewReuseRoutingRoute {
    if (!options.scopedDiffReadiness.ready) {
        return {
            status: 'BLOCKED',
            nextGate: 'build-scoped-diff',
            title: `Prepare '${options.downstreamReviewType}' scoped diff metadata.`,
            reason:
                `${options.scopedDiffReadiness.reason} Rebinding '${options.downstreamReviewType}' after upstream ` +
                `'${options.upstreamReviewType}' review evidence requires current scoped diff metadata before rebuilding the review context. ` +
                `${options.reviewerReadinessChain} ${options.reviewContextChain}`,
            commands: [options.commands.buildScopedDiff]
        };
    }

    return {
        status: 'BLOCKED',
        nextGate: 'build-review-context',
        title: `Refresh '${options.downstreamReviewType}' review context after upstream review reuse.`,
        reason:
            `Configured review policy '${options.reviewPolicyMode}' requires '${options.downstreamReviewType}' to start after upstream ` +
            `'${options.upstreamReviewType}' evidence. Current '${options.downstreamReviewType}' evidence is otherwise present, ` +
            `but its latest review phase predates the upstream review record, so rebind '${options.downstreamReviewType}' through build-review-context/reuse before required-reviews-check and completion. ` +
            `${options.reviewerReadinessChain} ${options.reviewContextChain}`,
        commands: [options.commands.buildReviewContext]
    };
}

export interface ReviewGateStaleUpstreamRecoveryRouteOptions {
    upstreamReviewType: string;
    reuseCandidateHint: ReviewReuseCandidateHint;
    scopedDiffReadiness: ReviewReuseScopedDiffReadiness;
    reviewerReadinessChain: string;
    reviewContextChain: string;
    commands: {
        buildScopedDiff: ReviewReuseRoutingCommand;
        buildReviewContext: ReviewReuseRoutingCommand;
    };
}

export interface ReviewGateStaleContextPrecheckRecoveryRouteOptions {
    reviewType: string;
    scopedDiffReadiness: ReviewReuseScopedDiffReadiness;
    reviewerReadinessChain: string;
    reviewContextChain: string;
    commands: {
        buildScopedDiff: ReviewReuseRoutingCommand;
        buildReviewContext: ReviewReuseRoutingCommand;
    };
}

export function resolveReviewGateStaleContextPrecheckRecoveryRoute(
    options: ReviewGateStaleContextPrecheckRecoveryRouteOptions
): ReviewReuseRoutingRoute {
    if (!options.scopedDiffReadiness.ready) {
        return {
            status: 'BLOCKED',
            nextGate: 'build-scoped-diff',
            title: `Prepare '${options.reviewType}' scoped diff metadata before required reviews check.`,
            reason:
                `${options.scopedDiffReadiness.reason} Required review '${options.reviewType}' has PASS evidence, ` +
                'but its review-context binding is stale for the current preflight. Rebuild scoped metadata before ' +
                're-binding that lane so required-reviews-check is not suggested when it is known to fail. ' +
                `${options.reviewerReadinessChain} ${options.reviewContextChain}`,
            commands: [options.commands.buildScopedDiff]
        };
    }

    return {
        status: 'BLOCKED',
        nextGate: 'build-review-context',
        title: `Rebind stale '${options.reviewType}' review context before required reviews check.`,
        reason:
            `Required review '${options.reviewType}' has PASS evidence, but its review-context binding is stale ` +
            'for the current preflight. Rebuild the review context before required-reviews-check so the gate is not ' +
            'suggested when it is known to fail on stale bindings. ' +
            `${options.reviewerReadinessChain} ${options.reviewContextChain}`,
        commands: [options.commands.buildReviewContext]
    };
}

export function resolveReviewGateStaleUpstreamRecoveryRoute(
    options: ReviewGateStaleUpstreamRecoveryRouteOptions
): ReviewReuseRoutingRoute {
    const validationRequired = options.reuseCandidateHint === 'validation-required';
    if (!options.scopedDiffReadiness.ready) {
        return {
            status: 'BLOCKED',
            nextGate: 'build-scoped-diff',
            title: `Prepare '${options.upstreamReviewType}' scoped diff metadata after review gate failure.`,
            reason:
                `${options.scopedDiffReadiness.reason} The latest required-reviews-check failure indicates stale upstream ` +
                `'${options.upstreamReviewType}' context/routing evidence; rebuild scoped metadata before re-binding that upstream lane. ` +
                `${validationRequired
                    ? 'Reuse eligibility validation is still required before treating that PASS evidence as reusable. '
                    : ''
                }` +
                `${options.reviewerReadinessChain} ${options.reviewContextChain}`,
            commands: [options.commands.buildScopedDiff]
        };
    }

    const reuseReason = validationRequired
        ? `Rebind '${options.upstreamReviewType}' through build-review-context so reuse eligibility validation can run ` +
            'before treating that PASS evidence as reusable or deciding a fresh reviewer is required, preserving fail-closed review validation.'
        : `Rebind '${options.upstreamReviewType}' through build-review-context/reuse before rerunning required-reviews-check, ` +
            'preserving fail-closed review validation.';

    return {
        status: 'BLOCKED',
        nextGate: 'build-review-context',
        title: `Recover stale upstream '${options.upstreamReviewType}' review evidence after review gate failure.`,
        reason:
            `The latest required-reviews-check failed after compile, and upstream '${options.upstreamReviewType}' is lane-domain current ` +
            `but its review-context/routing binding is stale for the current preflight. ${reuseReason} ` +
            `${options.reviewerReadinessChain} ${options.reviewContextChain}`,
        commands: [options.commands.buildReviewContext]
    };
}
