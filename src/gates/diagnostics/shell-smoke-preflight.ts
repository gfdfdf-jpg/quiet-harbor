import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitChangeClassificationEvidence } from '../../core/git-change-classification';

import { redactPath } from '../../core/redaction';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import {
    fileSha256,
    isOrchestratorSourceCheckout,
    joinOrchestratorPath,
    normalizePath,
    resolvePathInsideRepo,
    toPosix
} from '../shared/helpers';
import { runShellSmokeProbes, type ShellSmokeProbe } from './shell-smoke-preflight-probes';
import { verifyShellSmokeTimelineBinding } from './shell-smoke-preflight-timeline';
export type { ShellSmokeLaunchAttempt, ShellSmokeProbe } from './shell-smoke-preflight-probes';

export interface ShellSmokePreflightArtifact {
    schema_version: 1;
    timestamp_utc: string;
    event_source: 'shell-smoke-preflight';
    task_id: string;
    status: 'PASSED' | 'FAILED';
    outcome: 'PASS' | 'FAIL';

    provider: string | null;
    execution_context: 'source-checkout' | 'materialized-bundle';
    effective_cwd: string;
    workspace_root: string;

    git_change_classification?: GitChangeClassificationEvidence | null;
    probes: ShellSmokeProbe[];
    violations: string[];
}

export interface ShellSmokeEvidenceResult {
    task_id: string | null;
    evidence_path: string | null;
    evidence_hash: string | null;
    evidence_status: string;
    provider: string | null;
    violations: string[];
}

export interface BuildShellSmokePreflightOptions {
    taskId: string;
    repoRoot: string;
    provider?: string | null;
    effectiveCwd?: string | null;
    probeTimeoutMs?: number;
    precheckViolations?: string[];
    taskModePath?: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

export function resolveShellSmokeArtifactPath(repoRoot: string, taskId: string, artifactPath = ''): string {
    const explicit = String(artifactPath || '').trim();
    if (explicit) {
        const resolved = resolvePathInsideRepo(explicit, repoRoot, { allowMissing: true });
        if (!resolved) {
            throw new Error('ShellSmokeArtifactPath must not be empty.');
        }
        return resolved;
    }
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-shell-smoke.json`));
}

export function buildShellSmokePreflight(options: BuildShellSmokePreflightOptions): ShellSmokePreflightArtifact {
    const taskId = assertValidTaskId(options.taskId);
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    const provider = String(options.provider || '').trim() || null;
    const effectiveCwd = options.effectiveCwd
        ? String(options.effectiveCwd).trim()
        : toPosix(repoRoot);
    const timeoutMs = options.probeTimeoutMs || DEFAULT_PROBE_TIMEOUT_MS;
    const precheckViolations = Array.isArray(options.precheckViolations)
        ? options.precheckViolations.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];

    let probes: ShellSmokeProbe[] = [];
    const violations: string[] = [...precheckViolations];
    let gitChangeClassification: GitChangeClassificationEvidence | null = null;

    if (precheckViolations.length === 0) {
        ({ probes, gitChangeClassification } = runShellSmokeProbes(
            repoRoot, taskId, isSourceCheckout, timeoutMs, options.taskModePath
        ));

        for (const probe of probes) {
            if (probe.status === 'error') {
                violations.push(`Probe '${probe.check}' failed: ${probe.detail}`);
            }
        }
    }

    const hasErrors = violations.length > 0;
    return {
        schema_version: 1,
        timestamp_utc: new Date().toISOString(),
        event_source: 'shell-smoke-preflight',
        task_id: taskId,
        status: hasErrors ? 'FAILED' : 'PASSED',
        outcome: hasErrors ? 'FAIL' : 'PASS',
        provider,
        execution_context: isSourceCheckout ? 'source-checkout' : 'materialized-bundle',
        effective_cwd: redactPath(effectiveCwd, repoRoot),
        workspace_root: redactPath(toPosix(repoRoot)),
        git_change_classification: gitChangeClassification,
        probes,
        violations
    };
}

export interface GetShellSmokeEvidenceOptions {
    artifactPath?: string;
    timelinePath?: string;
}

/** Evidence counts only when this gate wrote it for this task. */
function findShellSmokeOriginMismatch(
    artifact: Record<string, unknown>,
    taskId: string
): Pick<ShellSmokeEvidenceResult, 'evidence_status' | 'violations'> | null {
    const evidenceTaskId = String(artifact.task_id || '').trim();
    if (evidenceTaskId !== taskId) {
        return {
            evidence_status: 'EVIDENCE_TASK_MISMATCH',
            violations: [`Shell smoke preflight task mismatch. Expected '${taskId}', got '${evidenceTaskId}'.`]
        };
    }

    const eventSource = String(artifact.event_source || '').trim();
    if (eventSource !== 'shell-smoke-preflight') {
        return {
            evidence_status: 'EVIDENCE_SOURCE_INVALID',
            violations: [
                `Shell smoke preflight evidence source is invalid. Expected 'shell-smoke-preflight', got '${eventSource}'.`
            ]
        };
    }
    return null;
}

export function getShellSmokeEvidence(repoRoot: string, taskId: string | null, artifactPathOrOptions: string | GetShellSmokeEvidenceOptions = ''): ShellSmokeEvidenceResult {
    const opts: GetShellSmokeEvidenceOptions = typeof artifactPathOrOptions === 'string'
        ? { artifactPath: artifactPathOrOptions }
        : artifactPathOrOptions;
    const result: ShellSmokeEvidenceResult = {
        task_id: taskId,
        evidence_path: null,
        evidence_hash: null,
        evidence_status: 'UNKNOWN',
        provider: null,
        violations: []
    };

    if (!taskId) {
        result.evidence_status = 'TASK_ID_MISSING';
        return result;
    }

    const resolvedTaskId = assertValidTaskId(taskId);
    const resolvedPath = resolveShellSmokeArtifactPath(repoRoot, resolvedTaskId, opts.artifactPath || '');
    result.evidence_path = normalizePath(resolvedPath);

    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        result.evidence_status = 'EVIDENCE_FILE_MISSING';
        result.violations.push(
            `Shell smoke preflight evidence missing: file not found at '${result.evidence_path}'. ` +
            'Run shell-smoke-preflight before implementation gates.'
        );
        return result;
    }

    let artifact: Record<string, unknown>;
    try {
        artifact = JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) as Record<string, unknown>;
    } catch {
        result.evidence_status = 'EVIDENCE_INVALID_JSON';
        result.violations.push(`Shell smoke preflight evidence is invalid JSON at '${result.evidence_path}'.`);
        return result;
    }

    result.evidence_hash = fileSha256(resolvedPath);
    result.provider = String(artifact.provider || '').trim() || null;

    const originMismatch = findShellSmokeOriginMismatch(artifact, resolvedTaskId);
    if (originMismatch) {
        return { ...result, ...originMismatch };
    }

    const timelineViolations = verifyShellSmokeTimelineBinding(repoRoot, resolvedTaskId, result.evidence_hash, opts.timelinePath);
    if (timelineViolations.length > 0) {
        result.evidence_status = 'EVIDENCE_TIMELINE_UNBOUND';
        result.violations.push(...timelineViolations);
        return result;
    }

    const status = String(artifact.status || '').trim().toUpperCase();
    const outcome = String(artifact.outcome || '').trim().toUpperCase();
    if (status === 'PASSED' && outcome === 'PASS') {
        result.evidence_status = 'PASS';
        return result;
    }

    result.evidence_status = 'PASS_WITH_VIOLATIONS';
    const artifactViolations = Array.isArray(artifact.violations) ? artifact.violations : [];
    for (const v of artifactViolations) {
        result.violations.push(`Shell smoke probe violation: ${String(v)}`);
    }

    return result;
}

export function getShellSmokeEvidenceViolations(result: ShellSmokeEvidenceResult): string[] {
    switch (result.evidence_status) {
        case 'PASS':
        case 'PASS_WITH_VIOLATIONS':
            return result.violations;
        case 'TASK_ID_MISSING':
            return ['Shell smoke preflight evidence cannot be verified: task id is missing.'];
        case 'EVIDENCE_FILE_MISSING':
            return result.violations;
        case 'EVIDENCE_INVALID_JSON':
            return result.violations;
        case 'EVIDENCE_TASK_MISMATCH':
            return result.violations;
        case 'EVIDENCE_SOURCE_INVALID':
            return result.violations;
        case 'EVIDENCE_TIMELINE_UNBOUND':
            return result.violations;
        default:
            return ['Shell smoke preflight evidence is missing or invalid. Run shell-smoke-preflight gate.'];
    }
}

export function formatShellSmokePreflightResult(artifact: ShellSmokePreflightArtifact): string[] {
    const lines: string[] = [
        artifact.outcome === 'PASS' ? 'SHELL_SMOKE_PREFLIGHT_PASSED' : 'SHELL_SMOKE_PREFLIGHT_FAILED',
        `TaskId: ${artifact.task_id}`,
        `Provider: ${artifact.provider || 'unknown'}`,
        `ExecutionContext: ${artifact.execution_context}`,
        `EffectiveCwd: ${artifact.effective_cwd}`,
        `WorkspaceRoot: ${artifact.workspace_root}`
    ];

    const gitChanges = artifact.git_change_classification;
    if (gitChanges) {
        const formatFiles = (files: string[]): string => files.length > 0 ? files.join(', ') : 'none';
        lines.push(
            `GitChangedFiles: ${formatFiles(gitChanges.effective_changed_files)}`,
            `GitChangeLayers: staged=${formatFiles(gitChanges.staged_files)}; ` +
                `unstaged=${formatFiles(gitChanges.unstaged_files)}; ` +
                `untracked=${formatFiles(gitChanges.untracked_files)}`,
            `GitEolAudit: policy=${gitChanges.policy_id}; eol_only=${formatFiles(gitChanges.eol_only_files)}; ` +
                `ignored_eol_only=${formatFiles(gitChanges.ignored_eol_only_files)}`,
            `GitNormalizationRationale: ${gitChanges.normalization_rationale}`
        );
    }

    if (artifact.probes.length > 0) {
        lines.push('Probes:');
        for (const p of artifact.probes) {
            const icon = p.status === 'ok' ? '+' : p.status === 'warning' ? '~' : '-';
            const timing = p.elapsed_ms != null ? ` (${p.elapsed_ms}ms)` : '';
            lines.push(`  [${icon}] ${p.check}: ${p.detail}${timing}`);
            for (const attempt of p.attempts || []) {
                lines.push(`    attempt ${attempt.attempt}: ${attempt.status}, limit=${attempt.timeout_ms}ms, `
                    + `elapsed=${attempt.elapsed_ms}ms: ${attempt.detail}`);
            }
            if (p.retry_command) lines.push(`Retry command: ${p.retry_command}`);
        }
    }

    if (artifact.violations.length > 0) {
        lines.push('Violations:');
        for (const v of artifact.violations) {
            lines.push(`  - ${v}`);
        }
    }

    return lines;
}
