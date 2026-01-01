import * as path from 'node:path';
import { readTaskTimelineJsonlEntries } from '../../../../gate-runtime/task-events';
import type { captureLostReviewHistorySnapshots } from '../../../../gates/review-attempts/review-history-integrity';
import type { IgnoredRemediationTargetAssessment } from '../../../../gates/review-remediation/ignored-remediation-targets';
import type { ReviewRemediationDecisionClassification } from '../../../../gates/review-remediation/review-remediation-recovery-routing';
import { buildReviewTreeState } from '../../../../gates/review/review-tree-state';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { buildNextStepRecoveryCommand } from '../compile/compile-flow-shared-evidence';
import type { RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import { writeReviewRemediationCycleArtifact } from './recovery-flow-remediation';
import { buildReviewCycleRestartedOutput } from './recovery-flow-rendering';
import {
    appendRestartCompletedEvidence,
    collectRequiredRestartReviewTypes,
    requireRestartArtifactSha256
} from './recovery-flow-restart-evidence';
import type { ReviewRestartApproval } from './recovery-flow-review-restart-approval';
import type {
    ReviewRemediationFixClassification,
    ReviewRemediationScopeBoundary
} from './recovery-flow-types';
import type { ReviewRestartLanes } from './review-cycle-lane-preparation';
import type { RestartPreflight } from './review-cycle-refreshed-preflight';
import {
    buildIgnoredTargetsRecord,
    buildRemediationScopeRecord,
    buildReuseBoundariesRecord,
    type DetectedRemediationScope
} from './review-cycle-remediation-scope';

/** Facts only a restart that replayed the fix records; an evidence-only restart has none of them. */
interface ReplayedFixRecord {
    ignoredTargets: IgnoredRemediationTargetAssessment;
    taskIntentUpdate: Record<string, unknown> | null;
    reviewedFiles: string[];
    reviewTriggerPolicy: DetectedRemediationScope['reviewTriggerPolicy'];
    reviewRestartApproval: ReviewRestartApproval;
    optionalSkillRebindDetails: Record<string, unknown> | undefined;
}

export interface ReviewCycleRestartRecord {
    cycle: RecoveryFlowPreflightPipelineOutput;
    preflight: RestartPreflight;
    previousPreflightSha256: string | null;
    currentPreflightSha256: string | null;
    detectionSource: string;
    scopeBoundary: ReviewRemediationScopeBoundary;
    fixClassification: ReviewRemediationFixClassification;
    classification: ReviewRemediationDecisionClassification;
    lanes: ReviewRestartLanes;
    refreshPoints: { preflight: string; postPreflightRulePack: string; compile: string };
    message: string;
    restartReason: string;
    nextStep: string;
    startedAt: number;
    /** Resolved when the restart is published, unless the restart already read that evidence. */
    compileEvidencePath?: string;
    lostReviewHistorySnapshots?: ReturnType<typeof captureLostReviewHistorySnapshots>;
    replayedFix?: ReplayedFixRecord;
}

function writeRestartedRemediationArtifact(record: ReviewCycleRestartRecord): string {
    const { cycle, lanes, preflight, refreshPoints, replayedFix } = record;
    return writeReviewRemediationCycleArtifact(cycle.repoRoot, cycle.resolvedTaskId, {
        schema_version: 1,
        task_id: cycle.resolvedTaskId,
        status: 'PASSED',
        previous_preflight_path: gateHelpers.normalizePath(cycle.resolvedPreflightPath),
        previous_preflight_sha256: record.previousPreflightSha256,
        refreshed_preflight_path: gateHelpers.normalizePath(preflight.path),
        refreshed_preflight_sha256: record.currentPreflightSha256,
        detection_source: record.detectionSource,
        ...(replayedFix ? { ignored_remediation_targets: buildIgnoredTargetsRecord(replayedFix.ignoredTargets) } : {}),
        ...(replayedFix?.taskIntentUpdate ? { task_intent_update: replayedFix.taskIntentUpdate } : {}),
        remediation_fix_classification: record.fixClassification,
        authoritative_review_decision: lanes.authoritativeDecision,
        authoritative_review_classification: record.classification,
        remediation_scope: buildRemediationScopeRecord(record.scopeBoundary),
        refresh_points: {
            preflight: refreshPoints.preflight,
            post_preflight_rule_pack: refreshPoints.postPreflightRulePack,
            compile: refreshPoints.compile,
            review_contexts: lanes.contextsRefreshStatus
        },
        review_reuse: {
            review_execution_policy: preflight.reviewExecutionPolicyMode,
            prepared_review_types: lanes.preparedResults.map((result) => result.reviewType),
            launch_required_review_types: lanes.launchRequiredReviewTypes,
            reused_review_types: lanes.authoritativeDecision.reused_review_types,
            pending_review_types: lanes.pendingReviewTypes,
            pending_reason: lanes.pendingReason
        },
        ...(replayedFix ? { reuse_boundaries: buildReuseBoundariesRecord(true) } : {})
    });
}

function readReviewTreeSha256(repoRoot: string, preflight: Record<string, unknown>, replayedFix: ReplayedFixRecord) {
    return buildReviewTreeState({
        repoRoot, detectionSource: preflight.detection_source,
        includeUntracked: ['git_staged_plus_untracked', 'git_auto', 'explicit_changed_files']
            .includes(String(preflight.detection_source)),
        changedFiles: replayedFix.reviewedFiles, metrics: preflight.metrics as Record<string, unknown>,
        reviewTriggerPolicy: replayedFix.reviewTriggerPolicy
    }).tree_state_sha256;
}

function buildRestartEventDetails(record: ReviewCycleRestartRecord, remediationArtifactPath: string): Record<string, unknown> {
    const { cycle, lanes, preflight, replayedFix } = record;
    const { authoritativeDecision } = lanes;
    return {
        remediation_artifact_path: gateHelpers.normalizePath(remediationArtifactPath),
        remediation_artifact_sha256: requireRestartArtifactSha256(remediationArtifactPath, 'review-remediation-cycle'),
        ...(replayedFix?.taskIntentUpdate ? { task_intent_update: replayedFix.taskIntentUpdate } : {}),
        affected_files_count: record.scopeBoundary.currentChangedFiles.length,
        remediation_category: authoritativeDecision.category,
        invalidated_review_types: authoritativeDecision.invalidated_review_types,
        ...(record.lostReviewHistorySnapshots ? { lost_review_history_snapshots: record.lostReviewHistorySnapshots } : {}),
        preserved_review_types: authoritativeDecision.preserved_review_types,
        authoritative_review_decision: authoritativeDecision,
        authoritative_review_classification: record.classification,
        ...(replayedFix ? {
            review_tree_state_sha256: readReviewTreeSha256(cycle.repoRoot, preflight.context.preflight, replayedFix)
        } : {}),
        review_contexts_refresh_status: lanes.contextsRefreshStatus,
        review_execution_policy_mode: preflight.reviewExecutionPolicyMode,
        prepared_review_types: lanes.preparedResults.map((result) => result.reviewType),
        launch_required_review_types: lanes.launchRequiredReviewTypes,
        reused_review_types: authoritativeDecision.reused_review_types,
        pending_review_types: lanes.pendingReviewTypes,
        pending_reason: lanes.pendingReason,
        ...(replayedFix?.reviewRestartApproval.required ? {
            review_restart_approved: true,
            review_restart_approved_at_utc: replayedFix.reviewRestartApproval.approvedAtUtc,
            review_restart_after_event: replayedFix.reviewRestartApproval.blockingEvent,
            review_restart_changed_files: replayedFix.reviewRestartApproval.changedFilesAfterReviewGate
        } : {}),
        ...replayedFix?.optionalSkillRebindDetails
    };
}

/**
 * For the printed line only: a kept lane without a recorded result never ran. The timeline is the source because
 * every passed, failed or reused result is recorded there, and receipts require that record.
 */
export function splitPreservedReviewTypesByRecordedResult(repoRoot: string, taskId: string,
    preservedReviewTypes: readonly string[]): { preserved: string[]; notRunYet: string[] } {
    const unsure = { preserved: [...preservedReviewTypes], notRunYet: [] };
    try {
        const entries = readTaskTimelineJsonlEntries(
            gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`)));
        if (!entries.length || entries.some((entry) => !entry.record)) return unsure;
        const recorded = new Set(entries
            .filter((entry) => entry.record?.event_type === 'REVIEW_RECORDED')
            .map((entry) => String((entry.record?.details as Record<string, unknown> | undefined)?.review_type ?? '')
                .trim().toLowerCase()));
        return {
            preserved: preservedReviewTypes.filter((reviewType) => recorded.has(reviewType)),
            notRunYet: preservedReviewTypes.filter((reviewType) => !recorded.has(reviewType))
        };
    } catch {
        return unsure;
    }
}

/** Publishes the new review cycle: the remediation artifact, then the restart event bound to it, then the command output. */
export function publishReviewCycleRestart(record: ReviewCycleRestartRecord): { outputLines: string[]; exitCode: number } {
    const { cycle, scopeBoundary, lanes, preflight, detectionSource, nextStep } = record;
    const { repoRoot, resolvedTaskId: taskId } = cycle;
    const { context, reviewExecutionPolicyMode } = preflight;
    const remediationArtifactPath = writeRestartedRemediationArtifact(record);
    const restartArtifactPath = appendRestartCompletedEvidence({
        repoRoot,
        taskId,
        eventType: 'REVIEW_CYCLE_RESTARTED',
        artifactSuffix: '-review-cycle-restart.json',
        message: record.message,
        taskModePath: cycle.resolvedTaskModePath,
        preflightPath: preflight.path,
        compile: { evidencePath: record.compileEvidencePath ?? resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`) },
        detectionSource,
        plannedChangedFilesCount: scopeBoundary.previousChangedFiles.length,
        detectedChangedFilesCount: scopeBoundary.currentChangedFiles.length,
        elapsedMs: Date.now() - record.startedAt,
        restartReason: record.restartReason,
        nextStepSummary: nextStep,
        extraDetails: buildRestartEventDetails(record, remediationArtifactPath)
    });
    const kept = splitPreservedReviewTypesByRecordedResult(repoRoot, taskId,
        lanes.authoritativeDecision.preserved_review_types);
    return {
        outputLines: buildReviewCycleRestartedOutput({
            taskId,
            navigatorCommand: buildNextStepRecoveryCommand(repoRoot, taskId),
            preflightPath: preflight.path,
            remediationArtifactPath,
            restartArtifactPath,
            detectionSource,
            remediationCategory: lanes.authoritativeDecision.category,
            invalidatedReviewTypes: lanes.authoritativeDecision.invalidated_review_types,
            preservedReviewTypes: kept.preserved,
            notRunYetReviewTypes: kept.notRunYet,
            scopeBoundaryStatus: scopeBoundary.status,
            previousFilesCount: scopeBoundary.previousChangedFiles.length,
            currentFilesCount: scopeBoundary.currentChangedFiles.length,
            expandedNonTestFiles: scopeBoundary.expandedNonTestFiles,
            reviewContextsRefreshStatus: lanes.contextsRefreshStatus,
            effectiveDepth: preflight.effectiveDepth,
            reviewExecutionPolicyMode,
            preparedResults: lanes.preparedResults,
            launchRequiredReviewTypes: lanes.launchRequiredReviewTypes,
            reusedReviewTypes: lanes.authoritativeDecision.reused_review_types,
            pendingReviewTypes: lanes.pendingReviewTypes,
            pendingReason: lanes.pendingReason,
            nextStep,
            preflightMode: context.preflight.mode,
            preflightScopeCategory: context.preflight.scope_category,
            preflightChangedFilesCount: context.changed_files_count,
            preflightRequiredReviewTypes: collectRequiredRestartReviewTypes(preflight.requiredReviews),
            refreshPoints: record.refreshPoints
        }),
        exitCode: 0
    };
}
