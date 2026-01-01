import * as path from 'node:path';
import { resolveParentCompletionPolicy } from '../../../../core/parent-completion-policy';
import { parseTaskQueueEntriesFromContent } from '../../../../core/task-queue-read';
import { readParentAuditEnabled } from '../../../../gates/parent-audit/parent-audit-contract';
import { isParentAuditFollowUp } from '../../../../gates/parent-audit/parent-audit-follow-up';
import {
    appendMandatoryTaskEvent,
    assertValidTaskId
} from '../../../../gate-runtime/task-events';
import {
    buildStrictDecompositionDecisionArtifact,
    normalizeEstimatedChangedFiles,
    normalizeStrictDecompositionDecision,
    resolveStrictDecompositionDecisionArtifactPath,
    type StrictDecompositionDecisionArtifact
} from '../../../../gates/task-mode/strict-decomposition-decision';
import { readContainedTaskQueueText, readStrictDecompositionTaskPlan, type StrictDecompositionTaskPlan } from '../../../../gates/task-mode/strict-decomposition-plan';
import {
    assessStrictDecompositionPlanConformance,
    normalizeStrictDecompositionPlanCapRevision,
    normalizeStrictDecompositionPlanDispositions,
    type StrictDecompositionRecheckBaseline
} from '../../../../gates/task-mode/strict-decomposition-plan-conformance';
import { readStrictDecompositionPreflightChangedFilesCount } from '../../../../gates/task-mode/strict-decomposition-recheck';
import { safeReadJson } from '../../../../gates/task-audit/task-audit-summary-collectors';
import { collectTrackedChangeFiles, collectVisibleUntrackedFiles } from '../../../../gates/full-suite/full-suite-repair-capture';
import { TASK_QUEUE_FILENAME } from '../../../../core/orchestration-constants';
import { readStrictDecompositionFailedReviewState } from '../../../../gates/next-step/next-step-strict-decomposition-routing';
import {
    readStrictDecompositionWorkPackageContractFile,
    validateStrictDecompositionWorkPackageFindingSources
} from '../../../../gates/task-mode/strict-decomposition-work-package-contract';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    resolveDefaultMetricsPath,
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
import {
    buildGateCommandPrefix,
    quotePowerShellCliValue
} from './task-mode-command-format';

export interface RecordStrictDecompositionDecisionCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    decision?: unknown;
    taskProfile?: unknown;
    taskSummary?: unknown;
    reason?: unknown;
    scopeRisk?: unknown;
    expectedReviewTypes?: unknown;
    atomicityConstraints?: unknown;
    proposedChildTaskIds?: unknown;
    workPackageContractPath?: unknown;
    estimatedChangedFiles?: unknown;
    planDispositions?: unknown;
    planCapRevision?: unknown;
    /** The inputs next-step navigates with; the baseline is read from them so both see the same counts. */
    preflightPath?: unknown;
    eventsRoot?: unknown;
    actor?: unknown;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

function resolveContainedStrictDecompositionWritePath(repoRoot: string, pathValue: string, label: string): string {
    const resolvedPath = requireResolvedPath(gateHelpers.resolvePathInsideRepo(pathValue, repoRoot, {
        allowMissing: true,
        enforceInside: true
    }), label);
    if (!gateHelpers.isPathRealpathInsideRoot(resolvedPath, repoRoot, { allowMissing: true })) {
        throw new Error(`${label} must stay inside repo root after realpath resolution: ${gateHelpers.normalizePath(resolvedPath)}`);
    }
    return resolvedPath;
}

function resolveBaselineInput(repoRoot: string, value: unknown, fallback: string, label: string): string {
    const requested = String(value ?? '').trim();
    if (!requested) return fallback;
    return resolveContainedStrictDecompositionWritePath(repoRoot, requested, label);
}

/** Changed tracked and visible untracked files besides TASK.md, or null outside a Git worktree. */
function countWorkspaceChangedFiles(repoRoot: string): number | null {
    try {
        const files = new Set([...collectTrackedChangeFiles(repoRoot).all, ...collectVisibleUntrackedFiles(repoRoot)]);
        files.delete(TASK_QUEUE_FILENAME);
        return files.size;
    } catch {
        return null;
    }
}

/** Reads the counts from the preflight and the timeline next-step navigates with, and records which ones they were. */
function readStrictDecompositionRecheckBaseline(
    repoRoot: string,
    taskId: string,
    options: RecordStrictDecompositionDecisionCommandOptions
): StrictDecompositionRecheckBaseline {
    const preflightPath = resolveBaselineInput(repoRoot, options.preflightPath,
        gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-preflight.json`)), 'PreflightPath');
    const eventsRoot = resolveBaselineInput(repoRoot, options.eventsRoot,
        gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')), 'EventsRoot');
    // The same reader as next-step: an unreadable preflight counts as missing for both, so the command never throws
    // where navigation offered it. next-step then regenerates the preflight through classify-change.
    const preflight = safeReadJson(preflightPath);
    const failed = readStrictDecompositionFailedReviewState(repoRoot, eventsRoot, taskId);
    const preflightChangedFiles = readStrictDecompositionPreflightChangedFilesCount(preflight);
    return {
        preflight_changed_files_count: preflightChangedFiles,
        workspace_changed_files_count: preflightChangedFiles === null ? countWorkspaceChangedFiles(repoRoot) : null,
        failed_non_test_review_count: failed.failedNonTestReviewCount,
        preflight_path: gateHelpers.normalizePath(path.relative(repoRoot, preflightPath)),
        events_root: gateHelpers.normalizePath(path.relative(repoRoot, eventsRoot))
    };
}

function buildStrictDecompositionPlanRefusal(
    repoRoot: string,
    taskId: string,
    options: RecordStrictDecompositionDecisionCommandOptions,
    plan: StrictDecompositionTaskPlan,
    violations: string[]
): Error {
    const reviewTypes = expandValueList(options.expectedReviewTypes || [], { splitDelimiters: true });
    const queue = readContainedTaskQueueText(repoRoot);
    const queueProfile = queue.status === 'read' ? parseTaskQueueEntriesFromContent(queue.text).get(taskId)?.profile : null;
    const taskProfile = queueProfile || String(options.taskProfile || 'strict');
    const childIds = plan.hard_file_cap || plan.planned_child_task_ids.length < 2 ? [] : plan.planned_child_task_ids;
    const splitCommand = [
        `${buildGateCommandPrefix(repoRoot)} gate record-strict-decomposition-decision`,
        `--task-id ${quotePowerShellCliValue(taskId)}`,
        `--decision ${quotePowerShellCliValue('split-required')}`,
        `--task-profile ${quotePowerShellCliValue(taskProfile)}`,
        `--task-summary ${quotePowerShellCliValue(String(options.taskSummary || '<task summary>'))}`,
        `--reason ${quotePowerShellCliValue('<why the planned sub-cards or the file cap require a split>')}`,
        `--scope-risk ${quotePowerShellCliValue(String(options.scopeRisk || '<scope/risk summary>'))}`,
        ...(reviewTypes.length > 0 ? reviewTypes : ['none']).map((type) => `--expected-review-type ${quotePowerShellCliValue(type)}`),
        `--atomicity-constraint ${quotePowerShellCliValue('<what must stay together>')}`,
        ...childIds.map((childId) => `--proposed-child-task-id ${quotePowerShellCliValue(childId)}`),
        `--work-package-contract-path ${quotePowerShellCliValue('<root-cause-work-package-contract.json>')}`,
        ...(String(options.preflightPath ?? '').trim() ? [`--preflight-path ${quotePowerShellCliValue(String(options.preflightPath).trim())}`] : []),
        ...(String(options.eventsRoot ?? '').trim() ? [`--events-root ${quotePowerShellCliValue(String(options.eventsRoot).trim())}`] : []),
        `--repo-root ${quotePowerShellCliValue('.')}`
    ].join(' ');
    return new Error([
        `Decision ${String(options.decision)} does not address the task plan: ${violations.join(' ')}`,
        `Plan sources: ${plan.sources.map((source) => `${source.path || source.kind} (${source.status})`).join(', ') || 'none'}.`,
        `Split the work instead: ${splitCommand}`
    ].join('\n'));
}

/** The decision as an artifact, refused when it does not address the plan or when its finding sources are invalid. */
function buildVerifiedDecisionArtifact(
    repoRoot: string,
    taskId: string,
    options: RecordStrictDecompositionDecisionCommandOptions
): StrictDecompositionDecisionArtifact {
    const decision = normalizeStrictDecompositionDecision(options.decision);
    const taskPlan = readStrictDecompositionTaskPlan(repoRoot, taskId);
    const recheckBaseline = readStrictDecompositionRecheckBaseline(repoRoot, taskId, options);
    const estimatedChangedFiles = normalizeEstimatedChangedFiles(options.estimatedChangedFiles);
    const planDispositions = normalizeStrictDecompositionPlanDispositions(
        expandValueList(options.planDispositions || [], { splitDelimiters: false }));
    const planCapRevision = normalizeStrictDecompositionPlanCapRevision(options.planCapRevision);
    const planViolations = assessStrictDecompositionPlanConformance({
        decision, taskId, plan: taskPlan, estimatedChangedFiles, planDispositions, planCapRevision, recheckBaseline
    });
    if (planViolations.length > 0) {
        throw buildStrictDecompositionPlanRefusal(repoRoot, taskId, options, taskPlan, planViolations);
    }

    const artifact = buildStrictDecompositionDecisionArtifact({
        estimatedChangedFiles,
        planDispositions,
        planCapRevision,
        taskPlan,
        recheckBaseline,
        taskId,
        decision: options.decision,
        parentCompletionPolicy: resolveParentCompletionPolicy('runtime',
            readParentAuditEnabled(repoRoot) && !isParentAuditFollowUp(repoRoot, taskId)),
        taskProfile: options.taskProfile,
        taskSummary: options.taskSummary,
        reason: options.reason,
        scopeRisk: options.scopeRisk,
        expectedReviewTypes: expandValueList(options.expectedReviewTypes || [], { splitDelimiters: true }),
        atomicityConstraints: expandValueList(options.atomicityConstraints || [], { splitDelimiters: false }),
        proposedChildTaskIds: expandValueList(options.proposedChildTaskIds || [], { splitDelimiters: true }),
        workPackageContract: readStrictDecompositionWorkPackageContractFile(
            repoRoot,
            options.workPackageContractPath
        )
    });
    if (artifact.work_package_contract) {
        const sourceViolations = validateStrictDecompositionWorkPackageFindingSources(
            repoRoot,
            taskId,
            artifact.work_package_contract
        );
        if (sourceViolations.length > 0) {
            throw new Error(`WorkPackageContract finding sources are invalid: ${sourceViolations.join(' ')}`);
        }
    }
    return artifact;
}

/** The decision fields that metrics and the task event both carry. */
function summarizeDecision(artifact: StrictDecompositionDecisionArtifact) {
    return {
        task_profile: artifact.task_profile,
        expected_review_types: artifact.expected_review_types,
        expected_review_types_declared_none: artifact.expected_review_types_declared_none,
        proposed_child_task_ids: artifact.proposed_children.map((child) => child.task_id),
        work_package_task_ids: artifact.work_package_contract?.work_packages.map((entry) => entry.task_id) || [],
        finding_obligation_ids: artifact.work_package_contract?.finding_obligations.map((entry) => entry.obligation_id) || [],
        work_package_contract_sha256: artifact.work_package_contract_sha256,
        task_summary_sha256: artifact.task_summary_sha256,
        estimated_changed_files: artifact.estimated_changed_files ?? null,
        plan_file_cap: artifact.task_plan?.file_cap ?? null
    };
}

function describeRecordedDecision(taskId: string, artifactPath: string, artifact: StrictDecompositionDecisionArtifact): string[] {
    return [
        'STRICT_DECOMPOSITION_DECISION_RECORDED',
        `TaskId: ${taskId}`,
        `Decision: ${artifact.decision}`,
        `ExpectedReviews: ${artifact.expected_review_types_declared_none ? 'none' : artifact.expected_review_types.join(',')}`,
        `ProposedChildren: ${artifact.proposed_children.map((child) => child.task_id).join(',') || 'none'}`,
        `WorkPackages: ${artifact.work_package_contract?.work_packages.length || 0}`,
        `FindingObligations: ${artifact.work_package_contract?.finding_obligations.length || 0}`,
        `EstimatedChangedFiles: ${artifact.estimated_changed_files ?? 'not recorded'}`,
        `TaskPlan: sub-cards ${artifact.task_plan?.sub_card_plan ? 'planned' : 'none'}; file cap ${artifact.task_plan?.file_cap ?? 'none'}`
            + (artifact.task_plan?.hard_file_cap ? `; hard cap ${artifact.task_plan.hard_file_cap}` : ''),
        ...(artifact.plan_cap_revision
            ? [`PlanCapRevision: estimate ${artifact.estimated_changed_files} over the cap of ${artifact.plan_cap_revision.file_cap} files: ${artifact.plan_cap_revision.justification}`]
            : []),
        `ArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`
    ];
}

export function runRecordStrictDecompositionDecisionCommand(
    options: RecordStrictDecompositionDecisionCommandOptions
): { outputLines: string[]; exitCode: number } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const artifactPath = resolveStrictDecompositionDecisionArtifactPath(
        repoRoot,
        taskId,
        String(options.artifactPath || '')
    );
    const artifact = buildVerifiedDecisionArtifact(repoRoot, taskId, options);
    writeJsonArtifact(artifactPath, artifact);

    const metricsPath = options.metricsPath
        ? resolveContainedStrictDecompositionWritePath(repoRoot, options.metricsPath, 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    appendMetricsIfEnabled(repoRoot, metricsPath, {
        timestamp_utc: artifact.timestamp_utc,
        event_type: 'strict_decomposition_decision_recorded',
        task_id: taskId,
        artifact_path: gateHelpers.normalizePath(artifactPath),
        decision: artifact.decision,
        ...summarizeDecision(artifact)
    }, parseBooleanOption(options.emitMetrics, true));

    appendMandatoryTaskEvent(
        orchestratorRoot,
        taskId,
        'STRICT_DECOMPOSITION_DECISION_RECORDED',
        'INFO',
        'Strict decomposition decision recorded.',
        {
            artifact_path: gateHelpers.normalizePath(artifactPath),
            decision: artifact.decision,
            artifact_sha256: gateHelpers.fileSha256(artifactPath),
            ...summarizeDecision(artifact),
            plan_hard_file_cap: artifact.task_plan?.hard_file_cap ?? null,
            plan_cap_revision: artifact.plan_cap_revision ?? null,
            planned_sub_card_task_ids: artifact.task_plan?.planned_child_task_ids ?? [],
            recheck_baseline: artifact.recheck_baseline ?? null
        }
    );

    return { outputLines: describeRecordedDecision(taskId, artifactPath, artifact), exitCode: 0 };
}
