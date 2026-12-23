import {
    fileExists,
    resolveBundleRootForNextStep,
    readWorkflowConfigRecordForNextStep,
    readScopeBudgetGuardEvaluation,
    isGardaSelfGuardDenyAgentEntry
} from './next-step-workflow-guard-config';
import { attachNextStepCompositeRecommendationContext } from './next-step-composite-recommendation-context';
import { clearWorkspacePlannedFiles, observeWorkspacePlannedFiles, workspacePlannedFilesDigest } from '../../core/workspace-planned-files';
import { getTaskModeEvidence } from '../task-mode/task-mode-evidence';
import { readGroupedFollowUpEntryRefusal } from '../review/review-follow-up-lineage';
import { InvocationFileObservationChangedError } from '../../core/invocation-file-observation';
import { withDeclaredValidationInspectionInputs, type DeclaredValidationInspectionInputs } from '../project-validation/inspection-observation';
import { readPreflightRecordedFailureRecheck } from '../full-suite/recorded-out-of-scope-follow-ups';
import { resolvePendingCoherentScopeRoute } from './next-step-pending-coherent-scope';
import { fullSuiteFailureExecuted, readRecordedOutOfScopeFailures, recordedFailureAwaitsCorrectedRun, recordedOutOfScopeNotice } from '../full-suite/recorded-out-of-scope-failures';
import { recordedOutOfScopeFollowUpViolations } from '../full-suite/recorded-out-of-scope-follow-ups';
import { resolveBaselineCheckRoute } from './next-step-baseline-check-route';
import { getChangedTestPaths } from '../full-suite/full-suite-test-selection';
import { MISSING_TASK_TEST_SELECTION, STALE_TASK_TEST_SELECTION } from '../full-suite/task-full-suite-config';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { isTaskHistoryLedgerVerifiedPass } from '../../gate-runtime/timeline/task-history-ledger';
import { selectVerifiedEvents, verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { buildNextStepFullSuiteSummary, readFullSuiteReadiness, readFullSuiteSettings, resolveFullSuiteScopeExemption } from './next-step-full-suite-readiness';
import { readFullSuiteRecovery } from './next-step-full-suite-recovery';
import { buildFullSuiteEnvironmentRetryRoute, buildInterruptedRunRecoveryRoute, buildTaskTestSelectionCommand, buildTaskTestSelectionPrefill, caseReportSelection, resolveDeclaredTestRoleRefreshReason, resolveTestSelectionRoute, resolveOutOfScopeFullSuiteRoute, resolveTaskTestFailureRoute } from './next-step-full-suite-routing';
import { GitCommandError } from '../../core/git-helpers';
import { InvocationGitObservationError, withInvocationGitReadObservation } from '../../core/invocation-git-observation';
import { withInvocationReadObservation } from '../../core/invocation-read-observation';
import { RetryableInvocationError } from '../../core/retryable-invocation-error';
import { countNextStepWork, measureNextStepPhase, withNextStepMeasurement } from '../../core/next-step-measurement';
import { formatInstalledBundleMaintenanceGuidance } from '../protected-control-plane/installed-bundle-guard';
import { ExpectedRedEvidenceError, taskRequiresExpectedRed } from '../test-first/expected-red-evidence';
import { readLostPreflightSnapshot } from '../preflight/preflight-restoration';
import { readUnsignedPreparedLaunchRoute } from './next-step-unsigned-launch-route';
import { findLatestTimelineEvent } from './next-step-timeline-readers';
import { findClosedReviewCycleBoundary } from '../preflight/pre-preflight-cycle-anchor';
import { resolveAuthoritativeReviewValidationObligations } from '../review-context/review-context-coverage';
import { resolveValidationSemanticReviewLanes, type EffectiveReviewSnapshot } from '../../policy/effective-review-snapshot';
import * as fs from 'node:fs';
import type { TaskValidationDeclaration } from '../../core/task-validation-plan';
import { readCloseoutLinkageRecovery } from '../completion/completion-linkage-recovery';
import { isValidatedCompletionFinalizationFailure } from '../completion/completion-finalization-retry';
import { findOtherActiveImplementationOwners, findUnapprovedActiveImplementationOwners } from '../workspace/active-implementation-ownership';
import * as path from 'node:path';
import { types } from 'node:util';

import {
    LEGACY_REVIEW_EXECUTION_POLICY_MODE,
    type EffectiveReviewExecutionPolicyMode,
    type ResolvedReviewExecutionPolicyConfig
} from '../../core/review-execution-policy';
import { isPlainRecord } from '../../core/records';
import { isValidationEnvironmentFailure } from '../../core/validation-environment-failure';
import { resolveNextStepRequiredReviewTypes } from './next-step-required-review-lanes';
import {
    readTaskQueueEntries,
    withTaskQueueReadSnapshot,
    type TaskQueueEntry
} from '../../core/task-queue-read';
import {
    readReviewArtifactFileSha256,
    withReviewArtifactReadBarrier
} from '../../gate-runtime/review-artifacts';
import { withTaskIndexReadSnapshot } from '../../gate-runtime/reviews-index';
import {
    assertValidTaskId, inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, readTaskTimelineJsonlEntries,
    signedTaskHistoryEntries, withTaskTimelineReadSnapshot
} from '../../gate-runtime/task-events';
import {
    buildNavigationTaskAuditSummary,
    type TaskAuditSummaryResult
} from '../task-audit/task-audit-summary';
import {
    resolveEventsRoot,
    resolveReviewsRoot
} from '../task-audit/task-audit-summary-collectors';
import {
    readImmutableOrderedTaskEvents
} from '../task-audit/task-audit-summary-lifecycle';
import { loadFullSuiteValidationConfig } from '../full-suite/full-suite-validation';
import {
    isRestoredFullSuiteRepairParent
} from '../full-suite/full-suite-repair-task';
import {
    isBlockingOutOfScopeFullSuiteFailure
} from '../full-suite/full-suite-repair-decomposition';
import { resolveRestartTaskIntent } from '../review-context/review-context-task-criteria-binding';
import type {
    ReviewTrustSummary
} from '../review/review-trust-summary';
import {
    joinOrchestratorPath,
    normalizePath,
    resolvePathInsideRepo
} from '../shared/helpers';
import {
    collectKnownNonBlockingSignals,
    type KnownNonBlockingSignal
} from '../shared/known-nonblocking-signals';
import type { FullSuiteValidationPlacement } from '../../core/workflow-config';
import { getCurrentNoOpEventSha256, getNoOpEvidence } from '../task-mode/no-op';
import { attachNextStepHints, buildNextStepHintInputs } from './next-step-hints';
import {
    readOptionalMarkdownWorkingPlan,
    type TaskModeMarkdownWorkingPlanMetadata
} from '../task-mode/task-mode';
import {
    getActiveTaskLifecycleGateIds,
    resolveFirstActiveTaskLifecycleGate
} from '../../runtime/task-lifecycle-phase-runtime';
import {
    readAttachedTaskPlanIntegrityFailure,
    readStartupCycleReadiness
} from './next-step-startup-readiness';
import {
    readStartupEvidenceRecovery,
    startupEvidenceFileMayBeLost
} from '../diagnostics/startup-evidence-recovery';
import {
    buildNextStepTaskStartGuidance,
    type NextStepTaskStartGuidanceSummary
} from './next-step-task-start-guidance';
import { readFailedTaskModePublicationRecoveryRoute, readLostTaskModePolicyRecoveryRoute, readTaskModeProtectedManifestRecoveryRoute, readTaskTimelineIntegrityRoute } from './next-step-startup-routing';
import { createPreflightWorkspaceReadinessReader, hasAuthenticatedZeroDiffAuditScope } from './next-step-preflight-workspace-readiness';
import { requiredTaskValidationViolations, taskTestAttemptReference } from '../completion/completion-full-suite-evidence';
import type { TaskModeArtifact } from '../task-mode/task-mode-contracts';
import { readCompileReadiness } from './next-step-compile-full-suite-readiness';
import { readBuildCoverageWarning, readCompileRouteReadiness, resolveCompileRoute } from './next-step-compile-route';
import {
    getReviewCapabilities
} from '../preflight/classify-change-config';
import { isConfirmedReviewFollowUpTaskSnapshot } from '../../core/review-follow-up-task-closure-policy';
import {
    resolveTaskRequiredReviewDeclaration,
    TaskRequiredReviewUnavailableError,
    TaskRequiredReviewSelectionError,
    assertTaskRequiredReviewSelection
} from '../preflight/classify-change-task-required-reviews';
import {
    getTaskManualValidationBoundaryFiles
} from '../review-remediation/review-remediation-scope-boundary';
import {
    resolveIgnoredRemediationCommandChangedFiles
} from '../review-remediation/ignored-remediation-targets';
import {
    assessReviewCycleContinuationEvidence
} from '../review-cycle/review-cycle-continuation';
import {
    buildForcedSourceCheckoutRuntimeBuildCommand,
    detectSourceCheckoutRuntimeStaleness,
    type SourceCheckoutRuntimeStalenessResult
} from '../../validators/workspace-layout';
import {
    buildTaskQueueStatusContract,
    type TaskQueueStatusContract
} from '../../core/task-queue-status-contract';
import { isTaskQueueTerminalStatus, readTaskQueueDraftStartRefusal, readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { readTaskEntryInitializationRefusal } from '../../validators/status';
import {
    isTaskQueueActiveStatus,
    isTaskQueueDoneStatus,
    isTaskQueueSplitRequiredStatus
} from '../../core/active-task-state';
import { isDecomposedParentTask } from './next-step-task-queue';
import {
    buildNextStepCoreArtifactSpecs
} from './next-step-readiness-readers';
import {
    buildTaskQueueFollowUpFingerprintIndex,
    readReviewArtifactState,
    readReviewTrust,
    type ReviewArtifactState
} from './next-step-review-artifact-readers';
import {
    resolveLockedReviewFindingPolicyFromPreflight
} from '../review/review-finding-disposition';
import {
    applyFullSuiteReadinessToReviewLaunchPlan,
    buildNextStepReviewLaunchPlan,
    describeBlockedReviewDependencies,
    getDownstreamReviewTypesFor,
    selectParallelReviewLane,
    selectReturnedParallelReviewLane,
    toNextStepBlockedReviewLanes,
    type NextStepReviewerLaneRequest
} from './next-step-review-launch-planner';
import {
    resolveReviewLaunchableLanePreparationRoute
} from './next-step-review-cycle-routing';
import {
    getCurrentReviewerLaunchArtifactEvidenceForInvocation
} from './next-step-reviewer-launch-evidence';
import {
    isReviewSatisfiedBySemanticCycleResume,
    buildFailedReviewImplementationRoute
} from './next-step-review-reuse-routing';
import {
    resolveCurrentCycleReuseDecisionRoute,
    resolveStrictSequentialUpstreamReuseDecisionRoute
} from './next-step-review-reuse-decisions';
import { resolveFailedReviewRecoveryRoute } from './next-step-failed-review-recovery';
export { buildFocusedRecoveryCoverageContractSha256 } from './next-step-failed-review-recovery';
import { finalizeReviewEvidenceOnlyRestartRoute } from './next-step-review-evidence-only-restart';
import {
    readSemanticCycleResumeRoutingState
} from '../semantic-cycle-resume/semantic-cycle-routing';
import {
    buildReviewGateChainStatusSummary,
    reviewStateHasCurrentRecordedEvidence,
    reviewStateHasSatisfiedEvidence
} from './next-step-review-evidence';
import {
    resolveDownstreamDependencyRebindDecisionRoute,
    resolvePostReviewLifecycleDecisionRouteFromState
} from './next-step-post-review-routes';
import { resolveNextStepQualityChecklistRoute } from './next-step-pre-review-routing';
import {
    buildBaselineOnlyPreImplementationRoute,
    buildExpectedRedTestFirstCommand,
    EXPECTED_RED_TEST_FIRST_TITLE,
    expectedRedTestFirstGuidance
} from './next-step-pre-implementation-routing';
import {
    buildRetainedRedGreenCommands, buildStaleRedCommands,
    buildTestFirstExpectedFailureRoute,
    readRecordedCaseInvocation
} from './next-step-test-first-routing';
import { hasTestFirstExpectedRedDeclaration } from '../test-first/test-first-declaration';
import { ProjectValidationAuthorityError, ValidationInspectionRaceError } from '../../core/project-validation-errors';
import { readStaleCoherentRedAuthorityRejection } from '../../cli/commands/gate-flows/recovery/recovery-flow-validation-checkpoint';
import {
    buildNextStepQualityChecklistSummary,
    markQualityChecklistReadinessStaleForWorkspace,
    readInspectionFailureFacts,
    readQualityChecklistReadiness,
    type NextStepQualityChecklistSummary
} from './next-step-quality-checklist-readiness';
import type { NextStepFinalReportSummary } from './next-step-closeout-status-readers';
import {
    evaluatePostReviewSourceMutationGuard,
    hasAuthenticatedFixNowDisposition,
    resolveReviewRemediationOwner,
    resolveUnchangedScopeFixNowRemediationState
} from './next-step-post-review-source-mutation-guard';
import { runReviewCycleAutoSplitPromptEffect, runReviewCycleSplitLatchEffect, runScopeBudgetSplitLatchEffect } from './next-step-split-effects';
import {
    readSplitRequiredLatchEvidence,
    sanitizeScopeBudgetGuardSummary,
} from './next-step-split-required-latch';
import {
    resolveClassifyDecisionRoute,
    resolveFullSuiteDecisionRoute,
    resolveFullSuiteRepairChildDecisionRoute,
    resolvePreGuardDecisionRoute,
    resolveStartupDecisionRoute,
    resolveTaskIdCaseMismatchDecisionRoute,
    resolveTaskQueueTerminalDecisionRoute,
    type NextStepDecisionRoutePayload
} from './next-step-decision-route-groups';
import { readCompletedCloseoutState, resolveCompletedTaskCloseoutRoute } from './next-step-completed-closeout';
import {
    buildOptionalSkillSelectionSummary,
    getPendingOptionalSkillActivationCommand,
    resolveOptionalSkillSelectionRoute,
    type NextStepOptionalSkillSelectionSummary
} from './next-step-optional-skill-selection';
import {
    createNextStepDecisionRouteCoordinator,
    resolveNextStepGuardDecisionWithWorkflowConfigBoundary
} from './next-step-decision-engine';
export {
    createNextStepDecisionRouteCoordinator,
    resolveNextStepGuardDecisionWithWorkflowConfigBoundary
} from './next-step-decision-engine';
import {
    resolveReviewCycleGuardDecisionRoute,
    resolveScopeBudgetGuardDecisionRoute,
    resolveDeclaredValidationDecisionRoute,
    resolveFocusedRunBeforeChecklistRoute,
    resolveCoherentRecoveryAuthorityRoute,
    resolveValidationDecisionRoute,
    resolveValidationInspectionRefusalRoute,
    VALIDATION_INSPECTION_RETRY_GATE,
    EXACT_RECORDED_COMMAND_GUIDANCE
} from './next-step-validation-routes';
import {
    resolveActiveReviewLifecycleDecisionRoute,
    resolveFindingsFollowUpLifecycleRoute
} from './next-step-review-lifecycle-routes';
import {
    resolveNextStepReviewPolicy,
    resolveReviewExecutionPolicyForNextStep,
    type ReviewExecutionPolicySource
} from './next-step-review-policy';
import {
    readReviewLaneEvidence
} from './next-step-review-lane-evidence';
import {
    findFinishedReviewToRecord
} from './next-step-finished-review';
import {
    resolvePendingPolicyReviewRoute,
    resolveReviewerLaunchRoute
} from './next-step-reviewer-launch-route';
import {
    buildReviewCycleContinuationCommand,
    buildReviewCycleOperatorBlock,
    buildReviewCycleSplitDecisionCommand,
    readReviewCycleGuardEvaluation,
    type NextStepReviewCycleBlock
} from './next-step-review-cycle-guard';
import {
    buildCommand,
    buildGatePathCommandParts,
    buildNavigatorCommand,
    formatExecutionProviderHint,
    formatNextStepInlineValue,
    quoteCommandValue,
    toRepoDisplayPath
} from './next-step-command-formatters';
export { formatNextStepText } from './next-step-command-formatters';
import {
    buildRecordFinishedReviewRecovery, buildPassedReviewRemediationRecovery,
    buildRestartReviewCycleCommand, resolvePassedReviewRemediationOrigin, type ScopeChangeAfterReviewRecovery,
    resolveTaskModePathCommandValue
} from './next-step-review-command-builders';
import { buildCoherentCycleRestartCommand } from '../completion/completion-reporting';
import { getReviewLifecycleGuard } from '../review/review-lifecycle-guard';

/** Review-phase gates the review lifecycle guard refuses once the current cycle passed its review gate. */
const CLOSED_CYCLE_REVIEW_PHASE_GATES: ReadonlySet<string> = new Set([
    'build-review-context', 'record-review-routing', 'prepare-reviewer-launch', 'record-reviewer-delegation-started',
    'complete-reviewer-launch', 'record-reviewer-launch-failed', 'record-review-result', 'restart-review-cycle'
]);
/** Gates that verify the startup evidence files (handshake and shell smoke) before they act. */
const STARTUP_EVIDENCE_VERIFYING_GATES: ReadonlySet<string> = new Set(['classify-change', 'compile-gate', 'completion-gate']);
/**
 * Early refusals that hand the agent away from this task's lifecycle. Like the pre-config workflow-config refusal,
 * they defer the audit verdict and carry no project-memory summary.
 */
const PROJECT_MEMORY_SUMMARY_FREE_GATES: ReadonlySet<string> = new Set([
    'task-id-casing', 'workflow-config-validation', 'split-required-latch', 'child-task'
]);
export type { NextStepQualityChecklistSummary } from './next-step-quality-checklist-readiness';
import {
    buildStaleCompletionFailureDocCloseoutAllowance,
    readNextStepCloseoutTimelineSnapshot,
    readPreflightCycleReadiness,
    type NextStepProjectMemorySummary
} from './next-step-doc-closeout-readiness';
import {
    createNextStepProjectMemoryReader,
    readDocImpactCloseoutState,
    readDocImpactEvidenceConflicts,
    readProjectMemoryCloseoutState
} from './next-step-project-memory-closeout';
import {
    readCurrentGitWorkspaceSnapshot
} from '../scope/docs-only-delta-readiness';
import {
    createDeferredWorkspaceSnapshotRequest,
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import {
    buildClassifyChangeCommand,
    buildClassifyChangeInvocation,
    withNextStepCommandWorkspaceReadSnapshot,
    buildCompletionGateArguments,
    buildCompletionGateCommand,
    buildEnterTaskModeCommand,
    buildTaskRepairScopeHint,
    buildFreshEnterTaskModeArguments,
    buildReviewPolicyAdoptionCommand,
    buildOrchestratorWorkRestartCommand,
    buildPostPreflightRulePackBindInvocation,
    buildPostPreflightRulePackCommandForFiles,
    buildQualityChecklistInvocation,
    getEffectiveDepthForPostPreflightRules,
    getPostPreflightRuleFileNames,
    getPreflightRefreshChangedFiles,
    getTaskModeDirtyWorkspaceBaselineChangedFiles,
    getTaskModeDirtyWorkspaceBaselineFileHashes,
    getTaskModePlannedChangedFiles
} from './next-step-lifecycle-command-builders';
import {
    isLatestCompletionCurrent,
    readCoherentCycleReadiness,
    readPendingPreflightRefresh,
    readFailedGateRecovery,
    readPostPreflightRulePackReadiness,
    resolveCurrentProtectedScopeRestartRoute
} from './next-step-preflight-recovery';
import { readIntermediateAttempt, resolveTimedOutIntermediateRoute } from './next-step-intermediate-timeout';
import { resolveReviewContextPreparationRoute } from './next-step-review-context-route';
import {
    buildStrictDecompositionDecisionRequirement,
    resolveStrictDecompositionContinuationRoute, toStrictDecompositionFailedReviewState, hasAuthenticatedStrictSplitDecision
} from './next-step-strict-decomposition-routing';
import { getStrictDecompositionDecisionEvidence } from '../task-mode/strict-decomposition-decision';
import {
    createNextStepResolutionContext,
    type NextStepOptions,
    type NextStepResolutionContext
} from './next-step-resolution-context';
import {
    buildInvalidationImpactSummary,
    renderNextStepOutput,
    type NextStepInvalidationImpactSummary
} from './next-step-output-rendering';
export { buildReviewReuseCandidatesForDiagnostics, getStaleArtifactClasses } from './next-step-output-rendering';
import type { NextStepRouteDecision } from './next-step-progress-invariant';
import {
    assertNextStepEffectExecutionComplete,
    assertNextStepEffectPlanHash,
    createNextStepEffectExecutor,
    createNextStepEffectPlanner,
    NextStepEffectPlanStaleError,
    type NextStepEffectController,
    type NextStepEffectPlan
} from './next-step-effects';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildFollowUpMaterializationCommand } from './next-step-follow-up-materialization-command';
import { findRestorableReviewContexts, findReviewContextRecoveryCandidates, restoreReviewContextCopy } from '../review/review-artifact-recovery';
import { collectLostRecordedReviewEvidenceTypes, collectUnpassedRestartInvalidatedReviewTypes } from '../review-remediation/review-evidence-only-restart-scope';
import { hasAuthenticatedPassedReceiptForLostContext } from '../review-remediation/reviewed-tree-upstream-reviews';
import { withProtectedEntryScopeHint } from './next-step-protected-entry-hint';
import {
    buildNextStepProfileSummary,
    buildTaskEntryRulePackCommand,
    hasAdoptableReviewPolicyDrift,
    readFreshEntryProtectedPlan,
    readLaneValidationEntryBlock,
    readProfilePolicyAdoptionRoute,
    resolveRulePackStage,
    type NextStepProfileSummary
} from './next-step-startup-entry';
import {
    buildAuthenticatedScopeClassifyChangeCommand,
    buildAuthenticatedScopeClassifyChangeInvocation,
    getExpandedNonTestReviewRemediationFiles,
    getFilteredNoPreflightClassifyChangedFiles,
    getPreflightChangedFilesForReviewRemediation,
    getPreflightRefreshCommandChangedFiles,
    type CurrentGitWorkspaceSnapshot
} from './next-step-workspace-scope';

export type NextStepStatus = 'BLOCKED' | 'READY' | 'DONE' | 'DECOMPOSED' | 'SPLIT_REQUIRED';

interface NextStepPresentationOptions extends NextStepOptions {
    onCloseoutCandidate?: () => void;
    reviewerLaneRequest?: NextStepReviewerLaneRequest;
}

export interface NextStepCommand {
    label: string;
    command: string;
    test_plan_declaration?: TaskValidationDeclaration;
}

export interface NextStepArtifactState {
    key: string;
    path: string;
    exists: boolean;
}

export type NextStepFullSuiteSummary = {
    note: string;
    recommended_timeout_seconds?: number | null;
    timeout_forecast_note?: string | null;
    performance_guidance_note?: string | null;
} & ({
    enabled: boolean;
    command: string;
    placement: FullSuiteValidationPlacement;
    config_path: string;
    config_source: 'effective_workflow_config' | 'task_test_selection' | 'project_command_reference';
} | {
    enabled: null;
    command: null;
    placement: null;
    config_path: null;
    config_source: 'unavailable_workflow_config';
});

export interface NextStepReviewSummary {
    required_reviews: string[];
    review_execution_policy_mode: EffectiveReviewExecutionPolicyMode;
    review_execution_policy_source: ReviewExecutionPolicySource;
    review_finding_policy_id: string;
    review_finding_policy_source: string;
    review_finding_policy_actions: {
        critical: string;
        high: string;
        medium: string;
        low: string;
        residual_risk: string;
        fix_all_on_blocking?: boolean;
    };
    launchable_review_types: string[];
    blocked_review_lanes: NextStepBlockedReviewLane[];
    failed_review_type: string | null;
    next_review_type: string | null;
    blocked_review_dependencies: string[];
    ordinary_doc_review_skips: { path: string; pattern: string }[];
    trust: ReviewTrustSummary | null;
    trust_note: string | null;
}

export interface NextStepBlockedReviewLane {
    review_type: string;
    blocked_by: string[];
    reason: string;
}

export type { NextStepFinalReportSummary } from './next-step-closeout-status-readers';
export type { NextStepProjectMemorySummary } from './next-step-doc-closeout-readiness';
export type { NextStepProfileSummary } from './next-step-startup-entry';
export type { NextStepInvalidationImpactSummary } from './next-step-output-rendering';
export type { NextStepOptionalSkillSelectionSummary } from './next-step-optional-skill-selection';

export type {
    NextStepReviewCycleAutoSplitPrompt,
    NextStepReviewCycleBlock,
    NextStepReviewCycleLatestFailedReview
} from './next-step-review-cycle-guard';

export interface NextStepResult {
    schema_version: 1;
    task_id: string;
    generated_utc: string;
    navigator_command: string;
    status: NextStepStatus;
    next_gate: string | null;
    /** Only a discarded retained inspection can request a fresh invocation automatically. */
    retryable?: true;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    missing_artifacts: NextStepArtifactState[];
    present_artifacts: NextStepArtifactState[];
    full_suite_validation: NextStepFullSuiteSummary;
    project_memory: NextStepProjectMemorySummary | null;
    review: NextStepReviewSummary;
    task_queue_status_contract: TaskQueueStatusContract;
    audit_status: TaskAuditSummaryResult['status'];
    profile: NextStepProfileSummary | null;
    markdown_working_plan: TaskModeMarkdownWorkingPlanMetadata | null;
    optional_skill_selection: NextStepOptionalSkillSelectionSummary | null;
    task_start_guidance: NextStepTaskStartGuidanceSummary | null;
    quality_checklist: NextStepQualityChecklistSummary | null;
    warnings: string[];
    invalidation_impact: NextStepInvalidationImpactSummary | null;
    known_non_blocking_signals: KnownNonBlockingSignal[];
    review_cycle_block: NextStepReviewCycleBlock | null;
    final_report: NextStepFinalReportSummary | null;
    /** Present only when the producing route marked an operator decision its gate name does not imply. */
    route_decision?: NextStepRouteDecision;
}


interface ArtifactSpec {
    key: string;
    path: string;
}

function normalizeReviewTypeValue(value: unknown): string | null {
    const reviewType = String(value || '').trim().toLowerCase();
    return reviewType || null;
}

function addNormalizedReviewTypes(target: Set<string>, value: unknown): void {
    if (Array.isArray(value)) {
        for (const entry of value) {
            const reviewType = normalizeReviewTypeValue(entry);
            if (reviewType) {
                target.add(reviewType);
            }
        }
        return;
    }
    if (typeof value === 'string') {
        for (const entry of value.split(',')) {
            const reviewType = normalizeReviewTypeValue(entry);
            if (reviewType) {
                target.add(reviewType);
            }
        }
        return;
    }
    if (isPlainRecord(value)) {
        for (const [key, enabled] of Object.entries(value)) {
            countNextStepWork('visit:next-step:event:661');
            if (enabled === true || isPlainRecord(enabled)) {
                const reviewType = normalizeReviewTypeValue(key);
                if (reviewType) {
                    target.add(reviewType);
                }
            }
        }
    }
}

function readLatestReviewGateOverrideSkippedReviewTypes(eventsRoot: string, taskId: string): Set<string> {
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const indexed = readInvocationVerifiedEventIndex(timelinePath, taskId);
    const orderedEvents = indexed ? selectVerifiedEvents(indexed, ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE'], { trimmed: true, ordered: true })
        : readImmutableOrderedTaskEvents(timelinePath).events;
    for (let index = orderedEvents.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step:event:674');
        const event = orderedEvents[index];
        const eventType = String(event.event_type || '').trim();
        if (eventType !== 'REVIEW_GATE_PASSED' && eventType !== 'REVIEW_GATE_PASSED_WITH_OVERRIDE') {
            continue;
        }
        if (eventType !== 'REVIEW_GATE_PASSED_WITH_OVERRIDE') {
            return new Set();
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        const attestation = isPlainRecord(details.review_authorship_attestation)
            ? details.review_authorship_attestation
            : {};
        const skippedReviewTypes = new Set<string>();
        addNormalizedReviewTypes(skippedReviewTypes, details.skip_reviews);
        addNormalizedReviewTypes(skippedReviewTypes, details.skipped_review_types);
        addNormalizedReviewTypes(skippedReviewTypes, attestation.skipped_review_types);
        return skippedReviewTypes;
    }
    return new Set();
}

function readLatestTaskEventSequence(
    eventsRoot: string,
    taskId: string,
    eventTypes: readonly string[],
    ignoreEvent?: (event: Readonly<Record<string, unknown>>) => boolean
): number | null {
    const expectedTypes = new Set(eventTypes.map((eventType) => String(eventType || '').trim().toUpperCase()));
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const indexed = readInvocationVerifiedEventIndex(timelinePath, taskId);
    const orderedEvents = indexed ? selectVerifiedEvents(indexed, [...expectedTypes], { normalized: true, ordered: true })
        : readImmutableOrderedTaskEvents(timelinePath).events;
    for (let index = orderedEvents.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step:event:784');
        const event = orderedEvents[index];
        const eventType = String(event.event_type || '').trim().toUpperCase();
        if (!expectedTypes.has(eventType)) continue;
        if (ignoreEvent?.(event)) return null;
        const sequence = Number(event.sequence);
        return Number.isInteger(sequence) ? sequence : indexed
            ? indexed.ordered === indexed.events ? verifiedEventPosition(event)! : indexed.ordered.indexOf(event)
            : index;
    }
    return null;
}

function hasPassedCompletionBeforeNoOpEvent(eventsRoot: string, taskId: string, noOpEventSha256: string): boolean {
    const events = readTaskTimelineJsonlEntries(path.join(eventsRoot, `${taskId}.jsonl`))
        .map((entry) => (countNextStepWork('visit:next-step:event:796'), entry.record))
        .filter((record): record is Readonly<Record<string, unknown>> => (countNextStepWork('visit:next-step:event:796'), record !== null));
    const noOpIndex = events.findIndex((event) => (countNextStepWork('visit:next-step:event:799'), event.event_type === 'NO_OP_RECORDED'
        && isPlainRecord(event.integrity)
        && event.integrity.event_sha256 === noOpEventSha256));
    if (noOpIndex < 0) {
        return false;
    }
    let taskEntryIndex = -1;
    for (let index = 0; index < noOpIndex; index += 1) {
        if (events[index].event_type === 'TASK_MODE_ENTERED') {
            taskEntryIndex = index;
        }
    }
    let latestCompletion: string | null = null;
    for (let index = taskEntryIndex + 1; index < noOpIndex; index += 1) {
        const eventType = String(events[index].event_type || '');
        if (eventType === 'COMPLETION_GATE_PASSED' || eventType === 'COMPLETION_GATE_FAILED') {
            latestCompletion = eventType;
        }
    }
    return taskEntryIndex >= 0 && latestCompletion === 'COMPLETION_GATE_PASSED';
}

function artifactState(repoRoot: string, specs: ArtifactSpec[]): {
    present: NextStepArtifactState[];
    missing: NextStepArtifactState[];
} {
    const states = specs.map((spec) => ({
        key: spec.key,
        path: toRepoDisplayPath(repoRoot, spec.path),
        exists: fileExists(spec.path)
    }));
    return {
        present: states.filter((state) => state.exists),
        missing: states.filter((state) => !state.exists)
    };
}

function isGatePassed(summary: TaskAuditSummaryResult, gateName: string): boolean {
    return summary.gates.find((gate) => gate.gate === gateName)?.status === 'PASS';
}

function preflightRequiresAuditedNoOp(preflight: Record<string, unknown> | null): boolean {
    if (!preflight || !isPlainRecord(preflight.zero_diff_guard)) {
        return false;
    }
    const zeroDiffGuard = preflight.zero_diff_guard;
    return zeroDiffGuard.zero_diff_detected === true
        && zeroDiffGuard.completion_requires_audited_no_op === true;
}

function resolveTaskQueueCaseMismatch(taskEntries: Map<string, TaskQueueEntry>, taskId: string): string | null {
    const normalizedTaskId = taskId.toLowerCase();
    for (const entryTaskId of taskEntries.keys()) {
        countNextStepWork('visit:next-step:event:1325');
        if (entryTaskId !== taskId && entryTaskId.toLowerCase() === normalizedTaskId) {
            return entryTaskId;
        }
    }
    return null;
}

function getPreflightTriggers(preflight: Record<string, unknown> | null): Record<string, unknown> {
    return isPlainRecord(preflight?.triggers) ? preflight.triggers : {};
}

function preflightTouchesProtectedControlPlane(preflight: Record<string, unknown> | null): boolean {
    const triggers = getPreflightTriggers(preflight);
    if (triggers.protected_control_plane_changed === true) {
        return true;
    }
    return Array.isArray(triggers.changed_protected_files) && triggers.changed_protected_files.length > 0;
}

function getOrdinaryDocReviewSkips(preflight: Record<string, unknown> | null): { path: string; pattern: string }[] {
    const triggers = getPreflightTriggers(preflight);
    const matches = Array.isArray(triggers.ordinary_doc_path_matches)
        ? triggers.ordinary_doc_path_matches
        : [];
    return matches
        .map((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return null;
            }
            const raw = entry as Record<string, unknown>;
            const matchedPath = normalizePath(raw.path);
            const pattern = normalizePath(raw.pattern);
            return matchedPath && pattern ? { path: matchedPath, pattern } : null;
        })
        .filter((entry): entry is { path: string; pattern: string } => entry !== null)
        .sort((left, right) => left.path.localeCompare(right.path) || left.pattern.localeCompare(right.pattern));
}

function buildResult(params: {
    taskId: string;
    navigatorCommand: string;
    status: NextStepStatus;
    nextGate: string | null;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    fullSuite: NextStepFullSuiteSummary;
    projectMemory?: NextStepProjectMemorySummary | null;
    review: NextStepReviewSummary;
    auditStatus: TaskAuditSummaryResult['status'];
    profile: NextStepProfileSummary | null;
    markdownWorkingPlan?: TaskModeMarkdownWorkingPlanMetadata | null;
    optionalSkillSelection?: NextStepOptionalSkillSelectionSummary | null;
    taskStartGuidance?: NextStepTaskStartGuidanceSummary | null;
    qualityChecklist?: NextStepQualityChecklistSummary | null;
    warnings?: string[];
    reviewCycleBlock?: NextStepReviewCycleBlock | null;
    finalReport?: NextStepFinalReportSummary | null;
    decision?: NextStepRouteDecision | null;
    sourceRuntimeStaleness?: SourceCheckoutRuntimeStalenessResult | null;
}): NextStepResult {
    const intendedGateCommand = params.commands.find((command) => /\bgate\s+[a-z0-9-]+/iu.test(command.command));
    if (
        params.sourceRuntimeStaleness?.isStale
        && params.nextGate !== 'source-runtime-remediation'
        && intendedGateCommand
    ) {
        return buildSourceRuntimeRemediationResult({
            ...params,
            intendedGate: params.nextGate || intendedGateCommand.label,
            intendedCommand: intendedGateCommand.command,
            staleness: params.sourceRuntimeStaleness
        });
    }
    const invalidationImpact = buildInvalidationImpactSummary(params);
    const knownNonBlockingSignals = collectKnownNonBlockingSignals({
        projectMemory: params.projectMemory || null,
        nextGate: params.nextGate,
        reason: params.reason,
        commands: params.commands
    });
    return renderNextStepOutput({
        ...params,
        // The no-provider entry reason may already carry the hint; print it once.
        reason: params.commands.some(({ command }) =>
            /\bgate enter-task-mode\b.*--provider "<provider>"/u.test(command))
            && !params.reason.includes(formatExecutionProviderHint())
            ? `${params.reason} ${formatExecutionProviderHint()}.` : params.reason,
        review: params.status === 'DONE' && params.nextGate === null
            ? {
                ...params.review,
                launchable_review_types: [],
                blocked_review_lanes: [],
                blocked_review_dependencies: [],
                next_review_type: null,
                failed_review_type: null
            }
            : params.review,
        invalidationImpact,
        knownNonBlockingSignals,
        taskQueueStatusContract: buildTaskQueueStatusContract(params.taskId)
    });
}

function filterNotRequiredCoreMissingArtifacts(
    missingArtifacts: NextStepArtifactState[],
    options: {
        fullSuiteRequired: boolean;
        compileGateRequired: boolean;
        completionGatePassed: boolean;
    }
): NextStepArtifactState[] {
    return missingArtifacts.filter((artifact) => {
        if (!options.fullSuiteRequired && artifact.key === 'full-suite-validation') {
            return false;
        }
        if (!options.compileGateRequired && artifact.key === 'compile-gate') {
            return false;
        }
        if (options.completionGatePassed && artifact.key === 'completion-gate') {
            return false;
        }
        return true;
    });
}

function buildSourceRuntimeRemediationResult(params: {
    taskId: string;
    navigatorCommand: string;
    intendedGate: string;
    intendedCommand: string;
    staleness: SourceCheckoutRuntimeStalenessResult;
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    fullSuite: NextStepFullSuiteSummary;
    projectMemory?: NextStepProjectMemorySummary | null;
    review: NextStepReviewSummary;
    auditStatus: TaskAuditSummaryResult['status'];
    profile: NextStepProfileSummary | null;
    markdownWorkingPlan?: TaskModeMarkdownWorkingPlanMetadata | null;
}): NextStepResult {
    const violationSummary = params.staleness.violations.length > 0
        ? params.staleness.violations.join('; ')
        : 'source checkout generated runtime may be stale';
    const remediation = params.staleness.remediation
        || `Run "${buildForcedSourceCheckoutRuntimeBuildCommand()}" before continuing gate execution from this source checkout. ` +
            'This disables build-script and publish-runtime reuse so stale generated runtime evidence is refreshed.';
    return buildResult({
        taskId: params.taskId,
        navigatorCommand: params.navigatorCommand,
        status: 'BLOCKED',
        nextGate: 'source-runtime-remediation',
        title: 'Rebuild source-checkout runtime before continuing.',
        reason:
            `Source checkout generated runtime is stale: ${violationSummary}. ` +
            `Remediation blocks intended gate '${params.intendedGate}'. ` +
            'Use the forced rebuild command below so build-script and publish-runtime reuse cannot leave stale runtime evidence in place. ' +
            `After the rebuild, rerun the navigator to continue with '${params.intendedGate}': ${params.intendedCommand}.`,
        commands: [
            buildCommand('Rebuild source-checkout runtime', remediation.replace(/^Run\s+"([^"]+)".*$/u, '$1'))
        ],
        missingArtifacts: params.missingArtifacts,
        presentArtifacts: params.presentArtifacts,
        fullSuite: params.fullSuite,
        projectMemory: params.projectMemory || null,
        review: params.review,
        auditStatus: params.auditStatus,
        profile: params.profile,
        markdownWorkingPlan: params.markdownWorkingPlan || null
    });
}

function buildPendingNextStepEffectRoute(options: {
    effects: NextStepEffectController;
    repoRoot: string;
    eventsRoot: string;
    reviewsRoot: string;
    taskId: string;
    cliPrefix: string;
}): NextStepDecisionRoutePayload | null {
    const plan = options.effects.pendingPlan();
    if (!plan) {
        return null;
    }
    const summaries = plan.effects.map((effect) => effect.summary);
    const command = [
        `${options.cliPrefix} gate next-step`,
        `--task-id ${quoteCommandValue(options.taskId)}`,
        '--execute-effects',
        `--effect-plan-sha256 ${quoteCommandValue(plan.plan_sha256)}`,
        `--events-root ${quoteCommandValue(toRepoDisplayPath(options.repoRoot, options.eventsRoot))}`,
        `--reviews-root ${quoteCommandValue(toRepoDisplayPath(options.repoRoot, options.reviewsRoot))}`,
        '--repo-root "."'
    ].join(' ');
    return {
        status: 'BLOCKED',
        nextGate: 'next-step-effect',
        title: 'Execute the guarded next-step effect plan.',
        reason:
            'Next-step inspection is side-effect free. The authenticated state requires explicit effect execution before routing can continue. ' +
            `Plan ${plan.plan_sha256} contains ${plan.effects.length} ordered effect(s): ${summaries.join('; ')}.`,
        commands: [attachNextStepCommandExecution(buildCommand('Execute next-step effects', command), 'mechanical', {
            operation_id: 'execute-next-step-effects',
            arguments: {
                task_id: options.taskId,
                plan_sha256: plan.plan_sha256,
                effect_kinds: plan.effects.map((effect) => effect.kind)
            }
        })]
    };
}

export function resolveNextStepDecisionRoute(
    context: NextStepResolutionContext,
    effects: NextStepEffectController = createNextStepEffectPlanner(),
    onCloseoutCandidate?: () => void,
    workspaceRequest?: WorkspaceSnapshotRequest,
    reviewerLaneRequest?: NextStepReviewerLaneRequest
): NextStepResult {
    return measureNextStepPhase('decision', () => {
    const {
        repoRoot,
        taskId,
        reviewsRoot,
        eventsRoot,
        cliPrefix,
        taskModePath,
        preflightCommandPath,
        readinessArtifacts,
        preflightPath,
        rulePackPath,
        rulePackCommandPath,
        preflight,
        rulePack,
        taskMode,
        preflightSha256,
        taskEventsPath,
        inspectionRetry
    } = context;
    const navigatorCommand = buildNavigatorCommand(cliPrefix, taskId)
        + (path.relative(resolveReviewsRoot(repoRoot), reviewsRoot)
            ? ` --reviews-root ${quoteCommandValue(toRepoDisplayPath(repoRoot, reviewsRoot))}` : '');
    const markdownWorkingPlan = readOptionalMarkdownWorkingPlan(repoRoot, taskId);
    const taskEntries = readTaskQueueEntries(repoRoot);
    const taskEntry = taskEntries.get(taskId) || null;
    const closeoutTimelineSnapshot = readNextStepCloseoutTimelineSnapshot(eventsRoot, taskId);
    // A parseable preflight can still have been replaced, even if its scope fields remain current.
    // This is only a fast hint; readLostPreflightSnapshot authenticates the event and retained bytes.
    const classifiedPreflightEvent = findLatestTimelineEvent(closeoutTimelineSnapshot.events, 'PREFLIGHT_CLASSIFIED');
    const classifiedHash = classifiedPreflightEvent?.details?.output_sha256;
    const compileEvent = classifiedHash ? null : findLatestTimelineEvent(closeoutTimelineSnapshot.events, 'COMPILE_GATE_PASSED');
    const compileHash = compileEvent && classifiedPreflightEvent && compileEvent.sequence > classifiedPreflightEvent.sequence
        && normalizePath(compileEvent.details?.preflight_path) === normalizePath(preflightPath)
        ? compileEvent.details?.preflight_hash_sha256 : null;
    const classifiedPreflightSha256 = classifiedHash || compileHash;
    const preflightBytesChanged = typeof classifiedPreflightSha256 === 'string'
        && /^[a-f0-9]{64}$/u.test(classifiedPreflightSha256)
        && classifiedPreflightSha256 !== preflightSha256;
    // Authenticated classified bytes whenever the current preflight differs from them (replaced, edited or lost).
    const authenticatedReplacedPreflight = preflightBytesChanged ? readLostPreflightSnapshot(repoRoot, taskId, preflightPath) : null;
    // Every restart and refresh command names the classified intent, so it keeps the task-criteria binding of the passed
    // reviews (resolveRestartTaskIntent). A replaced copy never lends its own wording.
    const restartTaskIntent = resolveRestartTaskIntent({
        repoRoot, taskId, preflight: authenticatedReplacedPreflight?.payload
            ?? preflight as unknown as Record<string, unknown> | null, taskMode
    }) || taskId;
    const taskIdCaseMismatch = taskEntry ? null : resolveTaskQueueCaseMismatch(taskEntries, taskId);
    let taskRequiredReviewDeclarationError: string | null = null;
    let taskRequiredReviewUnavailable = false;
    let taskRequiredReviewSelectionStale = false;
    let taskRequiredReviewFrozenConflict: string | null = null;
    if (taskEntry) {
        try {
            const declaration = resolveTaskRequiredReviewDeclaration({
                taskId,
                notes: taskEntry.notes,
                reviewCapabilities: getReviewCapabilities(repoRoot),
                confirmedReviewFollowUpTask: isConfirmedReviewFollowUpTaskSnapshot(taskMode?.profile_policy_snapshot)
            });
            const frozen = taskMode?.profile_policy_snapshot;
            const laneSelection = isPlainRecord(frozen) ? frozen.review_lane_selection : null;
            const capabilities = isPlainRecord(laneSelection) ? laneSelection.review_capabilities : null;
            const blocked = isPlainRecord(capabilities)
                ? declaration?.applied_reviews.filter(lane => capabilities[lane] !== true) ?? [] : [];
            if (blocked.length) taskRequiredReviewFrozenConflict = `Task-required review lanes ${blocked.join(', ')} are enabled `
                + 'in the live capabilities but unavailable in the review policy frozen at task-mode entry.';
            if (preflight) assertTaskRequiredReviewSelection(taskId, taskEntry.notes, preflight.required_reviews || {}, preflight);
        } catch (error: unknown) {
            taskRequiredReviewDeclarationError = error instanceof Error ? error.message : String(error);
            taskRequiredReviewUnavailable = error instanceof TaskRequiredReviewUnavailableError;
            taskRequiredReviewSelectionStale = error instanceof TaskRequiredReviewSelectionError;
        }
    }
    const defaultExecutionProvider = null;
    const profileSummary = buildNextStepProfileSummary(repoRoot, taskEntry, taskMode, preflight);
    const findingPolicyResolution = resolveLockedReviewFindingPolicyFromPreflight(
        preflight || {
            task_id: taskId,
            profile_policy_snapshot: isPlainRecord(taskMode?.profile_policy_snapshot)
                ? taskMode.profile_policy_snapshot
                : null
        }
    );
    const findingPolicySummary = {
        review_finding_policy_id: findingPolicyResolution.policy.policy_id,
        review_finding_policy_source: findingPolicyResolution.source,
        review_finding_policy_actions: {
            ...findingPolicyResolution.policy.findings,
            residual_risk: findingPolicyResolution.policy.residual_risk,
            fix_all_on_blocking: findingPolicyResolution.fix_all_on_blocking === true
        }
    };
    const optionalSkillSelectionSummary = buildOptionalSkillSelectionSummary(
        repoRoot,
        cliPrefix,
        taskId,
        preflight,
        taskEntry?.title || null
    );
    let workflowReviewPolicy: ResolvedReviewExecutionPolicyConfig = {
        mode: LEGACY_REVIEW_EXECUTION_POLICY_MODE,
        configured: false
    };
    let workflowConfigRecord: Record<string, unknown> | null = null;
    const buildUnavailableReadinessResult = (route: NextStepDecisionRoutePayload, unavailable: string): NextStepResult => {
        const coreArtifacts = artifactState(repoRoot, buildNextStepCoreArtifactSpecs(readinessArtifacts));
        return buildResult({
            taskId,
            navigatorCommand,
            ...route,
            missingArtifacts: coreArtifacts.missing,
            presentArtifacts: coreArtifacts.present,
            fullSuite: {
                enabled: null,
                command: null,
                placement: null,
                config_path: null,
                config_source: 'unavailable_workflow_config',
                note: `Task test validation is unavailable until ${unavailable}.`
            },
            review: {
                required_reviews: [],
                review_execution_policy_mode: LEGACY_REVIEW_EXECUTION_POLICY_MODE,
                review_execution_policy_source: 'workflow_config_fallback',
                ...findingPolicySummary,
                launchable_review_types: [],
                blocked_review_lanes: [],
                failed_review_type: null,
                next_review_type: null,
                blocked_review_dependencies: [],
                ordinary_doc_review_skips: [],
                trust: null,
                trust_note: `Review trust is unavailable until ${unavailable}.`
            },
            auditStatus: 'INCOMPLETE',
            profile: profileSummary,
            markdownWorkingPlan,
            optionalSkillSelection: optionalSkillSelectionSummary,
            sourceRuntimeStaleness: detectSourceCheckoutRuntimeStaleness(repoRoot)
        });
    };
    const resolveWorkspaceAuthorityRejection = (error: unknown): NextStepDecisionRoutePayload => {
        if (!(error instanceof ProjectValidationAuthorityError) || error.issue === 'readmitted') throw error;
        return resolveCoherentRecoveryAuthorityRoute({
            reason: error.message, authorityIssue: error.issue, implementationStarted: false, cliPrefix
        });
    };
    try {
        workflowConfigRecord = readWorkflowConfigRecordForNextStep(repoRoot);
        workflowReviewPolicy = resolveReviewExecutionPolicyForNextStep(workflowConfigRecord);
    } catch (error: unknown) {
        return buildUnavailableReadinessResult({
            status: 'BLOCKED', nextGate: 'workflow-config-validation',
            title: 'Validate workflow configuration before continuing.',
            reason: error instanceof Error ? error.message : String(error),
            commands: [buildCommand('Validate workflow config', `${cliPrefix} workflow validate --target-root "."`)]
        }, 'workflow config validation passes');
    }
    // Cleanup compaction keeps only the verified ledger of a DONE task; its deleted timeline cannot be routed again.
    // This status-only answer authorizes nothing. The ledger sits where the closeout reader finds it: <runtime>/task-ledger.
    if (isTaskQueueDoneStatus(taskEntry?.status ?? null) && !fs.existsSync(path.join(eventsRoot, `${taskId}.jsonl`))
        && isTaskHistoryLedgerVerifiedPass(path.dirname(path.dirname(reviewsRoot)), taskId)) {
        return buildUnavailableReadinessResult({
            status: 'DONE', nextGate: null, title: 'Task is complete.',
            reason: 'Task history was compacted into the verified task ledger. No further gate runs for this task.',
            commands: []
        }, 'the compacted task timeline is restored');
    }
    const workspaceSnapshotRequest = resolveWorkspaceSnapshotRequest(repoRoot, workspaceRequest);
    let summary: ReturnType<typeof buildNavigationTaskAuditSummary>;
    try {
        summary = buildNavigationTaskAuditSummary({
            taskId, repoRoot, eventsRoot, reviewsRoot, taskQueueEntries: taskEntries, workspaceSnapshotRequest
        });
    } catch (error) {
        return buildUnavailableReadinessResult(resolveWorkspaceAuthorityRejection(error), 'validation authority is restored');
    }
    if (isGatePassed(summary, 'completion-gate')) {
        // Presentation may prefetch read-only advisory data while navigation continues.
        // Only the final authenticated decision can authorize displaying that data.
        try { onCloseoutCandidate?.(); } catch { /* Advisory failures cannot change task routing. */ }
    }
    const { reviewPolicy, reviewDependencyGraph } = resolveNextStepReviewPolicy(context, workflowReviewPolicy);
    const validationInspection = isTaskQueueDoneStatus(taskEntry?.status || null) ? 'retained_completed' : 'active';
    let parentSuspendedMemo: boolean | undefined; const parentExecutionSuspended = () => parentSuspendedMemo ??= isTaskQueueSplitRequiredStatus(taskEntry?.status || null)
        || isDecomposedParentTask(taskEntry) || (profileSummary?.task_decomposition_enabled === true && hasAuthenticatedStrictSplitDecision(repoRoot, taskId));
    const inspectQualityChecklist = () => preflight && !parentExecutionSuspended()
        ? readQualityChecklistReadiness({
            repoRoot, reviewsRoot, taskId, preflight, preflightPath, preflightSha256,
            workflowConfig: workflowConfigRecord, inspection: validationInspection, effects, inspectionRetry
        }) : null;
    const startupDiagnostic = preflight && taskMode && resolveRulePackStage(rulePack) === 'TASK_ENTRY'
        && isTaskQueueActiveStatus(taskEntry?.status ?? null) && !isGatePassed(summary, 'review-phase')
        ? readStartupCycleReadiness(repoRoot, eventsRoot, taskId, taskModePath) : null;
    const pendingStartupDiagnostic = startupDiagnostic && !startupDiagnostic.ready
        && (startupDiagnostic.nextGate === 'handshake-diagnostics' || startupDiagnostic.nextGate === 'shell-smoke-preflight');
    const qualityChecklistReadiness = pendingStartupDiagnostic ? null : inspectQualityChecklist();
    // A pending effect is an unconditional read barrier below. Selection freshness cannot
    // affect that plan; inspect it on the following invocation after the effect has run.
    const taskFullSuite = readFullSuiteSettings(context, {
        deferSelection: !!(effects.pendingPlan() || pendingStartupDiagnostic),
        dependencyGraph: reviewDependencyGraph,
        workspaceSnapshotRequest
    });
    const fullSuiteConfig = taskFullSuite.config;
    const requiredReviewTypes = resolveNextStepRequiredReviewTypes(preflight);
    const fullSuiteExemption = resolveFullSuiteScopeExemption(preflight, requiredReviewTypes);
    const semanticCycleResume = readSemanticCycleResumeRoutingState({
        repo_root: repoRoot,
        task_id: taskId,
        manifest_path: readinessArtifacts.paths.semanticCycleRebindPath,
        task_events_path: taskEventsPath,
        preflight_path: preflightPath
    });
    const semanticResumeReusable = semanticCycleResume.status === 'REUSABLE';
    const fullSuiteReadiness = readFullSuiteReadiness(context, {
        settings: taskFullSuite, exemption: fullSuiteExemption, summary, semanticCycleResume
    });
    const fullSuiteSummary = buildNextStepFullSuiteSummary(repoRoot, taskFullSuite, fullSuiteExemption);
    const projectMemory = createNextStepProjectMemoryReader(context);
    const taskQueueFollowUpFingerprintIndex = buildTaskQueueFollowUpFingerprintIndex(taskEntries, taskId);
    const reviewStates = requiredReviewTypes.map((reviewType) => (
        readReviewArtifactState(
            reviewsRoot,
            taskId,
            reviewType,
            preflightPath,
            preflightSha256,
            preflight,
            repoRoot,
            taskQueueFollowUpFingerprintIndex,
            validationInspection
        )
    ));
    const contextRecoveryPins = new Map<string, string>();
    const contextAttemptsPrepared = new Set<string>();
    const fullSuiteRecovery = readFullSuiteRecovery(context, {
        settings: taskFullSuite, exemption: fullSuiteExemption, readiness: fullSuiteReadiness, summary, taskEntries
    });
    const reviewGateAlreadyPassed = isGatePassed(summary, 'required-reviews-check');
    const latestReviewGatePassSequence = reviewGateAlreadyPassed
        ? readLatestTaskEventSequence(eventsRoot, taskId, ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE'])
        : null;
    const latestCompilePassSequence = reviewGateAlreadyPassed
        ? readLatestTaskEventSequence(eventsRoot, taskId, ['COMPILE_GATE_PASSED'])
        : null;
    // A failed finalization after validation PASS keeps the review cycle current; the
    // exact completion-gate retry revalidates it.
    const latestCompletionFailureSequence = reviewGateAlreadyPassed
        ? readLatestTaskEventSequence(eventsRoot, taskId, ['COMPLETION_GATE_FAILED'], isValidatedCompletionFinalizationFailure)
        : null;
    const linkageCloseoutRecoveryActive = reviewGateAlreadyPassed && latestCompletionFailureSequence != null
        && readCloseoutLinkageRecovery(repoRoot, taskId, preflightPath, path.join(eventsRoot, `${taskId}.jsonl`)) !== null;
    const reviewSatisfiedForCloseout = (state: ReviewArtifactState): boolean => (
        reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, state)
        || Boolean(linkageCloseoutRecoveryActive && state.ready && state.contextExists && state.domainScopeCurrent && !state.failed)
    );
    const reviewGateOverrideSkippedReviewTypes = reviewGateAlreadyPassed
        ? readLatestReviewGateOverrideSkippedReviewTypes(eventsRoot, taskId)
        : new Set<string>();
    const reviewLaunchPlan = applyFullSuiteReadinessToReviewLaunchPlan(
        buildNextStepReviewLaunchPlan({
            requiredReviewTypes,
            policyMode: reviewPolicy.mode,
            dependencyGraph: reviewDependencyGraph,
            requiredReviews: summary.required_reviews,
            reviewStates,
            isSatisfied: (state) => (
                reviewGateOverrideSkippedReviewTypes.has(normalizeReviewTypeValue(state.reviewType) || '')
                || isReviewSatisfiedBySemanticCycleResume({
                    reviewType: state.reviewType,
                    ordinarySatisfied: reviewSatisfiedForCloseout(state as ReviewArtifactState),
                    semanticResumeReusable,
                    acceptedReviewTypes: semanticCycleResume.accepted_review_types
                })
            ),
            isCurrentFailed: (state) => reviewStateHasCurrentRecordedEvidence(repoRoot, eventsRoot, taskId, state as ReviewArtifactState)
        }),
        fullSuiteConfig.enabled,
        fullSuiteConfig.placement,
        fullSuiteExemption.applies,
        fullSuiteReadiness.gateStatus
    );
    const reviewTrust = readReviewTrust(reviewsRoot, taskId, requiredReviewTypes, summary.scope_category);
    const reviewSummary: NextStepReviewSummary = {
        required_reviews: requiredReviewTypes,
        review_execution_policy_mode: reviewPolicy.mode,
        review_execution_policy_source: reviewPolicy.source,
        ...findingPolicySummary,
        launchable_review_types: reviewLaunchPlan.launchable_review_types,
        blocked_review_lanes: toNextStepBlockedReviewLanes(reviewLaunchPlan),
        failed_review_type: reviewLaunchPlan.failed_review_type,
        next_review_type: reviewLaunchPlan.next_review_type,
        blocked_review_dependencies: reviewLaunchPlan.blocked_review_dependencies,
        ordinary_doc_review_skips: getOrdinaryDocReviewSkips(preflight),
        trust: reviewTrust,
        trust_note: reviewTrust?.visible_summary_line || (
            requiredReviewTypes.length > 0
                ? 'Review trust is unavailable until required review receipts exist.'
                : null
        )
    };
    const coreArtifacts = artifactState(
        repoRoot,
        buildNextStepCoreArtifactSpecs(readinessArtifacts, projectMemory.requiredArtifactPath)
    );
    const filteredMissingArtifacts = filterNotRequiredCoreMissingArtifacts(coreArtifacts.missing, {
        fullSuiteRequired: fullSuiteConfig.enabled && !fullSuiteExemption.applies,
        compileGateRequired: summary.gates.some((gate) => gate.gate === 'compile-gate'),
        completionGatePassed: isGatePassed(summary, 'completion-gate')
    });

    const sourceRuntimeStaleness = detectSourceCheckoutRuntimeStaleness(repoRoot);
    // Register recovery after earlier planned effects and stop at their shared barrier. A restored file is
    // published only after the read snapshot closes, then navigation inspects the original checks again.
    let contextRecoveryScheduled = false;
    if (isGatePassed(summary, 'review-phase')) {
        const damaged = reviewStates.filter(state => !state.contextCurrent || (state.receiptExists && !state.receiptContractCurrent)
            || (!state.receiptExists && state.contextExists));
        if (damaged.length) {
            for (const { state, sha256, copyAvailable, launchPrepared } of findReviewContextRecoveryCandidates({ repoRoot, eventsRoot, taskId, states: damaged })) {
                contextRecoveryPins.set(state.reviewType, sha256);
                if (launchPrepared) contextAttemptsPrepared.add(state.reviewType);
                if (!copyAvailable) continue;
                contextRecoveryScheduled = true;
                const damagedSha256 = readReviewArtifactFileSha256(state.contextPath);
                effects.run({
                    kind: 'restore-review-context-copy',
                    summary: `Restore the authenticated ${state.reviewType} review context`,
                    input: { task_id: taskId, review_type: state.reviewType, context_sha256: sha256, damaged_sha256: damagedSha256 },
                    preview: () => false,
                    executeAfterReadBarrier: true,
                    execute: () => {
                        const current = findRestorableReviewContexts({ repoRoot, eventsRoot, taskId, states: [state] });
                        if (!current.some(candidate => candidate.sha256 === sha256)
                            || !restoreReviewContextCopy({ repoRoot, taskId, reviewType: state.reviewType, contextPath: state.contextPath },
                                sha256, damagedSha256)) {
                            throw new NextStepEffectPlanStaleError('Review-context recovery evidence changed. Rerun next-step inspection.');
                        }
                        return true;
                    }
                });
            }
        }
    }
    const resultBase = {
        taskId,
        navigatorCommand,
        missingArtifacts: filteredMissingArtifacts,
        presentArtifacts: coreArtifacts.present,
        fullSuite: fullSuiteSummary,
        review: reviewSummary,
        profile: profileSummary,
        markdownWorkingPlan,
        optionalSkillSelection: optionalSkillSelectionSummary,
        taskStartGuidance: buildNextStepTaskStartGuidance({
            optionalSkillSelection: optionalSkillSelectionSummary,
            preflight
        }),
        qualityChecklist: qualityChecklistReadiness
            ? buildNextStepQualityChecklistSummary(qualityChecklistReadiness) : null,
        warnings: [] as string[],
        sourceRuntimeStaleness
    };
    let groupedEntryBlock: NextStepDecisionRoutePayload | null | undefined;
    const readGroupedEntryBlock = (): NextStepDecisionRoutePayload | null => {
        if (groupedEntryBlock === undefined) {
            const reason = readGroupedFollowUpEntryRefusal(repoRoot, taskId, taskEntry?.notes);
            // A linked repair and a review follow-up share the same suffix. An alternate
            // timeline can explain a blocked handoff, but cannot grant entry.
            if (reason && path.relative(resolveEventsRoot(repoRoot), eventsRoot)) {
                const repair = resolveFullSuiteRepairChildDecisionRoute({
                    repoRoot, taskId, reviewsRoot, eventsRoot, taskEntries, cliPrefix,
                    readPreflightChangedFiles: () => getPreflightChangedFilesForReviewRemediation(preflight)
                });
                if (repair?.status === 'BLOCKED') return repair;
            }
            groupedEntryBlock = reason ? { status: 'BLOCKED', nextGate: 'follow-up-scope-evidence',
                title: 'Restore authenticated grouped review reports before task entry.', reason, commands: [] } : null;
        }
        return groupedEntryBlock;
    };
    const buildRouteResult = (params: Omit<Parameters<typeof buildResult>[0], 'auditStatus' | 'projectMemory'>): NextStepResult => {
        const admissionBlock = params.nextGate === 'enter-task-mode'
            ? readGroupedEntryBlock() ?? readLaneValidationEntryBlock(repoRoot, taskId, taskEntry, params.commands, cliPrefix) : null;
        const route = admissionBlock ? { ...params, ...admissionBlock, decision: null } : params;
        const earlyRefusal = route.nextGate !== null && PROJECT_MEMORY_SUMMARY_FREE_GATES.has(route.nextGate);
        return buildResult({
            ...route,
            auditStatus: earlyRefusal ? 'INCOMPLETE' : summary.status,
            projectMemory: earlyRefusal ? null : projectMemory.readSummary()
        });
    };
    // No gate can append to a timeline that fails integrity, so every later route (effects included) would repeat.
    const timelineIntegrityRoute = summary.integrity_status === 'FAILED'
        ? readTaskTimelineIntegrityRoute(taskEventsPath, taskId, cliPrefix) : null;
    if (timelineIntegrityRoute) {
        return buildRouteResult({ ...resultBase, ...timelineIntegrityRoute });
    }
    const draftRefusal = readTaskQueueDraftStartRefusal(taskId, taskEntry?.status ?? null);
    const entryRefusal = draftRefusal ?? (taskEntry && !isTaskQueueTerminalStatus(taskEntry.status)
        && !(taskMode && isGatePassed(summary, 'enter-task-mode') && isTaskQueueActiveStatus(taskEntry.status))
        ? readTaskEntryInitializationRefusal(repoRoot) : null);
    if (entryRefusal) {
        return buildRouteResult({ ...resultBase, status: 'BLOCKED', nextGate: draftRefusal ? null : 'agent-init',
            decision: draftRefusal ? 'operator' : null,
            title: draftRefusal ? 'Wait for the operator to promote the draft.' : 'Complete workspace initialization before task entry.',
            reason: entryRefusal, commands: [] });
    }
    const navigatingVerifiedEntry = taskEntry && taskMode && isGatePassed(summary, 'enter-task-mode')
        && readTaskQueueStatusToken(taskEntry.status) !== 'BLOCKED'
        && (isTaskQueueActiveStatus(taskEntry.status) || isTaskQueueTerminalStatus(taskEntry.status));
    const initialGroupedEntryBlock = navigatingVerifiedEntry ? null : readGroupedEntryBlock();
    if (initialGroupedEntryBlock) return buildRouteResult({ ...resultBase, ...initialGroupedEntryBlock });
    const indexedTaskEntry = taskMode ? readInvocationVerifiedEventIndex(taskEventsPath, taskId) : null;
    const pendingScopeDetails = indexedTaskEntry?.byType.TASK_MODE_ENTERED?.at(-1)?.details;
    const pendingScopeHint = isPlainRecord(pendingScopeDetails) ? pendingScopeDetails.pending_coherent_scope : null;
    if (indexedTaskEntry?.byType.TASK_MODE_ENTERED?.length) {
        const pendingScopeRoute = resolvePendingCoherentScopeRoute({ repoRoot, taskId, taskModePath, timelinePath: taskEventsPath,
            plannedFiles: () => getTaskModePlannedChangedFiles(taskMode), hasPendingHint: isPlainRecord(pendingScopeHint), cliPrefix });
        if (pendingScopeRoute) return buildRouteResult({ ...resultBase, ...pendingScopeRoute });
    }
    const initialEffectRoute = buildPendingNextStepEffectRoute({
        effects,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        taskId,
        cliPrefix
    });
    if (initialEffectRoute) {
        return buildRouteResult({
            ...resultBase,
            status: initialEffectRoute.status,
            nextGate: initialEffectRoute.nextGate,
            title: initialEffectRoute.title,
            reason: initialEffectRoute.reason,
            commands: initialEffectRoute.commands
        });
    }
    if (contextRecoveryScheduled) {
        return buildRouteResult({ ...resultBase, status: 'BLOCKED', nextGate: 'next-step',
            title: 'Recheck the restored review context.', reason: 'The guarded recovery is ready to publish.',
            commands: [buildCommand('Rerun next-step', navigatorCommand)] });
    }
    const decisionProjectionBinding = Object.freeze({
        source: 'authenticated-resolution-context' as const,
        taskId,
        taskModePath: toRepoDisplayPath(repoRoot, taskModePath),
        preflightSha256
    });
    const selectProjectedDecisionRoute = createNextStepDecisionRouteCoordinator(decisionProjectionBinding);
    // A later compile makes the pass stale for closeout, but restart-review-cycle still checks the task entry.
    const closedReviewCycleBoundary = closeoutTimelineSnapshot.errors.length === 0
        ? findClosedReviewCycleBoundary(closeoutTimelineSnapshot.events) : null;
    // After REVIEW_GATE_PASSED the review lifecycle guard refuses every review-phase write until a fresh cycle
    // starts. Recovering lost review evidence there must not suggest a command that refuses: the existing way
    // out is restart-coherent-cycle, which rebuilds ordered evidence and fresh reviews. Only evaluated when a
    // review-phase route is about to be returned after the gate passed, so ordinary routing does no extra work.
    const closedReviewCycleRoute = (route: NextStepDecisionRoutePayload): NextStepDecisionRoutePayload => {
        if (!route.nextGate || !CLOSED_CYCLE_REVIEW_PHASE_GATES.has(route.nextGate) || !preflight) return route;
        const closedRestart = route.nextGate === 'restart-review-cycle' && closedReviewCycleBoundary;
        if (!reviewGateAlreadyPassed && !closedRestart) return route;
        const guard = getReviewLifecycleGuard(repoRoot, taskId, route.nextGate, 'review_phase');
        if (guard.status !== 'BLOCK' && !closedRestart) return route;
        // For a proven lost context, the narrow restart reruns compile before opening any review-phase gate.
        // The restart itself rechecks this evidence and the unchanged workspace; the lifecycle guard is unchanged.
        if (guard.status === 'BLOCK' && route.nextGate === 'restart-review-cycle'
            && route.commands.some(entry => entry.command.includes('--review-evidence-only'))
            && reviewStates.some(candidate => {
                const pin = contextRecoveryPins.get(candidate.reviewType);
                return candidate.receiptExists && pin && readReviewArtifactFileSha256(candidate.contextPath) !== pin
                    && route.commands.some(entry => entry.command.includes(`--review-type "${candidate.reviewType}"`))
                    && hasAuthenticatedPassedReceiptForLostContext({ repoRoot, reviewsRoot, taskId,
                        reviewType: candidate.reviewType, contextSha256: pin });
            })) return route;
        // The user-approved restart-review-cycle (operator decision 5) reopens the closed gate itself: it reruns
        // preflight and compile before any review-phase write, so the guard no longer refuses its reviews.
        if (guard.status === 'BLOCK' && route.nextGate === 'restart-review-cycle'
            && route.commands.some((entry) => /\s--review-restart-approved\s/u.test(entry.command))) return route;
        return {
            status: 'BLOCKED',
            nextGate: 'restart-coherent-cycle',
            title: 'Restart the coherent cycle: the review stage already passed.',
            reason: `The task timeline already contains ${guard.blocking_event || closedReviewCycleBoundary?.event_type || 'REVIEW_GATE_PASSED'}, so '${route.nextGate}' `
                + 'would refuse to append late review-phase evidence. '
                + `It was needed because: ${route.reason} `
                + 'Run restart-coherent-cycle to start a fresh ordered cycle; the required reviews then run again from current evidence.',
            commands: [buildCommand('Restart coherent cycle', buildCoherentCycleRestartCommand(
                repoRoot, taskId, preflightCommandPath, taskModePath, null, null, {
                    requiresOperatorConfirmation: taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true,
                    taskIntent: restartTaskIntent
                }))]
        };
    };
    const diagnosticTaskModePath = resolveTaskModePathCommandValue(repoRoot, taskId, taskModePath);
    const diagnosticTaskModeFlag = buildGatePathCommandParts({ task_mode_path: diagnosticTaskModePath }).map(flag => ` ${flag}`).join('');
    const diagnosticArguments = { task_id: taskId, ...(diagnosticTaskModePath ? { task_mode_path: diagnosticTaskModePath } : {}) };
    const handshakeDiagnosticsCommand = `${cliPrefix} gate handshake-diagnostics --task-id "${taskId}"${diagnosticTaskModeFlag} --can-launch-subagents "<yes|no>" --repo-root "."`;
    const shellSmokePreflightCommand = `${cliPrefix} gate shell-smoke-preflight --task-id "${taskId}"${diagnosticTaskModeFlag} --repo-root "."`;
    const startupEvidenceRestartCommand = (requiresReviewRestartApproval = false): string => buildCoherentCycleRestartCommand(
        repoRoot, taskId, preflightCommandPath, taskModePath, null, null, {
            requiresReviewRestartApproval,
            requiresOperatorConfirmation: taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true,
            taskIntent: restartTaskIntent
        });
    // classify-change, compile-gate and completion-gate verify the startup evidence files. Lost or corrupt startup
    // evidence is rebuilt by Garda instead of letting that gate refuse (operator decision 2026-11-04). Evaluated only
    // when one of these gates is about to be named, so other routes do no extra work.
    const lostStartupEvidenceRoute = (route: NextStepDecisionRoutePayload): NextStepDecisionRoutePayload => {
        if (!route.nextGate || !(STARTUP_EVIDENCE_VERIFYING_GATES.has(route.nextGate) || route.nextGate === 'restart-coherent-cycle')
            || !startupEvidenceFileMayBeLost(reviewsRoot, taskId, taskEventsPath)) return route;
        const recovery = readStartupEvidenceRecovery({ repoRoot, taskId, taskModePath, timelinePath: taskEventsPath });
        if (!recovery) return route;
        const reason = `${recovery.violations.join(' ')} ${recovery.guidance} `
            + `('${route.nextGate}' would refuse on this startup evidence.)`;
        if (!recovery.recoverable) {
            // Only the operator can continue; the command is the side-effect-free preview of that reset.
            return {
                status: 'BLOCKED', nextGate: 'startup-evidence-recovery',
                title: 'Recover lost or corrupt startup evidence with the operator.', reason,
                commands: [buildCommand('Preview task reset after preserving evidence',
                    `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`)]
            };
        }
        // A missing or corrupt classified preflight never yields the restart here: readStartupEvidenceRecovery then
        // rebuilds the startup chain first and classify-change classifies the preflight again after it.
        const command = recovery.nextGate === 'restart-coherent-cycle'
            ? buildCommand('Restart coherent cycle', startupEvidenceRestartCommand())
            : recovery.nextGate === 'handshake-diagnostics'
                ? attachNextStepCommandExecution(buildCommand('Run handshake diagnostics', handshakeDiagnosticsCommand),
                    'mechanical', { operation_id: 'handshake-diagnostics', arguments: diagnosticArguments })
                : attachNextStepCommandExecution(buildCommand('Run shell smoke preflight', shellSmokePreflightCommand),
                    'mechanical', { operation_id: 'shell-smoke-preflight', arguments: diagnosticArguments });
        return {
            status: 'BLOCKED', nextGate: recovery.nextGate,
            title: 'Rebuild lost or corrupt startup evidence.', reason, commands: [command]
        };
    };
    const buildDecisionRouteResult = (
        candidate: NextStepDecisionRoutePayload,
        overrides: { qualityChecklist?: NextStepQualityChecklistSummary | null; review?: NextStepReviewSummary } = {}
    ): NextStepResult => {
        // Never offer prepare-reviewer-launch over an unsigned prepared attempt the handler keeps immutable.
        const selected = lostStartupEvidenceRoute(closedReviewCycleRoute(readUnsignedPreparedLaunchRoute({
            repoRoot, taskId, timelinePath: taskEventsPath, cliPrefix, route: candidate
        }) ?? candidate));
        const route = resolveTimedOutIntermediateRoute({
            route: selected, readAttempt: () => readIntermediateAttempt(repoRoot, taskId, selected), cliPrefix, taskId, preflightCommandPath
        });
        return buildRouteResult({
        ...resultBase,
        status: route.status,
        nextGate: route.nextGate,
        title: route.title,
        reason: route.reason + (route.status === 'DONE' ? ' ' + recordedOutOfScopeNotice(repoRoot, taskId) : ''),
        commands: route.commands,
        missingArtifacts: route.missingArtifacts ?? resultBase.missingArtifacts,
        presentArtifacts: route.presentArtifacts ?? coreArtifacts.present,
        reviewCycleBlock: route.reviewCycleBlock ?? null,
        finalReport: route.finalReport ?? null,
        decision: route.decision ?? null,
        ...overrides
        });
    };
    const taskMetadataValidationRoute: NextStepDecisionRoutePayload | null = taskRequiredReviewDeclarationError
        ? {
            status: 'BLOCKED',
            nextGate: 'task-metadata-validation',
            title: taskRequiredReviewUnavailable
                ? 'Resolve the unavailable required review capability.'
                : taskRequiredReviewSelectionStale ? 'Recover the omitted required review lanes.'
                : 'Correct the TASK.md required-review declaration.',
            reason: taskRequiredReviewUnavailable
                ? `${taskRequiredReviewDeclarationError} Ask the operator to either enable the named lane through the existing ` +
                    '`review-capabilities enable` workflow (with its required live skill), or approve a change to the task\'s required reviews, then rerun next-step.'
                : taskRequiredReviewSelectionStale ? taskRequiredReviewDeclarationError :
                `${taskRequiredReviewDeclarationError} Correct the task notes to the exact form ` +
                '`Required reviews: lane, lane.` while preserving every required lane, then rerun the navigator before classify-change.',
            commands: taskRequiredReviewSelectionStale ? [buildCommand('Refresh preflight',
                buildAuthenticatedScopeClassifyChangeCommand({
                    repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflightCommandPath, rulePackCommandPath,
                    includePlannedScope: false, taskIntent: restartTaskIntent, taskQueueEntries: taskEntries,
                    changedFiles: getPreflightRefreshCommandChangedFiles({
                        repoRoot, taskMode, preflight, workspaceSnapshotRequest,
                        fallbackChangedFiles: getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
                    })
                }))] : []
        }
        : null;
    const taskMetadataValidationDecision = selectProjectedDecisionRoute(
        'task-metadata-validation',
        'normal',
        taskRequiredReviewSelectionStale ? null : taskMetadataValidationRoute
    );
    if (taskMetadataValidationDecision) {
        return buildDecisionRouteResult(taskMetadataValidationDecision);
    }
    let noPreflightCurrentSnapshot: CurrentGitWorkspaceSnapshot | null | undefined;
    const readNoPreflightCurrentSnapshot = (): CurrentGitWorkspaceSnapshot | null => {
        if (noPreflightCurrentSnapshot === undefined) {
            noPreflightCurrentSnapshot = readCurrentGitWorkspaceSnapshot(
                repoRoot,
                true,
                workspaceSnapshotRequest
            );
        }
        return noPreflightCurrentSnapshot;
    };
    const buildCurrentProtectedScopeTaskModeRestartRoute = () => resolveCurrentProtectedScopeRestartRoute({
        repoRoot,
        cliPrefix,
        taskId,
        taskMode,
        taskEntry,
        defaultExecutionProvider,
        readSnapshot: readNoPreflightCurrentSnapshot,
        readFreshSnapshot: () => readCurrentGitWorkspaceSnapshot(repoRoot, true, workspaceSnapshotRequest),
        isSelfGuardDeny: () => isGardaSelfGuardDenyAgentEntry(repoRoot)
    });

    const taskIdCaseMismatchRoute = resolveTaskIdCaseMismatchDecisionRoute({
        requestedTaskId: taskId,
        taskIdCaseMismatch,
        cliPrefix,
        presentArtifacts: coreArtifacts.present
    });
    const taskIdCaseMismatchDecision = selectProjectedDecisionRoute(
        'task-id-casing',
        'normal',
        taskIdCaseMismatchRoute
    );
    if (taskIdCaseMismatchDecision) {
        return buildDecisionRouteResult(taskIdCaseMismatchDecision);
    }

    const fullSuiteRepairChildRoute = resolveFullSuiteRepairChildDecisionRoute({
        repoRoot,
        taskId,
        reviewsRoot,
        eventsRoot,
        taskEntries,
        cliPrefix,
        readPreflightChangedFiles: () => getPreflightChangedFilesForReviewRemediation(preflight)
    });
    const fullSuiteRepairChildDecision = selectProjectedDecisionRoute(
        'full-suite-repair-child',
        'normal',
        fullSuiteRepairChildRoute
    );
    if (fullSuiteRepairChildDecision) {
        return buildDecisionRouteResult(fullSuiteRepairChildDecision);
    }

    let splitRequiredReviewCycleContinuationAssessment:
        ReturnType<typeof assessReviewCycleContinuationEvidence> | null = null;
    if (isTaskQueueSplitRequiredStatus(taskEntry?.status || null)) {
        const splitRequiredLatch = readSplitRequiredLatchEvidence({
            reviewsRoot,
            eventsRoot,
            taskId
        });
        if (splitRequiredLatch.valid && splitRequiredLatch.guard_kind === 'review_cycle') {
            try {
                const reviewCycleGuardResult = readReviewCycleGuardEvaluation(repoRoot, eventsRoot, taskId);
                const pendingRequiredReviewTypes = requiredReviewTypes.filter((reviewType) => {
                    const state = reviewStates.find((candidate) => candidate.reviewType === reviewType);
                    return !state || !reviewSatisfiedForCloseout(state);
                });
                splitRequiredReviewCycleContinuationAssessment = assessReviewCycleContinuationEvidence({
                    repoRoot,
                    reviewsRoot,
                    eventsRoot,
                    taskId,
                    evaluation: reviewCycleGuardResult.evaluation,
                    reviewPhase: {
                        required_review_types: requiredReviewTypes,
                        pending_required_review_types: pendingRequiredReviewTypes
                    }
                });
            } catch {
                splitRequiredReviewCycleContinuationAssessment = null;
            }
        }
    }

    const currentNoOpEvidence = preflight && preflightRequiresAuditedNoOp(preflight)
        ? getNoOpEvidence(repoRoot, taskId, '', preflightCommandPath)
        : null;
    const currentNoOpEventSha256 = currentNoOpEvidence?.evidence_status === 'PASS'
        ? getCurrentNoOpEventSha256(repoRoot, taskId, currentNoOpEvidence, eventsRoot)
        : null;
    const allowAuditedNoOpRecovery = !!currentNoOpEventSha256
        && hasPassedCompletionBeforeNoOpEvent(eventsRoot, taskId, currentNoOpEventSha256);
    const taskQueueTerminalRoute = resolveTaskQueueTerminalDecisionRoute({
        repoRoot,
        reviewsRoot,
        eventsRoot,
        taskId,
        cliPrefix,
        taskEntries,
        taskEntry,
        completionGatePassed: isGatePassed(summary, 'completion-gate'),
        latestCompletionCurrent: isLatestCompletionCurrent(eventsRoot, taskId),
        allowAuditedNoOpRecovery,
        get finalReportContractReady() { return summary.final_report_contract.status === 'READY'; },
        get finalReportContractBlocker() { return summary.final_report_contract.blocker || null; },
        get summaryBlockers() { return summary.blockers.map((blocker) => `${blocker.gate}: ${blocker.reason}`); },
        filteredMissingArtifacts,
        corePresentArtifacts: coreArtifacts.present,
        fullSuiteArtifactPath: readinessArtifacts.paths.fullSuiteValidationPath,
        reviewCycleContinuationAssessment: splitRequiredReviewCycleContinuationAssessment,
        effects
    });
    const taskQueueTerminalEffectRoute = buildPendingNextStepEffectRoute({
        effects,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        taskId,
        cliPrefix
    });
    const taskQueueTerminalDecision = selectProjectedDecisionRoute(
        'task-queue-terminal',
        isTaskQueueSplitRequiredStatus(taskEntry?.status || null) ? 'split' : 'normal',
        taskQueueTerminalEffectRoute ?? taskQueueTerminalRoute
    );
    if (taskQueueTerminalDecision) {
        return buildDecisionRouteResult(taskQueueTerminalDecision);
    }

    const noOpPathFlags = buildGatePathCommandParts({
        preflight_path: preflightCommandPath, task_mode_path: diagnosticTaskModePath, rule_pack_path: rulePackCommandPath
    }).join(' ');
    const auditedNoOpCommand = `${cliPrefix} gate record-no-op --task-id "${taskId}" --classification "AUDIT_ONLY"`
        + ` --reason "<operator-approved no-op rationale>" ${noOpPathFlags} --repo-root "."`;
    let auditedNoOpRebindRoute: NextStepDecisionRoutePayload | null = null;
    if (currentNoOpEvidence?.evidence_status === 'PASS') {
        if (!currentNoOpEventSha256) {
            auditedNoOpRebindRoute = {
                status: 'BLOCKED',
                nextGate: 'record-no-op',
                title: 'Record current audited no-op event.',
                reason: 'The no-op artifact has no current integrity-bound NO_OP_RECORDED event. Record it again, then rerun the downstream gates through next-step.',
                commands: [buildCommand(
                    'Record current audited no-op event',
                    auditedNoOpCommand
                )]
            };
        }
    }

    let completedCloseoutDecisionRoute: NextStepDecisionRoutePayload | null = null;
    if (!auditedNoOpRebindRoute
        && isGatePassed(summary, 'completion-gate')
        && isLatestCompletionCurrent(eventsRoot, taskId)) {
        const closeout = readCompletedCloseoutState(context, {
            summary,
            classifiedPreflight: authenticatedReplacedPreflight?.payload ?? preflight,
            workspaceSnapshotRequest
        });
        const { postDoneDrift, groupedCompletion } = closeout;
        if (postDoneDrift.unrelatedFiles?.length) {
            resultBase.warnings.push('Unrelated untracked workspace files outside completed scope: ' + postDoneDrift.unrelatedFiles.join(', '));
        }
        // An unauthorized grouped completion resumes completion itself; only an accepted one has a closeout step.
        completedCloseoutDecisionRoute = groupedCompletion && !groupedCompletion.authorized ? {
            status: 'BLOCKED', nextGate: 'completion-gate', title: 'Resume grouped completion validation.',
            reason: 'The grouped completion PASS was recorded before its prepublication audit finished.',
            // Garda's own grouped-completion marker decides this resume: the same completion, bound to its preflight.
            commands: [attachNextStepCommandExecution(buildCommand('Resume grouped completion',
                buildCompletionGateCommand(repoRoot, cliPrefix, taskId, toRepoDisplayPath(repoRoot, groupedCompletion.preflightPath),
                    taskModePath, rulePackCommandPath)),
            'mechanical', { operation_id: 'completion-gate', arguments: {
                ...buildCompletionGateArguments(repoRoot, taskId, toRepoDisplayPath(repoRoot, groupedCompletion.preflightPath),
                    taskModePath, rulePackCommandPath)
            } })]
        } : resolveCompletedTaskCloseoutRoute(context, closeout, {
            summary, reviewStates, queueDone: isTaskQueueDoneStatus(taskEntry?.status ?? null)
        });
    }
    const completedCloseoutDecision = selectProjectedDecisionRoute(
        'completed-closeout',
        completedCloseoutDecisionRoute?.nextGate === 'record-no-op' ? 'audited-no-op' : 'normal',
        completedCloseoutDecisionRoute
    );
    if (completedCloseoutDecision) {
        return buildDecisionRouteResult(completedCloseoutDecision);
    }

    // Startup diagnostics cannot use workspace facts. Resolve their authenticated prerequisite before Git scope reads.
    if (pendingStartupDiagnostic && startupDiagnostic) {
        const startup = startupDiagnostic;
        if (!startup.ready && (startup.nextGate === 'handshake-diagnostics' || startup.nextGate === 'shell-smoke-preflight')
            && !readAttachedTaskPlanIntegrityFailure(repoRoot, taskId, taskMode)
            && !findUnapprovedActiveImplementationOwners(repoRoot, taskId, taskEntries).length) {
            return buildDecisionRouteResult({ status: 'BLOCKED', nextGate: startup.nextGate,
                title: startup.title, reason: startup.reason, commands: [attachNextStepCommandExecution(
                    buildCommand('Run required startup diagnostic',
                        startup.nextGate === 'handshake-diagnostics' ? handshakeDiagnosticsCommand : shellSmokePreflightCommand),
                    'mechanical', { operation_id: startup.nextGate, arguments: diagnosticArguments })] });
        }
    }
    const docImpactPath = readinessArtifacts.paths.docImpactPath;
    const readWorkspaceReadiness: ReturnType<typeof createPreflightWorkspaceReadinessReader> = preflight
        ? createPreflightWorkspaceReadinessReader(repoRoot, preflight, {
            docImpactPath,
            plannedChangedFiles: getTaskModePlannedChangedFiles(taskMode),
            dirtyWorkspaceBaselineChangedFiles: getTaskModeDirtyWorkspaceBaselineChangedFiles(repoRoot, taskMode),
            dirtyWorkspaceBaselineFileHashes: getTaskModeDirtyWorkspaceBaselineFileHashes(repoRoot, taskMode),
            workspaceSnapshotRequest
        })
        : () => ({ ready: false, reason: 'No current preflight exists.' });
    let preflightWorkspaceReadiness: ReturnType<typeof readWorkspaceReadiness>;
    try { preflightWorkspaceReadiness = readWorkspaceReadiness(); }
    catch (error) {
        return buildDecisionRouteResult(resolveWorkspaceAuthorityRejection(error));
    }
    const strictPreGuardWorkspaceReadiness = readWorkspaceReadiness({ allowDocsOnlyDelta: false });
    if (preflight && !preflightBytesChanged && !strictPreGuardWorkspaceReadiness.ready
        && isTaskQueueActiveStatus(taskEntry?.status ?? null) && hasTestFirstExpectedRedDeclaration(taskEntry)) {
        const rejection = readStaleCoherentRedAuthorityRejection(repoRoot, taskId, workspaceSnapshotRequest);
        if (rejection?.authorityIssue && (rejection.authorityIssue !== 'readmitted' || rejection.implementationStarted)) {
            return buildDecisionRouteResult(resolveCoherentRecoveryAuthorityRoute({
                reason: rejection.reason, authorityIssue: rejection.authorityIssue,
                implementationStarted: rejection.implementationStarted === true, cliPrefix
            }));
        }
    }
    const zeroDiffProfileGuardrails = isPlainRecord(preflight?.profile_guardrails) ? preflight.profile_guardrails : {};
    const zeroDiffReviewSnapshot = isPlainRecord(preflight?.effective_review_snapshot) ? preflight.effective_review_snapshot : {};
    const zeroDiffReviewInputs = isPlainRecord(zeroDiffReviewSnapshot.inputs) ? zeroDiffReviewSnapshot.inputs : {};
    const zeroDiffAuditPolicyCurrent = zeroDiffProfileGuardrails.zero_diff_no_reviewable_scope === true
        && zeroDiffReviewInputs.zero_diff_baseline_only === true;
    // A replaced copy must not lend this refresh its intent: when the lost-preflight recovery below applies, it restores
    // the classified bytes first. Without retained evidence the route stays as before (no new dead end).
    const zeroDiffOnReplacedCopy = isGatePassed(summary, 'classify-change')
        && isTaskQueueActiveStatus(taskEntry?.status ?? null) && authenticatedReplacedPreflight !== null;
    if (preflight && !zeroDiffOnReplacedCopy && isPlainRecord(preflight.triggers)
        && preflight.triggers.zero_diff_review_policy_refresh_allowed === true
        && !zeroDiffAuditPolicyCurrent
        && hasAuthenticatedZeroDiffAuditScope(repoRoot, preflight, workspaceSnapshotRequest)) {
        const refreshCommand = buildClassifyChangeCommand({
            rulePackCommandPath,
            repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflightCommandPath,
            includePlannedScope: false, changedFiles: [], taskIntent: restartTaskIntent
        }).replace(' gate classify-change ', ' gate classify-change --use-staged ');
        return buildDecisionRouteResult({
            status: 'BLOCKED', nextGate: 'classify-change',
            title: 'Refresh authenticated zero-diff audit policy.',
            reason: 'Current native ALREADY_DONE evidence proves an empty child audit beside unchanged parent work. Refresh the staged preflight policy, then bind a new native no-op to its hash before closeout.',
            commands: [{ label: 'Refresh staged audit policy', command: refreshCommand }]
        });
    }
    const staleCompletionFailureDocCloseoutAllowance =
        buildStaleCompletionFailureDocCloseoutAllowance(
            repoRoot,
            eventsRoot,
            taskId,
            preflightPath,
            preflightSha256,
            preflightWorkspaceReadiness,
            docImpactPath,
            closeoutTimelineSnapshot,
            () => readDocImpactEvidenceConflicts(context, projectMemory)
        );
    const preflightCycleReadiness = readPreflightCycleReadiness(
        eventsRoot,
        taskId,
        {
            ...staleCompletionFailureDocCloseoutAllowance,
            timelineSnapshot: closeoutTimelineSnapshot
        }
    );
    const remediationOwner = resolveReviewRemediationOwner({
        repoRoot, taskId, preflightSha256: preflight ? preflightSha256 : null, reviewStates,
        preferredReviewType: reviewLaunchPlan.next_review_type,
        workspaceStale: !strictPreGuardWorkspaceReadiness.ready
    });
    const failedCurrentReviewStateForPreflight = remediationOwner?.state;
    const failedReviewWorkspacePolicy = {
        failedReviewType: failedCurrentReviewStateForPreflight?.reviewType,
        failedReviewVerdict: failedCurrentReviewStateForPreflight?.verdictToken || failedCurrentReviewStateForPreflight?.failToken
    };
    const effectivePreflightWorkspaceReadiness = preflight && failedCurrentReviewStateForPreflight
        ? readWorkspaceReadiness(failedReviewWorkspacePolicy)
        : preflightWorkspaceReadiness;
    const effectiveStrictPreGuardWorkspaceReadiness = preflight && failedCurrentReviewStateForPreflight
        ? readWorkspaceReadiness({ ...failedReviewWorkspacePolicy, allowDocsOnlyDelta: false })
        : strictPreGuardWorkspaceReadiness;

    // Declared roles refresh the diagnostic prefix too, even when workspace bytes have not changed.
    const declaredTestRoleRefreshReason = resolveDeclaredTestRoleRefreshReason({
        preflight, taskMode, selection: taskFullSuite.selection,
        fullSuiteValidation: readinessArtifacts.fullSuiteValidation,
        fullSuiteProcessViolations: fullSuiteReadiness.processViolations
    });
    const pendingPreflightRefresh = !declaredTestRoleRefreshReason && (reviewGateAlreadyPassed
        ? effectivePreflightWorkspaceReadiness
        : effectiveStrictPreGuardWorkspaceReadiness).ready ? null : readPendingPreflightRefresh(eventsRoot, taskId);
    const lostPreflight = isGatePassed(summary, 'classify-change')
        && isTaskQueueActiveStatus(taskEntry?.status ?? null)
        && (!preflight || !effectiveStrictPreGuardWorkspaceReadiness.ready || preflightBytesChanged)
        ? readLostPreflightSnapshot(repoRoot, taskId, preflightPath) : null;
    // A lost or stale preflight must use the authenticated snapshot's classified intent, not the task title
    // or the bytes of the untrusted replacement, so an unchanged classification can be restored exactly.
    const classifyTaskIntent = lostPreflight
        ? resolveRestartTaskIntent({ repoRoot, taskId, preflight: lostPreflight.payload, taskMode }) || restartTaskIntent
        : restartTaskIntent;
    const taskEntryRulePackCommand = buildTaskEntryRulePackCommand(repoRoot, cliPrefix, taskId, taskMode, taskModePath, rulePackCommandPath);
    const startupCycleReadiness = !lostPreflight && pendingPreflightRefresh?.nextGate === 'load-rule-pack' ? {
        ready: false,
        nextGate: 'load-rule-pack' as const,
        title: 'Refresh TASK_ENTRY rules before the implementation diagnostic prefix.',
        reason: pendingPreflightRefresh.reason
    } : readStartupCycleReadiness(repoRoot, eventsRoot, taskId, taskModePath, {
        staleClassifiedPreflight: !!preflight && !lostPreflight && !preflightCycleReadiness.ready,
        enforceLateRulePackAfterReviewPhase:
            !lostPreflight && (!preflight || !preflightCycleReadiness.ready || !effectivePreflightWorkspaceReadiness.ready)
    });
    const unapprovedActiveTaskOwners = findUnapprovedActiveImplementationOwners(repoRoot, taskId, taskEntries);
    let freshEntrySelfGuard: boolean | undefined;
    const readFreshEntrySelfGuard = (): boolean => freshEntrySelfGuard ??= isGardaSelfGuardDenyAgentEntry(repoRoot);
    const profilePolicy = readProfilePolicyAdoptionRoute(repoRoot, taskEntry, taskMode, rulePack, closeoutTimelineSnapshot.events,
        (policyDigest) => buildReviewPolicyAdoptionCommand(
            repoRoot, cliPrefix, taskId, taskEntry, defaultExecutionProvider, taskMode, policyDigest
        ), taskRequiredReviewFrozenConflict);
    if (profilePolicy?.warning) resultBase.warnings.push(profilePolicy.warning);
    let startupRoute = resolveStartupDecisionRoute({
        taskId,
        enterTaskModeArguments: () => taskMode ? null : buildFreshEnterTaskModeArguments(repoRoot, taskId, taskEntry),
        enterTaskModePassed: !!taskMode && isGatePassed(summary, 'enter-task-mode'),
        unapprovedActiveTaskOwners,
        protectedManifestRecovery: readTaskModeProtectedManifestRecoveryRoute(repoRoot, eventsRoot, taskId, cliPrefix),
        failedPublicationRecovery: readFailedTaskModePublicationRecoveryRoute(repoRoot, eventsRoot, taskId, cliPrefix, reviewsRoot, taskModePath),
        lostTaskModePolicyRecovery: () => readLostTaskModePolicyRecoveryRoute(repoRoot, eventsRoot, taskId, cliPrefix, reviewsRoot, taskModePath),
        defaultExecutionProvider,
        enterTaskModeCommand: buildEnterTaskModeCommand(
            repoRoot, cliPrefix, taskId, taskEntry, defaultExecutionProvider, taskMode, unapprovedActiveTaskOwners
        ),
        freshEntryProtectedPlan: () => taskMode ? null : readFreshEntryProtectedPlan({
            repoRoot, cliPrefix, taskId, taskEntry, defaultExecutionProvider, unapprovedActiveTaskOwners,
            workflowConfigLoaded: workflowConfigRecord !== null, readSelfGuard: readFreshEntrySelfGuard
        }),
        startupCycleReadiness,
        loadRulePackPassed: isGatePassed(summary, 'load-rule-pack'),
        rulePackStage: resolveRulePackStage(rulePack),
        preflightExists: Boolean(preflight || lostPreflight),
        taskEntryRulePackCommand,
        handshakeDiagnosticsPassed: isGatePassed(summary, 'handshake-diagnostics'),
        handshakeDiagnosticsCommand,
        diagnosticTaskModePath,
        shellSmokePreflightPassed: isGatePassed(summary, 'shell-smoke-preflight'),
        shellSmokePreflightCommand,
        coherentCycleRestartCommand: () => startupEvidenceRestartCommand(reviewGateAlreadyPassed && !preflightWorkspaceReadiness.ready),
        pendingPolicyReview: () => {
            if (!preflight || lostPreflight || !preflightCycleReadiness.ready || !effectiveStrictPreGuardWorkspaceReadiness.ready
                || reviewGateAlreadyPassed || !isTaskQueueActiveStatus(taskEntry?.status ?? null)
                || !isPlainRecord(taskMode?.profile_policy_snapshot)) return null;
            return resolvePendingPolicyReviewRoute(context, reviewStates, () => (
                hasAdoptableReviewPolicyDrift(repoRoot, taskMode, profilePolicy?.warning ? undefined : taskEntry?.profile)
                && !buildCurrentProtectedScopeTaskModeRestartRoute()
            ));
        },
        profilePolicyAdoption: profilePolicy?.route,
        taskResetPreviewCommand: `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`
    });
    if (!startupRoute) {
        const attachedPlanFailure = readAttachedTaskPlanIntegrityFailure(repoRoot, taskId, taskMode);
        if (attachedPlanFailure) {
            startupRoute = {
                status: 'BLOCKED',
                nextGate: 'task-plan-integrity',
                title: 'Restore the frozen attached JSON task plan before continuing.',
                reason: attachedPlanFailure,
                commands: []
            };
        }
    }
    // Fresh entry names no planned files here, so the protected-scope requirement is stated before the call.
    if (startupRoute?.nextGate === 'enter-task-mode' && !taskMode
        && !readFreshEntrySelfGuard()) {
        startupRoute = withProtectedEntryScopeHint(repoRoot, startupRoute);
    }
    const startupDecision = selectProjectedDecisionRoute('startup', 'normal', startupRoute);
    if (startupDecision) {
        return buildDecisionRouteResult(startupDecision);
    }

    const classifyChangePassed = isGatePassed(summary, 'classify-change');
    // A failed classification can leave the superseded artifact on disk.
    const currentPreflight = classifyChangePassed && !lostPreflight ? preflight : null;
    const currentCandidatePreflight = closeoutTimelineSnapshot.errors.length === 0 && classifiedPreflightEvent?.integrity
        && classifiedHash && classifiedHash === preflightSha256 && preflightCycleReadiness.ready
        && effectiveStrictPreGuardWorkspaceReadiness.scopeFingerprintMatched
        && taskMode?.orchestrator_work !== true && taskMode?.workflow_config_work !== true ? currentPreflight : null;
    let strictDecompositionGuardRead: ReturnType<typeof readReviewCycleGuardEvaluation> | null = null;
    const strictDecompositionRequirement = buildStrictDecompositionDecisionRequirement({
        repoRoot,
        taskId,
        taskEntry,
        taskMode,
        preflight: currentPreflight,
        profileSummary,
        requiredReviewTypes
    });
    const buildStrictDecompositionContinuationBlock = (): NextStepDecisionRoutePayload | null => {
        const plan = isPlainRecord(taskMode?.plan) ? taskMode.plan : null;
        const strictRoute = resolveStrictDecompositionContinuationRoute({
            repoRoot,
            eventsRoot,
            taskEntries,
            taskId,
            cliPrefix,
            requirement: strictDecompositionRequirement,
            requiredReviewTypes,
            baseMissingArtifacts: resultBase.missingArtifacts,
            basePresentArtifacts: coreArtifacts.present,
            effects, preflight: currentPreflight, preflightPath,
            currentCandidatePreflight,
            plannedFiles: [...getTaskModePlannedChangedFiles(taskMode),
                ...(Array.isArray(plan?.scope_files) ? plan.scope_files.map(String) : [])],
            readFailedReviews: () => toStrictDecompositionFailedReviewState(strictDecompositionGuardRead),
            buildWipPreflightRefresh: (outputPath) => buildClassifyChangeInvocation({
                repoRoot, cliPrefix, taskId, taskMode, taskModePath, taskIntent: classifyTaskIntent,
                preflightCommandPath: outputPath, includePlannedScope: false,
                changedFiles: readNoPreflightCurrentSnapshot()?.changed_files
            })
        });
        const strictDecompositionEffectRoute = buildPendingNextStepEffectRoute({
            effects,
            repoRoot,
            eventsRoot,
            reviewsRoot,
            taskId,
            cliPrefix
        });
        if (strictDecompositionEffectRoute) {
            return strictDecompositionEffectRoute;
        }
        if (!strictRoute) {
            return null;
        }
        return {
            status: strictRoute.status,
            nextGate: strictRoute.nextGate,
            title: strictRoute.title,
            reason: strictRoute.reason,
            commands: strictRoute.commands,
            missingArtifacts: strictRoute.missingArtifacts ?? resultBase.missingArtifacts,
            presentArtifacts: strictRoute.presentArtifacts ?? coreArtifacts.present,
            finalReport: strictRoute.finalReport
        };
    };

    // Native WIP suspension necessarily makes the old parent scope stale. An
    // authenticated split decision owns continuation, including any refresh needed for its capture.
    const retainedSplit = getStrictDecompositionDecisionEvidence(repoRoot, taskId, '',
        strictDecompositionRequirement.taskSummary, strictDecompositionRequirement.taskProfile, strictDecompositionRequirement.splitTaskSummary);
    if (retainedSplit.evidence_status === 'PASS' && retainedSplit.decision === 'split-required') {
        const splitRoute = buildStrictDecompositionContinuationBlock();
        if (splitRoute) return buildDecisionRouteResult(splitRoute);
    }

    const buildNoPreflightClassifyInvocation = (): ReturnType<typeof buildClassifyChangeInvocation> => {
        const retainedChangedFiles = lostPreflight?.payload.detection_source === 'explicit_changed_files'
            && Array.isArray(lostPreflight.payload.authorized_files)
            ? lostPreflight.payload.authorized_files.filter((entry): entry is string => typeof entry === 'string')
            : lostPreflight?.payload.detection_source === 'explicit_changed_files'
                && Array.isArray(lostPreflight.payload.changed_files)
                ? lostPreflight.payload.changed_files.filter((entry): entry is string => typeof entry === 'string')
                : undefined;
        const filteredNoPreflightChangedFiles = retainedChangedFiles ?? getFilteredNoPreflightClassifyChangedFiles(
            repoRoot, taskMode, readNoPreflightCurrentSnapshot()
        );
        return buildAuthenticatedScopeClassifyChangeInvocation({
            rulePackCommandPath,
            repoRoot,
            cliPrefix,
            taskId,
            taskMode,
            taskModePath,
            preflightCommandPath,
            includePlannedScope: !filteredNoPreflightChangedFiles,
            changedFiles: filteredNoPreflightChangedFiles,
            taskIntent: classifyTaskIntent,
            taskQueueEntries: taskEntries
        });
    };
    // An omitted-lane refresh waits for policy adoption and current startup evidence, using the ordered classify
    // checkpoint. Otherwise classify-change refuses the frozen capability or the partial startup cycle.
    const classifyDecisionRoute = taskRequiredReviewSelectionStale ? taskMetadataValidationRoute : resolveClassifyDecisionRoute({
        preflightExists: Boolean(preflight) && !lostPreflight,
        classifyChangePassed,
        readFailedGateRecovery: () => readFailedGateRecovery(
            repoRoot,
            eventsRoot,
            taskId,
            cliPrefix,
            taskMode,
            taskModePath,
            preflightCommandPath,
            taskEntry,
            rulePackCommandPath,
            defaultExecutionProvider
        ),
        resolveStrictDecompositionRoute: buildStrictDecompositionContinuationBlock,
        resolveProtectedScopeRoute: buildCurrentProtectedScopeTaskModeRestartRoute,
        buildClassifyCommand: () => buildNoPreflightClassifyInvocation().command,
        buildClassifyInvocation: buildNoPreflightClassifyInvocation
    });
    const classifyDecision = selectProjectedDecisionRoute('classify', 'normal', classifyDecisionRoute);
    if (classifyDecision) {
        return buildDecisionRouteResult(classifyDecision);
    }

    const failedSelection = taskFullSuite.selection.status === 'stale' ? taskFullSuite.selection.reviewedPreflight : undefined;
    const selectedRepairPaths = failedSelection && failedSelection.sha256 === preflightSha256
        && readinessArtifacts.fullSuiteValidation?.status === 'FAILED'
        && readinessArtifacts.fullSuiteValidation.command === failedSelection.command
        ? [...failedSelection.targets, ...failedSelection.plan.support.filter(item => item.role === 'fixture').map(item => item.path)]
        : undefined;
    // Formatting a recovery command may query the Git index. Defer it until the route needs it.
    const buildPreflightRefreshInvocation = () => buildAuthenticatedScopeClassifyChangeInvocation({
        rulePackCommandPath,
        repoRoot,
        cliPrefix,
        taskId,
        taskMode,
        taskModePath,
        preflightCommandPath,
        includePlannedScope: false,
        taskIntent: classifyTaskIntent,
        taskQueueEntries: taskEntries,
        changedFiles: getPreflightRefreshCommandChangedFiles({
            repoRoot,
            taskMode,
            preflight,
            fallbackChangedFiles: getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight),
            selectedRepairPaths,
            workspaceSnapshotRequest
        })
    });
    const buildPreflightRefreshCommand = () => buildPreflightRefreshInvocation().command;
    if (declaredTestRoleRefreshReason) {
        const gate = pendingPreflightRefresh?.nextGate ?? 'classify-change';
        const invocation = gate === 'classify-change' ? buildPreflightRefreshInvocation() : null;
        const command = gate === 'restart-coherent-cycle' ? startupEvidenceRestartCommand()
            : gate === 'load-rule-pack' ? taskEntryRulePackCommand
            : gate === 'handshake-diagnostics' ? handshakeDiagnosticsCommand
            : gate === 'shell-smoke-preflight' ? shellSmokePreflightCommand : invocation!.command;
        const action = buildCommand('Refresh the declared task test roles with the ordered diagnostic prefix', command);
        // The same typed steps as the ordinary workspace refresh, so advance runs them instead of stopping unclassified.
        const typed = gate === 'handshake-diagnostics' || gate === 'shell-smoke-preflight'
            ? attachNextStepCommandExecution(action, 'mechanical', { operation_id: gate, arguments: diagnosticArguments })
            : invocation?.arguments
                ? attachNextStepCommandExecution(action, 'mechanical', { operation_id: 'classify-change', arguments: invocation.arguments })
                : action;
        return buildDecisionRouteResult({ status: 'BLOCKED', nextGate: gate,
            title: 'Bind declared task test roles to the preflight.', reason: declaredTestRoleRefreshReason, commands: [typed] });
    }
    const optionalSkillSelectionRoute = resolveOptionalSkillSelectionRoute({
        repoRoot,
        cliPrefix,
        taskId,
        taskText: taskEntry?.title || taskId,
        optionalSkillSelection: optionalSkillSelectionSummary,
        buildRefreshCommand: buildPreflightRefreshCommand
    });
    const optionalSkillSelectionDecision = selectProjectedDecisionRoute(
        'optional-skill-selection',
        'normal',
        optionalSkillSelectionRoute
    );
    if (optionalSkillSelectionDecision) {
        return buildDecisionRouteResult(optionalSkillSelectionDecision);
    }

    const coherentCycleReadiness = readCoherentCycleReadiness(
        repoRoot,
        eventsRoot,
        reviewsRoot,
        taskId,
        preflightPath,
        taskModePath,
        restartTaskIntent
    );
    const postPreflightRulePackReadiness = readPostPreflightRulePackReadiness(
        repoRoot,
        taskId,
        preflightPath,
        rulePackPath,
        taskModePath
    );
    const failedReviewRemediationExpandedNonTestFiles = failedCurrentReviewStateForPreflight
        ? getExpandedNonTestReviewRemediationFiles({
            repoRoot,
            taskId,
            preflight,
            currentChangedFiles: (reviewGateAlreadyPassed
                ? effectivePreflightWorkspaceReadiness.currentChangedFiles
                : effectiveStrictPreGuardWorkspaceReadiness.currentChangedFiles),
            taskMode
        })
        : [];
    const failedReviewIgnoredRemediationChangedFiles = failedCurrentReviewStateForPreflight
        ? resolveIgnoredRemediationCommandChangedFiles({
            repoRoot,
            taskId,
            reviewArtifactPaths: [failedCurrentReviewStateForPreflight.artifactPath],
            taskMode
        })
        : [];
    const pendingOptionalSkillActivation = getPendingOptionalSkillActivationCommand(optionalSkillSelectionSummary);
    const currentProtectedScopeRoute = buildCurrentProtectedScopeTaskModeRestartRoute();
    const currentProtectedScopeDecision = selectProjectedDecisionRoute(
        'protected-scope',
        'normal',
        currentProtectedScopeRoute
    );
    if (currentProtectedScopeDecision) {
        return buildDecisionRouteResult(currentProtectedScopeDecision);
    }

    const preGuardWorkspaceReadiness = reviewGateAlreadyPassed
        ? effectivePreflightWorkspaceReadiness
        : effectiveStrictPreGuardWorkspaceReadiness;
    const postReviewSourceMutationGuard = evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: preGuardWorkspaceReadiness, reviewStates,
        pendingTestPlan: !reviewGateAlreadyPassed && requiredReviewTypes.includes('test') ? getTaskModePlannedChangedFiles(taskMode) : [],
        authorizedImplementationTransition: Boolean(remediationOwner
            && (remediationOwner.source !== 'current-evidence' || hasAuthenticatedFixNowDisposition(remediationOwner.state)))
    });
    const writeAfterReviewGate = Boolean(reviewGateAlreadyPassed && preflight && !preGuardWorkspaceReadiness.ready
        && !failedCurrentReviewStateForPreflight);
    // A change while this cycle's reviews are under way follows the review rules (next-step-scope-change-after-review.ts).
    // Without a finished review to record or a passed review baseline, the coherent restart below stays the route.
    const resolveScopeChangeAfterReviewRecovery = (): ScopeChangeAfterReviewRecovery | null => {
        if (failedCurrentReviewStateForPreflight || reviewGateAlreadyPassed || !preflight || preGuardWorkspaceReadiness.ready
            || pendingPreflightRefresh?.nextGate !== 'restart-coherent-cycle'
            || pendingPreflightRefresh.boundaryEventType !== 'REVIEW_PHASE_STARTED'
            || !isTaskQueueActiveStatus(taskEntry?.status ?? null)) {
            return null;
        }
        // A later reviewer can finish while an earlier lane is selected by the launch plan.
        const finished = findFinishedReviewToRecord(context, { requiredReviewTypes, reviewStates });
        if (finished) return buildRecordFinishedReviewRecovery(finished);
        if (closedReviewCycleBoundary) return null;
        const originReviewType = resolvePassedReviewRemediationOrigin({ repoRoot, taskId, requiredReviewTypes, reviewStates });
        if (!originReviewType) {
            return null;
        }
        return buildPassedReviewRemediationRecovery({
            originReviewType,
            passedReviewTypes: requiredReviewTypes.filter((reviewType) => reviewStates.some((state) => (
                state.reviewType === reviewType && state.receiptExists && !state.failed
            ))),
            command: buildPassedOriginRestartCommand(originReviewType, false)
        });
    };
    const buildPassedOriginRestartCommand = (originReviewType: string, reviewRestartApproval: boolean): string => buildRestartReviewCycleCommand(
        repoRoot,
        cliPrefix,
        taskId,
        restartTaskIntent,
        preflightCommandPath,
        taskModePath,
        (getPreflightRefreshCommandChangedFiles({
            repoRoot, preflight, taskMode, workspaceSnapshotRequest,
            fallbackChangedFiles: preGuardWorkspaceReadiness.currentChangedFiles
                ?? getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
        }) ?? []).filter((changedFile) => getTaskManualValidationBoundaryFiles(taskId, [changedFile]).length === 0),
        { reviewType: originReviewType, reviewRestartApproval }
    );
    // Operator decision 5: a write after the review gate that the user approves as a new review cycle follows the same
    // rules as a write before it. With a passed review baseline to measure it against, restart-review-cycle keeps the
    // reviews it does not reach; without one the coherent restart repeats every review, as before.
    const writeAfterReviewGateOrigin = writeAfterReviewGate && isTaskQueueActiveStatus(taskEntry?.status ?? null)
        && !isGatePassed(summary, 'completion-gate')
        ? resolvePassedReviewRemediationOrigin({ repoRoot, taskId, requiredReviewTypes, reviewStates })
        : null;
    const scopeCoherentRestartCommand = failedCurrentReviewStateForPreflight || writeAfterReviewGate
        || pendingPreflightRefresh?.nextGate === 'restart-coherent-cycle'
        ? buildCoherentCycleRestartCommand(
            repoRoot, taskId, preflightCommandPath, taskModePath, null, null,
            {
                requiresOperatorConfirmation: Boolean(
                    taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true
                ),
                // restart-coherent-cycle refuses a write after REVIEW_GATE_PASSED without the user's approval.
                requiresReviewRestartApproval: reviewGateAlreadyPassed && !preGuardWorkspaceReadiness.ready,
                taskIntent: restartTaskIntent,
                changedFiles: getPreflightRefreshCommandChangedFiles({
                    repoRoot, preflight, taskMode,
                    includeFullFailedReviewRemediationScope: Boolean(failedCurrentReviewStateForPreflight),
                    workspaceSnapshotRequest,
                    fallbackChangedFiles: preGuardWorkspaceReadiness.currentChangedFiles
                        ?? getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
                })
            }
        )
        : '';
    const scopeChangeAfterReviewRecovery = resolveScopeChangeAfterReviewRecovery();
    // Formatting the refresh queries the Git index once; the command and its typed arguments share that result.
    let workspaceRefreshInvocation: ReturnType<typeof buildAuthenticatedScopeClassifyChangeInvocation> | null = null;
    const readWorkspaceRefreshInvocation = () => workspaceRefreshInvocation ??= buildAuthenticatedScopeClassifyChangeInvocation({
        repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflightCommandPath, rulePackCommandPath,
        includePlannedScope: false, taskQueueEntries: taskEntries, taskIntent: classifyTaskIntent,
        changedFiles: getPreflightRefreshCommandChangedFiles({
            repoRoot, preflight, taskMode,
            selectedRepairPaths,
            includeFullFailedReviewRemediationScope: Boolean(failedCurrentReviewStateForPreflight),
            workspaceSnapshotRequest,
            fallbackChangedFiles: preGuardWorkspaceReadiness.currentChangedFiles
                ?? getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
        })
    });
    const buildWorkspaceRefreshCommand = () => readWorkspaceRefreshInvocation().command;
    const workspaceRefreshCommands = {
        'load-rule-pack': taskEntryRulePackCommand,
        'handshake-diagnostics': handshakeDiagnosticsCommand,
        'shell-smoke-preflight': shellSmokePreflightCommand,
        get 'classify-change'() { return buildWorkspaceRefreshCommand(); },
        'restart-coherent-cycle': scopeCoherentRestartCommand
    };
    const preGuardRoute = resolvePreGuardDecisionRoute({
        preflightCycleReadiness,
        get preflightCycleRefreshCommand() { return buildPreflightRefreshCommand(); },
        protectedControlPlane: {
            touched: preflightTouchesProtectedControlPlane(preflight),
            taskModeHasOrchestratorWork: Boolean(taskMode?.orchestrator_work),
            selfGuardDeny: isGardaSelfGuardDenyAgentEntry(repoRoot),
            selfGuardGuidance: formatInstalledBundleMaintenanceGuidance(cliPrefix, taskId),
            maintenanceInspectionCommand: `${cliPrefix} doctor --target-root "."`,
            orchestratorWorkRestartCommand: buildOrchestratorWorkRestartCommand(
                repoRoot, cliPrefix, taskId, taskMode, [], false, defaultExecutionProvider)
        },
        postReviewSourceMutationGuard: postReviewSourceMutationGuard.blocked
            ? {
                ...postReviewSourceMutationGuard,
                // The operator routes the guard names: an operator-confirmed criteria change that repeats every
                // review in FULL, or the restored frozen state (the change goes to the follow-up task).
                operatorIntentChangeCommand: buildCoherentCycleRestartCommand(
                    repoRoot, taskId, preflightCommandPath, taskModePath, null, null,
                    {
                        operatorStatedTaskIntentChange: true,
                        // Protected re-entry needs the same fresh operator confirmation the intent change carries.
                        requiresOperatorConfirmation: Boolean(
                            taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true
                        ),
                        requiresReviewRestartApproval: reviewGateAlreadyPassed && !preGuardWorkspaceReadiness.ready,
                        changedFiles: getPreflightRefreshCommandChangedFiles({
                            repoRoot, preflight, taskMode, workspaceSnapshotRequest,
                            fallbackChangedFiles: preGuardWorkspaceReadiness.currentChangedFiles
                                ?? getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
                        })
                    }
                ),
                navigatorCommand
            }
            : postReviewSourceMutationGuard,
        workspaceReadiness: preGuardWorkspaceReadiness,
        expectedRedTestFirst: hasTestFirstExpectedRedDeclaration(taskEntry) ? { title: EXPECTED_RED_TEST_FIRST_TITLE,
            reason: expectedRedTestFirstGuidance(true),
            command: buildExpectedRedTestFirstCommand({ cliPrefix, taskId, preflightCommandPath, rulePackCommandPath }) } : null,
        get workspaceRefreshCommand() { return buildWorkspaceRefreshCommand(); },
        get workspaceRefreshArguments() { return readWorkspaceRefreshInvocation().arguments; },
        // Only a write without an authenticated remediation transition. Lost evidence with an unchanged
        // workspace keeps its ordinary restart route (decision 2) and needs no user approval.
        writeAfterReviewGate: writeAfterReviewGate
            ? {
                changedFiles: preGuardWorkspaceReadiness.currentChangedFiles ?? [],
                detail: preGuardWorkspaceReadiness.reason.replace(/\s*Refresh classify-change for the current scope first\.\s*$/u, ''),
                // Both carry the user-approval placeholder (requiresReviewRestartApproval / reviewRestartApproval).
                ...(writeAfterReviewGateOrigin
                    ? { approvedRestartGate: 'restart-review-cycle' as const, originReviewType: writeAfterReviewGateOrigin,
                        approvedRestartCommand: buildPassedOriginRestartCommand(writeAfterReviewGateOrigin, true) }
                    : { approvedRestartGate: 'restart-coherent-cycle' as const, approvedRestartCommand: scopeCoherentRestartCommand })
            }
            : null,
        workspaceRefreshRecovery: scopeChangeAfterReviewRecovery ?? (pendingPreflightRefresh ? {
            ...pendingPreflightRefresh,
            get command() { return workspaceRefreshCommands[pendingPreflightRefresh.nextGate]; },
            get operation() {
                const gate = pendingPreflightRefresh.nextGate;
                if (gate === 'handshake-diagnostics' || gate === 'shell-smoke-preflight') {
                    return { operation_id: gate, arguments: diagnosticArguments };
                }
                const args = gate === 'classify-change' ? readWorkspaceRefreshInvocation().arguments : null;
                return args ? { operation_id: 'classify-change' as const, arguments: args } : null;
            }
        } : null),
        failedReviewRemediation: failedCurrentReviewStateForPreflight && isTaskQueueActiveStatus(taskEntry?.status ?? null)
            ? {
                reviewType: failedCurrentReviewStateForPreflight.reviewType,
                verdictToken:
                    failedCurrentReviewStateForPreflight.verdictToken
                    || failedCurrentReviewStateForPreflight.failToken
                    || 'FAILED',
                expandedNonTestFiles: failedReviewRemediationExpandedNonTestFiles,
                closedCycleRestart: reviewGateAlreadyPassed || closedReviewCycleBoundary
                    ? {
                        boundary: closedReviewCycleBoundary?.event_type ?? 'REVIEW_GATE_PASSED',
                        requiresApproval: reviewGateAlreadyPassed && !preGuardWorkspaceReadiness.ready,
                        command: scopeCoherentRestartCommand
                    }
                    : null,
                restartReviewCycleCommand: buildRestartReviewCycleCommand(
                    repoRoot,
                    cliPrefix,
                    taskId,
                    restartTaskIntent,
                    preflightCommandPath,
                    taskModePath,
                    [
                        ...failedReviewIgnoredRemediationChangedFiles,
                        ...(getPreflightRefreshCommandChangedFiles({
                            repoRoot, preflight, taskMode,
                            includeFullFailedReviewRemediationScope: true,
                            workspaceSnapshotRequest,
                            fallbackChangedFiles: preGuardWorkspaceReadiness.currentChangedFiles
                                ?? getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
                        }) ?? []).filter((changedFile) => getTaskManualValidationBoundaryFiles(taskId, [changedFile]).length === 0)
                    ],
                    {
                        reviewType: failedCurrentReviewStateForPreflight.reviewType
                    }
                )
            }
            : null,
        coherentCycleReadiness,
        interruptedReviewRestartCommand: coherentCycleReadiness.reviewRestartOrigin
            ? buildPassedOriginRestartCommand(coherentCycleReadiness.reviewRestartOrigin, false) : undefined,
        navigatorCommand,
        postPreflightRulePack: {
            stage: resolveRulePackStage(rulePack),
            ready: postPreflightRulePackReadiness.ready,
            reason: postPreflightRulePackReadiness.reason,
            canBind: postPreflightRulePackReadiness.rebind?.can_bind === true,
            rebindReason: postPreflightRulePackReadiness.rebind?.reason,
            loadCommand: buildPostPreflightRulePackCommandForFiles(
                repoRoot,
                cliPrefix,
                taskId,
                getPostPreflightRuleFileNames(preflight, taskMode),
                taskModePath,
                preflightCommandPath,
                rulePackCommandPath
            ),
            ...(() => {
                const bind = buildPostPreflightRulePackBindInvocation(repoRoot, cliPrefix, taskId, taskModePath,
                    preflightCommandPath, rulePackCommandPath);
                return { bindCommand: bind.command, bindArguments: bind.arguments };
            })()
        },
        optionalSkillActivation: pendingOptionalSkillActivation
    });
    const preGuardDecision = selectProjectedDecisionRoute('pre-guard', 'normal', preGuardRoute);
    if (preGuardDecision) {
        const qualityChecklist = preGuardDecision.nextGate === 'classify-change' && qualityChecklistReadiness
            ? buildNextStepQualityChecklistSummary(
                markQualityChecklistReadinessStaleForWorkspace(qualityChecklistReadiness, preGuardDecision.reason)
            ) : resultBase.qualityChecklist;
        return buildDecisionRouteResult(preGuardDecision, { qualityChecklist });
    }

    const scopeBudgetGuardResolution = resolveNextStepGuardDecisionWithWorkflowConfigBoundary({
        readEvaluation: () => readScopeBudgetGuardEvaluation(
            repoRoot,
            preflight,
            profileSummary,
            requiredReviewTypes
        ),
        resolveDecisionRoute: (evaluation) => resolveScopeBudgetGuardDecisionRoute({
            evaluation,
            guardReason: evaluation?.should_block
                ? sanitizeScopeBudgetGuardSummary(evaluation)
                : null,
            materializeLatch: () => runScopeBudgetSplitLatchEffect(effects, context, evaluation!),
            formatArtifactPath: (artifactPath) => toRepoDisplayPath(repoRoot, artifactPath),
            presentArtifacts: coreArtifacts.present
        }),
        buildWorkflowConfigValidationRoute: (error) => ({
            status: 'BLOCKED',
            nextGate: 'workflow-config-validation',
            title: 'Validate workflow configuration before continuing.',
            reason: error instanceof Error ? error.message : String(error),
            commands: [
                buildCommand(
                    'Validate workflow config',
                    `${cliPrefix} workflow validate --target-root "."`
                )
            ]
        })
    });
    resultBase.warnings.push(...scopeBudgetGuardResolution.warnings);
    const scopeBudgetEffectRoute = buildPendingNextStepEffectRoute({
        effects,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        taskId,
        cliPrefix
    });
    const scopeBudgetDecision = selectProjectedDecisionRoute(
        'scope-budget-guard',
        scopeBudgetGuardResolution.kind,
        scopeBudgetEffectRoute ?? scopeBudgetGuardResolution.route
    );
    if (scopeBudgetDecision) {
        return buildDecisionRouteResult(scopeBudgetDecision);
    }

    // An authenticated fix_now failure on the unchanged reviewed tree needs a fix before anything else. Recording
    // that failure can change the canonical validation obligations, so the quality checklist and the review context
    // look stale; refreshing them on unchanged code would only lead to a new reviewer for the same defect. The
    // refresh is postponed, not skipped: the fix changes the workspace, which reopens preflight, compile, the
    // checklist and the review context before the failed lane is reviewed again.
    const unchangedScopeFixNowState = preflight && preflightSha256 && strictPreGuardWorkspaceReadiness.ready
        ? resolveUnchangedScopeFixNowRemediationState({
            repoRoot, taskId, preflightSha256, reviewStates, preferredReviewType: reviewLaunchPlan.next_review_type
        }) ?? (remediationOwner?.source === 'rebuilt-context' ? remediationOwner.state : null)
        : null;
    const unchangedScopeFixNowRoute: NextStepDecisionRoutePayload | null = unchangedScopeFixNowState
        ? buildFailedReviewImplementationRoute({
            reviewType: unchangedScopeFixNowState.reviewType,
            verdictToken: unchangedScopeFixNowState.verdictToken || unchangedScopeFixNowState.failToken || 'FAILED',
            downstreamReviewTypes: getDownstreamReviewTypesFor(
                unchangedScopeFixNowState.reviewType,
                requiredReviewTypes,
                summary.required_reviews,
                reviewPolicy.mode,
                reviewDependencyGraph
            ),
            rerunNavigator: buildCommand('Rerun navigator after fixing implementation', navigatorCommand),
            postponedRefresh: 'The reviewed code is unchanged, so quality-checklist and review-context refreshes wait '
                + 'until the fix; they run again with the refreshed preflight and compile before the re-review.'
                + (taskMode ? buildTaskRepairScopeHint(repoRoot, cliPrefix, taskId, taskMode,
                    String(preflight?.detection_source), preflightSha256, null) : '')
        })
        : null;
    const readCurrentLaneLaunch = (reviewType: string) => {
        const state = reviewStates.find(candidate => candidate.reviewType === reviewType);
        return state?.contextExists && state.contextCurrent
            ? getCurrentReviewerLaunchArtifactEvidenceForInvocation(repoRoot, eventsRoot, taskId, state)
            : null;
    };
    const pendingSiblingReturn = unchangedScopeFixNowState
        ? selectReturnedParallelReviewLane(reviewLaunchPlan, requiredReviewTypes, unchangedScopeFixNowState.reviewType,
            reviewerLaneRequest, reviewType => {
            const state = reviewStates.find(candidate => candidate.reviewType === reviewType);
            if (!state || state.failed || reviewStateHasCurrentRecordedEvidence(repoRoot, eventsRoot, taskId, state)) return false;
            const launch = readCurrentLaneLaunch(reviewType);
            return (launch?.state === 'delegation_started' || launch?.state === 'launched'
                || launch?.state === 'completion_recovery')
                && Boolean(launch.reviewOutputPath && fileExists(launch.reviewOutputPath));
        })
        : undefined;
    const returnedSibling = pendingSiblingReturn && isGatePassed(summary, 'compile-gate')
        && !coherentCycleReadiness.compilePassBeforePreflight
        && readCompileReadiness(repoRoot, reviewsRoot, eventsRoot, taskId, preflightPath, workspaceSnapshotRequest).ready
        ? pendingSiblingReturn : undefined;

    let lostCurrentResultReviewTypes: readonly string[] = [];
    const reviewCycleGuardResolution = resolveNextStepGuardDecisionWithWorkflowConfigBoundary({
        readEvaluation: () => {
            const guardRead = readReviewCycleGuardEvaluation(repoRoot, eventsRoot, taskId);
            strictDecompositionGuardRead = guardRead;
            lostCurrentResultReviewTypes = guardRead.lostCurrentResultReviewTypes ?? [];
            return guardRead;
        },
        // The report of an already-started lane on the unchanged, compiled scope is recorded in its own cycle first;
        // the guard is evaluated again on the next navigation, before the failed lane's fix. Damaged history still stops.
        resolveDecisionRoute: ({ evaluation, latestFailedReview }) => returnedSibling
            && !evaluation.violations.some(violation => violation.metric === 'timeline_integrity')
            ? { route: null, warnings: [] } : resolveReviewCycleGuardDecisionRoute({
            evaluation,
            taskResetPreviewCommand: `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`,
            getPendingRequiredReviewTypes: () => requiredReviewTypes.filter((reviewType) => {
                const state = reviewStates.find((candidate) => candidate.reviewType === reviewType);
                return !state || !reviewSatisfiedForCloseout(state);
            }),
            assessContinuation: (pendingReviewTypes) => assessReviewCycleContinuationEvidence({
                repoRoot,
                reviewsRoot,
                eventsRoot,
                taskId,
                evaluation: evaluation!,
                reviewPhase: {
                    required_review_types: requiredReviewTypes,
                    pending_required_review_types: pendingReviewTypes
                }
            }),
            buildOperatorBlock: () => buildReviewCycleOperatorBlock(
                evaluation!,
                latestFailedReview,
                { cliPrefix, taskId, repoRoot, eventsRoot, reviewsRoot }
            ),
            materializeLatch: () => runReviewCycleSplitLatchEffect(effects, context, evaluation!, latestFailedReview),
            materializeAutoSplitPrompt: (latchResult) => runReviewCycleAutoSplitPromptEffect(effects, context, {
                evaluation: evaluation!, latestFailedReview, latchResult, fullSuiteCommand: fullSuiteConfig.command
            }),
            buildContinuationCommand: () => buildReviewCycleContinuationCommand(
                cliPrefix,
                taskId,
                evaluation!
            ),
            buildSplitDecisionCommand: () => buildReviewCycleSplitDecisionCommand(
                repoRoot,
                cliPrefix,
                taskId,
                evaluation!,
                preflightPath
            ),
            formatArtifactPath: (artifactPath) => toRepoDisplayPath(repoRoot, artifactPath),
            presentArtifacts: coreArtifacts.present,
            defaultMissingArtifacts: resultBase.missingArtifacts
        }),
        buildWorkflowConfigValidationRoute: (error) => ({
            status: 'BLOCKED',
            nextGate: 'workflow-config-validation',
            title: 'Validate workflow configuration before continuing.',
            reason: error instanceof Error ? error.message : String(error),
            commands: [
                buildCommand(
                    'Validate workflow config',
                    `${cliPrefix} workflow validate --target-root "."`
                )
            ]
        })
    });
    resultBase.warnings.push(...reviewCycleGuardResolution.warnings);
    const reviewCycleEffectRoute = buildPendingNextStepEffectRoute({
        effects,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        taskId,
        cliPrefix
    });
    const reviewCycleDecision = selectProjectedDecisionRoute(
        'review-cycle-guard',
        reviewCycleGuardResolution.kind,
        reviewCycleEffectRoute ?? reviewCycleGuardResolution.route
    );
    if (reviewCycleDecision) {
        return buildDecisionRouteResult(reviewCycleDecision);
    }
    // The current result of a lane the task relies on lost its immutable report or receipt snapshot: that is lost
    // evidence of this review only, recovered by Garda through the evidence-only restart, never a task reset.
    const incompleteReview = reviewStates.some(state => !state.ready);
    const invalidatedReviewTypes = incompleteReview || lostCurrentResultReviewTypes.length
        ? collectUnpassedRestartInvalidatedReviewTypes({ reviewsRoot, taskId, requiredReviewTypes }) : [];
    const lostRecordedReviewTypes = incompleteReview
        ? collectLostRecordedReviewEvidenceTypes({ repoRoot, reviewsRoot, taskId }).filter(reviewType => {
            // A complete-looking receipt with invalid provenance must reach the existing trust check. If its
            // provenance is valid, changed recorded bytes are still lost evidence and must trigger recovery.
            const state = reviewStates.find(candidate => candidate.reviewType === reviewType);
            return !state || !state.ready || reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, state);
        }) : [];
    const lostHistoryReviewType = requiredReviewTypes.find(reviewType => !invalidatedReviewTypes.includes(reviewType)
        && (lostCurrentResultReviewTypes.includes(reviewType) || lostRecordedReviewTypes.includes(reviewType)));
    if (lostHistoryReviewType && preflight) {
        const lostHistoryTaskIntent = restartTaskIntent;
        const lostHistoryRoute = finalizeReviewEvidenceOnlyRestartRoute({
            status: 'BLOCKED' as const,
            nextGate: 'restart-review-cycle',
            title: `Recover lost '${lostHistoryReviewType}' review history evidence.`,
            reason: `The current recorded '${lostHistoryReviewType}' result lost its review report, receipt or validation evidence. `
                + `It counts toward the review-cycle guard from its signed verdict, and only the '${lostHistoryReviewType}' review `
                + 'whose evidence was lost repeats. Do not reconstruct the snapshot by hand.',
            commands: [buildCommand('Recover lost review evidence', buildRestartReviewCycleCommand(
                repoRoot, cliPrefix, taskId, lostHistoryTaskIntent, preflightCommandPath, taskModePath, [],
                { includeChangedFileScope: false, reviewType: lostHistoryReviewType, reviewEvidenceOnly: true }
            ))]
        }, () => ({
            repoRoot, reviewsRoot, eventsRoot, taskId, reviewType: lostHistoryReviewType, preflightPath, taskMode,
            workspaceSnapshotRequest, preflight: preflight as Record<string, unknown>, requiredReviewTypes,
            dependencyGraph: reviewDependencyGraph,
            ordinaryRestart: buildCommand('Restart review cycle', buildRestartReviewCycleCommand(
                repoRoot, cliPrefix, taskId, lostHistoryTaskIntent, preflightCommandPath, taskModePath, [],
                { reviewType: lostHistoryReviewType }
            ))
        }));
        if (lostHistoryRoute) return buildDecisionRouteResult(lostHistoryRoute);
    }

    // A re-decision waits for the already-started lane's report like the review-cycle guard above.
    const strictDecompositionBlock = returnedSibling ? null : buildStrictDecompositionContinuationBlock();
    const strictDecompositionDecision = selectProjectedDecisionRoute(
        'strict-decomposition',
        'split',
        strictDecompositionBlock
    );
    if (strictDecompositionDecision) {
        return buildDecisionRouteResult(strictDecompositionDecision);
    }

    selectProjectedDecisionRoute('optional-skill-activation', 'normal', null);

    const fullSuiteCommand = `${cliPrefix} gate task-test-validation --task-id "${taskId}" --preflight-path "${preflightCommandPath}" --repo-root "."`;
    let auditedNoOpState: {
        required: boolean;
        passed: boolean;
        evidenceStatus: string;
        command: string;
    } | null = null;
    const resolveAuditedNoOpState = () => {
        if (!auditedNoOpState) {
            const required = preflightRequiresAuditedNoOp(preflight);
            const evidence = required
                ? getNoOpEvidence(repoRoot, taskId, '', preflightCommandPath)
                : null;
            auditedNoOpState = {
                required,
                passed: evidence?.evidence_status === 'PASS'
                    && !!getCurrentNoOpEventSha256(repoRoot, taskId, evidence, eventsRoot),
                evidenceStatus: evidence?.evidence_status || 'EVIDENCE_FILE_MISSING',
                command: auditedNoOpCommand
            };
        }
        return auditedNoOpState;
    };
    if (preflight?.detection_source === 'git_staged_only' && zeroDiffAuditPolicyCurrent
        && preflightRequiresAuditedNoOp(preflight) && preflightWorkspaceReadiness.ready
        && isPlainRecord(preflight.triggers)
        && preflight.triggers.zero_diff_review_policy_refresh_allowed === true
        && !resolveAuditedNoOpState().passed) {
        return buildDecisionRouteResult({
            status: 'BLOCKED', nextGate: 'record-no-op',
            title: 'Bind the refreshed zero-diff audit policy.',
            reason: 'The authenticated staged audit policy is current. Bind a native no-op to its new preflight hash before continuing closeout.',
            commands: [{ label: 'Bind current audited no-op', command: auditedNoOpCommand }]
        });
    }
    const changedTestsScope = Array.isArray(preflight?.changed_files) ? preflight.changed_files.map(String) : [];
    const fullSuiteSelectionRequired = fullSuiteConfig.enabled && !fullSuiteExemption.applies;
    const failureArtifact = readinessArtifacts.fullSuiteValidation;
    const fullSuiteEnvironmentFailure = fullSuiteReadiness.currentRunFailed && failureArtifact?.status === 'FAILED'
        && isValidationEnvironmentFailure(failureArtifact.timed_out, [
            ...(Array.isArray(failureArtifact.failure_chunks) ? failureArtifact.failure_chunks.flat(1) : []),
            ...(Array.isArray(failureArtifact.violations) ? failureArtifact.violations : [])
        ]);
    // Only an authenticated latest refusal of exactly this artifact proves the command never ran.
    const refusedExecution = !!failureArtifact && !fullSuiteFailureExecuted(failureArtifact)
        && isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(taskEventsPath, taskId).status)
        && (() => {
            const latest = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(taskEventsPath)).reverse()
                .find(entry => entry.record?.actor === 'gate' && /^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u.test(String(entry.record.event_type)))?.record;
            const artifactSha256 = summary.evidence.find(artifact => artifact.kind === 'full-suite-validation')?.sha256;
            return latest?.event_type === 'FULL_SUITE_VALIDATION_FAILED' && latest.outcome === 'FAIL'
                && isPlainRecord(latest.details) && !fullSuiteFailureExecuted(latest.details)
                && !!artifactSha256 && latest.details.artifact_sha256 === artifactSha256;
        })();
    const previousSelection = taskFullSuite.selection.status === 'stale' ? taskFullSuite.selection.previousSelection : undefined;
    const selectedPlan = taskFullSuite.selection.plan ?? previousSelection?.plan;
    const changedTests = fullSuiteSelectionRequired ? getChangedTestPaths(repoRoot, changedTestsScope,
        selectedPlan?.targets.map(target => target.path), selectedPlan?.support.map(item => item.path)) : [];
    const selectionPolicy = isPlainRecord(workflowConfigRecord?.task_test_selection)
        ? workflowConfigRecord.task_test_selection : null;
    const requireSelectionConfirmation = selectionPolicy?.require_operator_confirmation === true;
    const recordedFailureRecheck = preflight && classifiedPreflightSha256 === preflightSha256
        && isPlainRecord(preflight.triggers) && preflight.triggers.recorded_failure_recheck === true
        ? readPreflightRecordedFailureRecheck(preflight) : null;
    const configuredTaskTestCommand = loadFullSuiteValidationConfig(repoRoot).command;
    // The selection is bound to its preflight and target bytes, so a restart's refresh expires it. When this task's
    // earlier authenticated selection still covers every changed test, offer it for an explicit re-confirmation.
    const buildSelectionProposal = (narrowFrom?: string) => {
        const recordedCommand = narrowFrom ? undefined : recordedFailureRecheck?.command;
        const proposal = buildTaskTestSelectionPrefill({ changedTests, carriedTargets: taskFullSuite.selection.targets,
            recordedTargets: recordedFailureRecheck?.targets ?? [], selectedPlan, previous: previousSelection, recordedCommand,
            recordedDeclaration: narrowFrom ? undefined : recordedFailureRecheck?.declaration, narrowFrom });
        const declaration = proposal.declaration ?? (proposal.mappingRequired.length ? { targets: [] } : undefined);
        return { ...proposal, declaration, command: buildTaskTestSelectionCommand(cliPrefix, taskId,
            proposal.focusedTargets, requireSelectionConfirmation, recordedCommand, proposal.previous, declaration) };
    };
    const selectionPrefill = buildSelectionProposal();
    const selectionRouteOptions = {
        testSelectionViolations: taskFullSuite.selection.status === 'stale'
            ? [taskFullSuite.selection.reason || STALE_TASK_TEST_SELECTION] : taskFullSuite.selection.status === 'missing'
                ? [MISSING_TASK_TEST_SELECTION] : [],
        testSelectionCommand: selectionPrefill.command,
        testSelectionDeclaration: selectionPrefill.declaration,
        testSelectionMappingRequired: selectionPrefill.mappingRequired,
        ...(selectionPrefill.previous ? { testSelectionReconfirmsPrevious: true } : {}),
        // Printed as a reference only while this task's own selection is current; otherwise it may be another task's.
        ...(taskFullSuite.selectionCurrent ? { testSelectionReferenceCommand: configuredTaskTestCommand } : {}),
        testSelectionRequiresConfirmation: requireSelectionConfirmation
    };
    const selectedProjectCommand = taskFullSuite.selectionCurrent && changedTests.length > 0
        && taskFullSuite.selection.command === configuredTaskTestCommand;
    const fullSuiteRepairTaskCommand =
        `${cliPrefix} gate materialize-full-suite-repair-task --task-id "${taskId}" --preflight-path "${preflightCommandPath}" --full-suite-artifact-path "${toRepoDisplayPath(repoRoot, readinessArtifacts.paths.fullSuiteValidationPath)}" --repo-root "."`;
    const restoredOutOfScopeRepair = failureArtifact && fullSuiteReadiness.artifactMatchesCycleAndConfig
        && isRestoredFullSuiteRepairParent({ repoRoot, reviewsRoot, eventsRoot, taskId,
            fullSuiteArtifactPath: readinessArtifacts.paths.fullSuiteValidationPath, artifact: failureArtifact });
    const recordedFailures = fullSuiteSelectionRequired && taskFullSuite.selectionCurrent
        ? readRecordedOutOfScopeFailures(repoRoot, taskId) : [];
    // Run a corrected test path first: its result shows whether the recorded failure needs a follow-up at all.
    const correctedTestRunPending = recordedFailureAwaitsCorrectedRun(repoRoot, taskId, recordedFailures);
    const pendingFailureFollowUp = recordedFailures.length && !selectionRouteOptions.testSelectionViolations.length
        && !correctedTestRunPending && recordedOutOfScopeFollowUpViolations(repoRoot, taskId).length;
    const followUpCommand = buildFollowUpMaterializationCommand('Materialize recorded failure follow-up', cliPrefix, {
        task_id: taskId, review_type: 'recorded-out-of-scope', review_types: [], disposition_artifact_path: null,
        receipt_path: null, artifact_path: null, reviews_root: null
    });
    // A failed project command (including old evidence without attribution) can be replaced by
    // a task selection. Once narrowed, a failure of the selected task tests needs normal repair.
    // A selected target takes priority even when a wider command also failed elsewhere.
    const executedFailure = failureArtifact?.status === 'FAILED' && fullSuiteReadiness.artifactMatchesCycleAndConfig
        && !fullSuiteRecovery.timeoutRepairTaskMaterialized && !refusedExecution;
    const fixSelectedTest = executedFailure && failureArtifact.in_scope_failure_detected === true
        && !failureArtifact.timed_out && !restoredOutOfScopeRepair;
    const scopeRepairHint = fixSelectedTest && taskMode && !reviewGateAlreadyPassed
        && !findOtherActiveImplementationOwners(repoRoot, taskId, taskEntries).length
        ? buildTaskRepairScopeHint(repoRoot, cliPrefix, taskId, taskMode, String(preflight?.detection_source), preflightSha256,
            failureArtifact) : '';
    const taskRepairCommand = fixSelectedTest ? undefined : fullSuiteRepairTaskCommand;
    const reselectCommand = fixSelectedTest ? undefined : selectionRouteOptions.testSelectionCommand;
    const broadFailure = executedFailure && !fixSelectedTest
        && (failureArtifact.command === configuredTaskTestCommand
            || (!recordedFailures.length && (isBlockingOutOfScopeFullSuiteFailure(failureArtifact)
                || failureArtifact.out_of_scope_failure_detected === true)));
    const narrowedSelection = broadFailure && !pendingFailureFollowUp
        ? buildSelectionProposal(typeof failureArtifact?.command === 'string' ? failureArtifact.command : configuredTaskTestCommand) : null;
    const routeOutsideFailure = !fixSelectedTest && (pendingFailureFollowUp || broadFailure);
    const widenChangedFiles = routeOutsideFailure ? getPreflightRefreshCommandChangedFiles({
        repoRoot, preflight, taskMode, workspaceSnapshotRequest, fallbackChangedFiles: changedTestsScope
    }) : undefined;
    // The restart admits every replayed changed file outside the entry plan as an added file and requires the approval
    // to name each one, so the printed command lists them next to the repair placeholder.
    const enteredPlan = new Set(widenChangedFiles?.length ? getTaskModePlannedChangedFiles(taskMode) : []);
    const outOfScopeFailure = routeOutsideFailure
        ? {
            refs: Array.isArray(failureArtifact?.out_of_scope_failure_refs)
                ? failureArtifact.out_of_scope_failure_refs.map(String)
                : [],
            repairCommand: fullSuiteRepairTaskCommand,
            ...(narrowedSelection ? { narrowCommand: narrowedSelection.command, narrowDeclaration: narrowedSelection.declaration,
                narrowMappingRequired: narrowedSelection.mappingRequired } : {}),
            followUpCommand,
            referenceCommand: configuredTaskTestCommand,
            failedCommand: typeof failureArtifact?.command === 'string' ? failureArtifact.command : undefined,
            ...(restoredOutOfScopeRepair ? { restoredRepairValidationCommand: fullSuiteCommand } : {}),
            widenScopeCommand: buildCoherentCycleRestartCommand(repoRoot, taskId, preflightCommandPath, taskModePath, null, null, {
                plannedScopeExpansion: [...(widenChangedFiles ?? []).filter(file => !enteredPlan.has(file)),
                    '<operator-approved repair source path>'],
                operatorStatedTaskIntentChange: true,
                requiresOperatorConfirmation: taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true,
                changedFiles: widenChangedFiles,
                requiresReviewRestartApproval: reviewGateAlreadyPassed && !preGuardWorkspaceReadiness.ready
            })
        } : null;
    const fullSuiteRunMarkerRecoveryCommand =
            `${cliPrefix} gate full-suite-run-marker-recovery --task-id "${taskId}" --preflight-path "${preflightCommandPath}" --repo-root "."`;
    const fullSuiteRunMarkerCleanupCommand =
            `${cliPrefix} gate full-suite-run-marker-recovery --task-id "${taskId}" --preflight-path "${preflightCommandPath}" --clear-dead-marker --operator-confirmed yes --repo-root "."`;
    const fullSuiteMarkerRouting = {
        runMarkerRecoveryCommand: fullSuiteRunMarkerRecoveryCommand,
        runMarkerCleanupCommand: fullSuiteRunMarkerCleanupCommand,
        interruptedRun: fullSuiteRecovery.interruptedRun,
        unresolvedRunMarkerPath: fullSuiteRecovery.unresolvedRunMarkerPath,
        commandText: fullSuiteConfig.command, command: fullSuiteCommand,
        timeoutForecastLine: taskFullSuite.timeoutForecastLine, navigatorCommand
    };
    const resolveUntypedFullSuiteLifecycleRoute = (nextReviewType: string | null) => {
        return resolveFullSuiteDecisionRoute({
            enabled: fullSuiteConfig.enabled,
            placement: fullSuiteConfig.placement,
            notRequiredForCurrentScope: fullSuiteExemption.applies,
            gateStatus: fullSuiteReadiness.gateStatus,
            gatePassed: fullSuiteReadiness.gatePassed,
            executionIntegrityViolations: taskFullSuite.selectionCurrent && readinessArtifacts.fullSuiteValidation
                ? fullSuiteReadiness.processViolations : [],
            timeoutBlockerExhausted: fullSuiteRecovery.timeoutBlockerExhausted,
            timeoutRepairTaskProposal: fullSuiteRecovery.timeoutRepairTaskProposal.summary,
            repeatedTimeoutBlockerAnalysis: fullSuiteRecovery.timeoutRepairTaskProposal.repeatedBlockerAnalysis,
            timeoutRepairTaskCommand: fullSuiteRecovery.timeoutRepairTaskProposal.suggestedTaskId
                ? fullSuiteRepairTaskCommand
                : null,
            timeoutRepairTaskMaterialized: fullSuiteRecovery.timeoutRepairTaskMaterialized,
            taskRepairCommand, scopeRepairHint,
            timedOutRetryAvailable: fullSuiteRecovery.timedOutRetryAvailable,
            transientRetryEvidenceAvailable: fullSuiteRecovery.manualRetryEvidence.available,
            transientRetryEvidenceReason: fullSuiteRecovery.manualRetryEvidence.reason,
            environmentFailure: fullSuiteEnvironmentFailure,
            targetedDiagnosticRetryAvailable: fullSuiteRecovery.targetedDiagnosticEvidence.available,
            targetedDiagnosticRetryReason: fullSuiteRecovery.targetedDiagnosticEvidence.reason,
            configPath: fullSuiteSummary.config_path,
            ...fullSuiteMarkerRouting,
            ...selectionRouteOptions,
            ...(selectedProjectCommand || fullSuiteReadiness.gateStatus === 'FAIL'
                ? { testSelectionReselectCommand: reselectCommand } : {}),
            outOfScopeFailure,
            nextReviewType
        });
    };
    // Only the first run of the recorded selection for this cycle is mechanical. Choosing the tests, retrying after a
    // failure or timeout, and recovering an interrupted run need the agent's judgment and stay stops. A null gate status
    // also covers a current-cycle artifact rejected for process-evidence violations: its rerun is an agent recovery.
    // An artifact of an earlier cycle is no run of this cycle, so the first run of a rework cycle stays mechanical.
    const firstTaskTestRunIsMechanical = taskFullSuite.selectionCurrent
        && fullSuiteReadiness.gateStatus === null
        && !(fullSuiteReadiness.artifactMatchesCycle && readinessArtifacts.fullSuiteValidation && fullSuiteReadiness.processViolations.length)
        && !fullSuiteRecovery.interruptedRun && !fullSuiteRecovery.unresolvedRunMarkerPath;
    const reportSelection = firstTaskTestRunIsMechanical && !recordedFailureRecheck && !recordedFailures.length
        && !selectionRouteOptions.testSelectionViolations.length && taskFullSuite.selection.plan && !fullSuiteConfig.report_files?.length
        ? caseReportSelection(cliPrefix, taskId, taskFullSuite.selection.plan, requireSelectionConfirmation, fullSuiteCommand) : null;
    const resolveFullSuiteLifecycleRoute = (nextReviewType = reviewLaunchPlan.next_review_type) => {
        const route = resolveUntypedFullSuiteLifecycleRoute(nextReviewType);
        if (reportSelection && route?.nextGate === 'full-suite-validation' && route.commands[0]?.command === fullSuiteCommand) {
            if (reportSelection.route) return reportSelection.route;
            route.reason += ' ' + reportSelection.summary;
        }
        if (route?.commands.length === 1 && route.commands[0].command === fullSuiteCommand && firstTaskTestRunIsMechanical) {
            attachNextStepCommandExecution(route.commands[0], 'mechanical', {
                operation_id: 'task-test-validation',
                arguments: { task_id: taskId, preflight_path: preflightCommandPath }
            });
        }
        return route;
    };
    let qualityChecklistInvocation: ReturnType<typeof buildQualityChecklistInvocation> | null = null;
    const readQualityChecklistInvocation = () => qualityChecklistInvocation ??= buildQualityChecklistInvocation(repoRoot,
        cliPrefix, taskId, preflightCommandPath, taskModePath, qualityChecklistReadiness?.answersTemplatePath);
    const validationDecisionRoute = resolveValidationDecisionRoute({
        returnedSibling, auditedNoOpRebindRoute, unchangedScopeFixNowRoute,
        resolveDeclaredValidationRoute: () => resolveDeclaredValidationDecisionRoute({
            readiness: qualityChecklistReadiness, cliPrefix, taskId, preflightPath: preflightCommandPath,
            readRetryNavigatorCommand: () => navigatorCommand + (path.relative(resolveEventsRoot(repoRoot), eventsRoot)
                ? ` --events-root ${quoteCommandValue(toRepoDisplayPath(repoRoot, eventsRoot))}` : ''),
            refreshPreflight: readWorkspaceRefreshInvocation,
            readRecordedInvocation: cases => readRecordedCaseInvocation(repoRoot, taskId, preflightPath, cases)
        }),
        get lifecycleGateIds() {
            return getActiveTaskLifecycleGateIds('validation', {
                // Required reviews still need current validation on audited zero-diff tasks.
                changes_exist: !fullSuiteExemption.zeroDiff,
                optional_quality_checks_enabled: qualityChecklistReadiness?.enabled === true,
                full_suite_after_compile_before_reviews:
                    fullSuiteConfig.enabled && fullSuiteConfig.placement === 'after_compile_before_reviews'
            });
        },
        // Checklist evidence still to be recorded: its selected focused cases run first, so it is recorded once.
        resolveChecklistFocusedRunRoute: () => {
            if (!qualityChecklistReadiness || qualityChecklistReadiness.enabled !== true || qualityChecklistReadiness.required !== true
                || (qualityChecklistReadiness.ready && qualityChecklistReadiness.evidenceStatus === 'current')) return null;
            const invocation = readQualityChecklistInvocation();
            return invocation.command
                ? resolveFocusedRunBeforeChecklistRoute({ phases: invocation.candidateValidationPhases, cliPrefix, taskId,
                    preflightPath: preflightCommandPath,
                    readRecordedInvocation: cases => readRecordedCaseInvocation(repoRoot, taskId, preflightPath, cases) })
                : null;
        },
        resolveQualityChecklistRoute: () => {
            if (!qualityChecklistReadiness || (qualityChecklistReadiness.ready && qualityChecklistReadiness.evidenceStatus === 'current'
                && qualityChecklistReadiness.validationPhases?.execution === 'OBSERVED')) return null;
            const invocation = readQualityChecklistInvocation();
            return resolveNextStepQualityChecklistRoute({
                enabled: qualityChecklistReadiness.enabled,
                required: qualityChecklistReadiness.required,
                ready: qualityChecklistReadiness.ready,
                status: qualityChecklistReadiness.status,
                reason: qualityChecklistReadiness.reason,
                actionRequiredSummary: qualityChecklistReadiness.actionRequiredSummary,
                pendingRuleIds: invocation.pendingRuleIds,
                answersTemplatePath: qualityChecklistReadiness.answersTemplatePath
                    ? toRepoDisplayPath(repoRoot, qualityChecklistReadiness.answersTemplatePath)
                    : null,
                command: invocation.command,
                commandArguments: invocation.arguments
            });
        },
        resolveBaselineOnlyPreImplementationRoute: () => recordedFailureRecheck ? null : buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix,
            defaultExecutionProvider,
            taskEntry,
            taskMode,
            preflight,
            auditedNoOpPassed: resolveAuditedNoOpState().passed,
            preflightCommandPath,
            rulePackCommandPath
        }),
        resolveTestFirstExpectedFailureRoute: () => buildTestFirstExpectedFailureRoute({
            rulePackCommandPath,
            repoRoot,
            reviewsRoot,
            eventsRoot,
            taskId,
            taskEntry,
            preflight,
            preflightPath,
            preflightCommandPath,
            cliPrefix,
            workspaceReady: preflightWorkspaceReadiness.ready,
            currentChangedFiles: preflightWorkspaceReadiness.currentChangedFiles,
            workspaceSnapshotRequest,
            refreshPreflight: readWorkspaceRefreshInvocation
        }),
        resolveCompileGateRoute: () => {
            const compile = readCompileRouteReadiness(context, {
                semanticReuseReason: semanticResumeReusable && semanticCycleResume.accepted_compile ? semanticCycleResume.reason : null,
                compilePassBeforePreflight: coherentCycleReadiness.compilePassBeforePreflight,
                workspaceSnapshotRequest
            });
            const compileGatePassed = compile.semanticReuse || isGatePassed(summary, 'compile-gate');
            const configuredCommand = isPlainRecord(workflowConfigRecord?.compile_gate) ? workflowConfigRecord.compile_gate.command : null;
            const warning = readBuildCoverageWarning(context, compile, {
                configuredCommand, compileGatePassed,
                taskTestCurrent: fullSuiteReadiness.selectedTestsAccepted,
                changedFiles: changedTestsScope, timeline: closeoutTimelineSnapshot
            });
            if (warning) resultBase.warnings.push(warning);
            return resolveCompileRoute(context, compile, {
                configuredCommand, compileGatePassed, executionProvider: defaultExecutionProvider,
                buildRefreshPreflightCommand: () => buildAuthenticatedScopeClassifyChangeCommand({
                    repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflightCommandPath, rulePackCommandPath,
                    includePlannedScope: false, taskIntent: classifyTaskIntent, taskQueueEntries: taskEntries,
                    changedFiles: getPreflightRefreshCommandChangedFiles({
                        repoRoot, preflight, taskMode, workspaceSnapshotRequest,
                        fallbackChangedFiles: preflightWorkspaceReadiness.currentChangedFiles
                            ?? getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
                    })
                })
            });
        },
        resolveAuditedNoOpState,
        resolveFullSuiteValidationRoute: resolveFullSuiteLifecycleRoute
    });
    const validationDecision = selectProjectedDecisionRoute(
        'validation',
        validationDecisionRoute?.nextGate === 'record-no-op' ? 'audited-no-op' : 'normal',
        validationDecisionRoute
    );
    if (validationDecision) {
        if (!unchangedScopeFixNowState || validationDecisionRoute !== unchangedScopeFixNowRoute) {
            return buildDecisionRouteResult(validationDecision);
        }
        const failedReviewType = unchangedScopeFixNowState.reviewType;
        return buildDecisionRouteResult(validationDecision, { review: {
            ...reviewSummary,
            launchable_review_types: [],
            blocked_review_lanes: reviewSummary.blocked_review_lanes.filter(lane => lane.review_type !== failedReviewType),
            failed_review_type: failedReviewType,
            next_review_type: failedReviewType,
            blocked_review_dependencies: []
        } });
    }
    const baselineCheckRoute = resolveBaselineCheckRoute({ repoRoot, taskId, taskTestValidationCommand: fullSuiteCommand, navigatorCommand });
    if (baselineCheckRoute) {
        // A declared baseline can require validation before the configured test checkpoint.
        const selection = baselineCheckRoute.nextGate === 'full-suite-validation' && fullSuiteSelectionRequired
            ? resolveTestSelectionRoute(selectionRouteOptions) : null;
        return buildDecisionRouteResult(selection ?? baselineCheckRoute);
    }

    const reviewBoundaryDecisionRoute = resolveFirstActiveTaskLifecycleGate(
        getActiveTaskLifecycleGateIds('review', {
            reviews_required: requiredReviewTypes.length > 0,
            full_suite_before_review_checkpoint:
                fullSuiteConfig.enabled && fullSuiteConfig.placement === 'before_test_review'
        }),
        { 'full-suite-validation': resolveFullSuiteLifecycleRoute }
    );
    const reviewBoundaryDecision = selectProjectedDecisionRoute(
        'review-boundary',
        'normal',
        reviewBoundaryDecisionRoute
    );
    if (reviewBoundaryDecision) {
        return buildDecisionRouteResult(reviewBoundaryDecision);
    }

    if (preflight && taskRequiresExpectedRed(repoRoot, taskId)) {
        try {
            // Lane resolution can throw too (no capable code/test lane); like other non-RED
            // errors it must reach the existing gate routes instead of crashing the navigator.
            const semanticLane = resolveValidationSemanticReviewLanes(
                preflight.effective_review_snapshot as EffectiveReviewSnapshot)[0];
            if (semanticLane) {
                resolveAuthoritativeReviewValidationObligations({ repoRoot, preflight, preflightPath,
                    taskModePath, reviewType: semanticLane });
            }
        } catch (error) {
            if (error instanceof ExpectedRedEvidenceError) {
                const green = error.needsGreen ? buildRetainedRedGreenCommands(repoRoot, taskId, preflightPath, cliPrefix,
                    preflightCommandPath, 'Record current task GREEN') : null;
                return buildDecisionRouteResult({
                    status: 'BLOCKED', nextGate: error.needsGreen ? 'run-intermediate-command' : 'test-first-expected-red-stale',
                    title: error.needsGreen ? 'Record current GREEN before reviewing the retained RED.'
                        : 'Retained expected-RED cannot support review; choose how to continue.',
                    reason: error.message + (green ? ` ${EXACT_RECORDED_COMMAND_GUIDANCE}` : ''),
                    commands: green ?? (error.needsGreen ? [buildCommand('Record current task GREEN',
                        `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(taskId)}`
                        + ' --command-source targeted-test --command "<task-test-command>"'
                        + ` --preflight-path ${quoteCommandValue(preflightCommandPath)} --repo-root "."`)] : buildStaleRedCommands(repoRoot, taskId, preflightPath, cliPrefix, preflightCommandPath))
                });
            }
            // Non-RED validation errors retain their existing gate recovery routes.
        }
    }

    const requiredValidationRoute = () => {
        if (!taskMode?.plan) return null;
        const taskTest = readinessArtifacts.fullSuiteValidation;
        const taskTestSha256 = fullSuiteReadiness.artifactSha256;
        const taskValidationErrors = requiredTaskValidationViolations({
            repoRoot, taskId, taskPlan: taskMode.plan as TaskModeArtifact['plan'], reviewsRoot, eventsRoot,
            preflightPath, preflightSha256,
            taskTestAttempt: typeof taskTest?.command === 'string' && typeof taskTestSha256 === 'string'
                ? { ...taskTestAttemptReference(taskTest.command, taskTestSha256, taskTest),
                    passed: fullSuiteReadiness.selectedTestsAccepted && taskTest.status === 'PASSED' }
                : null
        });
        if (taskValidationErrors.length) return buildRouteResult({
            ...resultBase, status: 'READY', nextGate: 'run-intermediate-command', title: 'Verify the required task validation.',
            review: { ...reviewSummary, launchable_review_types: [], next_review_type: null },
            reason: taskValidationErrors.join(' ') + ' Use the existing Garda validation commands with the current preflight; the plan is not a runner.',
            commands: []
        });
        return null;
    };
    if (reviewLaunchPlan.next_review_type) {
        const validationRoute = requiredValidationRoute();
        if (validationRoute) return validationRoute;
        // Rebind preserved lanes before preparing another reviewer: a later rebind changes
        // downstream inputs and would otherwise make that fresh review stale immediately.
        const dependencyRebindRoute = resolveDownstreamDependencyRebindDecisionRoute({
            repoRoot, eventsRoot, reviewsRoot, taskId, cliPrefix, preflight, preflightPath,
            preflightCommandPath, preflightSha256, taskMode, taskModePath, reviewGateAlreadyPassed,
            requiredReviewTypes, requiredReviews: summary.required_reviews, reviewPolicyMode: reviewPolicy.mode, reviewStates
        });
        if (dependencyRebindRoute) return buildDecisionRouteResult(dependencyRebindRoute);
        const reviewType = returnedSibling ?? selectParallelReviewLane(reviewLaunchPlan, reviewerLaneRequest, candidate => {
            const launch = readCurrentLaneLaunch(candidate);
            return launch?.state === 'delegation_started'
                && !(launch.reviewOutputPath && fileExists(launch.reviewOutputPath));
        }) ?? reviewLaunchPlan.next_review_type;
        const state = reviewStates.find((candidate) => candidate.reviewType === reviewType);
        const {
            reviewReuseRecorded, reviewEvidenceSatisfied, recordedEvidenceCurrent, invocationAttested, contextPrepared,
            launch: currentReviewerLaunchArtifactEvidence, scopedDiff, reviewerReadinessChain, readUpstreamRefusal
        } = readReviewLaneEvidence(context, { reviewType, state, isReviewSatisfied: reviewSatisfiedForCloseout });
        const dependencies = reviewLaunchPlan.blocked_review_lanes.find(lane => lane.review_type === reviewType)?.blocked_by ?? [];
        const reviewDepth = getEffectiveDepthForPostPreflightRules(preflight, taskMode);
        const resolveFindingsFollowUpRoute = (): NextStepDecisionRoutePayload | null => {
            const dispositionArtifactPath = state?.reviewFindingsDispositionArtifactPath
                || path.join(reviewsRoot, `${taskId}-${reviewType}-findings-disposition.json`);
            const followUpArtifactPath = state?.reviewFindingsFollowUpArtifactPath
                || dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
            return resolveFindingsFollowUpLifecycleRoute({
                reviewType,
                findingsDispositionReady: Boolean(
                    state?.reviewFindingsDisposition
                    && state.ready
                    && recordedEvidenceCurrent
                ),
                followUpCount: state?.reviewFindingsDisposition?.counts_by_action.create_follow_up || 0,
                followUpSatisfied: Boolean(state?.reviewFindingsFollowUpSatisfied),
                groupedByParent: state?.reviewFollowUpMaterializationMode === 'grouped_by_parent',
                validationArtifactDisplayPath: state?.reviewFindingsValidationArtifactPath
                    ? formatNextStepInlineValue(toRepoDisplayPath(repoRoot, state.reviewFindingsValidationArtifactPath))
                    : null,
                materializeFollowUpsCommand: buildFollowUpMaterializationCommand('Materialize review follow-up tasks', cliPrefix, {
                    task_id: taskId, review_type: reviewType, review_types: [],
                    disposition_artifact_path: toRepoDisplayPath(repoRoot, dispositionArtifactPath),
                    receipt_path: toRepoDisplayPath(repoRoot, state?.receiptPath || path.join(reviewsRoot, `${taskId}-${reviewType}-receipt.json`)),
                    artifact_path: toRepoDisplayPath(repoRoot, followUpArtifactPath), reviews_root: null
                })
            });
        };
        const resolveCurrentCycleReuseRoute = (): NextStepDecisionRoutePayload | null => (
            state
                ? resolveCurrentCycleReuseDecisionRoute(context, {
                    state,
                    launch: currentReviewerLaunchArtifactEvidence,
                    reviewDepth,
                    reviewReuseRecorded,
                    reviewEvidenceSatisfied,
                    invocationAttested,
                    contextPrepared,
                    scopedDiff,
                    reviewerReadinessChain
                }, {
                    reviewGatePass: latestReviewGatePassSequence,
                    compilePass: latestCompilePassSequence,
                    completionFailure: latestCompletionFailureSequence
                })
                : null
        );
        const resolveDependencyPreparationRoute = (): NextStepDecisionRoutePayload | null => {
            const refusal = readUpstreamRefusal();
            if (refusal) {
                const upstreamReviewType = refusal.upstreamReviewType;
                const taskIntent = restartTaskIntent;
                return finalizeReviewEvidenceOnlyRestartRoute({ status: 'BLOCKED', nextGate: 'restart-review-cycle',
                    title: `Recover lost '${upstreamReviewType}' reviewer evidence.`,
                    reason: `${refusal.refusal} The upstream gate still refuses these inputs. Repeat only '${upstreamReviewType}'.`,
                    commands: [buildCommand('Recover upstream review evidence', buildRestartReviewCycleCommand(
                        repoRoot, cliPrefix, taskId, taskIntent, preflightCommandPath, taskModePath, [],
                        { includeChangedFileScope: false, reviewType: upstreamReviewType, reviewEvidenceOnly: true }
                    ))] }, () => buildEvidenceOnlyRestartOptions(taskIntent, upstreamReviewType));
            }
            return resolveReviewLaunchableLanePreparationRoute({
                reviewPolicyMode: reviewPolicy.mode,
                reviewType,
                dependencies,
                dependencyDetails: dependencies.length > 0
                    ? describeBlockedReviewDependencies(dependencies, reviewStates)
                    : '',
                reviewerReadinessChain,
                reviewContextChain: '',
                scopedDiffReadiness: { ready: true, reason: '' },
                stateExists: true,
                contextExists: true,
                contextCurrent: true,
                contextDetailsSuffix: '',
                commands: {
                    finishUpstreamReview: buildCommand(
                        'Finish upstream review first',
                        navigatorCommand
                    ),
                    buildScopedDiff: buildCommand('Build scoped diff', navigatorCommand),
                    buildReviewContext: buildCommand('Build review context', navigatorCommand)
                }
            });
        };
        const buildEvidenceOnlyRestartOptions = (taskIntent: string, targetReviewType = reviewType) => ({
            repoRoot, reviewsRoot, eventsRoot, taskId, reviewType: targetReviewType, preflightPath, taskMode, workspaceSnapshotRequest,
            preflight: preflight as Record<string, unknown>,
            requiredReviewTypes,
            dependencyGraph: reviewDependencyGraph,
            ordinaryRestart: buildCommand('Restart review cycle', buildRestartReviewCycleCommand(
                repoRoot, cliPrefix, taskId, taskIntent, preflightCommandPath, taskModePath, [], { reviewType: targetReviewType }
            ))
        });
        const resolveFailedReviewDecisionRoute = (): NextStepDecisionRoutePayload | null => {
            if (!state?.failed) {
                return null;
            }
            const downstreamReviewTypes = getDownstreamReviewTypesFor(
                reviewType,
                requiredReviewTypes,
                summary.required_reviews,
                reviewPolicy.mode,
                reviewDependencyGraph
            );
            const reviewContextChain = buildReviewGateChainStatusSummary({
                repoRoot,
                eventsRoot,
                taskId,
                reviewType,
                edgeId: 'compile-to-review-context',
                reason: `latest compile evidence is current before rebuilding '${reviewType}' review context`,
                preflightPath: preflightCommandPath,
                reviewContextPath: state.contextPath ? toRepoDisplayPath(repoRoot, state.contextPath) : undefined,
                depth: reviewDepth
            });
            // Only a package whose current bytes no authenticated correction event records needs a reset: a review
            // restart cannot supersede it. A recorded package whose bound evidence drifted takes the restart route.
            if (state.failureKind === 'review-correction-full-review-required'
                && state.reviewOutputCorrectionArtifactPath && !state.reviewOutputCorrectionState
                && state.reviewOutputCorrectionPackageRecorded !== true) {
                return {
                    status: 'BLOCKED', nextGate: 'task-reset',
                    decision: 'operator',
                    title: 'Ask the operator to reset the task after corrupt review-output correction evidence.',
                    reason: `The review-output correction package is corrupt or unauthenticated: ${state.reviewOutputCorrectionArtifactPath}. `
                        + 'Preserve the rejected output, correction package and diagnostics for audit. Ask the operator to enable and perform audited task-reset, '
                        + 'then enter the task again for fresh ordered reviews. A review-only or coherent restart cannot recover this corrupt package; do not reconstruct it.',
                    commands: []
                };
            }
            if (state.failureKind === 'review-correction-full-review-required' && !state.reviewOutputCorrectionArtifactPath) {
                // A review-only restart cannot supersede a rejection whose authenticated correction package is lost.
                // A fresh coherent boundary creates ordered contexts without reconstructing that missing authority.
                return {
                    status: 'BLOCKED', nextGate: 'restart-coherent-cycle',
                    title: `Restart ordered reviews after losing the '${reviewType}' correction package.`,
                    reason: `${state.failureReason || 'The authenticated review-output correction package is missing.'} `
                        + 'Preserve the rejected output and diagnostics. Run restart-coherent-cycle for fresh ordered reviews; '
                        + 'do not reconstruct the missing correction package or repeat a review-only restart against the same rejected context.',
                    commands: [buildCommand('Restart coherent cycle', buildCoherentCycleRestartCommand(
                        repoRoot, taskId, preflightCommandPath, taskModePath, null, null,
                        { requiresOperatorConfirmation: taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true }
                    ))]
                };
            }
            return resolveFailedReviewRecoveryRoute(context, {
                state,
                launch: currentReviewerLaunchArtifactEvidence,
                reviewDepth,
                recordedEvidenceCurrent,
                contextPrepared,
                scopedDiffReadiness: scopedDiff.readiness,
                reviewerReadinessChain,
                reviewContextChain,
                downstreamReviewTypes
            }, {
                taskIntent: restartTaskIntent,
                navigatorCommand,
                buildScopedDiffCommand: scopedDiff.buildCommand,
                buildEvidenceOnlyRestartOptions: () => buildEvidenceOnlyRestartOptions(restartTaskIntent)
            });
        };
        const resolveContextPreparationRoute = (): NextStepDecisionRoutePayload | null => (
            resolveReviewContextPreparationRoute(context, {
                reviewType,
                state,
                contextPrepared,
                recordedContextSha256: contextRecoveryPins.get(reviewType),
                attemptPrepared: contextAttemptsPrepared.has(reviewType),
                reviewDepth,
                scopedDiff,
                reviewerReadinessChain
            }, {
                integrityStatus: summary.integrity_status,
                requiredReviewTypes,
                reviewPolicyMode: reviewPolicy.mode,
                taskIntent: restartTaskIntent,
                navigatorCommand,
                findFinishedReview: () => findFinishedReviewToRecord(context, { requiredReviewTypes, reviewStates }, reviewType),
                buildEvidenceOnlyRestartOptions: () => buildEvidenceOnlyRestartOptions(restartTaskIntent),
                buildCoherentRestartCommand: () => startupEvidenceRestartCommand(reviewGateAlreadyPassed)
            })
        );
        const resolveDelegatedReadinessDecisionRoute = (): NextStepDecisionRoutePayload | null => (
            state?.contextExists && state.contextCurrent && currentReviewerLaunchArtifactEvidence
                ? resolveReviewerLaunchRoute(context, {
                    state,
                    launch: currentReviewerLaunchArtifactEvidence,
                    reviewDepth,
                    reviewReuseRecorded,
                    reviewEvidenceSatisfied,
                    invocationAttested,
                    reviewerReadinessChain
                }, {
                    taskIntent: restartTaskIntent,
                    navigatorCommand,
                    buildEvidenceOnlyRestartOptions: targetReviewType =>
                        buildEvidenceOnlyRestartOptions(restartTaskIntent, targetReviewType)
                })
                : null
        );
        const activeReviewLifecycleDecisionRoute = resolveActiveReviewLifecycleDecisionRoute({
            resolveFindingsFollowUpRoute,
            resolveCurrentCycleReuseRoute,
            resolveDependencyPreparationRoute,
            resolveStrictSequentialUpstreamReuseRoute: () => resolveStrictSequentialUpstreamReuseDecisionRoute(context, {
                downstreamReviewType: reviewType,
                reviewDepth,
                requiredReviews: summary.required_reviews,
                reviewPolicyMode: reviewPolicy.mode,
                reviewStates,
                isReviewSatisfied: reviewSatisfiedForCloseout
            }),
            resolveFailedReviewRemediationRoute: resolveFailedReviewDecisionRoute,
            resolveContextPreparationRoute,
            resolveDelegatedReadinessRoute: resolveDelegatedReadinessDecisionRoute
        });
        const selectedActiveReviewDecision = selectProjectedDecisionRoute(
            'active-review',
            state?.failed ? 'failed-review' : 'normal',
            activeReviewLifecycleDecisionRoute
        );
        if (selectedActiveReviewDecision) {
            const semanticResumePrefix = semanticResumeReusable
                ? `${semanticCycleResume.reason} Accepted unchanged review lanes: ${
                    semanticCycleResume.accepted_review_types.join(', ') || 'none'
                }. `
                : '';
            return buildDecisionRouteResult({
                ...selectedActiveReviewDecision,
                reason: semanticResumePrefix + selectedActiveReviewDecision.reason
            }, { review: { ...reviewSummary, next_review_type: reviewType, blocked_review_dependencies: dependencies } });
        }
    }
    if (!reviewLaunchPlan.next_review_type) {
        const completedReviewPhaseDecision = selectProjectedDecisionRoute(
            'active-review',
            'normal',
            null
        );
        if (completedReviewPhaseDecision) {
            throw new Error('Completed review phase must not produce an active-review route.');
        }
    }

    const docImpactCloseoutState = readDocImpactCloseoutState(
        context, projectMemory, effectivePreflightWorkspaceReadiness.acceptedDocsOnlyDeltaFiles || []);
    const postReviewLifecycleDecisionRoute = resolvePostReviewLifecycleDecisionRouteFromState({
        repoRoot,
        eventsRoot,
        reviewsRoot,
        taskId,
        cliPrefix,
        preflight,
        preflightPath,
        preflightCommandPath,
        rulePackCommandPath,
        preflightSha256,
        taskMode,
        taskModePath,
        reviewGateAlreadyPassed,
        requiredReviewTypes,
        requiredReviews: summary.required_reviews,
        reviewPolicyMode: reviewPolicy.mode,
        reviewStates,
        correctedTestRunPending,
        closeoutState: {
            requiredReviewsGatePassed: isGatePassed(summary, 'required-reviews-check'),
            zeroDiffNoReviewCloseout: fullSuiteExemption.zeroDiff,
            docImpactGatePassed: isGatePassed(summary, 'doc-impact-gate'),
            ...docImpactCloseoutState,
            fullSuiteEnabled: fullSuiteConfig.enabled,
            fullSuiteGatePassed: fullSuiteReadiness.gatePassed,
            fullSuiteTimeoutBlockerResolvedByRepairTask:
                fullSuiteRecovery.timeoutBlockerExhausted && fullSuiteRecovery.timeoutRepairTaskMaterialized,
            fullSuiteNotRequiredForDocsOnly: fullSuiteExemption.docsOnly,
            fullSuitePlacement: fullSuiteConfig.placement,
            fullSuiteConfigPath: fullSuiteSummary.config_path,
            fullSuiteCommandText: fullSuiteConfig.command + (reportSelection ? '. ' + reportSelection.summary : ''),
            fullSuiteInterruptedRunRoute: fullSuiteConfig.placement === 'before_completion' ? buildInterruptedRunRecoveryRoute(fullSuiteMarkerRouting,
                'Recover interrupted task test validation run before completion.', 'Resume closeout after recovering the run marker.') : null,
            // A scope that needs no task test (docs-only, or an empty diff closed by an audited no-op) has nothing to select.
            fullSuiteTestSelectionRoute: !fullSuiteSelectionRequired ? null
                : resolveTestSelectionRoute(selectionRouteOptions) ?? reportSelection?.route
                ?? ((failureRoute) => fullSuiteReadiness.gateStatus === 'FAIL' && fullSuiteEnvironmentFailure
                    && !fullSuiteRecovery.timeoutBlockerExhausted
                    ? buildFullSuiteEnvironmentRetryRoute(fullSuiteCommand, failureRoute) : failureRoute)(
                    resolveOutOfScopeFullSuiteRoute(outOfScopeFailure)
                    ?? (fullSuiteReadiness.gateStatus === 'FAIL' ? resolveTaskTestFailureRoute(fullSuiteCommand,
                        taskRepairCommand, reselectCommand, selectionRouteOptions.testSelectionDeclaration, scopeRepairHint) : null)),
            fullSuiteTimeoutForecastLine: taskFullSuite.timeoutForecastLine,
            fullSuiteCommand,
            // Garda decides the closeout task test step only for the first run of the recorded selection of this
            // cycle (as before reviews) or for the not-required record of a scope it classified as docs-only.
            fullSuiteArguments: firstTaskTestRunIsMechanical || fullSuiteExemption.docsOnly
                ? { task_id: taskId, preflight_path: preflightCommandPath } : null,
            ...readProjectMemoryCloseoutState(context, projectMemory, {
                fullSuiteValidationEnabled: fullSuiteConfig.enabled,
                timelineSnapshot: closeoutTimelineSnapshot
            }),
            completionGatePassed: isGatePassed(summary, 'completion-gate'),
            completionCommand: buildCompletionGateCommand(repoRoot, cliPrefix, taskId, preflightCommandPath, taskModePath, rulePackCommandPath),
            completionArguments: buildCompletionGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath, rulePackCommandPath)
        }
    });
    const selectedPostReviewDecision = selectProjectedDecisionRoute(
        'post-review',
        'normal',
        postReviewLifecycleDecisionRoute
    );
    if (!selectedPostReviewDecision) {
        throw new Error('Post-review lifecycle decision route is required.');
    }
    const postReviewDecision = lostStartupEvidenceRoute(selectedPostReviewDecision);
    if (postReviewDecision.nextGate === 'completion-gate') {
        const validationRoute = requiredValidationRoute();
        if (validationRoute) return validationRoute;
    }
    return buildRouteResult({
        ...resultBase,
        status: postReviewDecision.status,
        nextGate: postReviewDecision.nextGate,
        title: postReviewDecision.title,
        reason: postReviewDecision.reason + (postReviewDecision.status === 'DONE' ? ' ' + recordedOutOfScopeNotice(repoRoot, taskId) : ''),
        commands: postReviewDecision.commands,
        decision: postReviewDecision.decision
    });

    });
}

function hasCompletedEntryWithEmptyPlannedScope({
    repoRoot, taskId, taskEventsPath, taskMode, taskModePath
}: NextStepResolutionContext): boolean {
    if (taskMode?.task_id !== taskId || taskMode.status !== 'PASSED' || taskMode.outcome !== 'PASS'
        || taskMode.plan !== null || !Array.isArray(taskMode.planned_changed_files) || taskMode.planned_changed_files.length !== 0) return false;
    const canonicalTimeline = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    if (path.relative(canonicalTimeline, taskEventsPath) !== '') return false;
    const index = readInvocationVerifiedEventIndex(taskEventsPath, taskId);
    if (!index) return false;
    const entry = selectVerifiedEvents(index, ['TASK_MODE_ENTERED'], { normalized: true }).at(-1);
    if (entry?.actor !== 'gate' || entry.outcome !== 'PASS' || !entry.integrity || !isPlainRecord(entry.details)
        || typeof entry.details.artifact_path !== 'string'
        || path.relative(taskModePath, path.resolve(repoRoot, entry.details.artifact_path)) !== ''
        || entry.details.plan_guided !== false || entry.details.plan_path !== null || entry.details.plan_sha256 !== null
        || entry.details.planned_source_visibility_sha256 !== workspacePlannedFilesDigest(taskId, [])) return false;
    // Compare each type's last event; single-type views are shared, so no merged list is built per call.
    const last = (type: string) => selectVerifiedEvents(index, [type], { normalized: true }).at(-1);
    const completion = last('COMPLETION_GATE_PASSED');
    if (completion?.event_type !== 'COMPLETION_GATE_PASSED' || completion.actor !== 'gate'
        || completion.outcome !== 'PASS' || !completion.integrity) return false;
    const completionPosition = verifiedEventPosition(completion)!;
    return completionPosition > verifiedEventPosition(entry)! && ['COMPLETION_GATE_FAILED',
        'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_STARTED', 'PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED',
        'REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED'].every(type => {
        const later = last(type);
        return !later || verifiedEventPosition(later)! < completionPosition;
    });
}

function resolveNextStepWithEffectController(
    options: NextStepPresentationOptions,
    effects: NextStepEffectController
): NextStepResult {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const taskId = assertValidTaskId(options.taskId);
    const eventsRoot = resolvePathInsideRepo(
        resolveEventsRoot(repoRoot, options.eventsRoot),
        repoRoot,
        { allowMissing: true }
    );
    if (!eventsRoot) {
        throw new Error('EventsRoot must resolve inside repo root without symlink or junction escape.');
    }
    const reviewsRoot = resolvePathInsideRepo(
        resolveReviewsRoot(repoRoot, options.reviewsRoot),
        repoRoot,
        { allowMissing: true }
    );
    if (!reviewsRoot) {
        throw new Error('ReviewsRoot must resolve inside repo root without symlink or junction escape.');
    }
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => (
        withReviewArtifactReadBarrier(reviewsRoot, () => (
            withTaskIndexReadSnapshot(reviewsRoot, taskId, () => {
                // Share verified path resolution with inspection while keeping effect writes outside the observation.
                const context = withInvocationReadObservation(() => createNextStepResolutionContext({
                    ...options,
                    repoRoot,
                    taskId,
                    eventsRoot,
                    reviewsRoot
                }));
                // A completed entry can prove empty visibility directly from the verified timeline.
                // Restore other planned-source views from the task-mode artifact before binding the workspace.
                const workspaceSnapshotRequest = createDeferredWorkspaceSnapshotRequest(repoRoot, () => {
                    const emptyScopeEntrySha256 = context.taskMode && hasCompletedEntryWithEmptyPlannedScope(context)
                        ? readReviewArtifactFileSha256(context.taskModePath) : null;
                    if (emptyScopeEntrySha256) {
                        observeWorkspacePlannedFiles(repoRoot, taskId, [], '', emptyScopeEntrySha256);
                    } else if (context.taskMode) {
                        getTaskModeEvidence(repoRoot, taskId, context.taskModePath);
                    } else clearWorkspacePlannedFiles(repoRoot, taskId);
                });
                const result = withNextStepCommandWorkspaceReadSnapshot(() => resolveNextStepDecisionRoute(
                    context, effects, options.onCloseoutCandidate, workspaceSnapshotRequest, options.reviewerLaneRequest), workspaceSnapshotRequest);
                // Printed hints only: computed from already-read state after the route is final; never routing input.
                attachNextStepCompositeRecommendationContext(result, repoRoot,
                    path.relative(resolveEventsRoot(repoRoot), eventsRoot) === ''
                    && path.relative(resolveReviewsRoot(repoRoot), reviewsRoot) === '');
                return attachNextStepHints(result, buildNextStepHintInputs(context));
            })
        ))
    ));
}

function inspectNextStepEffects(options: NextStepPresentationOptions): {
    result: NextStepResult;
    plan: NextStepEffectPlan | null;
    refused: boolean;
} {
    const effects = createNextStepEffectPlanner();
    const inspectedInputs = new Map<string, DeclaredValidationInspectionInputs>();
    try {
        const result = withDeclaredValidationInspectionInputs(inspectedInputs, () => withInvocationGitReadObservation(
            () => withInvocationReadObservation(() => withTaskQueueReadSnapshot(() => resolveNextStepWithEffectController(options, effects)))));
        return { result, plan: effects.pendingPlan(), refused: false };
    } catch (error: unknown) {
        let cause: unknown = error;
        let commandFailure: GitCommandError | null = null;
        for (let depth = 0; depth < 8 && cause && typeof cause === 'object' && !types.isProxy(cause); depth++) {
            if (cause instanceof InvocationFileObservationChangedError) {
                const input = inspectedInputs.get(cause.filePath);
                if (input) return { result: buildObservationRefusal(options, cause, 'invocation', input), plan: null, refused: true };
            }
            if (cause instanceof RetryableInvocationError) {
                return { result: buildObservationRefusal(options, cause, 'invocation'), plan: null, refused: true };
            }
            if (cause instanceof InvocationGitObservationError) {
                return { result: buildObservationRefusal(options, cause), plan: null, refused: true };
            }
            if (cause instanceof GitCommandError) commandFailure ??= cause;
            const descriptor = Object.getOwnPropertyDescriptor(cause, 'cause');
            cause = descriptor && 'value' in descriptor ? descriptor.value : null;
        }
        if (commandFailure) return { result: buildObservationRefusal(options, commandFailure), plan: null, refused: true };
        throw error;
    }
}

function buildObservationRefusal(options: NextStepPresentationOptions, error: Error, kind: 'git' | 'invocation' = 'git',
    inspection?: DeclaredValidationInspectionInputs): NextStepResult {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const taskId = assertValidTaskId(options.taskId);
    const display = (value: string): string => value.replace(/\\/gu, '/');
    const cli = display(path.join(resolveBundleRootForNextStep(repoRoot), 'bin', 'garda.js'));
    const command = `node ${quoteCommandValue(cli)} next-step ${quoteCommandValue(taskId)} --repo-root ${quoteCommandValue(display(repoRoot))}`
        + (options.eventsRoot ? ` --events-root ${quoteCommandValue(display(options.eventsRoot))}` : '')
        + (options.reviewsRoot ? ` --reviews-root ${quoteCommandValue(display(options.reviewsRoot))}` : '');
    const subject = kind === 'git' ? 'Git' : 'invocation';
    const unavailable = `Unavailable until ${subject} observations are authenticated.`;
    // This guard has already rejected the invocation. No planned action survives it, even when a fresh read is suggested.
    const rejected = inspection && resolveValidationInspectionRefusalRoute({
        taskId, preflightPath: inspection.preflightPath, navigatorCommand: command,
        rejection: error.message + ' Workspace authority and planned effects were not accepted.',
        facts: readInspectionFailureFacts(new ValidationInspectionRaceError(error.message, 'identities', null, inspection.recipeIds),
            repoRoot, taskId, inspection.preflightPath, options.inspectionRetry)
    });
    const result = buildResult({
        taskId, navigatorCommand: command, status: 'BLOCKED', nextGate: rejected?.nextGate ?? 'git-observation',
        title: rejected?.title ?? (kind === 'git' ? 'Retry the Git observation before continuing.' : 'Retry the workspace observation before continuing.'),
        reason: rejected?.reason ?? (`${error.message} Workspace authority and planned effects were not accepted. `
            + (kind === 'git' ? 'Resolve the reported Git problem or wait for repository inputs to stabilize, then retry next-step.'
                : 'Wait for repository inputs to stabilize, then retry next-step with a fresh inspection.')),
        commands: rejected?.commands ?? [buildCommand('Retry next-step', command)],
        decision: rejected?.decision,
        missingArtifacts: [], presentArtifacts: [],
        fullSuite: { enabled: null, command: null, placement: null, config_path: null,
            config_source: 'unavailable_workflow_config', note: unavailable },
        review: {
            required_reviews: [], review_execution_policy_mode: LEGACY_REVIEW_EXECUTION_POLICY_MODE,
            review_execution_policy_source: 'workflow_config_fallback', review_finding_policy_id: 'unavailable',
            review_finding_policy_source: kind === 'git' ? 'unavailable_git_observation' : 'unavailable_invocation_observation',
            review_finding_policy_actions: { critical: 'unavailable', high: 'unavailable', medium: 'unavailable',
                low: 'unavailable', residual_risk: 'unavailable' },
            launchable_review_types: [], blocked_review_lanes: [], failed_review_type: null,
            next_review_type: null, blocked_review_dependencies: [], ordinary_doc_review_skips: [],
            trust: null, trust_note: unavailable
        },
        auditStatus: 'INCOMPLETE', profile: null, warnings: [unavailable]
    });
    return (rejected ? result.next_gate === VALIDATION_INSPECTION_RETRY_GATE : kind === 'invocation')
        ? { ...result, retryable: true } : result;
}

export function resolveNextStep(options: NextStepPresentationOptions): NextStepResult {
    return withNextStepMeasurement(() => {
    return inspectNextStepEffects(options).result;

    });
}

export function executeNextStepEffects(
    options: NextStepPresentationOptions,
    expectedPlanSha256: string
): NextStepResult {
    const inspected = inspectNextStepEffects(options);
    if (inspected.refused) return inspected.result;
    assertNextStepEffectPlanHash(inspected.plan, expectedPlanSha256);
    const deferred: Array<() => unknown> = [];
    const effects = createNextStepEffectExecutor(inspected.plan, deferred);
    const result = resolveNextStepWithEffectController(options, effects);
    assertNextStepEffectExecutionComplete(effects, inspected.plan);
    for (const publish of deferred) publish();
    return deferred.length ? resolveNextStep(options) : result;
}

function parseTaskIdFromPreflightPath(preflightPath: string): string | null {
    const basename = path.basename(preflightPath).trim();
    const suffix = '-preflight.json';
    if (!basename.endsWith(suffix)) {
        return null;
    }
    return basename.slice(0, -suffix.length) || null;
}

function pickConsistentTaskId(candidates: Array<{ source: string; value: string | null }>): string {
    const normalized = candidates
        .map((candidate) => ({
            source: candidate.source,
            value: String(candidate.value || '').trim()
        }))
        .filter((candidate) => candidate.value);
    const uniqueValues = [...new Set(normalized.map((candidate) => candidate.value))];
    if (uniqueValues.length > 1) {
        throw new Error(`Conflicting task identifiers for next-step: ${normalized.map((candidate) => `${candidate.source}=${candidate.value}`).join(', ')}.`);
    }
    return uniqueValues[0] || '';
}

export function resolveNextStepFromCliOptions(options: {
    taskId?: unknown;
    repoRoot?: unknown;
    eventsRoot?: unknown;
    reviewsRoot?: unknown;
    preflightPath?: unknown;
    positionals?: unknown;
    executeEffects?: unknown;
    effectPlanSha256?: unknown;
    inspectionRetry?: unknown;
}, onCloseoutCandidate?: () => void): NextStepResult {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const positionals = Array.isArray(options.positionals)
        ? options.positionals.map((value) => String(value || '').trim()).filter(Boolean)
        : [];
    const preflightPathText = String(options.preflightPath || '').trim();
    let resolvedPreflightPath: string | null = null;
    if (preflightPathText) {
        const rejectedPreflightPath = normalizePath(path.resolve(repoRoot, preflightPathText));
        try {
            resolvedPreflightPath = resolvePathInsideRepo(preflightPathText, repoRoot, { allowMissing: true });
        } catch {
            throw new Error(
                `PreflightPath must resolve inside repo root without symlink or junction escape: ${rejectedPreflightPath}. ` +
                'The derived ReviewsRoot must resolve inside repo root without symlink or junction escape.'
            );
        }
    }
    const taskId = pickConsistentTaskId([
        { source: '--task-id', value: String(options.taskId || '').trim() || null },
        { source: 'positional', value: positionals[0] || null },
        { source: '--preflight-path', value: resolvedPreflightPath ? parseTaskIdFromPreflightPath(resolvedPreflightPath) : null }
    ]);
    let reviewsRoot: string | null = resolvedPreflightPath ? path.dirname(resolvedPreflightPath) : null;
    if (options.reviewsRoot) {
        const requestedReviewsRoot = String(options.reviewsRoot).trim();
        const rejectedReviewsRoot = normalizePath(path.resolve(repoRoot, requestedReviewsRoot));
        try {
            reviewsRoot = resolvePathInsideRepo(requestedReviewsRoot, repoRoot, { allowMissing: true });
        } catch {
            throw new Error(
                `ReviewsRoot must resolve inside repo root without symlink or junction escape: ${rejectedReviewsRoot}`
            );
        }
    }
    const eventsRoot = options.eventsRoot
        ? resolvePathInsideRepo(String(options.eventsRoot), repoRoot, { allowMissing: true })
        : null;
    const nextStepOptions = {
        taskId,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        onCloseoutCandidate,
        inspectionRetry: String(options.inspectionRetry || '').trim() || null
    };
    const executeEffects = options.executeEffects === true;
    const effectPlanSha256 = String(options.effectPlanSha256 || '').trim();
    if (executeEffects) {
        return executeNextStepEffects(nextStepOptions, effectPlanSha256);
    }
    if (effectPlanSha256) {
        throw new Error('--effect-plan-sha256 requires --execute-effects.');
    }
    return resolveNextStep(nextStepOptions);
}
