import {
    computeProtectedSnapshotDigest,
    getProtectedControlPlaneRoots,
    scanProtectedPathHashes,
    evaluateProtectedControlPlaneManifest,
    toPlainRecord
} from '../shared';
import { evaluateIsolationModePostTask, loadIsolationModeConfig, validateSandbox } from '../isolation';
import {
    getProtectedManifestLifecycleGuard,
    reconstructProtectedSnapshotBeforeCompileGeneratedArtifacts,
    validateCompileGeneratedProtectedArtifactEvidence,
    type CompileGeneratedProtectedArtifactEntry,
    type CompileGeneratedProtectedArtifactValidation
} from '../protected-control-plane';
import {
    getCurrentWorkflowConfigChanges,
    getWorkflowConfigWorkViolations
} from '../workflow-config';
import type { TaskModeEvidenceResult } from '../task-mode/task-mode-contracts';

type IsolationConfig = ReturnType<typeof loadIsolationModeConfig>;

interface PreflightProtectedBaseline {
    hasSnapshot: boolean;
    snapshot: Record<string, unknown>;
    hasDigest: boolean;
    digest: string;
}

interface ProtectedSnapshotDrift {
    detected: boolean;
    /** Empty when only the preflight digest was recorded: the drift is then known without its files. */
    changedFiles: string[];
}

export interface CompletionProtectedControlPlaneEvidence {
    isolationConfig: IsolationConfig;
    compileGeneratedArtifacts: CompileGeneratedProtectedArtifactValidation;
    violations: string[];
    warnings: string[];
}

function readPreflightProtectedBaseline(preflight: Record<string, unknown>): PreflightProtectedBaseline {
    const triggers = toPlainRecord(preflight.triggers) || {};
    const digest = String(triggers.protected_control_plane_snapshot_sha256 || '').trim().toLowerCase();
    return {
        hasSnapshot: Object.prototype.hasOwnProperty.call(triggers, 'protected_control_plane_snapshot'),
        snapshot: toPlainRecord(triggers.protected_control_plane_snapshot) || {},
        hasDigest: /^[a-f0-9]{64}$/.test(digest),
        digest
    };
}

function isLogOnly(isolationConfig: IsolationConfig): boolean {
    return isolationConfig.enabled && isolationConfig.enforcement === 'LOG_ONLY';
}

function listChangedProtectedFiles(
    preflightSnapshot: Record<string, unknown>,
    currentSnapshot: Record<string, string>,
    compileGeneratedEntries: readonly CompileGeneratedProtectedArtifactEntry[]
): string[] {
    const compileGeneratedByPath = new Map(compileGeneratedEntries.map((entry) => [entry.path, entry]));
    const allProtectedPaths = new Set([...Object.keys(preflightSnapshot), ...Object.keys(currentSnapshot)]);
    return [...allProtectedPaths].filter((p) => {
        if (preflightSnapshot[p] === currentSnapshot[p]) return false;
        const compileGeneratedEntry = compileGeneratedByPath.get(p);
        const preflightHash = Object.prototype.hasOwnProperty.call(preflightSnapshot, p)
            ? String(preflightSnapshot[p] || '').trim().toLowerCase()
            : null;
        return !(
            compileGeneratedEntry
            && preflightHash === compileGeneratedEntry.before_sha256
            && currentSnapshot[p] === compileGeneratedEntry.after_sha256
        );
    });
}

function detectProtectedSnapshotDrift(
    baseline: PreflightProtectedBaseline,
    currentSnapshot: Record<string, string>,
    compileGeneratedEntries: CompileGeneratedProtectedArtifactEntry[]
): ProtectedSnapshotDrift {
    if (baseline.hasSnapshot) {
        const changedFiles = listChangedProtectedFiles(baseline.snapshot, currentSnapshot, compileGeneratedEntries);
        return { detected: changedFiles.length > 0, changedFiles };
    }
    if (!baseline.hasDigest || computeProtectedSnapshotDigest(currentSnapshot) === baseline.digest) {
        return { detected: false, changedFiles: [] };
    }
    const preCompileSnapshot = reconstructProtectedSnapshotBeforeCompileGeneratedArtifacts(
        currentSnapshot,
        compileGeneratedEntries
    );
    return { detected: computeProtectedSnapshotDigest(preCompileSnapshot) !== baseline.digest, changedFiles: [] };
}

function formatProtectedDriftMessage(changedFiles: readonly string[]): string {
    return changedFiles.length > 0
        ? `Control-plane files were modified in a non-orchestrator task: ${changedFiles.join(', ')}. ` +
          'Protected orchestrator runtime paths are only allowed for tasks started with --orchestrator-work.'
        : 'Control-plane files were modified in a non-orchestrator task after the preflight protected snapshot digest changed. ' +
          'Protected orchestrator runtime paths are only allowed for tasks started with --orchestrator-work.';
}

function validateWorkflowConfigWork(
    repoRoot: string,
    taskModeEvidence: TaskModeEvidenceResult,
    driftedPreflightFiles: readonly string[]
): { violations: string[]; warnings: string[] } {
    const changes = getCurrentWorkflowConfigChanges(repoRoot, taskModeEvidence.workflow_config_file_hashes, {
        allowProtectedManifestFallback: false
    });
    const violations = getWorkflowConfigWorkViolations({
        repoRoot,
        changedFiles: [...changes.changed_files, ...driftedPreflightFiles],
        taskModeEvidence,
        phaseLabel: 'completion gate',
        baselineFileHashes: changes.baseline_file_hashes,
        currentFileHashes: changes.current_file_hashes
    });
    return {
        violations,
        warnings: changes.scan_error && violations.length > 0
            ? [`Workflow config workspace scan warning: ${changes.scan_error}`]
            : []
    };
}

/**
 * Re-scan protected paths at completion to detect tampering.
 * When isolation mode is enabled, enforcement level governs whether drift is
 * a hard error (STRICT) or a logged warning (LOG_ONLY).
 */
export function validateProtectedControlPlaneForCompletion(input: {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    preflightSha256: string;
    preflight: Record<string, unknown>;
    compileEvidence: Record<string, unknown> | null;
    taskModeEvidence: TaskModeEvidenceResult;
}): CompletionProtectedControlPlaneEvidence {
    const { repoRoot, preflight, compileEvidence, taskModeEvidence } = input;
    const orchestratorWork = !!taskModeEvidence.orchestrator_work;
    const baseline = readPreflightProtectedBaseline(preflight);
    const isolationConfig = loadIsolationModeConfig(repoRoot);
    const violations: string[] = [];
    const warnings: string[] = [];

    const currentSnapshot = baseline.hasSnapshot || baseline.hasDigest
        || toPlainRecord(compileEvidence?.compile_generated_protected_artifacts)
        ? scanProtectedPathHashes(repoRoot, getProtectedControlPlaneRoots(repoRoot))
        : null;
    const compileGeneratedArtifacts = !orchestratorWork && currentSnapshot
        ? validateCompileGeneratedProtectedArtifactEvidence({
            repoRoot,
            compileEvidence,
            taskId: input.taskId,
            preflightPath: input.preflightPath,
            preflightSha256: input.preflightSha256,
            currentProtectedSnapshot: currentSnapshot
        })
        : { allowed_changed_files: [], entries: [], violations: [] };
    violations.push(...compileGeneratedArtifacts.violations);

    const drift = currentSnapshot
        ? detectProtectedSnapshotDrift(baseline, currentSnapshot, compileGeneratedArtifacts.entries)
        : { detected: false, changedFiles: [] };
    if (drift.detected && !orchestratorWork) {
        const driftMessage = formatProtectedDriftMessage(drift.changedFiles);
        if (isLogOnly(isolationConfig)) {
            warnings.push(driftMessage + ' (LOG_ONLY mode — logged as warning)');
        } else {
            violations.push(driftMessage);
        }
    }

    const manifestGuard = getProtectedManifestLifecycleGuard({
        repoRoot,
        orchestratorWork,
        phaseLabel: 'completion gate',
        preflight,
        manifestEvidence: evaluateProtectedControlPlaneManifest(repoRoot, currentSnapshot),
        lifecycleOwnedManifestChangedFiles: compileGeneratedArtifacts.allowed_changed_files
    });
    if (!orchestratorWork && manifestGuard.status === 'BLOCK') {
        if (isLogOnly(isolationConfig)) {
            warnings.push(`${manifestGuard.violations.join(' ')} (LOG_ONLY mode — logged as warning)`);
        } else {
            violations.push(...manifestGuard.violations);
        }
    }

    const workflowConfigWork = validateWorkflowConfigWork(repoRoot, taskModeEvidence, drift.changedFiles.filter((changedFile) => (
        Object.prototype.hasOwnProperty.call(baseline.snapshot, changedFile)
    )));
    violations.push(...workflowConfigWork.violations);
    warnings.push(...workflowConfigWork.warnings);

    return { isolationConfig, compileGeneratedArtifacts, violations, warnings };
}

/** Post-task isolation mode enforcement complements the protected drift check above. */
export function validateIsolationForCompletion(input: {
    repoRoot: string;
    preflight: Record<string, unknown>;
    orchestratorWork: boolean;
    isolationConfig: IsolationConfig;
    compileGeneratedChangedFiles: string[];
}): { violations: string[]; warnings: string[] } {
    const { repoRoot, isolationConfig } = input;
    const violations: string[] = [];
    const warnings: string[] = [];
    if (!isolationConfig.enabled || input.orchestratorWork) return { violations, warnings };

    const baseline = readPreflightProtectedBaseline(input.preflight);
    if (baseline.hasSnapshot) {
        const typedSnapshot: Record<string, string> = {};
        for (const [k, v] of Object.entries(baseline.snapshot)) {
            typedSnapshot[k] = String(v);
        }
        const isolationEvidence = evaluateIsolationModePostTask(
            repoRoot,
            typedSnapshot,
            input.compileGeneratedChangedFiles
        );
        violations.push(...isolationEvidence.violations);
        warnings.push(...isolationEvidence.warnings);
    }

    // Sandbox integrity check at completion.
    const sandboxState = isolationConfig.use_sandbox ? validateSandbox(repoRoot) : null;
    if (!sandboxState?.exists) return { violations, warnings };
    if (sandboxState.drift_files.length > 0) {
        const sbMessage = `Isolation sandbox was modified during task (${sandboxState.drift_files.length} file(s) drifted). ` +
            'This indicates the sandbox was tampered with during execution.';
        if (isolationConfig.enforcement === 'STRICT') {
            violations.push(sbMessage);
        } else {
            warnings.push(sbMessage + ' (LOG_ONLY mode — logged as warning)');
        }
    }
    if (!sandboxState.read_only_intact) {
        warnings.push(
            'Isolation sandbox read-only flags were removed on some files. ' +
            'Same-user limitation: read-only attributes are advisory, not a security boundary.'
        );
    }
    return { violations, warnings };
}
