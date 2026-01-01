import { loadIsolationModeConfig } from '../../../../gates/isolation/isolation-mode';
import { resolveIsolatedOrchestratorRoot } from '../../../../gates/isolation/isolation-sandbox';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { assessProtectedManifest } from '../../../../validators/protected-manifest-assessment';

export type ProtectedManifestEvidence = ReturnType<typeof gateHelpers.evaluateProtectedControlPlaneManifest>;

/** Why the trusted manifest does not satisfy isolation mode, or null when isolation does not object. */
function describeIsolationManifestProblem(
    isolationConfig: ReturnType<typeof loadIsolationModeConfig>,
    manifestEvidence: ProtectedManifestEvidence
): string | null {
    if (!isolationConfig.enabled || !isolationConfig.require_manifest_match_before_task) {
        return null;
    }
    if (manifestEvidence.status === 'MISSING') {
        return 'Control-plane isolation requires a trusted manifest, but none was found. Run setup/update/reinit to generate one.';
    }
    if (manifestEvidence.status === 'INVALID') {
        return `Trusted control-plane manifest at '${gateHelpers.normalizePath(manifestEvidence.manifest_path)}' is malformed. Re-run setup/update/reinit.`;
    }
    if (manifestEvidence.status === 'DRIFT' && isolationConfig.refuse_on_preflight_drift) {
        return `Control-plane isolation detected drift in ${manifestEvidence.changed_files.length} file(s) before task start: ${manifestEvidence.changed_files.join(', ')}. Refresh the trusted manifest or disable isolation mode.`;
    }
    return null;
}

/** Records the protected control-plane snapshot, its trusted manifest and the isolation mode in the preflight. */
export function recordControlPlaneState(repoRoot: string, result: ClassifyChangeResult) {
    const protectedFilesSnapshot = gateHelpers.scanProtectedPathHashes(
        repoRoot,
        gateHelpers.getProtectedControlPlaneRoots(repoRoot)
    );
    const protectedFilesSnapshotSha256 = gateHelpers.computeProtectedSnapshotDigest(protectedFilesSnapshot);
    const manifestEvidence = gateHelpers.evaluateProtectedControlPlaneManifest(
        repoRoot,
        protectedFilesSnapshot
    );
    result.triggers.protected_control_plane_snapshot_sha256 = protectedFilesSnapshotSha256;
    result.triggers.protected_control_plane_manifest_status = manifestEvidence.status;
    result.triggers.protected_control_plane_manifest_path = manifestEvidence.manifest_path;
    result.triggers.protected_control_plane_manifest_changed_files = manifestEvidence.changed_files;
    const manifestAssessment = assessProtectedManifest({ evidence: manifestEvidence });

    const isolationConfig = loadIsolationModeConfig(repoRoot);
    result.triggers.isolation_mode_enabled = isolationConfig.enabled;
    result.triggers.isolation_mode_enforcement = isolationConfig.enforcement;
    result.triggers.isolation_mode_use_sandbox = isolationConfig.use_sandbox;

    const sandboxResolution = resolveIsolatedOrchestratorRoot(repoRoot);
    result.triggers.isolation_sandbox_active = sandboxResolution.using_sandbox;
    result.triggers.isolation_sandbox_resolved_root = gateHelpers.normalizePath(sandboxResolution.resolved_root);
    result.triggers.isolation_sandbox_reason = sandboxResolution.reason;

    const isolationWarning = describeIsolationManifestProblem(isolationConfig, manifestEvidence);
    const isolationViolationMessage = isolationConfig.enforcement === 'STRICT' ? isolationWarning : null;
    if (isolationWarning) {
        result.triggers.isolation_mode_pre_task_warning = isolationWarning;
    }
    if (isolationViolationMessage) {
        result.isolation_mode_violation = isolationViolationMessage;
    }
    return { manifestEvidence, manifestAssessment, isolationViolationMessage };
}
