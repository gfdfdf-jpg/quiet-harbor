import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveBundleNameForTarget } from '../../core/constants';
import {
    resolveLiveProjectMemoryDir,
    resolveTemplateProjectMemoryDir
} from '../../core/project-memory';
import { validateProjectMemoryBootstrap } from '../../validators/project-memory';
import { normalizePath } from '../shared/helpers';
import { toRepoPath, uniqueSorted } from './project-memory-impact-common';
import {
    buildProjectMemoryVisibleSummary,
    compareImpactArtifactToExpected,
    readImpactArtifact,
    resolveLifecycleCompactStatus
} from './project-memory-impact-artifacts';
import {
    buildAffectedMemoryPaths,
    buildImpactFingerprint,
    readCompactState,
    readPreflightChangedFiles,
    routeProjectMemoryImpact as routeProjectMemoryImpactInternal
} from './project-memory-impact-routing';
import {
    normalizeMaintenanceMode,
    resolveProjectMemoryRuntime,
    type ProjectMemoryImpactRuntime
} from './project-memory-impact-runtime';
import {
    buildUpdateEvidence,
    readUpdateEvidence,
    validateExistingUpdateEvidence
} from './project-memory-impact-update-evidence';
import { buildProjectMemoryImpactNextStep } from './project-memory-impact-next-step';
import type {
    ProjectMemoryImpactArtifact,
    ProjectMemoryImpactEvidenceStatus,
    ProjectMemoryImpactLifecycleEvidence,
    ProjectMemoryImpactOptions,
    ProjectMemoryImpactStatus,
    ProjectMemoryUpdateEvidence
} from './project-memory-impact-types';

export {
    PROJECT_MEMORY_IMPACT_ASSESSED_EVENT,
    PROJECT_MEMORY_IMPACT_BLOCKED_EVENT
} from './project-memory-impact-types';
export type {
    ProjectMemoryChangedFilesSource,
    ProjectMemoryImpactArtifact,
    ProjectMemoryImpactEvidenceStatus,
    ProjectMemoryImpactLifecycleEvidence,
    ProjectMemoryImpactOptions,
    ProjectMemoryImpactReason,
    ProjectMemoryImpactStatus,
    ProjectMemoryUpdateEvidence,
    ProjectMemoryUpdateEvidenceStatus
} from './project-memory-impact-types';
export { routeProjectMemoryImpact } from './project-memory-impact-routing';

/**
 * Resolves whether lifecycle impact evidence is required and where it lives from workflow config only.
 * Matches `required` and `artifact_path` of getProjectMemoryImpactLifecycleEvidence without reading memory documents.
 */
export function resolveProjectMemoryImpactArtifactRequirement(input: {
    repoRoot: string;
    taskId: string;
    preflightPath?: string | null;
}): { required: boolean; artifact_path: string; update_artifact_path: string } {
    const runtime = resolveProjectMemoryRuntime(input.repoRoot, input.taskId, input);
    return { required: runtime.required, artifact_path: normalizePath(runtime.artifactPath),
        update_artifact_path: normalizePath(runtime.updateArtifactPath) };
}

type ProjectMemoryLifecycleInput = {
    repoRoot: string;
    taskId: string;
    preflightPath?: string | null;
    changedFiles?: string[];
    artifactPath?: string | null;
    updateArtifactPath?: string | null;
};

/**
 * A task audit resolves config once, then assesses evidence only if its route needs it. The assessment that a finished
 * cycle recorded in its history stays valid: later updates of the memory documents are not compared with it.
 */
export function createProjectMemoryImpactLifecycleReader(input: ProjectMemoryLifecycleInput): {
    required: boolean; artifact_path: string; update_artifact_path: string;
    read: (finishedAssessment?: unknown) => ProjectMemoryImpactLifecycleEvidence;
} {
    const runtime = resolveProjectMemoryRuntime(input.repoRoot, input.taskId, input);
    return { required: runtime.required, artifact_path: normalizePath(runtime.artifactPath),
        update_artifact_path: normalizePath(runtime.updateArtifactPath),
        read: finishedAssessment => readProjectMemoryImpactLifecycleEvidence(input, runtime, finishedAssessment) };
}

export function getProjectMemoryImpactLifecycleEvidence(input: ProjectMemoryLifecycleInput): ProjectMemoryImpactLifecycleEvidence {
    return readProjectMemoryImpactLifecycleEvidence(input, resolveProjectMemoryRuntime(input.repoRoot, input.taskId, input));
}

type ProjectMemoryLifecycleAssessment = Omit<ProjectMemoryImpactLifecycleEvidence,
    'run_before_final_closeout' | 'artifact_path' | 'update_artifact_path' | 'visible_summary_line'>;

/** The visible summary restates the assessed fields, so it is always derived from the same values. */
function buildLifecycleEvidence(
    runtime: ProjectMemoryImpactRuntime,
    assessment: ProjectMemoryLifecycleAssessment
): ProjectMemoryImpactLifecycleEvidence {
    return {
        required: assessment.required,
        enabled: assessment.enabled,
        mode: assessment.mode,
        configured_mode: assessment.configured_mode,
        run_before_final_closeout: runtime.config.run_before_final_closeout,
        artifact_path: normalizePath(runtime.artifactPath),
        update_artifact_path: normalizePath(runtime.updateArtifactPath),
        status: assessment.status,
        outcome: assessment.outcome,
        evidence_status: assessment.evidence_status,
        update_needed: assessment.update_needed,
        affected_memory_files: assessment.affected_memory_files,
        updated_memory_files: assessment.updated_memory_files,
        compact_status: assessment.compact_status,
        compact_refreshed: assessment.compact_refreshed,
        visible_summary_line: buildProjectMemoryVisibleSummary({
            required: assessment.required,
            enabled: assessment.enabled,
            mode: assessment.mode,
            evidenceStatus: assessment.evidence_status,
            status: assessment.status,
            updateNeeded: assessment.update_needed,
            updatedMemoryFiles: assessment.updated_memory_files,
            compactStatus: assessment.compact_status,
            compactRefreshed: assessment.compact_refreshed
        }),
        violations: assessment.violations
    };
}

function readProjectMemoryImpactLifecycleEvidence(input: ProjectMemoryLifecycleInput,
    runtime: ProjectMemoryImpactRuntime, finishedAssessment?: unknown): ProjectMemoryImpactLifecycleEvidence {
    if (!runtime.required) {
        const status = runtime.mode === 'off' ? 'OFF' : null;
        return buildLifecycleEvidence(runtime, {
            required: false,
            enabled: runtime.mode !== 'off',
            mode: runtime.mode,
            configured_mode: runtime.configuredMode,
            status,
            outcome: status === 'OFF' ? 'PASS' : null,
            evidence_status: 'NOT_REQUIRED',
            update_needed: false,
            affected_memory_files: [],
            updated_memory_files: [],
            compact_status: null,
            compact_refreshed: null,
            violations: []
        });
    }

    const actualResult = readImpactArtifact(runtime.artifactPath);
    const actual = actualResult.artifact;
    const { artifact: expected } = collectProjectMemoryImpact(input, runtime);
    if (!actual) {
        return buildLifecycleEvidence(runtime, {
            required: true,
            enabled: true,
            mode: runtime.mode,
            configured_mode: runtime.configuredMode,
            status: null,
            outcome: null,
            evidence_status: actualResult.exists ? 'INVALID' : 'MISSING',
            update_needed: expected.update_needed,
            affected_memory_files: expected.affected_memory_files,
            updated_memory_files: expected.update_evidence.updated_memory_files,
            compact_status: expected.compact.status,
            compact_refreshed: null,
            violations: actualResult.exists
                ? actualResult.invalidReasons
                : [`Project memory impact artifact is missing: ${normalizePath(runtime.artifactPath)}.`]
        });
    }

    const violations = finishedAssessment && isDeepStrictEqual(actual, finishedAssessment)
        ? [] : compareImpactArtifactToExpected(actual, withBootstrapValidation(expected, runtime));
    return buildRecordedImpactEvidence(runtime, actual, violations);
}

/** Evidence of a readable artifact; `violations` are its differences from the current state. */
function buildRecordedImpactEvidence(
    runtime: ProjectMemoryImpactRuntime,
    actual: ProjectMemoryImpactArtifact,
    violations: string[]
): ProjectMemoryImpactLifecycleEvidence {
    const evidenceStatus: ProjectMemoryImpactEvidenceStatus = violations.length > 0
        ? 'STALE'
        : actual.status === 'BLOCKED'
            ? 'BLOCKED'
            : actual.outcome === 'PASS'
                ? 'CURRENT'
                : 'INVALID';
    const compactRefreshed = actual.update_evidence.status === 'NOT_REQUIRED'
        ? null
        : readUpdateEvidence(runtime.updateArtifactPath)?.compact_refreshed ?? null;
    return buildLifecycleEvidence(runtime, {
        required: true,
        enabled: true,
        mode: actual.mode,
        configured_mode: actual.configured_mode,
        status: actual.status,
        outcome: actual.outcome,
        evidence_status: evidenceStatus,
        update_needed: actual.update_needed,
        affected_memory_files: actual.affected_memory_files,
        updated_memory_files: actual.update_evidence.updated_memory_files,
        compact_status: resolveLifecycleCompactStatus({
            compactStatus: actual.compact.status,
            impactStatus: actual.status,
            evidenceStatus,
            compactRefreshed
        }),
        compact_refreshed: compactRefreshed,
        violations
    });
}

export function assessProjectMemoryImpact(options: ProjectMemoryImpactOptions): {
    artifact: ProjectMemoryImpactArtifact;
    updateEvidenceToWrite: ProjectMemoryUpdateEvidence | null;
    artifactPath: string;
    updateArtifactPath: string;
} {
    const runtime = resolveProjectMemoryRuntime(options.repoRoot, options.taskId, options);
    const result = collectProjectMemoryImpact(options, runtime);
    return { ...result, artifact: withBootstrapValidation(result.artifact, runtime) };
}

type ProjectMemoryImpactProjection = Omit<ProjectMemoryImpactArtifact, 'validation'>;

/** Scope guidance uses current impact fields without validating the full memory bootstrap. */
export function readProjectMemoryImpactProjection(options: ProjectMemoryLifecycleInput): ProjectMemoryImpactProjection {
    return collectProjectMemoryImpact(options, resolveProjectMemoryRuntime(options.repoRoot, options.taskId, options)).artifact;
}

function withBootstrapValidation(artifact: ProjectMemoryImpactProjection, runtime: ProjectMemoryImpactRuntime): ProjectMemoryImpactArtifact {
    const validation = validateProjectMemoryBootstrap(resolveLiveProjectMemoryDir(runtime.bundleRoot), {
        mode: artifact.mode === 'strict' ? 'strict' : 'check',
        templateProjectMemoryDir: resolveTemplateProjectMemoryDir(runtime.bundleRoot),
        maxCompactSummaryChars: runtime.config.max_compact_summary_chars
    });
    // Preserve the published field order.
    const { compact, update_evidence, impact_fingerprint_sha256, next_step, violations, ...scope } = artifact;
    return { ...scope, validation, compact, update_evidence, impact_fingerprint_sha256, next_step, violations };
}

interface ProjectMemoryUpdateAssessment {
    updateEvidence: ProjectMemoryImpactArtifact['update_evidence'];
    updateEvidenceToWrite: ProjectMemoryUpdateEvidence | null;
    violations: string[];
}

/** The stored evidence of the current impact, or the evidence that a confirmation would write. */
function assessUpdateEvidence(
    options: ProjectMemoryImpactOptions,
    runtime: ProjectMemoryImpactRuntime,
    impact: { fingerprint: string; affectedMemoryFiles: string[]; compactSha256: string | null }
): ProjectMemoryUpdateAssessment {
    const evidencePath = normalizePath(runtime.updateArtifactPath);
    if (impact.affectedMemoryFiles.length === 0) {
        return {
            updateEvidence: {
                status: 'NOT_REQUIRED',
                path: evidencePath,
                updated_memory_files: [],
                skipped_memory_files: [],
                missing_updated_memory_files: [],
                invalid_reasons: []
            },
            updateEvidenceToWrite: null,
            violations: []
        };
    }
    const storedEvidence = validateExistingUpdateEvidence({
        repoRoot: runtime.repoRoot,
        updateArtifactPath: runtime.updateArtifactPath,
        impactFingerprint: impact.fingerprint,
        affectedMemoryFiles: impact.affectedMemoryFiles
    });
    if (options.confirmUpdated !== true) {
        return { updateEvidence: storedEvidence, updateEvidenceToWrite: null, violations: [] };
    }
    const previousImpact = readImpactArtifact(runtime.artifactPath).artifact;
    const built = buildUpdateEvidence({
        repoRoot: runtime.repoRoot,
        bundleRoot: runtime.bundleRoot,
        taskId: runtime.taskId,
        impactFingerprint: impact.fingerprint,
        affectedMemoryFiles: impact.affectedMemoryFiles,
        updatedMemoryFiles: options.updatedMemoryFiles || [],
        skippedMemoryFiles: options.skippedMemoryFiles || [],
        skipUnchangedCandidatesRationale: options.skipUnchangedCandidatesRationale || null,
        compactSha256: impact.compactSha256,
        previousCompactSha256: previousImpact?.impact_fingerprint_sha256 === impact.fingerprint
            ? previousImpact.compact.sha256
            : null
    });
    return {
        updateEvidence: { ...built.updateEvidence, path: evidencePath },
        updateEvidenceToWrite: built.violations.length === 0 ? built.evidence : null,
        violations: built.violations
    };
}

function resolveImpactStatus(
    mode: ProjectMemoryImpactArtifact['mode'],
    updateEvidence: ProjectMemoryImpactArtifact['update_evidence'],
    violations: readonly string[]
): ProjectMemoryImpactStatus {
    if (mode === 'off') {
        return 'OFF';
    }
    if (violations.length > 0) {
        return 'BLOCKED';
    }
    if (updateEvidence.status === 'NOT_REQUIRED') {
        return 'NO_UPDATE_NEEDED';
    }
    if (updateEvidence.status === 'VALID') {
        return updateEvidence.updated_memory_files.length > 0 ? 'UPDATED' : 'NO_UPDATE_NEEDED';
    }
    return mode === 'strict' || mode === 'update' ? 'BLOCKED' : 'UPDATE_NEEDED';
}

function collectProjectMemoryImpact(options: ProjectMemoryImpactOptions, runtime: ProjectMemoryImpactRuntime) {
    const taskId = runtime.taskId;
    const bundleName = resolveBundleNameForTarget(runtime.repoRoot);
    const configured = runtime.config;
    const configuredMode = runtime.configuredMode;
    const mode = options.modeOverride
        ? normalizeMaintenanceMode(options.modeOverride, configuredMode)
        : runtime.mode;
    const liveMemoryDir = resolveLiveProjectMemoryDir(runtime.bundleRoot);
    const preflight = readPreflightChangedFiles(runtime.preflightPath);
    const explicitChangedFilesProvided = Array.isArray(options.changedFiles);
    const changedFiles = uniqueSorted(explicitChangedFilesProvided
        ? (options.changedFiles || []).map(toRepoPath)
        : preflight.changedFiles.map(toRepoPath));
    const routed = routeProjectMemoryImpactInternal(changedFiles);
    const affectedMemoryFileNames = routed.affectedFileNames;
    const affectedMemoryFiles = buildAffectedMemoryPaths(bundleName, affectedMemoryFileNames);
    const compact = readCompactState(liveMemoryDir, configured.max_compact_summary_chars);
    const impactFingerprint = buildImpactFingerprint({
        taskId,
        preflightHash: preflight.preflightHash,
        changedFiles,
        affectedMemoryFiles,
        reasons: routed.reasons
    });
    const update = assessUpdateEvidence(options, runtime, {
        fingerprint: impactFingerprint, affectedMemoryFiles, compactSha256: compact.sha256
    });
    const violations = [...update.violations];

    if (mode !== 'off' && !explicitChangedFilesProvided && !preflight.readable) {
        violations.push(preflight.invalidReason || 'Preflight artifact could not be read.');
    }

    const status = resolveImpactStatus(mode, update.updateEvidence, violations);
    if (status === 'BLOCKED' && violations.length === 0) {
        // Without an earlier violation only the missing or invalid update evidence blocks.
        violations.push(...update.updateEvidence.invalid_reasons);
    }

    const artifact: ProjectMemoryImpactProjection = {
        schema_version: 1,
        timestamp_utc: new Date().toISOString(),
        task_id: taskId,
        mode,
        configured_mode: configuredMode,
        enabled: mode !== 'off',
        status,
        outcome: status === 'BLOCKED' ? 'FAIL' : 'PASS',
        update_needed: status === 'UPDATE_NEEDED' || status === 'BLOCKED',
        writes_allowed: false,
        require_user_approval_for_writes: configured.require_user_approval_for_writes,
        changed_files_source: explicitChangedFilesProvided ? 'explicit' : 'preflight',
        preflight_path: runtime.preflightPath ? normalizePath(runtime.preflightPath) : null,
        preflight_hash_sha256: preflight.preflightHash,
        changed_files: changedFiles,
        affected_memory_files: affectedMemoryFiles,
        affected_memory_file_names: affectedMemoryFileNames,
        reasons: routed.reasons,
        compact,
        update_evidence: update.updateEvidence,
        impact_fingerprint_sha256: impactFingerprint,
        next_step: buildProjectMemoryImpactNextStep(status, affectedMemoryFiles, mode !== 'update' || configured.require_user_approval_for_writes),
        violations
    };

    return {
        artifact,
        updateEvidenceToWrite: update.updateEvidenceToWrite,
        artifactPath: path.resolve(runtime.artifactPath),
        updateArtifactPath: path.resolve(runtime.updateArtifactPath)
    };
}
