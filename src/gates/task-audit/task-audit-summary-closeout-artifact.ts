import * as path from 'node:path';
import type { TaskCycleStatusSnapshot } from '../../validators/status';
import type { EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import { buildReviewExecutionPolicySummaryLine } from '../../core/review-execution-policy';
import {
    buildTaskQueueStatusContract
} from '../../core/task-queue-status-contract';
import type { TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary';
import { getCurrentNoOpEventSha256, getNoOpEvidence } from '../task-mode/no-op';
import { isFullSuiteNotRequiredForZeroDiffNoReviewableScope } from '../full-suite/full-suite-validation-results';
import { readRecordedFailuresResolvedOnRecheck } from '../full-suite/recorded-out-of-scope-failures';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { toPosix } from '../shared/helpers';
import { canonicalPathList } from '../shared/canonical-path-list';
import type { ProjectMemoryImpactLifecycleEvidence } from '../project-memory-impact';
import type { TaskTestEvidenceFormatSummary } from '../../core/task-test-evidence-format';
import type {
    FinalCloseoutArtifact,
    FinalCloseoutProjectMemorySummary,
    FinalCloseoutReviewTimingAuditSummary,
    FinalCloseoutTaskCycleDiagnostics
} from './task-audit-summary';
import type { FinalCloseoutCheckResults } from './task-audit-summary-types';
import type {
    FinalCloseoutChangeMetrics,
    FinalCloseoutDocsSummary,
    FinalCloseoutOptionalSkillsSummary,
    FinalCloseoutReviewIntegrityAttestation,
    FinalCloseoutReviewTrustSummary,
    FinalReportContract,
    ReviewAttemptSummary
} from './task-audit-summary-collectors';
import { parseOptionalNumber } from './task-audit-summary-collectors';
import { resolveFinalCloseoutScope } from './task-audit-summary-closeout-scope';
import { buildFullSuiteTimeoutSummary } from './task-audit-summary-full-suite-timeout';
import { buildFinalCloseoutProjectMemorySummary } from './task-audit-summary-project-memory';
import type { ReviewCoverageAuditSummary } from './task-audit-summary-review-coverage';
import type { ReviewFindingsAuditSummary } from './task-audit-summary-review-findings';
import type { FinalCloseoutOrchestratorDefectCaptureSummary } from './task-audit-summary-orchestrator-defects';
import { buildWorkflowConfigAuditSummary } from './task-audit-summary-workflow-config-audit';
import {
    collectKnownNonBlockingSignals,
    type KnownNonBlockingSignal
} from '../shared/known-nonblocking-signals';

export interface BuildFinalCloseoutArtifactInput {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    openedBy?: string | null;
    auditStatus: 'PASS' | 'BLOCKED' | 'INCOMPLETE';
    finalReportContract: FinalReportContract;
    finalCloseoutJsonPath: string;
    finalCloseoutMarkdownPath: string;
    finalUserReportPath: string;
    currentCycle: TaskCycleBindingSnapshot | null;
    preflight: Record<string, unknown> | null;
    taskMode: Record<string, unknown> | null;
    pathMode: string | null;
    reviewVerdicts: Record<string, string>;
    docsSummary: FinalCloseoutDocsSummary;
    changedFiles: string[];
    changedFilesCount: number;
    changedLinesTotal: number;
    changeMetrics: FinalCloseoutChangeMetrics;
    scopeCategory: string | null;
    reviewTrustSummary: FinalCloseoutReviewTrustSummary | null;
    reviewTimingAudit: FinalCloseoutReviewTimingAuditSummary | null;
    reviewIntegrityAttestation: FinalCloseoutReviewIntegrityAttestation;
    reviewAttemptSummary: ReviewAttemptSummary | null;
    reviewFindingsAudit: ReviewFindingsAuditSummary | null;
    reviewCoverageSummary: ReviewCoverageAuditSummary | null;
    optionalSkillsSummary: FinalCloseoutOptionalSkillsSummary | null;
    fullSuiteValidation: Record<string, unknown> | null;
    fullSuiteValidationRequiredForLifecycle: boolean;
    /** Historical format label only; it never changes the audit status. */
    taskTestEvidence?: TaskTestEvidenceFormatSummary | null;
    /** Report-only check results; they never change the audit status. */
    checkResults?: FinalCloseoutCheckResults | null;
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode;
    projectMemoryImpactEvidence: ProjectMemoryImpactLifecycleEvidence;
    orchestratorDefectCapture: FinalCloseoutOrchestratorDefectCaptureSummary;
    /** The parent's required validation that a follow-up task did not run after changing code; reported, never blocking. */
    unrepeatedParentValidation?: string | null;
    /** Replaced review results whose stored files are lost; reported, never blocking. */
    lostSupersededReviews: readonly string[];
    tokenEconomy: FinalCloseoutArtifact['token_economy'];
    taskCycleDiagnostics: FinalCloseoutTaskCycleDiagnostics;
    workspaceStatusSnapshot: TaskCycleStatusSnapshot;
    commitCommandTemplate: string;
    commitCommandSuggestion: string;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
    recoveredContentHash?: string | null;
}

function readTaskModePlannedChangedFiles(taskMode: Record<string, unknown> | null): string[] {
    const plannedChangedFiles = Array.isArray(taskMode?.planned_changed_files)
        ? taskMode.planned_changed_files
        : [];
    return [...new Set(plannedChangedFiles
        .map((entry) => toPosix(String(entry || '').trim()))
        .filter(Boolean))]
        .sort((left, right) => left.localeCompare(right));
}

function readTaskModeDirtyWorkspaceBaselineChangedFiles(taskMode: Record<string, unknown> | null): string[] {
    const dirtyWorkspaceBaseline = taskMode?.dirty_workspace_baseline;
    if (!dirtyWorkspaceBaseline || typeof dirtyWorkspaceBaseline !== 'object' || Array.isArray(dirtyWorkspaceBaseline)) {
        return [];
    }
    const changedFiles = (dirtyWorkspaceBaseline as Record<string, unknown>).changed_files;
    if (!Array.isArray(changedFiles)) {
        return [];
    }
    return canonicalPathList(changedFiles
        .map((entry) => toPosix(String(entry || '').trim()))
        .filter(Boolean));
}

function collectCloseoutNonBlockingSignals(
    { repoRoot, taskId, unrepeatedParentValidation }:
        Pick<BuildFinalCloseoutArtifactInput, 'repoRoot' | 'taskId' | 'unrepeatedParentValidation'>,
    projectMemory: FinalCloseoutProjectMemorySummary
): KnownNonBlockingSignal[] {
    const knownNonBlockingSignals = collectKnownNonBlockingSignals({
        projectMemory
    });
    // The materialization event records the pass that resolved the failure.
    for (const { record, event_sha256, replacement_command } of readRecordedFailuresResolvedOnRecheck(repoRoot, taskId)) {
        knownNonBlockingSignals.push({ id: `recorded_failure_passed_on_recheck:${record.failure_event_sha256}`, source: 'recorded-failure-recheck',
            action_required: false, summary: `Test command '${record.command}' failed, then `
                + (replacement_command ? `'${replacement_command}' ` : '')
                + `passed on recheck (failure event ${record.failure_event_sha256}; recheck event ${event_sha256}); no follow-up task.` });
    }
    if (unrepeatedParentValidation) {
        knownNonBlockingSignals.push({ id: 'parent_validation_not_repeated', source: 'parent-validation',
            action_required: false, summary: unrepeatedParentValidation });
    }
    return knownNonBlockingSignals;
}

/** A zero-diff task without a compile cycle binds its closeout to the current audited no-op evidence. */
function readNoOpCycleBinding(
    input: Pick<BuildFinalCloseoutArtifactInput,
        'repoRoot' | 'taskId' | 'eventsRoot' | 'currentCycle' | 'preflight' | 'finalCloseoutJsonPath'>
): FinalCloseoutArtifact['cycle_binding'] {
    const noOpEvidence = !input.currentCycle
        && input.preflight
        && isFullSuiteNotRequiredForZeroDiffNoReviewableScope(input.preflight)
        ? getNoOpEvidence(
            input.repoRoot,
            input.taskId,
            path.join(path.dirname(input.finalCloseoutJsonPath), `${input.taskId}-no-op.json`),
            path.join(path.dirname(input.finalCloseoutJsonPath), `${input.taskId}-preflight.json`)
        )
        : null;
    const noOpEventSha256 = noOpEvidence
        ? getCurrentNoOpEventSha256(input.repoRoot, input.taskId, noOpEvidence, input.eventsRoot)
        : null;
    return noOpEvidence?.evidence_status === 'PASS'
        && noOpEvidence.evidence_hash
        && noOpEvidence.preflight_path
        && noOpEvidence.preflight_sha256
        && noOpEventSha256
        ? {
            preflight_path: noOpEvidence.preflight_path,
            preflight_sha256: noOpEvidence.preflight_sha256,
            compile_gate_timestamp: null,
            no_op_sha256: noOpEvidence.evidence_hash,
            no_op_event_sha256: noOpEventSha256
        }
        : null;
}

export function buildFinalCloseoutArtifact(input: BuildFinalCloseoutArtifactInput): FinalCloseoutArtifact {
    const closeoutScope = resolveFinalCloseoutScope(input);
    const plannedChangedFiles = readTaskModePlannedChangedFiles(input.taskMode);
    const dirtyWorkspaceBaselineChangedFiles = readTaskModeDirtyWorkspaceBaselineChangedFiles(input.taskMode);
    const projectMemory = buildFinalCloseoutProjectMemorySummary(input.projectMemoryImpactEvidence) as FinalCloseoutProjectMemorySummary;
    const knownNonBlockingSignals = collectCloseoutNonBlockingSignals(input, projectMemory)
        .concat(input.lostSupersededReviews.map((summary, index) => (
            { id: `superseded_review_files_lost:${index + 1}`, source: 'review-history', action_required: false, summary })));
    const fullSuiteTimeoutSummary = buildFullSuiteTimeoutSummary(input.fullSuiteValidation);
    const workflowConfigAuditSummary = buildWorkflowConfigAuditSummary(input);
    const noOpBinding = readNoOpCycleBinding(input);

    return {
        schema_version: 1,
        event_source: 'task-audit-summary',
        task_id: input.taskId,
        ...(input.openedBy ? { opened_by: input.openedBy } : {}),
        generated_utc: new Date().toISOString(),
        audit_status: input.auditStatus,
        status: input.finalReportContract.status,
        blocker: input.finalReportContract.blocker,
        artifact_state: input.finalReportContract.status === 'READY' ? 'PENDING' : 'NOT_READY',
        cycle_binding: input.currentCycle
            ? {
                preflight_path: input.currentCycle.preflight_path,
                preflight_sha256: input.currentCycle.preflight_sha256,
                compile_gate_timestamp: input.currentCycle.compile_gate_timestamp
            }
            : noOpBinding,
        artifact_paths: {
            json: toPosix(input.finalCloseoutJsonPath),
            markdown: toPosix(input.finalCloseoutMarkdownPath),
            final_user_report: toPosix(input.finalUserReportPath)
        },
        implementation_summary: {
            requested_depth: parseOptionalNumber(input.taskMode?.requested_depth),
            effective_depth: parseOptionalNumber(input.taskMode?.effective_depth),
            path_mode: input.pathMode,
            orchestrator_work: input.taskMode?.orchestrator_work === true,
            workflow_config_work: input.taskMode?.workflow_config_work === true,
            planned_changed_files: plannedChangedFiles,
            task_mode_scope_snapshot: {
                orchestrator_work: input.taskMode?.orchestrator_work === true,
                workflow_config_work: input.taskMode?.workflow_config_work === true,
                planned_changed_files: plannedChangedFiles,
                dirty_workspace_baseline_changed_files: dirtyWorkspaceBaselineChangedFiles,
                authorized_changed_files: [...new Set([
                    ...plannedChangedFiles,
                    ...dirtyWorkspaceBaselineChangedFiles
                ])].sort((left, right) => left.localeCompare(right))
            },
            review_verdicts: input.reviewVerdicts,
            docs_updated: input.docsSummary.decision === 'DOCS_UPDATED',
            changed_files: input.changedFiles,
            ...closeoutScope,
            change_metrics: input.changeMetrics,
            changed_files_count: input.changedFilesCount,
            changed_lines_total: input.changedLinesTotal,
            scope_category: input.scopeCategory,
            active_profile: typeof input.taskMode?.active_profile === 'string' && input.taskMode.active_profile.trim()
                ? input.taskMode.active_profile.trim()
                : null
        },
        review_trust: input.reviewTrustSummary,
        review_timing_audit: input.reviewTimingAudit,
        review_integrity_attestation: input.reviewIntegrityAttestation,
        review_attempt_summary: input.reviewAttemptSummary,
        review_findings_audit: input.reviewFindingsAudit,
        review_coverage_summary: input.reviewCoverageSummary,
        optional_skills: input.optionalSkillsSummary,
        workflow: {
            mandatory_full_suite_enabled: input.fullSuiteValidationRequiredForLifecycle,
            visible_summary_line: `Mandatory full-suite: ${input.fullSuiteValidationRequiredForLifecycle ? 'true' : 'false'}`,
            review_execution_policy_mode: input.reviewExecutionPolicyMode,
            review_execution_policy_summary_line: buildReviewExecutionPolicySummaryLine(input.reviewExecutionPolicyMode),
            full_suite_timeout: fullSuiteTimeoutSummary,
            workflow_config_audit: workflowConfigAuditSummary,
            ...(input.taskTestEvidence ? { task_test_evidence: input.taskTestEvidence } : {}),
            ...(input.checkResults ? { check_results: input.checkResults } : {})
        },
        docs: input.docsSummary,
        project_memory: projectMemory,
        orchestrator_defect_capture: input.orchestratorDefectCapture,
        known_non_blocking_signals: knownNonBlockingSignals,
        token_economy: input.tokenEconomy,
        task_cycle_diagnostics: input.taskCycleDiagnostics,
        task_queue_status_contract: buildTaskQueueStatusContract(input.taskId),
        agent_report: {
            assistant_language: input.workspaceStatusSnapshot.assistantLanguage,
            assistant_language_confirmed: input.workspaceStatusSnapshot.assistantLanguageConfirmed,
            next_task_command: input.workspaceStatusSnapshot.readyForTasks
                ? input.workspaceStatusSnapshot.recommendedNextCommand
                : null,
            latest_update_notice: input.workspaceStatusSnapshot.latestUpdateNotice
        },
        commit_command_template: input.commitCommandTemplate,
        commit_command_suggestion: input.commitCommandSuggestion,
        commit_question: input.finalReportContract.commit_question
    };
}
