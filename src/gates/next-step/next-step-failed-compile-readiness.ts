import * as path from 'node:path';
import { resolveGardaCliPrefix } from '../../core/garda-cli-prefix';
import { isPlainRecord } from '../../core/records';
import { isValidationEnvironmentFailure } from '../../core/validation-environment-failure';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { retainedTaskCompileDeclaration } from '../compile/compile-gate';
import { formatCompileInfraRecoveryHintLine } from '../compile/compile-infra-recovery-hints';
import { normalizePath } from '../shared/helpers';
import { buildNavigatorCommand } from './next-step-command-parts';
import type { CompileReadiness } from './next-step-compile-readiness';
import { compilePeerHint } from './next-step-peer-failure';
import {
    collectImmutableTimelineEvents as collectOrderedTimelineEvents,
    findLatestTimelineEvent
} from './next-step-timeline-readers';

/** The compile evidence that recorded no pass, and the preflight it must belong to. */
export interface FailedCompile {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    evidence: Record<string, unknown>;
    preflightPath: string;
    expectedPreflightHash: string | null;
}

/** Names what a compile without a pass needs: a task-mode restart, a new classification, or another run. */
export function readFailedCompileReadiness(
    failure: FailedCompile,
    evidenceStatus: string,
    evidenceOutcome: string
): CompileReadiness {
    const { eventsRoot, taskId, evidence, expectedPreflightHash } = failure;
    const evidenceError = String(evidence.error || '').trim();
    if (requiresProtectedTaskModeRestart(evidenceError)) {
        if (protectedCompileFailureWasRecoveredByTaskModeRestart(eventsRoot, taskId)) {
            return {
                ready: false,
                reason:
                    'Protected compile failure predates the latest task-mode restart and is no longer current. ' +
                    'Rerun compile-gate against the refreshed task-mode and preflight cycle.'
            };
        }
        return {
            ready: false,
            reason:
                'Compile gate requires a protected task-mode restart because the trusted control-plane manifest ' +
                'was already drifted before task start. Restart task mode with fresh operator confirmation before retrying compile-gate.',
            recoveryGate: 'enter-task-mode'
        };
    }
    if (/\bPreflight scope drift detected\b/i.test(evidenceError)) {
        const staleFailureReason = getStaleCompileScopeDriftFailureReason(failure);
        if (staleFailureReason) {
            return {
                ready: false,
                reason: staleFailureReason
            };
        }
        return {
            ready: false,
            reason:
                `Compile gate failed because the preflight scope is stale. ${evidenceError} ` +
                'Refresh classify-change for the current scope before rerunning compile-gate.',
            recoveryGate: 'classify-change'
        };
    }
    const infraRecoveryHintLine = formatCompileInfraRecoveryHintLine(evidence.infra_recovery_hint);
    const infraRecoverySuffix = infraRecoveryHintLine
        ? ` ${infraRecoveryHintLine}`
        : '';
    // Keep the actual refusal: task-local applicability and other recovery routes depend on it.
    const failureReason = evidenceError.split(' NextStep:')[0]
        .replace(` Run ${buildNavigatorCommand(resolveGardaCliPrefix(failure.repoRoot), taskId)}.`, '');
    const failureSuffix = failureReason ? ` ${failureReason}` : '';
    const invocationFailures = Array.isArray(evidence.invocation_executions)
        ? evidence.invocation_executions.filter(isPlainRecord) : [];
    const environmentFailure = !!expectedPreflightHash
        && String(evidence.preflight_hash_sha256 || '').trim().toLowerCase() === expectedPreflightHash
        && (isValidationEnvironmentFailure(false, [failureReason])
            || invocationFailures.some(invocation => invocation.cancelled !== true
                && isValidationEnvironmentFailure(invocation.timed_out, [invocation.execution_error]))
            || (invocationFailures.length > 0 && infraRecoveryHintLine !== null));
    return {
        ready: false,
        environmentFailure,
        retryStoredCompileCommand: evidence.compile_command_source === 'task_local'
            && hasRetainedTaskCompileCommand(eventsRoot, taskId),
        reason: (!environmentFailure && evidenceStatus === 'FAILED' && evidenceOutcome === 'FAIL' ? compilePeerHint(failure) : '') +
            `Compile gate did not pass. Evidence status='${evidenceStatus || 'UNKNOWN'}', ` +
            `outcome='${evidenceOutcome || 'UNKNOWN'}'.${failureSuffix}${infraRecoverySuffix}`
    };
}

function hasRetainedTaskCompileCommand(eventsRoot: string, taskId: string): boolean {
    const history: Readonly<Record<string, unknown>>[] = [];
    const inspection = inspectTaskEventFile(path.join(eventsRoot, `${taskId}.jsonl`), taskId, {
        onIntegrityEvent: event => { history.push(event); }
    });
    return (inspection.status === 'PASS' || inspection.status === 'PASS_WITH_LEGACY_PREFIX')
        && retainedTaskCompileDeclaration(history)?.kind === 'command';
}

function requiresProtectedTaskModeRestart(errorText: string): boolean {
    return /^Trusted protected control-plane manifest was already drifted before task start:/iu.test(errorText)
        && errorText.includes('Restart task mode with:')
        && errorText.includes('--orchestrator-work');
}

function protectedCompileFailureWasRecoveredByTaskModeRestart(
    eventsRoot: string,
    taskId: string
): boolean {
    const timelineErrors: string[] = [];
    const timeline = collectOrderedTimelineEvents(path.join(eventsRoot, `${taskId}.jsonl`), timelineErrors);
    if (timelineErrors.length > 0) {
        return false;
    }
    const latestCompileFailure = findLatestTimelineEvent(
        timeline,
        'COMPILE_GATE_FAILED'
    );
    const latestTaskMode = findLatestTimelineEvent(
        timeline,
        'TASK_MODE_ENTERED'
    );
    return !!latestCompileFailure
        && !!latestTaskMode
        && latestTaskMode.sequence > latestCompileFailure.sequence;
}

function normalizeCompileEvidencePath(repoRoot: string, candidatePath: unknown): string {
    const rawPath = String(candidatePath || '').trim();
    if (!rawPath) {
        return '';
    }
    return normalizePath(path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(repoRoot, rawPath));
}

function getStaleCompileScopeDriftFailureReason(params: FailedCompile): string | null {
    const staleReasons: string[] = [];
    const evidencePreflightHash = String(params.evidence.preflight_hash_sha256 || '').trim().toLowerCase();
    const expectedPreflightHash = String(params.expectedPreflightHash || '').trim().toLowerCase();
    if (evidencePreflightHash && expectedPreflightHash && evidencePreflightHash !== expectedPreflightHash) {
        staleReasons.push('compile failure preflight hash differs from the latest preflight hash');
    }

    const evidencePreflightPath = normalizeCompileEvidencePath(params.repoRoot, params.evidence.preflight_path);
    const currentPreflightPath = normalizePath(path.resolve(params.preflightPath));
    if (evidencePreflightPath && evidencePreflightPath !== currentPreflightPath) {
        staleReasons.push('compile failure preflight path differs from the latest preflight path');
    }

    const timelineErrors: string[] = [];
    const timeline = collectOrderedTimelineEvents(path.join(params.eventsRoot, `${params.taskId}.jsonl`), timelineErrors);
    const latestCompileFailure = findLatestTimelineEvent(
        timeline,
        'COMPILE_GATE_FAILED'
    );
    const latestPreflight = findLatestTimelineEvent(
        timeline,
        'PREFLIGHT_CLASSIFIED'
    );
    if (latestCompileFailure && latestPreflight && latestCompileFailure.sequence < latestPreflight.sequence) {
        staleReasons.push(
            `compile failure seq ${latestCompileFailure.sequence} predates latest preflight seq ${latestPreflight.sequence}`
        );
    }

    if (staleReasons.length === 0) {
        return null;
    }
    return (
        `Compile gate failed because an older preflight scope was stale, but that failed compile evidence is no longer current ` +
        `(${staleReasons.join('; ')}). Rerun compile-gate against the refreshed preflight before continuing.`
    );
}
