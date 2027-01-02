import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import {
    emitCommandTimeoutDiagnosticsEvent,
    emitHandshakeDiagnosticsEvent,
    emitShellSmokePreflightEvent
} from '../../../../gate-runtime/lifecycle-events';
import {
    assertValidTaskId
} from '../../../../gate-runtime/task-events';
import { withFilesystemLock } from '../../../../gate-runtime/task-events-locking';
import {
    buildCommandTimeoutDiagnostics,
    formatCommandTimeoutDiagnosticsResult,
    resolveCommandTimeoutArtifactPath,
    type CommandPhaseRecord
} from '../../../../gates/diagnostics/command-timeout-diagnostics';
import { getTaskTimelinePath } from '../../../../gates/rule-pack/rule-pack-timeline';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { readStartupEvidenceRecovery } from '../../../../gates/diagnostics/startup-evidence-recovery';
import { REVIEWER_HANDSHAKE_HINT } from '../../../../gates/diagnostics/handshake-diagnostics-rendering';
import {
    buildHandshakeDiagnostics,
    formatHandshakeDiagnosticsResult,
    getHandshakeEvidence,
    getHandshakeEvidenceViolations,
    resolveHandshakeArtifactPath,
    type BuildHandshakeDiagnosticsOptions
} from '../../../../gates/diagnostics/handshake-diagnostics';
import {
    buildShellSmokePreflight,
    formatShellSmokePreflightResult,
    getShellSmokeEvidence,
    resolveShellSmokeArtifactPath
} from '../../../../gates/diagnostics/shell-smoke-preflight';
import {
    resolveDefaultMetricsPath,
    resolvePathForWrite,
    writeJsonArtifact
} from '../../../gate-cli/gates-artifacts';
import {
    parseBooleanOption
} from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import {
    appendMetricsIfEnabled,
    resolveOrchestratorRoot
} from '../compile/gate-flow-helpers';
import { readRoutingDecision } from './routing-decision';
import { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { buildTaskPlanDiagnostics } from '../../../../gates/diagnostics/task-plan-diagnostics';
import {
    buildGateCommandBase,
    quotePowerShellCliValue
} from './task-mode-command-format';
import {
    assertResolvedRuntimeIdentityForDependentPreflightGate,
    corruptEntryViolations,
    resolveTaskModeReviewerRoutingFields
} from './task-mode-runtime-identity';

export interface HandshakeDiagnosticsCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    provider?: unknown;
    taskModePath?: string;
    cliPath?: unknown;
    effectiveCwd?: unknown;
    canonicalEntrypoint?: unknown;
    providerBridge?: unknown;
    canLaunchSubagents?: unknown;
    artifactPath?: string;
    metricsPath?: string;
    allowCurrentShellSmokePrecheck?: unknown;
    emitMetrics?: unknown;
}

export interface ShellSmokePreflightCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    provider?: unknown;
    routedTo?: unknown;
    taskModePath?: string;
    effectiveCwd?: unknown;
    probeTimeoutMs?: unknown;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

export interface CommandTimeoutDiagnosticsCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    provider?: unknown;
    routedTo?: unknown;
    taskModePath?: string;
    effectiveCwd?: unknown;
    commandRecordsPath?: string;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

/** The shell smoke is bound to the handshake before it, so both are rerun together. */
function buildStartupDiagnosticsRerunCommands(repoRoot: string, taskId: string, taskModePath?: string): string {
    const trimmedTaskModePath = String(taskModePath || '').trim();
    return ['handshake-diagnostics', 'shell-smoke-preflight'].map((gateName) => {
        const parts = buildGateCommandBase(repoRoot, taskId, gateName);
        if (trimmedTaskModePath) {
            parts.push(`--task-mode-path ${quotePowerShellCliValue(trimmedTaskModePath)}`);
        }
        return parts.join(' ');
    }).join(' ; ');
}

export function resolvePrePreflightSequenceLockPath(repoRoot: string, taskId: string): string {
    return gateHelpers.joinOrchestratorPath(
        repoRoot,
        path.join('runtime', 'task-events', `${taskId}-pre-preflight-sequence.lock`)
    );
}

/** Runtime identity must be settled by task-mode entry before the gates that depend on it run. */
function resolveDependentDiagnosticsRun(
    gateName: string,
    options: Pick<ShellSmokePreflightCommandOptions, 'repoRoot' | 'taskId' | 'provider' | 'routedTo' | 'taskModePath'>
): { repoRoot: string; orchestratorRoot: string; taskId: string; provider: string | null } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const routingDecision = readRoutingDecision(
        repoRoot,
        options.provider,
        options.routedTo,
        taskId,
        options.taskModePath || ''
    );
    assertResolvedRuntimeIdentityForDependentPreflightGate(
        repoRoot,
        taskId,
        gateName,
        routingDecision,
        String(options.taskModePath || '')
    );
    return { repoRoot, orchestratorRoot, taskId, provider: routingDecision.provider };
}

/** Writes a diagnostics record, then its metrics line. Returns the sha256 that the task event binds. */
function writeDiagnosticsRecord(
    repoRoot: string,
    artifactPath: string,
    artifact: { timestamp_utc: string; task_id: string },
    metrics: { eventType: string; details: Record<string, unknown> },
    options: { metricsPath?: string; emitMetrics?: unknown }
): string | null {
    writeJsonArtifact(artifactPath, artifact);

    const artifactHash = gateHelpers.fileSha256(artifactPath);

    const metricsPath = options.metricsPath
        ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    appendMetricsIfEnabled(repoRoot, metricsPath, {
        timestamp_utc: artifact.timestamp_utc,
        event_type: metrics.eventType,
        task_id: artifact.task_id,
        artifact_path: gateHelpers.normalizePath(artifactPath),
        artifact_hash: artifactHash,
        ...metrics.details
    }, parseBooleanOption(options.emitMetrics, true));
    return artifactHash;
}

/** A handshake rerun would invalidate the shell smoke that already passed in this task cycle. */
function findHandshakeRerunViolations(
    repoRoot: string,
    taskId: string,
    options: Pick<HandshakeDiagnosticsCommandOptions, 'taskModePath' | 'allowCurrentShellSmokePrecheck'>
): string[] {
    const timelinePath = getTaskTimelinePath(repoRoot, taskId);
    const shellSmokeEvidence = getShellSmokeEvidence(repoRoot, taskId, { timelinePath });
    const allowCurrentShellSmokePrecheck = parseBooleanOption(options.allowCurrentShellSmokePrecheck, false);
    if (shellSmokeEvidence.evidence_status !== 'PASS' || allowCurrentShellSmokePrecheck) return [];
    // A passed shell smoke is protected from a handshake rerun, unless the handshake it is bound to was lost or
    // damaged before preflight: then this rerun is the rebuild of the startup chain (shell smoke follows it).
    const rebuildsLostHandshake = readStartupEvidenceRecovery({
        repoRoot, taskId, timelinePath, shellSmokeEvidence
    })?.nextGate === 'handshake-diagnostics';
    if (rebuildsLostHandshake) return [];
    return [
        `Current task cycle in '${gateHelpers.normalizePath(timelinePath)}' already has valid SHELL_SMOKE_PREFLIGHT_RECORDED evidence. ` +
        'Re-running handshake-diagnostics now would invalidate the existing shell-smoke artifact for this cycle. ' +
        `Suggested rerun commands for the next cycle: ${buildStartupDiagnosticsRerunCommands(repoRoot, taskId, options.taskModePath)}.`
    ];
}

/** A "no" from the agent blocks the reviewer launch. A "yes" only confirms a launch that routing already allows. */
function resolveDeclaredReviewerLaunch(
    canLaunchSubagents: boolean,
    routingDecision: ReturnType<typeof readRoutingDecision>
): Pick<BuildHandshakeDiagnosticsOptions,
    'reviewerSubagentLaunchStatus' | 'reviewerSubagentLaunchReason' | 'reviewerSubagentLaunchRemediation'> {
    if (!canLaunchSubagents) {
        return {
            reviewerSubagentLaunchStatus: 'blocked',
            reviewerSubagentLaunchReason: 'The agent reported that this session cannot launch isolated reviewers.',
            reviewerSubagentLaunchRemediation: 'A capable coordinator on the same provider can repeat the handshake in this attempt and handle reviewer launches. Otherwise stop.'
        };
    }
    return {
        reviewerSubagentLaunchStatus: routingDecision.reviewerSubagentLaunchStatus,
        reviewerSubagentLaunchReason: routingDecision.reviewerSubagentLaunchStatus === 'launchable'
            ? 'The agent confirms this session can launch isolated reviewers.'
            : routingDecision.reviewerSubagentLaunchReason,
        reviewerSubagentLaunchRemediation: routingDecision.reviewerSubagentLaunchRemediation
    };
}

export function runHandshakeDiagnosticsCommand(options: HandshakeDiagnosticsCommandOptions): { outputLines: string[]; exitCode: number } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const routingDecision = readRoutingDecision(
        repoRoot,
        options.provider,
        options.providerBridge,
        taskId,
        options.taskModePath || ''
    );
    const provider = routingDecision.provider;
    const declaration = String(options.canLaunchSubagents ?? '').trim().toLowerCase();
    if (declaration !== 'yes' && declaration !== 'no') {
        throw new Error(REVIEWER_HANDSHAKE_HINT);
    }
    const sequenceLockPath = resolvePrePreflightSequenceLockPath(repoRoot, taskId);

    return withFilesystemLock(sequenceLockPath, {}, () => {
        const entryEvidence = getTaskModeEvidence(repoRoot, taskId, options.taskModePath || '');
        const rerunViolations = findHandshakeRerunViolations(repoRoot, taskId, options);
        const recovery = rerunViolations.length || routingDecision.identityStatus !== 'resolved'
            ? corruptEntryViolations(entryEvidence) : [];

        const artifactPath = options.artifactPath
            ? requireResolvedPath(resolvePathForWrite(options.artifactPath, repoRoot), 'ArtifactPath')
            : resolveHandshakeArtifactPath(repoRoot, taskId, '');
        const reviewerRoutingFields = resolveTaskModeReviewerRoutingFields(provider);

        const artifact = buildHandshakeDiagnostics({
            taskId,
            repoRoot,
            provider,
            canonicalSourceOfTruth: routingDecision.canonicalSourceOfTruth,
            cliPath: options.cliPath ? String(options.cliPath) : undefined,
            effectiveCwd: options.effectiveCwd ? String(options.effectiveCwd) : undefined,
            canonicalEntrypoint: options.canonicalEntrypoint ? String(options.canonicalEntrypoint) : undefined,
            providerBridge: options.providerBridge ? String(options.providerBridge) : undefined,
            routedTo: routingDecision.routedTo,
            executionProviderSource: routingDecision.executionProviderSource,
            ...reviewerRoutingFields,
            reviewerSubagentLaunchRoute: routingDecision.reviewerSubagentLaunchRoute,
            ...resolveDeclaredReviewerLaunch(declaration === 'yes', routingDecision),
            runtimeIdentityStatus: routingDecision.identityStatus,
            runtimeIdentityViolations: recovery.length ? [] : routingDecision.violations,
            precheckViolations: recovery.length ? recovery : rerunViolations
        });
        artifact.task_plan = buildTaskPlanDiagnostics(repoRoot, taskId, entryEvidence, entryEvidence.evidence_status);

        artifact.can_launch_subagents = declaration === 'yes';
        if (declaration === 'no') artifact.reviewer_subagent_launch_route = null;
        const artifactHash = writeDiagnosticsRecord(repoRoot, artifactPath, artifact, {
            eventType: 'handshake_diagnostics_recorded',
            details: {
                provider: artifact.provider,
                execution_context: artifact.execution_context,
                cli_path: artifact.cli_path,
                outcome: artifact.outcome
            }
        }, options);

        emitHandshakeDiagnosticsEvent(
            orchestratorRoot,
            taskId,
            artifact.provider,
            artifact.execution_context,
            artifact.cli_path,
            artifact.outcome === 'PASS',
            artifactHash
        );

        const outputLines = formatHandshakeDiagnosticsResult(artifact);
        outputLines.push(`HandshakeArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`);

        return {
            outputLines,
            exitCode: artifact.outcome === 'PASS' ? 0 : EXIT_GATE_FAILURE
        };
    }).result;
}

export function runShellSmokePreflightCommand(options: ShellSmokePreflightCommandOptions): { outputLines: string[]; exitCode: number } {
    const { repoRoot, orchestratorRoot, taskId, provider } = resolveDependentDiagnosticsRun('shell-smoke-preflight', options);

    const sequenceLockPath = resolvePrePreflightSequenceLockPath(repoRoot, taskId);

    return withFilesystemLock(sequenceLockPath, {}, () => {
        const timelinePath = getTaskTimelinePath(repoRoot, taskId);

        const artifactPath = options.artifactPath
            ? requireResolvedPath(resolvePathForWrite(options.artifactPath, repoRoot), 'ArtifactPath')
            : resolveShellSmokeArtifactPath(repoRoot, taskId, '');

        const probeTimeoutMs = options.probeTimeoutMs ? parseInt(String(options.probeTimeoutMs), 10) : undefined;
        const handshakeEvidence = getHandshakeEvidence(repoRoot, taskId, { timelinePath });
        const handshakeViolations = getHandshakeEvidenceViolations(handshakeEvidence);
        const recovery = handshakeViolations.length
            ? corruptEntryViolations(getTaskModeEvidence(repoRoot, taskId, options.taskModePath || '')) : [];
        const precheckViolations = recovery.length ? recovery : handshakeViolations.map((violation) => (
            `${violation} Suggested rerun commands: ${buildStartupDiagnosticsRerunCommands(repoRoot, taskId, options.taskModePath)}.`
        ));

        const artifact = buildShellSmokePreflight({
            taskId,
            repoRoot,
            provider,
            effectiveCwd: options.effectiveCwd ? String(options.effectiveCwd) : undefined,
            probeTimeoutMs: (probeTimeoutMs && probeTimeoutMs > 0) ? probeTimeoutMs : undefined,
            precheckViolations,
            taskModePath: options.taskModePath
        });

        const artifactHash = writeDiagnosticsRecord(repoRoot, artifactPath, artifact, {
            eventType: 'shell_smoke_preflight_recorded',
            details: {
                provider: artifact.provider,
                execution_context: artifact.execution_context,
                outcome: artifact.outcome
            }
        }, options);

        emitShellSmokePreflightEvent(
            orchestratorRoot,
            taskId,
            artifact.provider,
            artifact.execution_context,
            artifact.outcome === 'PASS',
            artifactHash
        );

        const outputLines = formatShellSmokePreflightResult(artifact);
        outputLines.push(`ShellSmokeArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`);

        return {
            outputLines,
            exitCode: artifact.outcome === 'PASS' ? 0 : EXIT_GATE_FAILURE
        };
    }).result;
}

/** An absent file means that no command was recorded. Null means that the file cannot be read or parsed. */
function readCommandRecords(recordsPath: string): CommandPhaseRecord[] | null {
    if (!fs.existsSync(recordsPath) || !fs.statSync(recordsPath).isFile()) return [];
    try {
        const raw = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
        if (Array.isArray(raw)) {
            return raw as CommandPhaseRecord[];
        }
        if (raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).commands)) {
            return (raw as Record<string, unknown>).commands as CommandPhaseRecord[];
        }
        return [];
    } catch {
        return null;
    }
}

export function runCommandTimeoutDiagnosticsCommand(options: CommandTimeoutDiagnosticsCommandOptions): { outputLines: string[]; exitCode: number } {
    const { repoRoot, orchestratorRoot, taskId, provider } = resolveDependentDiagnosticsRun('command-timeout-diagnostics', options);

    const artifactPath = options.artifactPath
        ? requireResolvedPath(resolvePathForWrite(options.artifactPath, repoRoot), 'ArtifactPath')
        : resolveCommandTimeoutArtifactPath(repoRoot, taskId, '');

    const commandRecordsPath = options.commandRecordsPath ? String(options.commandRecordsPath).trim() : '';
    const commands = commandRecordsPath ? readCommandRecords(path.resolve(repoRoot, commandRecordsPath)) : [];
    if (!commands) {
        return {
            outputLines: [`ERROR: Failed to parse command records from '${commandRecordsPath}'.`],
            exitCode: 3 // EXIT_USAGE_ERROR
        };
    }

    const artifact = buildCommandTimeoutDiagnostics({
        taskId,
        repoRoot,
        provider,
        effectiveCwd: options.effectiveCwd ? String(options.effectiveCwd) : undefined,
        commands
    });

    const artifactHash = writeDiagnosticsRecord(repoRoot, artifactPath, artifact, {
        eventType: 'command_timeout_diagnostics_recorded',
        details: {
            provider: artifact.provider,
            execution_context: artifact.execution_context,
            outcome: artifact.outcome,
            command_count: artifact.commands.length,
            timed_out_count: artifact.commands.filter(c => c.timed_out).length
        }
    }, options);

    emitCommandTimeoutDiagnosticsEvent(
        orchestratorRoot,
        taskId,
        artifact.provider,
        artifact.execution_context,
        artifact.outcome === 'PASS',
        artifact.commands.length,
        artifact.commands.filter(c => c.timed_out).length,
        artifactHash
    );

    const outputLines = formatCommandTimeoutDiagnosticsResult(artifact, artifactPath);
    outputLines.push(`CommandTimeoutArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`);

    return {
        outputLines,
        exitCode: artifact.outcome === 'PASS' ? 0 : EXIT_GATE_FAILURE
    };
}
