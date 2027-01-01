import type { getPreflightContext } from '../../../../gates/compile/compile-gate';
import {
    captureCompileGeneratedProtectedArtifactHashes,
    type CompileGeneratedProtectedArtifactEvidence
} from '../../../../gates/protected-control-plane/compile-generated-protected-artifacts';
import {
    getPostPreflightSequenceEvidence,
    getRulePackEvidence,
    getRulePackEvidenceViolations
} from '../../../../gates/rule-pack/rule-pack';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../../../../gates/task-mode/task-mode';
import {
    getProtectedDirtyWorkspaceScopeFromPreflight
} from '../../../../gates/workspace/dirty-worktree-protection';
import { findNewForeignChanges } from '../../../../gates/workspace/foreign-file-changes';
import { detectTaskBaselineDrift } from '../../../../gates/workspace/task-baseline-drift';
import { readTaskWorkspaceSnapshot } from '../../../../gates/workspace/task-workspace-scope';
import type { WorkspaceSnapshot } from '../../../../gates/workspace/workspace-snapshot-cache';
import type { PlanDriftResult } from '../../../../schemas/task-plan';
import { normalizeOptionalPath } from '../../../gate-cli/gates-artifacts';
import { expandValueList } from '../../../gate-cli/gates-parser';
import {
    evaluateGateFlowOptionalSkillSelection,
    evaluateGateFlowStartupDiagnostics
} from '../support/gate-flow-runtime';
import { findExecutedCompileFailure } from './compile-flow-command-selection';
import { evaluateCompilePlanDrift } from './compile-flow-plan-drift';
import {
    runCompileFlowPreflightPipeline,
    type CompileFlowPreflightPipelineOutput
} from './compile-flow-preflight-pipeline';
import {
    buildCompileScopeDriftMessage,
    evaluateCompileProtectedManifestGuard,
    evaluateCompileWorkflowConfigGuard,
    evaluatePostCompileProtectedManifestGuard,
    formatCompileWorkflowConfigGuardFailure
} from './compile-flow-scope-guards';
import { buildClassifyChangeOrchestratorWorkRestartCommand, readCurrentTaskSummary } from './compile-flow-shared-evidence';
import { resolveBudgetTokensFromForecast } from './output-budget-filter';

type TaskModeEvidence = ReturnType<typeof getTaskModeEvidence>;
type ProtectedManifestAdmission = ReturnType<typeof evaluateCompileProtectedManifestGuard>;

/** The task and the evidence locations given on the command line. */
export interface CompileScopeRequest {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    taskModePath: string;
    rulePackPath: string;
}

/** Scope facts for the compile evidence. They are filled in as the checks proceed, so a failure keeps all earlier facts. */
export interface CompileScopeFacts {
    taskModeEvidence: TaskModeEvidence;
    rulePackEvidence: ReturnType<typeof getRulePackEvidence>;
    preflightPath: string | null;
    preflightHash: string | null;
    preflightContext: ReturnType<typeof getPreflightContext> | null;
    protectedManifestGuard: ProtectedManifestAdmission['guard'] | null;
    workspaceSnapshot: WorkspaceSnapshot | null;
    dirtyWorkspaceDrift: ReturnType<typeof detectTaskBaselineDrift>;
    /** Files outside the task that changed again since the last gate named them. */
    newForeignChanges: string[];
    postPreflightSequence: ReturnType<typeof getPostPreflightSequenceEvidence> | null;
    outputBudgetTokens: number | null;
    planDrift: PlanDriftResult | null;
}

export interface CompileScopeAdmission {
    failure: string | null;
    preflight: CompileFlowPreflightPipelineOutput;
    workspaceSnapshot: WorkspaceSnapshot;
    /** Protected state before the compile commands run; the output check compares against it. */
    protectedBaseline: Pick<ProtectedManifestAdmission, 'manifestEvidence' | 'taskOwnedManifestFiles'> & {
        generatedArtifactHashes: ReturnType<typeof captureCompileGeneratedProtectedArtifactHashes>;
        workflowConfigFileHashes: TaskModeEvidence['workflow_config_file_hashes'];
    };
}

function joinViolations(violations: readonly string[]): string | null {
    return violations.length > 0 ? violations.join(' ') : null;
}

function scopeRestartCommandBuilder(repoRoot: string, taskId: string, taskModeEvidence: TaskModeEvidence) {
    return (changedFiles: string[]) => buildClassifyChangeOrchestratorWorkRestartCommand({
        repoRoot, taskId, taskModeEvidence, taskSummary: taskModeEvidence.task_summary || null, changedFiles
    });
}

export function readInitialCompileScopeFacts(request: CompileScopeRequest): CompileScopeFacts {
    const { repoRoot, taskId, taskModePath, rulePackPath } = request;
    return {
        taskModeEvidence: getTaskModeEvidence(repoRoot, taskId, taskModePath),
        rulePackEvidence: getRulePackEvidence(repoRoot, taskId, 'TASK_ENTRY', { artifactPath: rulePackPath, taskModePath }),
        preflightPath: null,
        preflightHash: null,
        preflightContext: null,
        protectedManifestGuard: null,
        workspaceSnapshot: null,
        dirtyWorkspaceDrift: detectTaskBaselineDrift(repoRoot, taskId, null),
        newForeignChanges: [],
        postPreflightSequence: null,
        outputBudgetTokens: null,
        planDrift: null
    };
}

/** Binds the current preflight and captures the workspace and protected state the compile starts from. */
export async function admitCompileScope(
    facts: CompileScopeFacts, request: CompileScopeRequest, preflightPath: string | undefined
): Promise<CompileScopeAdmission> {
    const { repoRoot, taskId } = request;
    const preflight = await runCompileFlowPreflightPipeline({ ...request, preflightPath, taskModeEvidence: facts.taskModeEvidence });
    const { preflightContext, taskModeEvidence, rulePackEvidence } = preflight;
    facts.preflightPath = preflight.resolvedPreflightPath;
    facts.preflightHash = gateHelpers.fileSha256(preflight.resolvedPreflightPath);
    facts.preflightContext = preflightContext;
    facts.rulePackEvidence = rulePackEvidence;
    facts.taskModeEvidence = taskModeEvidence;
    let failure = joinViolations(getTaskModeEvidenceViolations(taskModeEvidence))
        ?? joinViolations(getRulePackEvidenceViolations(rulePackEvidence));
    const authorizedFiles = expandValueList(preflightContext.authorized_files, { splitDelimiters: false });
    const { guard, manifestEvidence, taskOwnedManifestFiles } = evaluateCompileProtectedManifestGuard({
        repoRoot,
        taskModeEvidence,
        phaseLabel: 'compile gate',
        preflight: preflightContext.preflight,
        preflightChangedFiles: authorizedFiles,
        buildRestartCommand: scopeRestartCommandBuilder(repoRoot, taskId, taskModeEvidence)
    });
    const generatedArtifactHashes = captureCompileGeneratedProtectedArtifactHashes(repoRoot);
    facts.protectedManifestGuard = guard;
    if (!failure && guard.status === 'BLOCK') {
        failure = guard.violations.join(' ');
    }
    let workflowConfigFileHashes = taskModeEvidence.workflow_config_file_hashes;
    if (!failure) {
        const workflowConfigGuard = evaluateCompileWorkflowConfigGuard({
            repoRoot,
            taskModeEvidence,
            phaseLabel: 'compile gate',
            baselineFileHashes: workflowConfigFileHashes,
            preflightChangedFiles: authorizedFiles
        });
        workflowConfigFileHashes = workflowConfigGuard.baselineFileHashes;
        failure = formatCompileWorkflowConfigGuardFailure(workflowConfigGuard);
    }
    const workspaceSnapshot = readTaskWorkspaceSnapshot(
        repoRoot, taskId,
        preflightContext.detection_source,
        preflightContext.include_untracked,
        authorizedFiles
    );
    facts.workspaceSnapshot = workspaceSnapshot;
    facts.dirtyWorkspaceDrift = detectTaskBaselineDrift(
        repoRoot,
        taskId,
        getProtectedDirtyWorkspaceScopeFromPreflight(preflightContext.preflight)
    );
    facts.newForeignChanges = findNewForeignChanges(repoRoot, taskId, facts.dirtyWorkspaceDrift);
    failure ||= joinViolations(preflight.timelineReadiness.violations);
    return {
        failure, preflight, workspaceSnapshot,
        protectedBaseline: { manifestEvidence, taskOwnedManifestFiles, generatedArtifactHashes, workflowConfigFileHashes }
    };
}

/** Explains a stale or missing POST_PREFLIGHT binding even when another check has already failed. */
function explainPostPreflightSequence(
    facts: CompileScopeFacts, request: CompileScopeRequest, preflight: CompileFlowPreflightPipelineOutput, failure: string | null
): string | null {
    const rulePackStatus = preflight.rulePackEvidence.evidence_status;
    const shouldExplain = !failure
        || rulePackStatus === 'EVIDENCE_FILE_MISSING'
        || rulePackStatus === 'EVIDENCE_STAGE_MISSING'
        || rulePackStatus === 'EVIDENCE_PREFLIGHT_PATH_MISMATCH'
        || rulePackStatus === 'EVIDENCE_PREFLIGHT_HASH_MISMATCH'
        || rulePackStatus === 'EVIDENCE_NOT_PASS';
    if (!shouldExplain || preflight.timelineReadiness.violations.length > 0) return null;
    facts.postPreflightSequence = getPostPreflightSequenceEvidence(request.repoRoot, request.taskId, preflight.resolvedPreflightPath, {
        artifactPath: request.rulePackPath,
        taskModePath: request.taskModePath
    });
    return joinViolations(facts.postPreflightSequence.violations);
}

/** Runs the checks that follow command selection. An earlier failure is kept and skips every check it makes irrelevant. */
export function checkCompileReadiness(facts: CompileScopeFacts, request: CompileScopeRequest, input: {
    admission: CompileScopeAdmission;
    failure: string | null;
    compileNotApplicable: boolean;
    allowPlanDrift: unknown;
    allowPlanDriftReason: string | undefined;
}): string | null {
    const { repoRoot, orchestratorRoot, taskId, taskModePath } = request;
    const { preflight, workspaceSnapshot } = input.admission;
    const { preflightContext, resolvedPreflightPath, taskModeEvidence, timelinePath, timelineReadiness } = preflight;
    let failure = input.failure;
    failure ||= joinViolations(evaluateGateFlowStartupDiagnostics({
        repoRoot, taskId, taskModePath, timelinePath, preflightPath: resolvedPreflightPath
    }));
    failure ||= joinViolations(evaluateGateFlowOptionalSkillSelection({
        orchestratorRoot,
        taskId,
        expectedPreflightPath: normalizeOptionalPath(resolvedPreflightPath) || '',
        expectedPreflightSha256: gateHelpers.fileSha256(resolvedPreflightPath),
        taskSummary: String(readCurrentTaskSummary(repoRoot, taskId, taskModeEvidence.task_summary) || ''),
        timelineEvidence: timelineReadiness.timelineEvidence
    }));
    if (input.compileNotApplicable) {
        failure ||= findExecutedCompileFailure(repoRoot, taskId);
    }
    failure = explainPostPreflightSequence(facts, request, preflight, failure) ?? failure;
    facts.outputBudgetTokens = resolveBudgetTokensFromForecast(preflightContext.budget_forecast);
    failure ||= buildCompileScopeDriftMessage({ preflightContext, workspaceSnapshot });
    if (!failure && facts.dirtyWorkspaceDrift.status === 'DRIFT_DETECTED') {
        failure = facts.dirtyWorkspaceDrift.violations.join(' ');
    }
    failure ||= evaluateCompilePlanDrift(facts, {
        repoRoot,
        taskId,
        taskModeEvidence,
        changedFiles: preflightContext.changed_files,
        allowPlanDrift: input.allowPlanDrift,
        allowPlanDriftReason: input.allowPlanDriftReason
    });
    return failure;
}

/** Rejects protected or workflow-config changes made while the compile commands ran. */
export function checkCompileOutputScope(request: CompileScopeRequest, admission: CompileScopeAdmission): {
    failure: string | null;
    generatedArtifacts: CompileGeneratedProtectedArtifactEvidence | null;
} {
    const { repoRoot, taskId } = request;
    const { preflight: { preflightContext, taskModeEvidence }, protectedBaseline } = admission;
    const phaseLabel = 'compile output validation';
    const workflowConfigFailure = formatCompileWorkflowConfigGuardFailure(evaluateCompileWorkflowConfigGuard({
        repoRoot,
        taskModeEvidence,
        phaseLabel,
        baselineFileHashes: protectedBaseline.workflowConfigFileHashes
    }));
    if (workflowConfigFailure) return { failure: workflowConfigFailure, generatedArtifacts: null };
    const { guard, compileGeneratedProtectedArtifacts } = evaluatePostCompileProtectedManifestGuard({
        repoRoot,
        taskModeEvidence,
        phaseLabel,
        preflight: preflightContext.preflight,
        preflightChangedFiles: expandValueList(preflightContext.changed_files, { splitDelimiters: false }),
        preCompileManifestEvidence: protectedBaseline.manifestEvidence,
        preCompileTaskOwnedManifestFiles: protectedBaseline.taskOwnedManifestFiles,
        preCompileGeneratedArtifactHashes: protectedBaseline.generatedArtifactHashes,
        buildRestartCommand: scopeRestartCommandBuilder(repoRoot, taskId, taskModeEvidence)
    });
    return {
        failure: guard?.status === 'BLOCK' ? guard.violations.join(' ') : null,
        generatedArtifacts: compileGeneratedProtectedArtifacts
    };
}
