import * as fs from 'node:fs';
import * as path from 'node:path';
import { readDeferredCompileFiles } from '../../core/deferred-compile';
import { isPlainRecord } from '../../core/records';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { buildCoherentCycleRestartCommand } from '../completion/completion-reporting';
import { fileSha256, normalizePath, resolvePathInsideRepo } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { buildBundleRelativePath } from './next-step-command-formatters';

export interface CoherentCycleReadiness {
    ready: boolean;
    reason: string;
    command: string | null;
    reviewRestartOrigin?: string;
    pendingRedPreflightSuperseded?: boolean;
    /** The identical-reclassification rerun bound tripped (or could not be checked): a terminal stop, not a restart. */
    reclassificationBoundReached?: boolean;
    /**
     * Set on a ready result when the latest preflight was refreshed in the original task entry after the only
     * compile pass. That pass cannot anchor the refreshed preflight, so the compile route must run compile-gate again.
     */
    compilePassBeforePreflight?: { compileSequence: number; preflightSequence: number };
    /** Set on a ready result while files the last restart added are not written yet; nothing was compiled for them. */
    awaitedFiles?: string[];
}

/** The artifacts of the cycle whose restart is checked or offered. */
export interface CoherentCycleArtifacts {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    preflightPath: string;
    taskModePath: string | null;
    /** The classified intent every restart keeps. */
    taskIntent: string | null;
}

type RestartCommandOptions = NonNullable<Parameters<typeof buildCoherentCycleRestartCommand>[6]>;
type CompileEvidence = ReturnType<typeof safeReadJson>;

export const RESTART_COMPLETED_EVENT_TYPES = new Set([
    'COHERENT_CYCLE_RESTARTED',
    'REVIEW_CYCLE_RESTARTED'
]);

export function isSha256(value: unknown): value is string {
    return /^[0-9a-f]{64}$/u.test(String(value || '').trim().toLowerCase());
}

export function resolveEventPath(repoRoot: string, value: unknown): string | null {
    const rawPath = String(value || '').trim();
    if (!rawPath) {
        return null;
    }
    try {
        return resolvePathInsideRepo(rawPath, repoRoot, { allowMissing: true, enforceInside: true });
    } catch {
        return null;
    }
}

function validateRestartCompletedEvent(
    repoRoot: string,
    reviewsRoot: string,
    taskId: string,
    preflightPath: string,
    restartEvent: TimelineEventEntry
): string[] {
    const details = restartEvent.details || {};
    const violations: string[] = [];
    const compiled = readDeferredCompileFiles(details).length === 0;
    if (String(details.task_id || '').trim() !== taskId) {
        violations.push('task_id does not match the current task');
    }
    for (const [fieldName, label] of [
        ['task_mode_sha256', 'task-mode'],
        ['preflight_sha256', 'preflight'],
        ...(compiled ? [['compile_evidence_sha256', 'compile evidence'] as const] : [])
    ] as const) {
        if (!isSha256(details[fieldName])) {
            violations.push(`${label} hash is missing or invalid`);
        }
    }
    if (!Number.isInteger(Number(details.detected_changed_files_count)) || Number(details.detected_changed_files_count) < 0) {
        violations.push('detected_changed_files_count is missing or invalid');
    }
    if (!Number.isInteger(Number(details.elapsed_ms)) || Number(details.elapsed_ms) < 0) {
        violations.push('elapsed_ms is missing or invalid');
    }
    if (!String(details.restart_reason || '').trim()) {
        violations.push('restart_reason is missing');
    }
    if (!String(details.next_step_summary || '').trim()) {
        violations.push('next_step_summary is missing');
    }

    const taskModePath = resolveEventPath(repoRoot, details.task_mode_path);
    if (!taskModePath) {
        violations.push('task_mode_path is missing or outside the repository');
    } else if (!isSha256(details.task_mode_sha256) || !fs.existsSync(taskModePath) || fileSha256(taskModePath) !== details.task_mode_sha256) {
        violations.push('task-mode hash does not match the current artifact');
    }

    const eventPreflightPath = resolveEventPath(repoRoot, details.preflight_path);
    const normalizedExpectedPreflightPath = normalizePath(path.resolve(preflightPath));
    if (!eventPreflightPath) {
        violations.push('preflight_path is missing or outside the repository');
    } else if (normalizePath(path.resolve(eventPreflightPath)) !== normalizedExpectedPreflightPath) {
        violations.push('preflight_path does not match the latest preflight');
    } else if (!isSha256(details.preflight_sha256) || !fs.existsSync(eventPreflightPath) || fileSha256(eventPreflightPath) !== details.preflight_sha256) {
        violations.push('preflight hash does not match the current artifact');
    }

    if (!compiled) return violations;

    const compileEvidencePath = resolveEventPath(repoRoot, details.compile_evidence_path);
    const normalizedExpectedCompileEvidencePath = normalizePath(path.resolve(reviewsRoot, `${taskId}-compile-gate.json`));
    if (!compileEvidencePath) {
        violations.push('compile_evidence_path is missing or outside the repository');
    } else if (normalizePath(path.resolve(compileEvidencePath)) !== normalizedExpectedCompileEvidencePath) {
        violations.push('compile_evidence_path does not match the latest compile evidence artifact');
    } else if (!isSha256(details.compile_evidence_sha256) || !fs.existsSync(compileEvidencePath) || fileSha256(compileEvidencePath) !== details.compile_evidence_sha256) {
        violations.push('compile evidence hash does not match the current artifact');
    }

    return violations;
}

/** Null when the restart event still binds the current task mode, preflight and compile evidence. */
export function readInvalidRestartReadiness(
    cycle: CoherentCycleArtifacts,
    restartEvent: TimelineEventEntry
): CoherentCycleReadiness | null {
    const violations = validateRestartCompletedEvent(
        cycle.repoRoot, cycle.reviewsRoot, cycle.taskId, cycle.preflightPath, restartEvent
    );
    if (violations.length === 0) {
        return null;
    }
    return {
        ready: false,
        reason:
            `Latest restart-completed event ${restartEvent.event_type} (seq ${restartEvent.sequence}) is not valid durable recovery evidence: ` +
            `${violations.join('; ')}. Rerun restart-coherent-cycle to refresh task-mode, preflight, compile, and restart evidence together.`,
        command: buildCompiledCycleRestartCommand(cycle)
    };
}

/** The restart with the command and filter files of the last compile. */
export function buildCompiledCycleRestartCommand(cycle: CoherentCycleArtifacts): string {
    const configPaths = resolveCompileConfigPaths(cycle.repoRoot, readCompileEvidence(cycle));
    return buildCycleRestartCommand(cycle, configPaths, {
        requiresOperatorConfirmation: needsOperatorConfirmation(cycle.taskModePath)
    });
}

export function buildCycleRestartCommand(
    { repoRoot, taskId, preflightPath, taskModePath, taskIntent }: CoherentCycleArtifacts,
    configPaths: { commandsPath: string; outputFiltersPath: string },
    options: Omit<RestartCommandOptions, 'taskIntent'> & { requiresOperatorConfirmation: boolean }
): string {
    return buildCoherentCycleRestartCommand(
        repoRoot,
        taskId,
        normalizePath(preflightPath),
        taskModePath,
        configPaths.commandsPath,
        configPaths.outputFiltersPath,
        { ...options, requiresOperatorConfirmation: options.requiresOperatorConfirmation, taskIntent }
    );
}

export function readCompileEvidence({ reviewsRoot, taskId }: CoherentCycleArtifacts): CompileEvidence {
    return safeReadJson(path.join(reviewsRoot, `${taskId}-compile-gate.json`));
}

/** The files the compile evidence recorded, else the live bundle defaults. */
export function resolveCompileConfigPaths(
    repoRoot: string,
    compileEvidence: CompileEvidence
): { commandsPath: string; outputFiltersPath: string } {
    return {
        commandsPath: readRecordedPath(compileEvidence?.commands_path)
            ?? path.resolve(repoRoot, buildBundleRelativePath(repoRoot, 'live/docs/agent-rules/40-commands.md')),
        outputFiltersPath: readRecordedPath(compileEvidence?.output_filters_path)
            ?? path.resolve(repoRoot, buildBundleRelativePath(repoRoot, 'live/config/output-filters.json'))
    };
}

function readRecordedPath(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Protected work re-enters only with a fresh operator confirmation. */
export function needsOperatorConfirmation(taskModePath: string | null): boolean {
    const taskMode = taskModePath ? safeReadJson(taskModePath) : null;
    return isPlainRecord(taskMode)
        && (taskMode.orchestrator_work === true || taskMode.workflow_config_work === true);
}
