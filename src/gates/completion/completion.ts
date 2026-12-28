import { recordedOutOfScopeNotice } from '../full-suite/recorded-out-of-scope-failures';
import { resolveRestartTaskIntentFromPreflightPath } from '../review-context/review-context-task-criteria-binding';
import * as path from 'node:path';
import {
    normalizePath,
    joinOrchestratorPath,
    resolvePathInsideRepo
} from '../shared';
import { getNoOpEvidence, getTaskModeEvidence, type TaskModeEvidenceResult } from '../task-mode';
import { getRulePackEvidence } from '../rule-pack';
import { readOptionalArtifactStringField } from './completion-evidence';
import { validatePreflightForCompletion } from './completion-verdict';

import {
    buildCoherentCycleRestartCommand,
    buildReviewCycleRestartCommand
} from './completion-reporting';
import type { FrozenReviewExecutionPolicyBinding } from '../../policy/effective-review-snapshot';
import { validateCompletionGateEvidence } from './completion-gate-evidence';
import { validateCompletionLifecycle } from './completion-lifecycle-evidence';
import { resolveCompletionReviewPolicy, resolveCompletionTaskTestPolicy, type CompletionReviewPolicy } from './completion-policy';
import { collectCompletionReviewVerdict } from './completion-review-verdict';
import { validateCompletionValidationEvidence } from './completion-validation-evidence';
import { describeNewForeignChanges } from '../workspace/foreign-file-changes';

export { detectCodeChanged, preflightRequiresAnyReview } from '../preflight';

export {
    quotePowerShellCliValue,
    buildCoherentCycleRestartCommand,
    buildReviewCycleRestartCommand,
    formatCompletionGateResult
} from './completion-reporting';

export {
    collectOrderedTimelineEvents,
    readJsonArtifact,
    ensurePassedArtifactStatus,
    readOptionalArtifactStringField,
    normalizeTimelineDetailString,
    getTimelineSkillId,
    getTimelineReferencePath,
    eventMatchesReviewSkill,
    eventMatchesStage,
    findLatestTimelineEvent,
    findLatestStageOccurrence,
    findLatestStageOccurrenceInRange,
    findLatestRecordedReviewContextPath
} from './completion-evidence';
export type { TimelineEventEntry } from './completion-evidence';

export {
    STAGE_SEQUENCE_ORDER,
    NO_REVIEW_RECORDED_STAGE_SEQUENCE_ORDER,
    NON_CODE_STAGE_SEQUENCE_ORDER,
    REVIEW_CONTRACTS,
    EMPTY_REVIEW_MARKERS,
    CANONICAL_REVIEW_SECTION_HEADINGS,
    countCanonicalReviewSectionHeadings,
    validateStageSequence,
    validateZeroDiffCompletionEvidence,
    validateReviewSkillEvidence,
    validatePreflightForCompletion,
    isTrivialReview,
    extractMarkdownSectionLines,
    formatAcceptedReviewSectionHeadingShapes,
    getCanonicalReviewSectionHeading,
    normalizeCanonicalReviewSectionHeadings,
    normalizeReviewListText,
    isMeaningfulReviewEntry,
    getMarkdownMeaningfulEntries,
    getFindingsBySeverity,
    getReviewArtifactFindingsEvidence,
    getReviewFindingsEvidenceFromValidationArtifact
} from './completion-verdict';
export type { StageSequenceEvidence, ZeroDiffCompletionEvidence } from './completion-verdict';


export interface RunCompletionGateOptions {
    repoRoot?: string;
    preflightPath: string;
    taskId?: string;
    taskModePath?: string;
    rulePackPath?: string;
    reviewsRoot?: string;
    compileEvidencePath?: string;
    reviewEvidencePath?: string;
    docImpactPath?: string;
    timelinePath?: string;
    noOpArtifactPath?: string;
    handshakePath?: string;
    shellSmokePath?: string;
}

function resolveCompletionGatePaths(
    options: RunCompletionGateOptions,
    repoRoot: string,
    preflightPath: string,
    taskId: string | null
) {
    const reviewsRoot = options.reviewsRoot
        ? resolvePathInsideRepo(options.reviewsRoot, repoRoot, { allowMissing: true }) as string
        : path.dirname(preflightPath);
    const resolveArtifactPath = (explicitPath: string | undefined, artifactName: string): string => explicitPath
        ? resolvePathInsideRepo(explicitPath, repoRoot, { allowMissing: true }) as string
        : path.join(reviewsRoot, `${taskId}-${artifactName}.json`);
    return {
        reviewsRoot,
        compileEvidencePath: resolveArtifactPath(options.compileEvidencePath, 'compile-gate'),
        reviewEvidencePath: resolveArtifactPath(options.reviewEvidencePath, 'review-gate'),
        docImpactPath: resolveArtifactPath(options.docImpactPath, 'doc-impact'),
        timelinePath: options.timelinePath
            ? resolvePathInsideRepo(options.timelinePath, repoRoot, { allowMissing: true }) as string
            : joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`))
    };
}

/** Plan metadata from task-mode evidence (informational, never blocks) */
function describeTaskPlan(plan: TaskModeEvidenceResult['plan']) {
    return {
        plan_guided: !!plan,
        plan_path: plan?.plan_path ?? null,
        plan_sha256: plan?.plan_sha256 ?? null,
        plan_summary: plan?.plan_summary ?? null
    };
}

function buildCompletionRestartCommands(input: {
    repoRoot: string;
    taskId: string | null;
    preflightPath: string;
    taskModeEvidence: TaskModeEvidenceResult;
    compileEvidence: Record<string, unknown> | null;
    coherentCycleRestartRequired: boolean;
    reviewCycleRestartRequired: boolean;
}): { coherentCycle: string | null; reviewCycle: string | null } {
    const { repoRoot, taskId, taskModeEvidence, compileEvidence } = input;
    if (!taskId) return { coherentCycle: null, reviewCycle: null };
    // The intent next-step classifies the task with: a restart then keeps the passed reviews' criteria binding.
    const taskIntent = resolveRestartTaskIntentFromPreflightPath(repoRoot, taskId, input.preflightPath, taskModeEvidence)
        || taskModeEvidence.task_summary;
    const preflightPath = normalizePath(input.preflightPath);
    const commandsPath = readOptionalArtifactStringField(compileEvidence, 'commands_path');
    const outputFiltersPath = readOptionalArtifactStringField(compileEvidence, 'output_filters_path');
    return {
        coherentCycle: input.coherentCycleRestartRequired
            ? buildCoherentCycleRestartCommand(
                repoRoot,
                taskId,
                preflightPath,
                taskModeEvidence.evidence_path,
                commandsPath,
                outputFiltersPath,
                {
                    requiresOperatorConfirmation:
                        taskModeEvidence.orchestrator_work === true
                        || taskModeEvidence.workflow_config_work === true,
                    taskIntent
                }
            )
            : null,
        reviewCycle: input.reviewCycleRestartRequired
            ? buildReviewCycleRestartCommand(
                repoRoot,
                taskId,
                preflightPath,
                taskModeEvidence.evidence_path,
                commandsPath,
                outputFiltersPath,
                taskIntent
            )
            : null
    };
}

/** The ordered task timeline and the reviews it proves; the stage evidence also names the review skills it found. */
function validateLifecycleAndReviews(input: {
    repoRoot: string;
    validatedPreflight: ReturnType<typeof validatePreflightForCompletion>;
    paths: Pick<ReturnType<typeof resolveCompletionGatePaths>, 'reviewsRoot' | 'reviewEvidencePath' | 'timelinePath'>;
    taskModePath: string;
    taskSummary: string | null;
    noOpEvidence: ReturnType<typeof getNoOpEvidence>;
    compileGateRequired: boolean;
    reviewPolicy: CompletionReviewPolicy;
}) {
    const { repoRoot, validatedPreflight, reviewPolicy } = input;
    const { reviewsRoot, reviewEvidencePath, timelinePath } = input.paths;
    const lifecycle = validateCompletionLifecycle({
        repoRoot,
        taskId: validatedPreflight.resolved_task_id || '',
        timelinePath,
        preflight: validatedPreflight.preflight,
        taskSummary: input.taskSummary,
        noOpEvidence: input.noOpEvidence,
        compileGateRequired: input.compileGateRequired
    });
    const { orderedEvents, stageSequence } = lifecycle;
    const reviewVerdict = collectCompletionReviewVerdict({
        repoRoot,
        taskId: validatedPreflight.resolved_task_id,
        taskModePath: input.taskModePath,
        reviewsRoot,
        reviewEvidencePath,
        timelinePath,
        preflight: validatedPreflight.preflight || {},
        preflightPath: validatedPreflight.preflight_path,
        preflightSha256: validatedPreflight.preflight_hash || '',
        codeChanged: lifecycle.codeChanged,
        orderedEvents,
        reviewExecutionPolicyMode: reviewPolicy.mode,
        reviewDependencyGraph: reviewPolicy.dependencyGraph
    });
    const { reviewSkillEvidence } = reviewVerdict;
    stageSequence.review_skill_ids = reviewSkillEvidence.skill_ids;
    stageSequence.review_skill_reference_paths = reviewSkillEvidence.reference_paths;
    stageSequence.review_artifact_keys = reviewSkillEvidence.artifact_keys;
    stageSequence.reviewer_execution_modes = reviewSkillEvidence.reviewer_execution_modes;
    return { lifecycle, reviewVerdict };
}

export function runCompletionGate(options: RunCompletionGateOptions) {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const preflightPath = resolvePathInsideRepo(options.preflightPath, repoRoot) as string;
    const validatedPreflight = validatePreflightForCompletion(preflightPath, options.taskId || '');
    const errors: string[] = [...validatedPreflight.errors];
    const resolvedTaskId = validatedPreflight.resolved_task_id;

    const paths = resolveCompletionGatePaths(options, repoRoot, preflightPath, resolvedTaskId);
    const { reviewsRoot, compileEvidencePath, docImpactPath, timelinePath } = paths;
    const taskModeEvidence = getTaskModeEvidence(repoRoot, resolvedTaskId, options.taskModePath || '');
    const rulePackEvidence = getRulePackEvidence(repoRoot, resolvedTaskId, 'POST_PREFLIGHT', {
        artifactPath: options.rulePackPath || '',
        preflightPath,
        taskModePath: options.taskModePath || ''
    });
    const preflight = validatedPreflight.preflight || {};
    const reviewPolicy = resolveCompletionReviewPolicy(
        preflight,
        taskModeEvidence.profile_policy_snapshot?.review_execution_policy as FrozenReviewExecutionPolicyBinding | undefined
    );
    const taskTestPolicy = resolveCompletionTaskTestPolicy(repoRoot, resolvedTaskId, preflight, reviewPolicy.dependencyGraph);
    errors.push(...taskTestPolicy.violations);
    const noOpEvidence = getNoOpEvidence(repoRoot, resolvedTaskId, options.noOpArtifactPath || '', preflightPath);
    const compileGateRequired = !taskTestPolicy.zeroDiffWithoutReviewableScope || noOpEvidence.evidence_status !== 'PASS';
    const gateEvidence = validateCompletionGateEvidence({
        repoRoot,
        validatedPreflight,
        handshakePath: options.handshakePath || '',
        shellSmokePath: options.shellSmokePath || '',
        timelinePath,
        compileEvidencePath,
        docImpactPath,
        compileGateRequired,
        taskModeEvidence,
        rulePackEvidence
    });
    errors.push(...gateEvidence.violations);

    const { lifecycle, reviewVerdict } = validateLifecycleAndReviews({
        repoRoot,
        validatedPreflight,
        paths,
        taskModePath: options.taskModePath || '',
        taskSummary: taskModeEvidence.task_summary,
        noOpEvidence,
        compileGateRequired,
        reviewPolicy
    });
    const { stageSequence } = lifecycle;
    errors.push(...lifecycle.violations, ...reviewVerdict.violations);

    const validationEvidence = validateCompletionValidationEvidence({
        repoRoot,
        validatedPreflight,
        reviewsRoot,
        timelinePath,
        orderedEvents: lifecycle.orderedEvents,
        compileGateRequired,
        taskTestPolicy,
        taskPlan: taskModeEvidence.plan,
        docImpactEvidence: gateEvidence.docImpactEvidence
    });
    errors.push(...validationEvidence.violations);

    const restartCommands = buildCompletionRestartCommands({
        repoRoot,
        taskId: resolvedTaskId,
        preflightPath,
        taskModeEvidence,
        compileEvidence: gateEvidence.compileEvidence,
        coherentCycleRestartRequired: stageSequence.violations.length > 0
            || gateEvidence.startupRecovery?.nextGate === 'restart-coherent-cycle',
        reviewCycleRestartRequired: stageSequence.violations.length === 0
            && errors.length > 0
            && reviewVerdict.reviewCycleIncomplete
    });

    const [foreignChanges] = describeNewForeignChanges(repoRoot, resolvedTaskId, gateEvidence.dirtyWorkspaceProtection);

    return {
        status: errors.length > 0 ? 'FAILED' : 'PASSED',
        outcome: errors.length > 0 ? 'FAIL' : 'PASS',
        task_id: resolvedTaskId,
        repo_root: normalizePath(repoRoot),
        preflight_path: normalizePath(preflightPath),
        reviews_root: normalizePath(reviewsRoot),
        task_mode_path: taskModeEvidence.evidence_path,
        rule_pack_path: rulePackEvidence.evidence_path,
        handshake_path: gateEvidence.handshakePath,
        shell_smoke_path: gateEvidence.shellSmokePath,
        compile_evidence_path: normalizePath(compileEvidencePath),
        review_evidence_path: normalizePath(paths.reviewEvidencePath),
        doc_impact_path: normalizePath(docImpactPath),
        timeline_path: normalizePath(timelinePath),
        review_artifacts: reviewVerdict.reviewArtifacts,
        grouped_follow_up_required: reviewVerdict.groupedFollowUpRequired,
        scope_category: reviewVerdict.scopeCategory,
        stage_sequence_evidence: stageSequence,
        reviewer_routing_enforcement: reviewVerdict.reviewerRoutingEnforcement,
        review_trust_summary: reviewVerdict.reviewTrustSummary,
        deferred_followup_evidence: reviewVerdict.deferredFollowupEvidence,
        full_suite_validation_evidence: validationEvidence.fullSuiteValidation,
        recorded_out_of_scope_failures_notice: recordedOutOfScopeNotice(repoRoot, resolvedTaskId || ''),
        ...(foreignChanges ? { foreign_changes_notice: foreignChanges } : {}),
        project_memory_impact_evidence: validationEvidence.projectMemoryImpact,
        zero_diff_evidence: lifecycle.zeroDiffEvidence,
        dirty_workspace_protection_evidence: gateEvidence.dirtyWorkspaceProtection,
        compile_generated_protected_artifact_evidence: gateEvidence.compileGeneratedArtifacts,
        plan: describeTaskPlan(taskModeEvidence.plan),
        isolation_mode_warnings: gateEvidence.isolationWarnings,
        coherent_cycle_restart_command: restartCommands.coherentCycle,
        review_cycle_restart_command: restartCommands.reviewCycle,
        violations: errors
    };
}
