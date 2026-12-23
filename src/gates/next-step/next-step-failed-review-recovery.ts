import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { buildDeclaredReviewCoverageContract } from '../review-context/review-context-coverage';
import { resolveIgnoredRemediationCommandChangedFiles } from '../review-remediation/ignored-remediation-targets';
import {
    resolveReviewerResultRecoveryIdentity,
    type ReviewerResultRecoveryIdentityResolution
} from '../review/security/reviewer-result-recovery-identity';
import type { NextStepCommand } from './next-step';
import { resolveCaseEvidenceRecovery } from './next-step-case-evidence-recovery';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import {
    readFocusedTestRequiredByReview,
    readPostReviewFocusedIntermediateEvidence,
    type FocusedIntermediateReviewEvidence
} from './next-step-focused-intermediate-evidence';
import { buildCompileGateCommand, buildReviewContextCommand } from './next-step-lifecycle-command-builders';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import {
    buildRecordReviewOutputCorrectionInvocationCommand,
    buildRecordReviewOutputCorrectionTransportCommand,
    buildRecordReviewResultCommand,
    buildRestartReviewCycleCommand
} from './next-step-review-command-builders';
import {
    describeOrdinaryRestartFallback,
    finalizeReviewEvidenceOnlyRestartRoute
} from './next-step-review-evidence-only-restart';
import {
    resolveFailedReviewRemediationRoute,
    type FailedReviewRemediationRouteOptions
} from './next-step-review-reuse-routing';
import type { CurrentReviewerLaunchArtifactEvidence } from './next-step-reviewer-launch-evidence';
import { getPreflightChangedFilesForReviewRemediation } from './next-step-workspace-scope';

/** The selected review lane, whose recorded review failed. */
export interface FailedReviewLane {
    state: ReviewArtifactState;
    /** Launch evidence the caller already verified for this review context; it is not read again here. */
    launch: CurrentReviewerLaunchArtifactEvidence | null;
    reviewDepth: number;
    recordedEvidenceCurrent: boolean;
    contextPrepared: boolean;
    scopedDiffReadiness: FailedReviewRemediationRouteOptions['scopedDiffReadiness'];
    reviewerReadinessChain: string;
    reviewContextChain: string;
    downstreamReviewTypes: readonly string[];
}

export interface FailedReviewRecoveryOptions {
    taskIntent: string;
    navigatorCommand: string;
    buildScopedDiffCommand: () => NextStepCommand;
    /** Called only when the chosen route offers an evidence-only restart of the failed review. */
    buildEvidenceOnlyRestartOptions: Parameters<typeof finalizeReviewEvidenceOnlyRestartRoute>[1];
}

interface FocusedValidationRecovery {
    requiredTestPath: string | null;
    evidence: FocusedIntermediateReviewEvidence;
}

/**
 * The restart a rejected report needs when its correction cannot continue. A restart supersedes only a package an
 * authenticated event records. Evidence-only recovery keeps the rejected context, so an unrecorded package needs the
 * ordinary restart, which rebuilds that context.
 */
type CorrectionRestart = 'none' | 'evidence-only' | 'unrecorded-package';

/** What the failed lane's evidence establishes before a route is chosen. */
interface FailedReviewRecovery {
    focusedValidation: FocusedValidationRecovery;
    reviewerIdentity: ReviewerResultRecoveryIdentityResolution | null;
    correctionRestart: CorrectionRestart;
}

/** Routes a failed review to its fix, its report correction, or the evidence refresh or restart its failure needs. */
export function resolveFailedReviewRecoveryRoute(
    context: NextStepResolutionContext,
    lane: FailedReviewLane,
    options: FailedReviewRecoveryOptions
): NextStepDecisionRoutePayload | null {
    const { state, launch } = lane;
    const focusedValidation = readFocusedValidationRecovery(context, state);
    const reviewerIdentity = resolveCorrectionReviewerIdentity(state, launch);
    const correctionRestart = classifyCorrectionRestart(state, reviewerIdentity);
    const caseRecovery = correctionRestart === 'evidence-only' ? readUnresolvedCaseRecovery(context, state) : null;
    if (caseRecovery && caseRecovery !== 'refreshed') {
        return caseRecovery;
    }
    const route = resolveFailedReviewRemediationRoute({
        caseEvidenceRefreshed: caseRecovery === 'refreshed',
        taskId: context.taskId,
        reviewType: state.reviewType,
        verdictToken: state.verdictToken || state.failToken || 'FAILED',
        failureKind: state.failureKind,
        failureReason: state.failureReason,
        currentReviewRecordedEvidenceCurrent: lane.recordedEvidenceCurrent,
        focusedIntermediateEvidence: focusedValidation.evidence,
        currentReviewContextPrepared: lane.contextPrepared,
        scopedDiffReadiness: lane.scopedDiffReadiness,
        reviewerReadinessChain: lane.reviewerReadinessChain,
        reviewContextChain: lane.reviewContextChain,
        downstreamReviewTypes: lane.downstreamReviewTypes,
        reviewerResultRecoveryIdentity: reviewerIdentity,
        launchArtifactState: launch?.state || 'missing_or_invalid',
        correctionHandoff: state.reviewOutputCorrectionHandoff,
        commands: buildRecoveryCommands(context, lane, { focusedValidation, reviewerIdentity, correctionRestart }, options)
    });
    if (correctionRestart === 'unrecorded-package' && route?.nextGate === 'restart-review-cycle') {
        return {
            ...route,
            reason: `${route.reason} ${describeOrdinaryRestartFallback(
                'no authenticated correction event records this correction package, so a restart cannot supersede it'
            )}`
        };
    }
    return finalizeReviewEvidenceOnlyRestartRoute(route, options.buildEvidenceOnlyRestartOptions);
}

export function buildFocusedRecoveryCoverageContractSha256(options: {
    reviewType: string;
    preflight: Record<string, unknown>;
    repoRoot: string;
    preflightPath?: string;
}): string {
    return buildDeclaredReviewCoverageContract(options).contract.contract_sha256;
}

/** Only a review that failed for missing focused validation evidence reads any of it. */
function readFocusedValidationRecovery(
    context: NextStepResolutionContext,
    state: ReviewArtifactState
): FocusedValidationRecovery {
    if (state.failureKind !== 'missing-focused-validation-evidence') {
        return { requiredTestPath: null, evidence: { available: false, reason: null } };
    }
    const { repoRoot, reviewsRoot, eventsRoot, taskId, preflight, preflightPath, preflightSha256 } = context;
    const { reviewType, artifactPath: reviewArtifactPath } = state;
    const requiredTestPath = readFocusedTestRequiredByReview({ taskId, reviewType, reviewArtifactPath });
    const expectedCoverageContractSha256 = buildFocusedRecoveryCoverageContractSha256({
        reviewType,
        preflight: preflight as Record<string, unknown>,
        repoRoot,
        preflightPath
    });
    return {
        requiredTestPath,
        evidence: readPostReviewFocusedIntermediateEvidence({
            repoRoot,
            reviewsRoot,
            eventsRoot,
            taskId,
            reviewType,
            reviewArtifactPath,
            reviewResultRecordedAtUtc: state.reviewResultRecordedAtUtc,
            reviewerProvenanceTaskSequence: state.reviewerProvenance?.task_sequence ?? null,
            changedFiles: getPreflightChangedFilesForReviewRemediation(preflight),
            expectedPreflightPath: preflightPath,
            expectedPreflightSha256: preflightSha256,
            expectedCoverageContractSha256
        })
    };
}

/** The original reviewer a rejected report can be returned to; null when the failure needs no correction. */
function resolveCorrectionReviewerIdentity(
    state: ReviewArtifactState,
    launch: CurrentReviewerLaunchArtifactEvidence | null
): ReviewerResultRecoveryIdentityResolution | null {
    if (state.failureKind !== 'review-validation-rejected'
        && state.failureKind !== 'review-correction-transport-selection-required') {
        return null;
    }
    return resolveReviewerResultRecoveryIdentity({
        launchState: launch?.state === 'provider_failed'
            ? 'launched'
            : launch?.state || 'missing_or_invalid',
        launchReviewerIdentity: launch?.reviewerIdentity || null,
        receiptReviewerIdentity: state.reviewerIdentity,
        receiptIdentityCurrent: state.receiptContractCurrent === true,
        contextReviewerIdentity: state.contextReviewerIdentity,
        receivingGateCanResolveCurrentAttempt: false
    });
}

function classifyCorrectionRestart(
    state: ReviewArtifactState,
    reviewerIdentity: ReviewerResultRecoveryIdentityResolution | null
): CorrectionRestart {
    const hasCorrectionPackage = Boolean(state.reviewOutputCorrectionArtifactPath);
    const restartRequired = state.failureKind === 'review-correction-full-review-required'
        || state.failureKind === 'review-correction-transport-selection-required'
        || (state.failureKind === 'review-validation-rejected' && (!reviewerIdentity?.ready || hasCorrectionPackage));
    if (!restartRequired) {
        return 'none';
    }
    return hasCorrectionPackage && state.reviewOutputCorrectionPackageRecorded !== true
        ? 'unrecorded-package'
        : 'evidence-only';
}

function readUnresolvedCaseRecovery(
    context: NextStepResolutionContext,
    state: ReviewArtifactState
): ReturnType<typeof resolveCaseEvidenceRecovery> {
    const { repoRoot, taskId, cliPrefix, preflightPath, preflightSha256, preflightCommandPath } = context;
    return state.unresolvedNativeCases?.length && preflightSha256
        ? resolveCaseEvidenceRecovery({
            repoRoot, taskId, cliPrefix, preflightPath, preflightSha256, preflightCommandPath,
            rejected: state.unresolvedNativeCases
        })
        : null;
}

function buildRecoveryCommands(
    context: NextStepResolutionContext,
    lane: FailedReviewLane,
    recovery: FailedReviewRecovery,
    options: FailedReviewRecoveryOptions
): FailedReviewRemediationRouteOptions['commands'] {
    const { repoRoot, cliPrefix, taskId, taskModePath, preflightCommandPath } = context;
    const { state } = lane;
    return {
        restartReviewCycle: buildFailedReviewRestartCommand(
            context, state, recovery.correctionRestart, options.taskIntent
        ),
        rerunNavigator: buildCommand('Rerun navigator after fixing implementation', options.navigatorCommand),
        compileGate: buildCommand(
            'Run compile gate to refresh validation evidence',
            buildCompileGateCommand(
                repoRoot, cliPrefix, taskId, preflightCommandPath, taskModePath, context.rulePackCommandPath
            )
        ),
        buildScopedDiff: options.buildScopedDiffCommand(),
        buildReviewContext: buildCommand(
            'Build review context',
            buildReviewContextCommand(
                repoRoot, cliPrefix, taskId, state.reviewType, lane.reviewDepth, preflightCommandPath, taskModePath,
                recovery.focusedValidation.requiredTestPath
            )
        ),
        ...buildCorrectionCommands(context, state, recovery.reviewerIdentity)
    };
}

function buildFailedReviewRestartCommand(
    context: NextStepResolutionContext,
    state: ReviewArtifactState,
    correctionRestart: CorrectionRestart,
    taskIntent: string
): NextStepCommand {
    const { repoRoot, taskId, taskMode } = context;
    const { failureKind, reviewType } = state;
    const reviewEvidenceOnly = correctionRestart === 'evidence-only';
    return buildCommand(
        failureKind === 'missing-focused-validation-evidence'
            ? 'Restart review cycle after focused validation evidence'
            : failureKind === 'missing-validation-evidence'
            ? 'Restart review cycle after manual-validation evidence refresh'
            : 'Restart review cycle for reviewer launch retry',
        buildRestartReviewCycleCommand(
            repoRoot,
            context.cliPrefix,
            taskId,
            taskIntent,
            context.preflightCommandPath,
            context.taskModePath,
            resolveIgnoredRemediationCommandChangedFiles({
                repoRoot,
                taskId,
                reviewArtifactPaths: [state.artifactPath],
                taskMode
            }),
            {
                includeChangedFileScope:
                    !reviewEvidenceOnly
                    && failureKind !== 'missing-focused-validation-evidence'
                    && failureKind !== 'missing-validation-evidence',
                reviewType,
                reviewEvidenceOnly
            }
        )
    );
}

/** Commands that return a rejected report to its reviewer and record the corrected result. */
function buildCorrectionCommands(
    context: NextStepResolutionContext,
    state: ReviewArtifactState,
    reviewerIdentity: ReviewerResultRecoveryIdentityResolution | null
): Pick<
    FailedReviewRemediationRouteOptions['commands'],
    'recordCorrectionInvocation' | 'recordCorrectionTransport' | 'recordResult'
> {
    const { repoRoot, cliPrefix, taskId, taskModePath } = context;
    const { reviewType } = state;
    const correctionArtifactPath = state.reviewOutputCorrectionArtifactPath || state.artifactPath;
    const authenticatedReviewerIdentity = reviewerIdentity?.ready ? reviewerIdentity.reviewerIdentity : null;
    return {
        recordCorrectionInvocation: buildCommand(
            'After launching the correction-only reviewer, attest its provider invocation',
            buildRecordReviewOutputCorrectionInvocationCommand(
                repoRoot,
                cliPrefix,
                taskId,
                reviewType,
                correctionArtifactPath,
                (state.reviewOutputCorrectionArtifactPath
                    && readReviewArtifactFileSha256(state.reviewOutputCorrectionArtifactPath))
                    || '<persisted correction input sha256>',
                taskModePath,
                state.reviewOutputCorrectionLaunchState === 'delegation_started'
                    ? {
                        producerIdentity: state.reviewOutputCorrectionProducerIdentity,
                        providerInvocationId: state.reviewOutputCorrectionProviderInvocationId,
                        attestationSource: state.reviewOutputCorrectionAttestationSource
                    }
                    : undefined
            )
        ),
        recordCorrectionTransport: buildCommand(
            'Record fail-closed provider-controller session unavailability',
            buildRecordReviewOutputCorrectionTransportCommand({
                repoRoot,
                cliPrefix,
                taskId,
                reviewType,
                correctionArtifactPath,
                reviewerIdentity:
                    state.reviewOutputCorrectionReviewerIdentity
                    || authenticatedReviewerIdentity
                    || state.contextReviewerIdentity
                    || '<agent:original-reviewer-id>',
                providerInvocationId:
                    state.reviewOutputCorrectionOriginalProviderInvocationId
                    || '<original-provider-invocation-id>',
                taskModePath
            })
        ),
        recordResult: buildCommand(
            'Record corrected delegated review result',
            buildRecordReviewResultCommand(
                repoRoot,
                cliPrefix,
                taskId,
                reviewType,
                authenticatedReviewerIdentity,
                context.preflightCommandPath,
                taskModePath,
                null
            )
        )
    };
}
