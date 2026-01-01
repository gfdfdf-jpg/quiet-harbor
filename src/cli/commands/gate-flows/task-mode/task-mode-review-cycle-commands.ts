import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    getBundleCliCommand,
    getSourceCliCommand,
    resolveBundleNameForTarget
} from '../../../../core/constants';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import {
    parseOperatorConfirmationYes,
    validateFreshOperatorConfirmation
} from '../../../../core/operator-confirmation';
import {
    appendMandatoryTaskEvent,
    assertValidTaskId
} from '../../../../gate-runtime/task-events';
import {
    REVIEW_CYCLE_CONTINUATION_EVENT,
    buildReviewCycleContinuationArtifact,
    findReviewCycleContinuationApprovalInCurrentAttempt,
    normalizeReviewCycleContinuationDecision,
    resolveReviewCycleContinuationArtifactPath
} from '../../../../gates/review-cycle/review-cycle-continuation';
import {
    REVIEW_CYCLE_SPLIT_DECISION_EVENT,
    buildReviewCycleSplitDecisionArtifact,
    normalizeReviewCycleSplitDecision,
    resolveReviewCycleSplitDecisionArtifactPath,
    resolveReviewCycleSplitDecisionPreflightPath
} from '../../../../gates/review-cycle/review-cycle-split-decision';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { buildOperatorNextActionBlock } from '../../../../gates/shared/operator-action-output';
import {
    resolveDefaultMetricsPath,
    resolvePathForWrite,
    writeJsonArtifact
} from '../../../gate-cli/gates-artifacts';
import {
    expandValueList,
    parseBooleanOption
} from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import {
    appendMetricsIfEnabled,
    resolveOrchestratorRoot
} from '../compile/gate-flow-helpers';
import { syncTaskQueueStatusDetailed } from '../task/task-queue-sync';

export interface RecordReviewCycleContinuationCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    decision?: unknown;
    reason?: unknown;
    baselineTotalNonTestReviewCount?: unknown;
    baselineFailedNonTestReviewCount?: unknown;
    maxTotalNonTestReviews?: unknown;
    maxFailedNonTestReviews?: unknown;
    excludedReviewTypes?: unknown;
    operatorConfirmed?: unknown;
    operatorConfirmedAtUtc?: unknown;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

export interface RecordReviewCycleSplitDecisionCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    decision?: unknown;
    reason?: unknown;
    preflightPath?: unknown;
    baselineTotalNonTestReviewCount?: unknown;
    baselineFailedNonTestReviewCount?: unknown;
    maxTotalNonTestReviews?: unknown;
    maxFailedNonTestReviews?: unknown;
    excludedReviewTypes?: unknown;
    operatorConfirmed?: unknown;
    operatorConfirmedAtUtc?: unknown;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

function parseNonNegativeIntegerOption(value: unknown, label: string): number {
    const text = String(value ?? '').trim();
    if (!/^\d+$/u.test(text)) {
        throw new Error(`${label} must be a non-negative integer.`);
    }
    return Number.parseInt(text, 10);
}

function parseExcludedReviewTypes(value: unknown): string[] {
    return expandValueList(value || [], { splitDelimiters: true })
        .map((entry) => String(entry || '').trim().toLowerCase())
        .filter(Boolean);
}

interface ReviewCycleBudget {
    baselineTotalNonTestReviewCount: number;
    baselineFailedNonTestReviewCount: number;
    maxTotalNonTestReviews: number;
    maxFailedNonTestReviews: number;
    excludedReviewTypes: string[];
}

function parseReviewCycleBudget(options: { [Key in keyof ReviewCycleBudget]?: unknown }): ReviewCycleBudget {
    return {
        baselineTotalNonTestReviewCount: parseNonNegativeIntegerOption(
            options.baselineTotalNonTestReviewCount, '--baseline-total-non-test-reviews'),
        baselineFailedNonTestReviewCount: parseNonNegativeIntegerOption(
            options.baselineFailedNonTestReviewCount, '--baseline-failed-non-test-reviews'),
        maxTotalNonTestReviews: parseNonNegativeIntegerOption(options.maxTotalNonTestReviews, '--max-total-non-test-reviews'),
        maxFailedNonTestReviews: parseNonNegativeIntegerOption(options.maxFailedNonTestReviews, '--max-failed-non-test-reviews'),
        excludedReviewTypes: parseExcludedReviewTypes(options.excludedReviewTypes)
    };
}

function describeReviewCycleBudget(budget: ReviewCycleBudget): Record<string, unknown> {
    return {
        baseline_total_non_test_review_count: budget.baselineTotalNonTestReviewCount,
        baseline_failed_non_test_review_count: budget.baselineFailedNonTestReviewCount,
        max_total_non_test_reviews: budget.maxTotalNonTestReviews,
        max_failed_non_test_reviews: budget.maxFailedNonTestReviews,
        excluded_review_types: budget.excludedReviewTypes
    };
}

function buildCliPrefix(repoRoot: string): string {
    return fs.existsSync(path.join(path.resolve(repoRoot), 'bin', 'garda.js'))
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleNameForTarget(repoRoot));
}

function buildNextStepCommand(repoRoot: string, taskId: string): string {
    return `${buildCliPrefix(repoRoot)} next-step "${taskId}" --repo-root "."`;
}

function formatReviewCycleContinuationOutput(params: {
    status: string;
    action: string;
    reason: string;
    command?: string | null;
    commandReference?: string | null;
    detailsPath: string;
    legacyLines: string[];
}): string[] {
    return [
        ...buildOperatorNextActionBlock({
            status: params.status,
            gate: 'record-review-cycle-continuation',
            action: params.action,
            reason: params.reason,
            command: params.command,
            commandReference: params.commandReference,
            detailsPath: params.detailsPath
        }),
        '',
        ...params.legacyLines
    ];
}

function validateReviewCycleOperatorConfirmation(
    actionLabel: string,
    rawOperatorConfirmed: unknown,
    operatorConfirmedAtUtc: string,
    instruction: string
): void {
    const rawConfirmation = String(rawOperatorConfirmed || '').trim();
    validateFreshOperatorConfirmation({
        actionLabel,
        confirmed: rawConfirmation ? parseOperatorConfirmationYes(rawConfirmation) : false,
        confirmedAtUtc: operatorConfirmedAtUtc,
        requireConfirmedAtUtc: true,
        instruction
    });
}

export function runRecordReviewCycleContinuationCommand(
    options: RecordReviewCycleContinuationCommandOptions
): { outputLines: string[]; exitCode: number } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const decision = normalizeReviewCycleContinuationDecision(options.decision);
    const reason = String(options.reason || '').trim();
    if (!reason) {
        throw new Error('Reason is required.');
    }
    const operatorConfirmedAtUtc = String(options.operatorConfirmedAtUtc || '').trim();
    validateReviewCycleOperatorConfirmation(
        'record-review-cycle-continuation',
        options.operatorConfirmed,
        operatorConfirmedAtUtc,
        'Ask the operator to approve exactly one additional review-cycle continuation, then rerun with ' +
        '--operator-confirmed yes and --operator-confirmed-at-utc "<ISO-8601 timestamp>". This gate writes runtime evidence only and does not edit workflow-config.json.'
    );

    const budget = parseReviewCycleBudget(options);
    const artifactPath = resolveReviewCycleContinuationArtifactPath(repoRoot, taskId, String(options.artifactPath || ''));

    const existingApproval = findReviewCycleContinuationApprovalInCurrentAttempt({
        eventsRoot: path.join(orchestratorRoot, 'runtime', 'task-events'),
        taskId
    });
    if (existingApproval.exists) {
        const duplicateReason = 'one-shot review-cycle continuation was already recorded for the current task attempt.';
        return {
            outputLines: formatReviewCycleContinuationOutput({
                status: 'REJECTED',
                action: 'Split or decompose the task, or choose an explicit terminal operator decision.',
                reason: duplicateReason,
                commandReference: 'split/decompose the task or choose an explicit terminal/operator decision',
                detailsPath: artifactPath,
                legacyLines: [
                    'REVIEW_CYCLE_CONTINUATION_REJECTED',
                    `TaskId: ${taskId}`,
                    `Decision: ${decision}`,
                    `Reason: ${duplicateReason}`,
                    `ExistingApprovalSequence: ${existingApproval.sequence ?? 'unknown'}`,
                    `ExistingArtifactSha256: ${existingApproval.artifact_sha256 || 'unknown'}`,
                    'NextStep: split/decompose the task or choose an explicit terminal/operator decision.'
                ]
            }),
            exitCode: EXIT_GATE_FAILURE
        };
    }

    const artifact = buildReviewCycleContinuationArtifact({
        taskId,
        decision,
        reason,
        operatorConfirmedAtUtc,
        ...budget
    });
    writeJsonArtifact(artifactPath, artifact);
    const artifactSha256 = gateHelpers.fileSha256(artifactPath);

    const metricsPath = options.metricsPath
        ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    appendMetricsIfEnabled(repoRoot, metricsPath, {
        timestamp_utc: artifact.recorded_at_utc,
        event_type: 'review_cycle_continuation_approved',
        task_id: taskId,
        artifact_path: gateHelpers.normalizePath(artifactPath),
        artifact_sha256: artifactSha256,
        decision,
        one_shot: true,
        ...describeReviewCycleBudget(budget)
    }, parseBooleanOption(options.emitMetrics, true));

    appendMandatoryTaskEvent(
        orchestratorRoot,
        taskId,
        REVIEW_CYCLE_CONTINUATION_EVENT,
        'INFO',
        'One-shot review-cycle continuation approved.',
        {
            artifact_path: gateHelpers.normalizePath(artifactPath),
            artifact_sha256: artifactSha256,
            decision,
            one_shot: true,
            ...describeReviewCycleBudget(budget),
            operator_confirmed_at_utc: operatorConfirmedAtUtc
        }
    );

    return {
        outputLines: formatReviewCycleContinuationOutput({
            status: 'RECORDED',
            action: 'Rerun the navigator to continue the approved review-cycle continuation.',
            reason: 'One-shot review-cycle continuation approved.',
            command: buildNextStepCommand(repoRoot, taskId),
            detailsPath: artifactPath,
            legacyLines: [
                'REVIEW_CYCLE_CONTINUATION_RECORDED',
                `TaskId: ${taskId}`,
                `Decision: ${decision}`,
                'OneShot: true',
                `BaselineTotalNonTestReviews: ${budget.baselineTotalNonTestReviewCount}`,
                `BaselineFailedNonTestReviews: ${budget.baselineFailedNonTestReviewCount}`,
                `ArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`,
                'WorkflowConfigMutated: false'
            ]
        }),
        exitCode: 0
    };
}

/** The recorded decision as the latch, the metrics and the events cite it. */
interface RecordedSplitDecision {
    decision: string;
    reason: string;
    operatorConfirmedAtUtc: string;
    recordedAtUtc: string;
    budget: ReviewCycleBudget;
    preflightPath: string;
    preflightSha256: string | null;
    artifactPath: string;
    artifactSha256: string | null;
}

/** Move the parent to SPLIT_REQUIRED and write the latch, which also records a failed status update. */
function latchSplitRequiredParent(repoRoot: string, orchestratorRoot: string, taskId: string, recorded: RecordedSplitDecision) {
    const latchArtifactPath = path.join(orchestratorRoot, 'runtime', 'reviews', `${taskId}-split-required.json`);
    const statusSync = syncTaskQueueStatusDetailed(repoRoot, taskId, 'SPLIT_REQUIRED');
    const synced = statusSync.outcome === 'updated' || statusSync.outcome === 'already_synced';
    const guardReason = `Manual review-cycle split decision: ${recorded.decision}.`;
    writeJsonArtifact(latchArtifactPath, {
        schema_version: 1,
        timestamp_utc: recorded.recordedAtUtc,
        task_id: taskId,
        status: 'SPLIT_REQUIRED',
        guard_kind: 'review_cycle',
        guard_reason: guardReason,
        raw_guard_summary: `Operator selected ${recorded.decision} after review-cycle guard blocked continuation.`,
        preflight_path: recorded.preflightPath,
        preflight_sha256: recorded.preflightSha256,
        next_actions: [
            'create_and_link_child_tasks',
            'rerun_next_step_on_parent_to_transition_to_decomposed',
            'or_use_explicit_operator_task_reset_or_discard'
        ],
        guard_details: {
            event_source: 'record-review-cycle-split-decision',
            decision: recorded.decision,
            reason: recorded.reason,
            operator_confirmed: true,
            operator_confirmed_at_utc: recorded.operatorConfirmedAtUtc,
            decision_artifact_path: recorded.artifactPath,
            decision_artifact_sha256: recorded.artifactSha256,
            ...describeReviewCycleBudget(recorded.budget)
        },
        materialization_phase: synced ? 'complete' : 'status_sync_failed',
        status_sync: {
            outcome: statusSync.outcome,
            previous_status: statusSync.previous_status,
            next_status: statusSync.next_status,
            error_message: statusSync.error_message
        }
    });
    return {
        statusSync, synced, guardReason,
        artifactPath: gateHelpers.normalizePath(latchArtifactPath),
        artifactSha256: gateHelpers.fileSha256(latchArtifactPath)
    };
}

function appendSplitDecisionEvents(
    orchestratorRoot: string, taskId: string, recorded: RecordedSplitDecision, latch: ReturnType<typeof latchSplitRequiredParent>
): void {
    const { statusSync } = latch;
    appendMandatoryTaskEvent(
        orchestratorRoot,
        taskId,
        REVIEW_CYCLE_SPLIT_DECISION_EVENT,
        'BLOCKED',
        'Operator approved review-cycle split decision.',
        {
            artifact_path: recorded.artifactPath,
            artifact_sha256: recorded.artifactSha256,
            split_required_artifact_path: latch.artifactPath,
            split_required_artifact_sha256: latch.artifactSha256,
            decision: recorded.decision,
            reason: recorded.reason,
            operator_confirmed_at_utc: recorded.operatorConfirmedAtUtc
        },
        { actor: 'orchestrator' }
    );
    appendMandatoryTaskEvent(
        orchestratorRoot,
        taskId,
        'SPLIT_REQUIRED_LATCHED',
        'BLOCKED',
        'Manual review-cycle split decision latched the parent task.',
        {
            status: 'SPLIT_REQUIRED',
            guard_kind: 'review_cycle',
            guard_reason: latch.guardReason,
            artifact_path: latch.artifactPath,
            artifact_sha256: latch.artifactSha256,
            preflight_path: recorded.preflightPath,
            preflight_sha256: recorded.preflightSha256,
            status_sync_outcome: statusSync.outcome,
            decision: recorded.decision,
            decision_artifact_path: recorded.artifactPath,
            decision_artifact_sha256: recorded.artifactSha256
        },
        { actor: 'orchestrator' }
    );
    if (statusSync.outcome !== 'updated') return;
    appendMandatoryTaskEvent(
        orchestratorRoot,
        taskId,
        'STATUS_CHANGED',
        'INFO',
        `Task status changed: ${statusSync.previous_status || 'UNKNOWN'} -> SPLIT_REQUIRED.`,
        {
            previous_status: statusSync.previous_status || 'UNKNOWN',
            new_status: 'SPLIT_REQUIRED',
            reason: 'manual_review_cycle_split_decision',
            guard_kind: 'review_cycle',
            artifact_path: latch.artifactPath,
            artifact_sha256: latch.artifactSha256
        },
        { actor: 'orchestrator' }
    );
}

export function runRecordReviewCycleSplitDecisionCommand(
    options: RecordReviewCycleSplitDecisionCommandOptions
): { outputLines: string[]; exitCode: number } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const decision = normalizeReviewCycleSplitDecision(options.decision);
    const reason = String(options.reason || '').trim();
    if (!reason) {
        throw new Error('Reason is required.');
    }
    const operatorConfirmedAtUtc = String(options.operatorConfirmedAtUtc || '').trim();
    validateReviewCycleOperatorConfirmation(
        'record-review-cycle-split-decision',
        options.operatorConfirmed,
        operatorConfirmedAtUtc,
        'Ask the operator to approve splitting the task after the review-cycle guard blocks continuation, then rerun with ' +
        '--operator-confirmed yes and --operator-confirmed-at-utc "<ISO-8601 timestamp>". This gate moves the parent to SPLIT_REQUIRED and writes runtime evidence only.'
    );

    const budget = parseReviewCycleBudget(options);
    const preflightPath = resolveReviewCycleSplitDecisionPreflightPath(repoRoot, options.preflightPath);
    const preflightSha256 = gateHelpers.fileSha256(preflightPath);
    const recordedAtUtc = new Date().toISOString();

    const artifactPath = resolveReviewCycleSplitDecisionArtifactPath(repoRoot, taskId, String(options.artifactPath || ''));
    writeJsonArtifact(artifactPath, buildReviewCycleSplitDecisionArtifact({
        taskId,
        decision,
        reason,
        operatorConfirmedAtUtc,
        preflightPath,
        ...budget,
        recordedAtUtc
    }));
    const recorded: RecordedSplitDecision = {
        decision, reason, operatorConfirmedAtUtc, recordedAtUtc, budget,
        preflightPath: gateHelpers.normalizePath(preflightPath), preflightSha256,
        artifactPath: gateHelpers.normalizePath(artifactPath), artifactSha256: gateHelpers.fileSha256(artifactPath)
    };
    const latch = latchSplitRequiredParent(repoRoot, orchestratorRoot, taskId, recorded);

    const metricsPath = options.metricsPath
        ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    appendMetricsIfEnabled(repoRoot, metricsPath, {
        timestamp_utc: recordedAtUtc,
        event_type: 'review_cycle_split_decision_recorded',
        task_id: taskId,
        artifact_path: recorded.artifactPath,
        artifact_sha256: recorded.artifactSha256,
        split_required_artifact_path: latch.artifactPath,
        split_required_artifact_sha256: latch.artifactSha256,
        decision,
        ...describeReviewCycleBudget(budget),
        status_sync_outcome: latch.statusSync.outcome
    }, parseBooleanOption(options.emitMetrics, true));

    if (!latch.synced) {
        return {
            outputLines: [
                'REVIEW_CYCLE_SPLIT_DECISION_FAILED',
                `TaskId: ${taskId}`,
                `Decision: ${decision}`,
                `StatusSyncOutcome: ${latch.statusSync.outcome}`,
                `StatusSyncError: ${latch.statusSync.error_message || 'none'}`,
                `ArtifactPath: ${recorded.artifactPath}`,
                `SplitRequiredArtifactPath: ${latch.artifactPath}`
            ],
            exitCode: EXIT_GATE_FAILURE
        };
    }

    appendSplitDecisionEvents(orchestratorRoot, taskId, recorded, latch);

    return {
        outputLines: [
            'REVIEW_CYCLE_SPLIT_DECISION_RECORDED',
            `TaskId: ${taskId}`,
            `Decision: ${decision}`,
            `StatusSyncOutcome: ${latch.statusSync.outcome}`,
            `ArtifactPath: ${recorded.artifactPath}`,
            `SplitRequiredArtifactPath: ${latch.artifactPath}`,
            'WorkflowConfigMutated: false'
        ],
        exitCode: 0
    };
}
