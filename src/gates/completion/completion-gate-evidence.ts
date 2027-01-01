import { getProtectedDirtyWorkspaceScopeFromPreflight } from '../workspace';
import { detectTaskBaselineDrift } from '../workspace/task-baseline-drift';
import { getTaskModeEvidenceViolations, type TaskModeEvidenceResult } from '../task-mode';
import {
    getHandshakeEvidence,
    getHandshakeEvidenceViolations,
    getShellSmokeEvidence,
    getShellSmokeEvidenceViolations
} from '../diagnostics';
import { readStartupEvidenceRecovery } from '../diagnostics/startup-evidence-recovery';
import { getRulePackEvidenceViolations, type getRulePackEvidence } from '../rule-pack';
import { ensurePassedArtifactStatus, readJsonArtifact } from './completion-evidence';
import { validateIsolationForCompletion, validateProtectedControlPlaneForCompletion } from './completion-protected-control-plane';
import { supportingDocsConflict } from '../next-step/next-step-preflight-workspace-readiness';
import type { validatePreflightForCompletion } from './completion-verdict-preflight';

/** Lost or corrupt startup evidence binds no review: name Garda's rebuild (or the operator handoff) explicitly. */
function validateStartupEvidence(input: Parameters<typeof readStartupEvidenceRecovery>[0] & {
    handshakeEvidence: ReturnType<typeof getHandshakeEvidence>;
    shellSmokeEvidence: ReturnType<typeof getShellSmokeEvidence>;
}) {
    const violations = [
        ...getHandshakeEvidenceViolations(input.handshakeEvidence),
        ...getShellSmokeEvidenceViolations(input.shellSmokeEvidence)
    ];
    const recovery = violations.length > 0 && input.taskId && input.timelinePath ? readStartupEvidenceRecovery(input) : null;
    if (recovery) violations.push(recovery.guidance);
    return { violations, recovery };
}

/** The gate artifacts recorded for this preflight, checked together with the protected files of the workspace. */
export function validateCompletionGateEvidence(input: {
    repoRoot: string;
    validatedPreflight: ReturnType<typeof validatePreflightForCompletion>;
    handshakePath: string;
    shellSmokePath: string;
    timelinePath: string;
    compileEvidencePath: string;
    docImpactPath: string;
    compileGateRequired: boolean;
    taskModeEvidence: TaskModeEvidenceResult;
    rulePackEvidence: ReturnType<typeof getRulePackEvidence>;
}) {
    const { repoRoot, validatedPreflight, timelinePath, compileGateRequired, taskModeEvidence } = input;
    const taskId = validatedPreflight.resolved_task_id;
    const preflight = validatedPreflight.preflight || {};
    const violations: string[] = [];
    const handshakeEvidence = getHandshakeEvidence(repoRoot, taskId, { artifactPath: input.handshakePath, timelinePath });
    const shellSmokeEvidence = getShellSmokeEvidence(repoRoot, taskId, { artifactPath: input.shellSmokePath, timelinePath });
    const dirtyWorkspaceProtection = detectTaskBaselineDrift(
        repoRoot,
        taskId || '',
        getProtectedDirtyWorkspaceScopeFromPreflight(preflight)
    );
    const compileEvidence = compileGateRequired
        ? readJsonArtifact(input.compileEvidencePath, 'Compile gate', violations)
        : null;
    const protectedControlPlane = validateProtectedControlPlaneForCompletion({
        repoRoot,
        taskId: taskId || '',
        preflightPath: validatedPreflight.preflight_path,
        preflightSha256: validatedPreflight.preflight_hash || '',
        preflight,
        compileEvidence,
        taskModeEvidence
    });
    violations.push(...protectedControlPlane.violations);

    const docImpactEvidence = readJsonArtifact(input.docImpactPath, 'Doc impact gate', violations);
    if (compileGateRequired) {
        ensurePassedArtifactStatus(compileEvidence, 'Compile gate', violations);
    }
    ensurePassedArtifactStatus(docImpactEvidence, 'Doc impact gate', violations);
    if (supportingDocsConflict(repoRoot, preflight, docImpactEvidence)) {
        violations.push('The supporting documents changed. Refresh doc-impact for the current files.');
    }
    violations.push(...getTaskModeEvidenceViolations(taskModeEvidence));
    violations.push(...getRulePackEvidenceViolations(input.rulePackEvidence));
    const startupEvidence = validateStartupEvidence({
        repoRoot, taskId: taskId || '', timelinePath,
        handshakeEvidence, shellSmokeEvidence
    });
    violations.push(...startupEvidence.violations);
    violations.push(...dirtyWorkspaceProtection.violations);

    const isolationEvidence = validateIsolationForCompletion({
        repoRoot,
        preflight,
        orchestratorWork: !!taskModeEvidence.orchestrator_work,
        isolationConfig: protectedControlPlane.isolationConfig,
        compileGeneratedChangedFiles: protectedControlPlane.compileGeneratedArtifacts.allowed_changed_files
    });
    violations.push(...isolationEvidence.violations);

    return {
        handshakePath: handshakeEvidence.evidence_path,
        shellSmokePath: shellSmokeEvidence.evidence_path,
        compileEvidence,
        docImpactEvidence,
        dirtyWorkspaceProtection,
        compileGeneratedArtifacts: protectedControlPlane.compileGeneratedArtifacts,
        startupRecovery: startupEvidence.recovery,
        isolationWarnings: [...protectedControlPlane.warnings, ...isolationEvidence.warnings],
        violations
    };
}
