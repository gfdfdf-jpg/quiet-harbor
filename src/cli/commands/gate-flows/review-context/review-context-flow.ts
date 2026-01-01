import * as fs from 'node:fs';
import * as path from 'node:path';
import { joinOrchestratorPath } from '../../../../core/orchestrator-paths';
import { assertFreshReviewPolicyInputs, hasExplicitTaskDepth } from '../../../../gates/required-reviews/required-reviews-check-contracts';

import { isPlainRecord } from '../../../../core/records';
import {
    buildReviewContext
} from '../../../../gates/review-context/build-review-context';
import { readReviewContextChangedFiles } from '../../../../gates/review-context/review-context-diff';
import { fileSha256 } from '../../../../gates/shared/helpers';
import { assertReviewLifecycleGuardFromEntries } from '../../../../gates/review/review-lifecycle-guard';
import {
    assertRequiredUpstreamReviewDependencies
} from '../../../../gates/review/review-dependencies';
import {
    computeReviewContextReuseHash
} from '../../../../gates/review-reuse/review-reuse';
import { resolvePreservedDeltaReviewExecutionAuthority, resolvePersistedRemediationReviewExecutionAuthority } from '../../../../gates/review-remediation/review-remediation-execution-authority';
import {
    getReviewRemediationReviewContractViolations,
    resolveFixPreservedTreeStateSha256s,
    type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractValidationAuthority
} from '../../../../gates/review-remediation/review-remediation-review-contract';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events';
import {
    buildAcceptedCurrentPassReviewContextCommandResult,
    buildGeneratedReviewContextCommandResult,
    resolveBuildReviewContextCommandInputs,
    type BuildReviewContextCommandOptions,
    type BuildReviewContextCommandResult,
    type ResolvedBuildReviewContextCommandInputs
} from './review-context-command-binding';
import {
    emitCurrentPassReviewContextReuseAccepted,
    emitGeneratedReviewContextPreparationTelemetry
} from './review-context-telemetry';
import {
    tryAcceptCurrentPassReviewEvidence
} from './review-context-flow-current-pass-reuse';
import {
    tryReuseReviewEvidence,
    type ReviewReuseResult
} from './review-context-flow-historical-reuse';

import { readTimelineEventsSummary as readReviewContextTimelineEventsSummary } from './review-context-command-binding';
import type { TimelineEventsSummaryResult } from './review-context-command-binding';

import {
    emptyPersistedRemediationReusePolicy,
    resolvePersistedRemediationReusePolicy,
    type PersistedRemediationReusePolicy
} from './review-context-remediation-reuse-policy';

export {
    readTimelineEventsSummary,
    type BuildReviewContextCommandOptions,
    type BuildReviewContextCommandResult
} from './review-context-command-binding';

export {
    bindAuthoritativeRemediationDecisionToPreflight,
    buildAuthenticatedRemediationReviewExecution
} from './review-context-remediation-execution';
export {
    resolvePersistedRemediationReusePolicy,
    type AuthenticatedFreshPassReviewEvidence,
    type PersistedRemediationReusePolicy
} from './review-context-remediation-reuse-policy';

export function shouldAcceptCurrentPassReviewEvidence(
    evidence: { accepted: boolean; reusedExistingReview: boolean } | null,
    reviewReuseBlockedReason: string
): boolean {
    return evidence?.accepted === true
        && (!reviewReuseBlockedReason || evidence.reusedExistingReview === false);
}

function reviewContextMatchesExecutionContract(
    reviewContextPath: string,
    contract: ReviewRemediationReviewContract | null | undefined
): boolean {
    if (!contract) {
        return true;
    }
    try {
        const reviewContext = JSON.parse(fs.readFileSync(reviewContextPath, 'utf8')) as Record<string, unknown>;
        const reviewExecution = isPlainRecord(reviewContext.review_execution)
            ? reviewContext.review_execution
            : null;
        return String(reviewExecution?.contract_sha256 || '').trim().toLowerCase()
            === contract.contract_sha256;
    } catch {
        return false;
    }
}

/** The persisted remediation policy build-review-context applies to one lane, with its current-pass evidence. */
function resolveLanePersistedRemediationReusePolicy(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    reviewContextPath: string;
    timelinePath: string;
    timelineSummary: TimelineEventsSummaryResult | null | undefined;
}): {
    currentPassReviewEvidence: ReturnType<typeof tryAcceptCurrentPassReviewEvidence>;
    policy: PersistedRemediationReusePolicy;
} {
    const currentPassReviewEvidence = tryAcceptCurrentPassReviewEvidence({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightPath: options.preflightPath,
        preflightPayload: options.preflightPayload,
        reviewContextPath: options.reviewContextPath,
        timelineEventsSummary: options.timelineSummary
    });
    if (!options.timelineSummary) {
        return { currentPassReviewEvidence, policy: emptyPersistedRemediationReusePolicy() };
    }
    const authenticatedFreshPassReviewEvidence = currentPassReviewEvidence.accepted
        && currentPassReviewEvidence.reusedExistingReview === false
        && currentPassReviewEvidence.reviewRecordedSequence !== null
        ? {
            reviewRecordedSequence: currentPassReviewEvidence.reviewRecordedSequence,
            remediationMode: currentPassReviewEvidence.remediationMode,
            authoritativeDecisionSha256:
                currentPassReviewEvidence.remediationAuthoritativeDecisionSha256,
            classificationSha256: currentPassReviewEvidence.remediationClassificationSha256
        }
        : null;
    return {
        currentPassReviewEvidence,
        policy: resolvePersistedRemediationReusePolicy({
            events: options.timelineSummary.events as unknown as Record<string, unknown>[],
            taskId: options.taskId,
            reviewType: options.reviewType,
            preflightPath: options.preflightPath,
            timelinePath: options.timelinePath,
            preflightPayload: options.preflightPayload,
            authenticatedFreshPassReviewEvidence
        })
    };
}

/**
 * The refusal that build-review-context raises for this lane from its persisted remediation authority, or null.
 * The navigator uses it so that it never offers a context build that would fail the same way again.
 */
export function readPersistedRemediationReviewContextRefusal(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    reviewContextPath: string;
    timelinePath: string;
}): string | null {
    try {
        const { policy } = resolveLanePersistedRemediationReusePolicy({
            ...options,
            timelineSummary: readReviewContextTimelineEventsSummary(options.timelinePath)
        });
        return policy.failClosed ? policy.blockedReason || 'persisted remediation authority failed validation' : null;
    } catch {
        // The gate reports its own read failures; only a deterministic fail-closed refusal is predicted here.
        return null;
    }
}

/** A task lane is built only while its task history allows it and its upstream reviews are accepted. */
function admitTaskLane(inputs: Pick<ResolvedBuildReviewContextCommandInputs, 'repoRoot' | 'taskId' | 'reviewType'
    | 'preflightPath' | 'preflightPayload' | 'outputPath' | 'timelinePath' | 'timelineSummary' | 'taskModePath'
    | 'runtimeReviewerIdentity'>): {
    currentPassReviewEvidence: ReturnType<typeof tryAcceptCurrentPassReviewEvidence> | null;
    policy: PersistedRemediationReusePolicy;
} {
    const { repoRoot, taskId, reviewType, preflightPath, preflightPayload, timelineSummary } = inputs;
    if (!taskId) {
        return { currentPassReviewEvidence: null, policy: emptyPersistedRemediationReusePolicy() };
    }
    assertReviewLifecycleGuardFromEntries(
        String(inputs.timelinePath),
        timelineSummary?.events || [],
        timelineSummary?.hasInvalidLines === true,
        'build-review-context',
        'review_phase'
    );
    assertRequiredUpstreamReviewDependencies({
        taskId,
        preflightPath,
        preflightPayload,
        reviewType,
        timelineEvents: timelineSummary?.events || [],
        taskModePath: inputs.taskModePath,
        runtimeReviewerIdentity: inputs.runtimeReviewerIdentity
    });
    return resolveLanePersistedRemediationReusePolicy({
        repoRoot, taskId, reviewType, preflightPath, preflightPayload,
        reviewContextPath: inputs.outputPath, timelinePath: String(inputs.timelinePath), timelineSummary
    });
}

interface EffectiveReviewExecution {
    contract: ReviewRemediationReviewContract | null | undefined;
    validationAuthority: ReviewRemediationReviewContractValidationAuthority | null | undefined;
}

function assertExplicitReviewExecution(
    contract: ReviewRemediationReviewContract | null,
    validationAuthority: ReviewRemediationReviewContractValidationAuthority | null
): void {
    if ((contract === null) !== (validationAuthority === null)) {
        throw new Error('Review execution contract and validation authority must be supplied together.');
    }
    const violations = contract && validationAuthority
        ? getReviewRemediationReviewContractViolations(contract, validationAuthority)
        : [];
    if (violations.length > 0) {
        throw new Error(
            `Explicit remediation review execution authority is invalid: `
            + violations.join(' ')
        );
    }
}

function assertReviewReuseAuthority(
    { contract, validationAuthority }: NonNullable<BuildReviewContextCommandOptions['reviewReuseAuthority']>,
    current: { taskId: string; reviewType: string; preflightPath: string; changedFiles: unknown }
): void {
    const violations = getReviewRemediationReviewContractViolations(contract, validationAuthority);
    const canonicalScope = (values: readonly unknown[]): string => JSON.stringify(values.map(value => String(value).replace(/\\/gu, '/')).sort());
    if (violations.length > 0 || validationAuthority.taskId !== current.taskId
        || validationAuthority.reviewType !== current.reviewType
        || validationAuthority.preflightSha256 !== fileSha256(current.preflightPath)
        || canonicalScope(validationAuthority.fullReviewScope)
            !== canonicalScope(Array.isArray(current.changedFiles) ? current.changedFiles : [])) {
        throw new Error('Explicit review reuse authority is invalid: ' + violations.join(' '));
    }
}

/** The latest suite passed, but its snapshot could not be kept, so no earlier review may be reused on it. */
function hasFailedSuiteSnapshotWrite(
    taskId: string,
    timelinePath: string,
    timelineSummary: TimelineEventsSummaryResult | null | undefined
): boolean {
    const latestFullSuiteEvent = timelineSummary?.events.slice().reverse().find((event) =>
        /^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u.test(event.event_type));
    if (latestFullSuiteEvent?.details?.review_reuse_eligible !== false) {
        return false;
    }
    let suiteSnapshotWriteFailed = false;
    const inspection = inspectTaskEventFile(timelinePath, taskId, { onIntegrityEvent: (event) => {
        if (/^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u.test(String(event.event_type))) {
            suiteSnapshotWriteFailed = event.event_type === 'FULL_SUITE_VALIDATION_PASSED'
                && event.actor === 'gate' && event.outcome === 'PASS'
                && isPlainRecord(event.details) && event.details.review_reuse_eligible === false;
        }
    } });
    return suiteSnapshotWriteFailed && (inspection.status === 'PASS' || inspection.status === 'PASS_WITH_LEGACY_PREFIX');
}

function readPreviousReviewContext(outputPath: string): { text: string | null; reuseSha256: string | null } {
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).isFile()) {
        try {
            const text = fs.readFileSync(outputPath, 'utf8');
            return { text, reuseSha256: computeReviewContextReuseHash(JSON.parse(text) as Record<string, unknown>) };
        } catch { /* An unreadable previous context offers nothing to reuse. */ }
    }
    return { text: null, reuseSha256: null };
}

/** The DELTA review an earlier preflight ordered, when signed history preserves it for the current preflight. */
function resolvePreservedDeltaExecution(options: {
    taskId: string;
    reviewType: string;
    preflightPath: string;
    changedFiles: unknown;
    outputPath: string;
    previousReviewContextText: string;
    preservingAuthority: ReviewRemediationReviewContractValidationAuthority | null | undefined;
}): EffectiveReviewExecution | null {
    const { taskId, reviewType, preflightPath, outputPath, preservingAuthority } = options;
    try {
        const previous = JSON.parse(options.previousReviewContextText) as Record<string, unknown>;
        const execution = previous.review_execution as ReviewRemediationReviewContract | undefined;
        const currentPreflightSha256 = execution?.mode === 'DELTA' ? fileSha256(preflightPath) : null;
        const preservationOptions = execution?.mode === 'DELTA' && currentPreflightSha256
            && execution.preflight_sha256 !== currentPreflightSha256 ? {
            reviewsRoot: path.dirname(preflightPath), taskId, reviewType,
            preflightSha256: currentPreflightSha256, preflightPath,
            fullReviewScope: readReviewContextChangedFiles(options.changedFiles),
            reviewExecution: execution, reviewContextPath: outputPath,
            receiptPath: path.join(path.dirname(preflightPath), taskId + '-' + reviewType + '-receipt.json')
        } : null;
        // After the first carry-forward the policy may expose the historical authority, or none.
        // Recover the separate current preservation decision from signed history before trying the
        // not-yet-published decision supplied by restart-review-cycle.
        const persisted = preservationOptions ? resolvePersistedRemediationReviewExecutionAuthority(preservationOptions) : null;
        const preserved = persisted?.preserved_current_scope ? persisted
            : preservationOptions && preservingAuthority ? resolvePreservedDeltaReviewExecutionAuthority({
                ...preservationOptions, preservingAuthority
            }) : null;
        return preserved && execution ? { contract: execution, validationAuthority: preserved } : null;
    } catch { /* Unreadable origin stays on the ordinary FULL fallback. */ }
    return null;
}

interface LaneReuseDecision {
    blockedReason: string;
    preservedScopeMismatchReason: string;
    reuseRequired: boolean;
    suiteSnapshotWriteFailed: boolean;
}

/** Combines the request, the decision a restart supplies for this lane and the persisted remediation policy. */
function resolveLaneReuseDecision(
    inputs: Pick<ResolvedBuildReviewContextCommandInputs, 'taskId' | 'timelinePath' | 'timelineSummary'
        | 'reviewReuseBlockedReason' | 'persistedRemediationReuseRequired'>,
    explicitLaneDecision: { reuse_eligible: boolean; reason: string } | null,
    persistedPolicy: PersistedRemediationReusePolicy
): LaneReuseDecision {
    const suiteSnapshotWriteFailed = Boolean(inputs.taskId && inputs.timelinePath
        && hasFailedSuiteSnapshotWrite(inputs.taskId, inputs.timelinePath, inputs.timelineSummary));
    return {
        blockedReason: inputs.reviewReuseBlockedReason
            || (explicitLaneDecision?.reuse_eligible === false ? explicitLaneDecision.reason : '')
            || persistedPolicy.blockedReason
            || (suiteSnapshotWriteFailed ? 'task-test snapshot write failed' : ''),
        preservedScopeMismatchReason: (explicitLaneDecision?.reuse_eligible === true ? explicitLaneDecision.reason : '')
            || persistedPolicy.preservedScopeMismatchReason,
        reuseRequired: inputs.persistedRemediationReuseRequired || persistedPolicy.persistedRemediationReuseRequired === true,
        suiteSnapshotWriteFailed
    };
}

/** A preserved DELTA context that cannot be built falls back to the execution this lane has without it. */
function buildPreservedOrOriginalContext(
    build: (execution: EffectiveReviewExecution) => ReturnType<typeof buildReviewContext>,
    preservedDelta: EffectiveReviewExecution | null,
    original: EffectiveReviewExecution
): { context: ReturnType<typeof buildReviewContext>; execution: EffectiveReviewExecution; preservingDelta: boolean } {
    if (preservedDelta) {
        try {
            return { context: build(preservedDelta), execution: preservedDelta, preservingDelta: true };
        } catch { /* The original execution is built below. */ }
    }
    return { context: build(original), execution: original, preservingDelta: false };
}

function reviewNotReused(reason: string): ReviewReuseResult {
    return { reused: false, receiptPath: null, reviewerExecutionMode: null, reviewerIdentity: null, reason };
}

async function checkReviewReuse(check: () => Promise<ReviewReuseResult>): Promise<ReviewReuseResult> {
    try {
        return await check();
    } catch (error: unknown) {
        return reviewNotReused(`review reuse check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

interface ReviewContextTelemetryRequest {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    depth: number;
    preflightPath: string;
    telemetryLockTimeoutMs?: unknown;
    telemetryLockRetryMs?: unknown;
}

function emitPreparationTelemetry(
    request: ReviewContextTelemetryRequest,
    built: ReturnType<typeof buildReviewContext>
): Promise<void> {
    return emitGeneratedReviewContextPreparationTelemetry({
        ...request,
        outputPath: built.output_path,
        ruleContextArtifactPath: built.rule_context.artifact_path,
        selectedSkill: built.rule_context.selected_skill
    });
}

/** The current cycle already holds an accepted PASS for this lane, so its context is kept and not rebuilt. */
async function acceptCurrentPassReview(
    request: ReviewContextTelemetryRequest,
    evidence: ReturnType<typeof tryAcceptCurrentPassReviewEvidence>
): Promise<BuildReviewContextCommandResult> {
    await emitCurrentPassReviewContextReuseAccepted({
        ...request,
        reviewContextPath: evidence.reviewContextPath,
        ruleContextArtifactPath: evidence.ruleContextArtifactPath,
        currentPassReviewEvidence: evidence
    });
    return buildAcceptedCurrentPassReviewContextCommandResult({
        reviewType: request.reviewType,
        reviewContextPath: evidence.reviewContextPath,
        ruleContextArtifactPath: evidence.ruleContextArtifactPath,
        tokenEconomyActive: evidence.tokenEconomyActive === true,
        reusedExistingReview: evidence.reusedExistingReview,
        receiptPath: evidence.receiptPath,
        reviewerExecutionMode: evidence.reviewerExecutionMode,
        reviewerIdentity: evidence.reviewerIdentity,
        reason: evidence.reason
    });
}

export async function runBuildReviewContextCommand(
    options: BuildReviewContextCommandOptions
): Promise<BuildReviewContextCommandResult> {
    const inputs = resolveBuildReviewContextCommandInputs(options);
    const {
        repoRoot, reviewType, depth, preflightPath, preflightPayload, taskModePath, taskId, taskModeEvidence,
        runtimeReviewerIdentity, timelineSummary, outputPath, reviewExecutionContract, reviewExecutionValidationAuthority
    } = inputs;
    if (taskModeEvidence?.profile_policy_snapshot)
        assertFreshReviewPolicyInputs(joinOrchestratorPath(repoRoot, ''), taskModeEvidence.profile_policy_snapshot,
            hasExplicitTaskDepth(taskModeEvidence));
    assertExplicitReviewExecution(reviewExecutionContract, reviewExecutionValidationAuthority);
    const reuseAuthority = options.reviewReuseAuthority;
    if (reuseAuthority) {
        assertReviewReuseAuthority(reuseAuthority, { taskId, reviewType, preflightPath, changedFiles: preflightPayload.changed_files });
    }
    const explicitLaneDecision = (reuseAuthority?.validationAuthority || reviewExecutionValidationAuthority)?.authoritativeDecision?.lane_decisions
        .find((entry) => entry.review_type === reviewType) || null;
    const { currentPassReviewEvidence, policy: persistedRemediationReusePolicy } = admitTaskLane(inputs);
    const originalExecution: EffectiveReviewExecution = {
        contract: reviewExecutionContract || persistedRemediationReusePolicy.reviewExecutionContract,
        validationAuthority: reviewExecutionValidationAuthority || persistedRemediationReusePolicy.reviewExecutionValidationAuthority
    };
    if (persistedRemediationReusePolicy.failClosed) {
        throw new Error(persistedRemediationReusePolicy.blockedReason);
    }
    const reuseDecision = resolveLaneReuseDecision(inputs, explicitLaneDecision, persistedRemediationReusePolicy);
    const previousReviewContext = readPreviousReviewContext(outputPath);
    const preservationAuthority = reuseAuthority?.validationAuthority || originalExecution.validationAuthority;
    const preservedDeltaExecution = !reuseDecision.blockedReason && previousReviewContext.text && taskId
        ? resolvePreservedDeltaExecution({
            taskId, reviewType, preflightPath, changedFiles: preflightPayload.changed_files, outputPath,
            previousReviewContextText: previousReviewContext.text, preservingAuthority: preservationAuthority
        })
        : null;
    const currentPassReviewEvidenceAccepted = shouldAcceptCurrentPassReviewEvidence(
        currentPassReviewEvidence,
        reuseDecision.blockedReason
    ) && reviewContextMatchesExecutionContract(
        currentPassReviewEvidence?.reviewContextPath || outputPath,
        reviewExecutionContract
            || (persistedRemediationReusePolicy.acceptsPreservedCurrentPassContract
                ? undefined
                : (preservedDeltaExecution ?? originalExecution).contract)
    );
    const telemetryRequest: ReviewContextTelemetryRequest = {
        repoRoot, taskId, reviewType, depth, preflightPath,
        telemetryLockTimeoutMs: options.telemetryLockTimeoutMs, telemetryLockRetryMs: options.telemetryLockRetryMs
    };
    if (currentPassReviewEvidenceAccepted && currentPassReviewEvidence) {
        return acceptCurrentPassReview(telemetryRequest, currentPassReviewEvidence);
    }
    const buildCurrentContext = (execution: EffectiveReviewExecution) => buildReviewContext({
        repoRoot, reviewType, depth, preflightPath, preflightPayload, outputPath, taskModeEvidence, runtimeReviewerIdentity,
        taskModePath: taskModePath || null,
        tokenEconomyConfigPath: inputs.tokenEconomyConfigPath,
        tokenEconomyConfigData: options.tokenEconomyConfigData || null,
        scopedDiffMetadataPath: inputs.scopedDiffMetadataPath,
        focusedRequiredTestPath: inputs.focusedRequiredTestPath,
        ruleContextSectionsCache: options.ruleContextSectionsCache || null,
        ruleFileContentCache: options.ruleFileContentCache || null,
        reviewExecutionContract: execution.contract,
        reviewExecutionValidationAuthority: execution.validationAuthority
    });
    const built = buildPreservedOrOriginalContext(buildCurrentContext, preservedDeltaExecution, originalExecution);
    let result = built.context;
    if (taskId) await emitPreparationTelemetry(telemetryRequest, result);
    const reviewReuseResult = taskId && !reuseDecision.blockedReason
        ? await checkReviewReuse(() => tryReuseReviewEvidence({
            reviewExecutionValidationAuthority: built.execution.validationAuthority,
            repoRoot,
            taskId,
            reviewType,
            preflightPath,
            preflightPayload,
            reviewContextPath: outputPath,
            previousReviewContextReuseSha256: previousReviewContext.reuseSha256,
            previousReviewContextText: previousReviewContext.text,
            timelineEventsSummary: timelineSummary,
            remediationPreservedScopeMismatchReason: reuseDecision.preservedScopeMismatchReason || null,
            remediationFixBaseTreeStateSha256s: preservationAuthority
                ? resolveFixPreservedTreeStateSha256s(preservationAuthority)
                : persistedRemediationReusePolicy.remediationFixBaseTreeStateSha256s ?? []
        }))
        : reviewNotReused(taskId && reuseDecision.blockedReason || 'reuse check not run');

    // A preserved DELTA context exists only to reuse the authenticated work. Never expose it as a fresh review fallback.
    if (built.preservingDelta && !reviewReuseResult.reused) {
        result = buildCurrentContext(originalExecution);
        if (taskId) await emitPreparationTelemetry(telemetryRequest, result);
    }

    // Authenticated remediation can require reuse of a preserved lane. If suite evidence
    // rules out reuse, that lane must earn a fresh FULL review through the usual gates.
    if (reuseDecision.reuseRequired && !reviewReuseResult.reused
        && !reuseDecision.suiteSnapshotWriteFailed && !reviewReuseResult.suiteBindingRejected) {
        throw new Error(
            `Persisted authoritative remediation decision requires accepted current-cycle reused evidence `
            + `for '${reviewType}', but that evidence is missing, stale, or forged. `
            + `Reuse validation: ${reviewReuseResult.reason}`
        );
    }

    return buildGeneratedReviewContextCommandResult({
        reviewType,
        outputPath: result.output_path,
        ruleContextArtifactPath: result.rule_context.artifact_path,
        tokenEconomyActive: result.token_economy_active,
        reviewReuseResult,
        currentPassReviewEvidenceAccepted,
        currentPassReviewEvidenceReason:
            reuseDecision.blockedReason
            || currentPassReviewEvidence?.reason
            || 'current PASS reuse check not run'
    });
}
