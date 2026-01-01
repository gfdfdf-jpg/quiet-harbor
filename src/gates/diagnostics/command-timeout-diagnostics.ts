import * as path from 'node:path';

import { redactPath } from '../../core/redaction';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import {
    isOrchestratorSourceCheckout,
    joinOrchestratorPath,
    resolvePathInsideRepo,
    toPosix
} from '../shared/helpers';
import { buildOperatorNextActionBlock } from '../shared/operator-action-output';

export type TimeoutPhase =
    | 'pre_launch'
    | 'launch_pending'
    | 'awaiting_first_output'
    | 'output_stalled'
    | 'completed'
    | 'timed_out';

export type SuspectedLayer =
    | 'shell'
    | 'bridge'
    | 'provider_callback'
    | 'gate'
    | 'unknown';

export interface CommandPhaseRecord {
    command_label: string;
    command_text: string;
    start_time_utc: string | null;
    first_output_time_utc: string | null;
    last_output_time_utc: string | null;
    end_time_utc: string | null;
    elapsed_ms: number | null;
    time_to_first_output_ms: number | null;
    output_gap_ms: number | null;
    timeout_phase: TimeoutPhase;
    timed_out: boolean;
    exit_code: number | null;
    suspected_layer: SuspectedLayer;
    diagnosis: string;
}

export interface CommandTimeoutDiagnosticsArtifact {
    schema_version: 1;
    timestamp_utc: string;
    event_source: 'command-timeout-diagnostics';
    task_id: string;
    status: 'PASSED' | 'FAILED';
    outcome: 'PASS' | 'FAIL';

    provider: string | null;
    execution_context: 'source-checkout' | 'materialized-bundle';
    effective_cwd: string;
    workspace_root: string;

    commands: CommandPhaseRecord[];
    violations: string[];
    summary: string;
}

export interface BuildCommandTimeoutDiagnosticsOptions {
    taskId: string;
    repoRoot: string;
    provider?: string | null;
    effectiveCwd?: string | null;
    commands?: CommandPhaseRecord[];
}

type ValidationChainRole = 'producer' | 'consumer';

interface ValidationChainCommandMatch {
    ruleId: string;
    role: ValidationChainRole;
    commandText: string;
    label: string;
}

const NODE_FOUNDATION_BUILD_PRODUCER_PATTERN = /\bnpm(?:\.cmd)?\s+(?:run\s+build:node-foundation|test)\b/i;
const NODE_BUILD_DIRECT_CONSUMER_PATTERN = /\bnode(?:\.exe)?\b(?=.*\s--test\b)(?=.*\.node-build[\\/])/i;

function parseUtcToMs(value: string | null): number | null {
    if (!value) {
        return null;
    }
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : null;
}

function detectValidationChainCommand(command: CommandPhaseRecord): ValidationChainCommandMatch | null {
    const commandText = String(command.command_text || '').trim();
    if (!commandText) {
        return null;
    }
    if (NODE_FOUNDATION_BUILD_PRODUCER_PATTERN.test(commandText)) {
        return {
            ruleId: 'node_foundation_build_to_compiled_tests',
            role: 'producer',
            commandText,
            label: String(command.command_label || '').trim() || 'producer'
        };
    }
    if (NODE_BUILD_DIRECT_CONSUMER_PATTERN.test(commandText)) {
        return {
            ruleId: 'node_foundation_build_to_compiled_tests',
            role: 'consumer',
            commandText,
            label: String(command.command_label || '').trim() || 'consumer'
        };
    }
    return null;
}

function detectValidationChainOverlapViolations(commands: readonly CommandPhaseRecord[]): string[] {
    const matches = commands
        .map((command) => ({
            command,
            match: detectValidationChainCommand(command)
        }))
        .filter((entry): entry is { command: CommandPhaseRecord; match: ValidationChainCommandMatch } => entry.match != null);

    const violations = new Set<string>();
    for (const producerEntry of matches) {
        if (producerEntry.match.role !== 'producer') {
            continue;
        }
        const producerStartMs = parseUtcToMs(producerEntry.command.start_time_utc);
        const producerEndMs = parseUtcToMs(producerEntry.command.end_time_utc);
        if (producerStartMs == null || producerEndMs == null) {
            continue;
        }
        for (const consumerEntry of matches) {
            if (
                consumerEntry.match.role !== 'consumer'
                || consumerEntry.match.ruleId !== producerEntry.match.ruleId
            ) {
                continue;
            }
            const consumerStartMs = parseUtcToMs(consumerEntry.command.start_time_utc);
            const consumerEndMs = parseUtcToMs(consumerEntry.command.end_time_utc);
            if (consumerStartMs == null || consumerEndMs == null) {
                continue;
            }
            const overlap = producerStartMs < consumerEndMs && consumerStartMs < producerEndMs;
            if (!overlap) {
                continue;
            }
            violations.add(
                `Raw shell producer-consumer overlap detected for validation chain '${producerEntry.match.ruleId}': ` +
                `producer '${producerEntry.match.label}' overlapped consumer '${consumerEntry.match.label}'. ` +
                `Command records show '${producerEntry.match.commandText}' and '${consumerEntry.match.commandText}' ` +
                'running concurrently. Use guarded workflow or keep the producer and consumer strictly sequential.'
            );
        }
    }
    return [...violations];
}

export function resolveCommandTimeoutArtifactPath(repoRoot: string, taskId: string, artifactPath = ''): string {
    const explicit = String(artifactPath || '').trim();
    if (explicit) {
        const resolved = resolvePathInsideRepo(explicit, repoRoot, { allowMissing: true });
        if (!resolved) {
            throw new Error('CommandTimeoutArtifactPath must not be empty.');
        }
        return resolved;
    }
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-command-timeout.json`));
}

export function buildCommandTimeoutDiagnostics(options: BuildCommandTimeoutDiagnosticsOptions): CommandTimeoutDiagnosticsArtifact {
    const taskId = assertValidTaskId(options.taskId);
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    const provider = String(options.provider || '').trim() || null;
    const effectiveCwd = options.effectiveCwd
        ? String(options.effectiveCwd).trim()
        : toPosix(repoRoot);

    const commands = options.commands || [];
    const violations: string[] = [];

    for (const cmd of commands) {
        if (cmd.timed_out) {
            violations.push(
                `Command '${cmd.command_label}' timed out in phase '${cmd.timeout_phase}' ` +
                `(suspected layer: ${cmd.suspected_layer}). ${cmd.diagnosis}`
            );
        }
    }

    violations.push(...detectValidationChainOverlapViolations(commands));

    const hasTimeout = commands.some(c => c.timed_out);
    const hasPreLaunchFailure = commands.some(c => c.timeout_phase === 'pre_launch');
    const hasValidationChainOverlap = violations.some((violation) => violation.includes("validation chain 'node_foundation_build_to_compiled_tests'"));
    const hasErrors = hasTimeout || hasPreLaunchFailure || hasValidationChainOverlap;

    if (hasPreLaunchFailure) {
        for (const cmd of commands) {
            if (cmd.timeout_phase === 'pre_launch') {
                violations.push(
                    `Command '${cmd.command_label}' was never launched. ${cmd.diagnosis}`
                );
            }
        }
    }

    const completedCount = commands.filter(c => c.timeout_phase === 'completed').length;
    const timedOutCount = commands.filter(c => c.timed_out).length;
    const preLaunchCount = commands.filter(c => c.timeout_phase === 'pre_launch').length;
    const validationOverlapCount = violations.filter((violation) => violation.includes("validation chain 'node_foundation_build_to_compiled_tests'")).length;

    const summary = `${commands.length} commands tracked: ` +
        `${completedCount} completed, ${timedOutCount} timed out, ${preLaunchCount} never launched, ` +
        `${validationOverlapCount} validation-chain overlaps.`;

    return {
        schema_version: 1,
        timestamp_utc: new Date().toISOString(),
        event_source: 'command-timeout-diagnostics',
        task_id: taskId,
        status: hasErrors ? 'FAILED' : 'PASSED',
        outcome: hasErrors ? 'FAIL' : 'PASS',
        provider,
        execution_context: isSourceCheckout ? 'source-checkout' : 'materialized-bundle',
        effective_cwd: redactPath(effectiveCwd, repoRoot),
        workspace_root: redactPath(toPosix(repoRoot)),
        commands,
        violations,
        summary
    };
}

export function formatCommandTimeoutDiagnosticsResult(
    artifact: CommandTimeoutDiagnosticsArtifact,
    detailsPath?: string | null
): string[] {
    const defaultDetailsPath = detailsPath || `garda-agent-orchestrator/runtime/reviews/${artifact.task_id}-command-timeout.json`;
    const lines: string[] = [
        ...buildOperatorNextActionBlock({
            status: artifact.outcome,
            gate: 'command-timeout-diagnostics',
            action: artifact.outcome === 'PASS'
                ? 'Continue with the normal navigator route.'
                : 'Fix the timed-out or unsafe command evidence before continuing.',
            reason: artifact.summary,
            detailsPath: defaultDetailsPath
        }),
        '',
        artifact.outcome === 'PASS' ? 'COMMAND_TIMEOUT_DIAGNOSTICS_PASSED' : 'COMMAND_TIMEOUT_DIAGNOSTICS_FAILED',
        `TaskId: ${artifact.task_id}`,
        `Provider: ${artifact.provider || 'unknown'}`,
        `ExecutionContext: ${artifact.execution_context}`,
        `EffectiveCwd: ${artifact.effective_cwd}`,
        `WorkspaceRoot: ${artifact.workspace_root}`,
        `Summary: ${artifact.summary}`
    ];

    if (artifact.commands.length > 0) {
        lines.push('Commands:');
        for (const cmd of artifact.commands) {
            const icon = cmd.timed_out ? '-' : cmd.timeout_phase === 'pre_launch' ? '-' : '+';
            const timing = cmd.elapsed_ms != null ? ` (${cmd.elapsed_ms}ms)` : '';
            lines.push(`  [${icon}] ${cmd.command_label}: ${cmd.timeout_phase}${timing}`);
            if (cmd.command_text) {
                lines.push(`      CommandText: ${cmd.command_text}`);
            }
            lines.push(`      Diagnosis: ${cmd.diagnosis}`);
            if (cmd.suspected_layer !== 'unknown') {
                lines.push(`      SuspectedLayer: ${cmd.suspected_layer}`);
            }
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
