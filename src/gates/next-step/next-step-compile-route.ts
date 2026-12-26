import * as fs from 'node:fs';
import * as path from 'node:path';

import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../../core/constants';
import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactJsonFile } from '../../gate-runtime/review-artifacts';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { uncoveredCompileRoots } from '../compile/compile-gate';
import { fileSha256, resolvePathInsideRepo } from '../shared/helpers';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { readCompileReadiness, type CompileReadiness } from './next-step-compile-readiness';
import {
    buildCompileGateInvocation,
    buildOrchestratorWorkRestartCommand
} from './next-step-lifecycle-command-builders';
import { resolveNextStepCompileGateRoute, type NextStepPreReviewRoute } from './next-step-pre-review-routing';
import type { CoherentCycleReadiness } from './next-step-preflight-recovery';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ValidationPreflightRefresh } from './next-step-validation-routes';

export interface CompileRouteReadiness {
    /** What the compile evidence itself says; the retry and environment-failure facts come from here. */
    current: CompileReadiness;
    /** The same readiness, except that a pass older than the latest preflight is not ready. */
    effective: CompileReadiness;
}

export interface CompileDecisionOptions {
    compilePassBeforePreflight: CoherentCycleReadiness['compilePassBeforePreflight'];
    /** The task audit records a passed compile gate. */
    compileGateRecorded: boolean;
    workflowConfig: Record<string, unknown> | null;
    changedFiles: readonly string[];
    executionProvider: string | null;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    /** Formatting the refresh may query the Git index, so only the scope-drift route calls it. */
    refreshPreflight: ValidationPreflightRefresh;
}

/** Decides the compile step from the current compile evidence and adds the advisory build coverage warning. */
export function resolveCompileDecision(context: NextStepResolutionContext, options: CompileDecisionOptions): {
    route: NextStepPreReviewRoute | null;
    warning: string | null;
} {
    const { compileGateRecorded: compileGatePassed, workflowConfig } = options;
    const compile = readCompileRouteReadiness(context, {
        compilePassBeforePreflight: options.compilePassBeforePreflight,
        workspaceSnapshotRequest: options.workspaceSnapshotRequest
    });
    const configuredCommand = isPlainRecord(workflowConfig?.compile_gate) ? workflowConfig.compile_gate.command : null;
    const warning = readBuildCoverageWarning(context, compile, { ...options, configuredCommand, compileGatePassed });
    return { route: resolveCompileRoute(context, compile, { ...options, configuredCommand, compileGatePassed }), warning };
}

export function readCompileRouteReadiness(context: NextStepResolutionContext, options: {
    compilePassBeforePreflight: CoherentCycleReadiness['compilePassBeforePreflight'];
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
}): CompileRouteReadiness {
    const current: CompileReadiness = context.preflight
        ? readCompileReadiness(context.repoRoot, context.reviewsRoot, context.eventsRoot, context.taskId,
            context.preflightPath, options.workspaceSnapshotRequest)
        : { ready: false, reason: 'No current preflight exists.' };
    // A compile artifact that still binds the refreshed preflight's bytes looks current, but its
    // COMPILE_GATE_PASSED predates that preflight and completion would reject the order. Running
    // compile-gate again records a pass after the preflight, so that is the whole recovery.
    const olderPass = options.compilePassBeforePreflight;
    const effective: CompileReadiness = olderPass && current.ready
        ? {
            ready: false,
            reason: `COMPILE_GATE_PASSED (seq ${olderPass.compileSequence}) predates the latest PREFLIGHT_CLASSIFIED ` +
                `(seq ${olderPass.preflightSequence}), so that compile pass cannot anchor the refreshed preflight. ` +
                'Run compile-gate again to record a compile pass after it.'
        }
        : current;
    return { current, effective };
}

/**
 * Advisory warning about changed build roots the configured command does not cover. It helps to choose the compile
 * command; the output of a passed compile names what that result left open, so later steps do not repeat it.
 */
function readBuildCoverageWarning(context: NextStepResolutionContext, compile: CompileRouteReadiness, options: {
    configuredCommand: unknown;
    compileGatePassed: boolean;
    changedFiles: readonly string[];
}): string | null {
    if (compile.effective.ready && options.compileGatePassed) return null;
    return uncoveredCompileRoots(typeof options.configuredCommand === 'string' ? options.configuredCommand : null,
        options.changedFiles, context.repoRoot,
        normalizeGitChangeClassificationEvidence(context.preflight?.git_change_classification)?.file_classifications);
}

export function resolveCompileRoute(context: NextStepResolutionContext, compile: CompileRouteReadiness, options: {
    configuredCommand: unknown;
    compileGatePassed: boolean;
    executionProvider: string | null;
    /** Formatting the refresh may query the Git index, so only the scope-drift route calls it. */
    refreshPreflight: ValidationPreflightRefresh;
}): NextStepPreReviewRoute | null {
    const { repoRoot, cliPrefix, taskId, taskMode } = context;
    const planDriftExtraFiles = readLastCompilePlanDriftExtraFiles(context);
    const restartTaskModeCommand = buildOrchestratorWorkRestartCommand(
        repoRoot, cliPrefix, taskId, taskMode, [], false, options.executionProvider
    );
    const invocation = buildCompileGateInvocation(repoRoot, cliPrefix, taskId, context.preflightCommandPath,
        context.taskModePath, context.rulePackCommandPath);
    return resolveNextStepCompileGateRoute({
        compileCommandUnconfigured: options.configuredCommand === UNCONFIGURED_COMPILE_GATE_COMMAND,
        retryStoredCompileCommand: compile.current.retryStoredCompileCommand,
        environmentFailure: compile.current.environmentFailure,
        planDriftExtraFiles,
        compileGatePassed: options.compileGatePassed,
        ready: compile.effective.ready,
        reason: compile.effective.reason,
        recoveryGate: compile.effective.recoveryGate,
        restartTaskModeCommand,
        get refreshPreflightCommand() { return options.refreshPreflight().command; },
        get refreshPreflightArguments() { return options.refreshPreflight().arguments; },
        compileCommand: invocation.command,
        compileArguments: hasUnpassedCompileAttemptForPreflight(context) ? null : invocation.arguments
    });
}

/**
 * A compile already attempted for this exact preflight and not passed needs the agent's fix or decision first, so
 * its rerun is never mechanical. Unreadable evidence counts as attempted; only missing evidence means no attempt.
 */
function hasUnpassedCompileAttemptForPreflight(context: NextStepResolutionContext): boolean {
    const compilePath = path.join(context.reviewsRoot, `${context.taskId}-compile-gate.json`);
    if (!fs.existsSync(compilePath)) {
        return false;
    }
    try {
        const evidence = readReviewArtifactJsonFile(compilePath) as Record<string, unknown>;
        return String(evidence.status || '').trim().toUpperCase() !== 'PASSED'
            && String(evidence.preflight_hash_sha256 || '').trim().toLowerCase()
                === String(context.preflightSha256 || '').trim().toLowerCase();
    } catch {
        return true;
    }
}

/** Files the last compile rejected as outside the frozen plan, only while that refusal still binds this entry and scope. */
function readLastCompilePlanDriftExtraFiles(context: NextStepResolutionContext): string[] {
    let evidence: unknown = null;
    try {
        evidence = readReviewArtifactJsonFile(path.join(context.reviewsRoot, `${context.taskId}-compile-gate.json`));
    } catch {
        return [];
    }
    if (!isPlainRecord(evidence) || evidence.status !== 'FAILED' || evidence.outcome !== 'FAIL'
        || evidence.event_source !== 'compile-gate' || !isPlainRecord(evidence.plan_drift)) return [];
    const drift = evidence.plan_drift;
    if (drift.status !== 'REPLAN_REQUIRED' || !Array.isArray(drift.extra_files)
        || !drift.extra_files.every(file => typeof file === 'string')) return [];
    const plan = isPlainRecord(context.taskMode?.plan) ? context.taskMode.plan : null;
    const planSha256 = String(plan?.plan_sha256 || '').trim().toLowerCase();
    const taskModeSha256 = fileSha256(context.taskModePath);
    if (!context.preflightSha256 || !taskModeSha256 || !/^[a-f0-9]{64}$/u.test(planSha256)
        || drift.plan_sha256 !== planSha256) return [];
    const matchesCurrentPath = (value: unknown, expectedPath: string): boolean => {
        if (typeof value !== 'string' || !value.trim()) return false;
        try {
            const resolved = resolvePathInsideRepo(value, context.repoRoot);
            return !!resolved && path.relative(path.resolve(expectedPath), resolved) === '';
        } catch {
            return false;
        }
    };
    const matchesCurrentBindings = (candidate: Record<string, unknown> | null): boolean => {
        const taskMode = isPlainRecord(candidate?.task_mode) ? candidate.task_mode : null;
        const boundPlan = isPlainRecord(taskMode?.plan) ? taskMode.plan : null;
        return candidate?.task_id === context.taskId
            && matchesCurrentPath(candidate.preflight_path, context.preflightPath)
            && candidate.preflight_hash_sha256 === context.preflightSha256
            && matchesCurrentPath(taskMode?.evidence_path, context.taskModePath)
            && taskMode?.evidence_hash === taskModeSha256
            && boundPlan?.plan_sha256 === planSha256;
    };
    if (!matchesCurrentBindings(evidence)) return [];

    const bindingEvents: Readonly<Record<string, unknown>>[] = [];
    const inspection = inspectTaskEventFile(path.join(context.eventsRoot, `${context.taskId}.jsonl`), context.taskId, {
        onIntegrityEvent: (event) => {
            if (['TASK_MODE_ENTERED', 'COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED'].includes(String(event.event_type))) {
                bindingEvents.push(event);
            }
        }
    });
    if (!['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspection.status)) return [];
    const taskModeEntry = bindingEvents.filter(event => (countNextStepWork('visit:next-step:event:753'), event.event_type === 'TASK_MODE_ENTERED')).at(-1);
    const lastCompile = bindingEvents.filter(event => (countNextStepWork('visit:next-step:event:754'), event.event_type !== 'TASK_MODE_ENTERED')).at(-1);
    const entryIntegrity = isPlainRecord(taskModeEntry?.integrity) ? taskModeEntry.integrity : null;
    const compileIntegrity = isPlainRecord(lastCompile?.integrity) ? lastCompile.integrity : null;
    const entryDetails = isPlainRecord(taskModeEntry?.details) ? taskModeEntry.details : null;
    const compileDetails = isPlainRecord(lastCompile?.details) ? lastCompile.details : null;
    const recordedDrift = isPlainRecord(compileDetails?.plan_drift) ? compileDetails.plan_drift : null;
    if (!entryIntegrity || !compileIntegrity
        || taskModeEntry?.actor !== 'gate' || lastCompile?.actor !== 'gate'
        || Number(compileIntegrity.task_sequence) <= Number(entryIntegrity.task_sequence)
        || lastCompile?.event_type !== 'COMPILE_GATE_FAILED'
        || !matchesCurrentPath(entryDetails?.artifact_path, context.taskModePath)
        || entryDetails?.plan_sha256 !== planSha256
        || !matchesCurrentBindings(compileDetails)
        || recordedDrift?.status !== 'REPLAN_REQUIRED' || recordedDrift.plan_sha256 !== planSha256
        || JSON.stringify(recordedDrift.extra_files) !== JSON.stringify(drift.extra_files)) return [];

    const current = new Set(Array.isArray(context.preflight?.changed_files) ? context.preflight.changed_files.map(String) : []);
    const extra = drift.extra_files as string[];
    // A drift hint must still describe the authenticated compile in this task entry and scope.
    return extra.length > 0 && extra.every(file => current.has(file)) ? extra : [];
}
