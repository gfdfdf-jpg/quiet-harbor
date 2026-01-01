import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../../../../core/filesystem';
import { redactSecretText } from '../../../../core/redaction';
import type { FullSuiteValidationInterruptedRunSummary } from '../../../../gates/full-suite/full-suite-validation-run-marker';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type {
    CurrentSuccessfulFullSuiteTerminalEvidence,
    RunMarkerRecoveryCycle
} from './full-suite-interrupted-run-evidence';
import type { RunMarkerCleanupStatus, RunMarkerRecoveryStatus } from './full-suite-run-marker-recovery-decision';

interface PreservedCleanupEvidence {
    status: RunMarkerCleanupStatus;
    phase: 'PREPARED' | 'CLEARED';
    artifact: Record<string, unknown>;
}

export function readPreservedCleanupEvidence(artifactPath: string, markerPath: string): PreservedCleanupEvidence | null {
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return null;
    }
    try {
        const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as Record<string, unknown>;
        const status = String(artifact.status || '');
        if (gateHelpers.normalizePath(String(artifact.marker_path || '')) !== gateHelpers.normalizePath(markerPath)) {
            return null;
        }
        if (status === 'CLEARED_DEAD_MARKER' || status === 'CLEARED_STALE_MARKER') {
            return { status, phase: 'CLEARED', artifact };
        }
        const cleanupTargetStatus = String(artifact.cleanup_target_status || '');
        if (
            artifact.cleanup_phase === 'PREPARED'
            && (
                (status === 'DEAD_MARKER' && cleanupTargetStatus === 'CLEARED_DEAD_MARKER')
                || (status === 'STALE_MARKER' && cleanupTargetStatus === 'CLEARED_STALE_MARKER')
            )
        ) {
            return {
                status: cleanupTargetStatus,
                phase: 'PREPARED',
                artifact
            };
        }
        return null;
    } catch {
        return null;
    }
}

export function finalizePreparedCleanupEvidence(artifactPath: string, evidence: PreservedCleanupEvidence): void {
    const finalizedArtifact = {
        ...evidence.artifact,
        status: evidence.status,
        action:
            'The marker is already absent; prepared cleanup evidence was finalized idempotently after an interrupted final artifact write.',
        cleanup_phase: 'CLEARED',
        cleanup_target_status: evidence.status,
        cleanup_completed_at_utc: new Date().toISOString(),
        recovered_from_prepared_cleanup: true
    };
    writeFileAtomically(
        artifactPath,
        `${JSON.stringify(finalizedArtifact, null, 2)}\n`,
        { encoding: 'utf8' }
    );
}

export function buildRecoveryArtifact(options: RunMarkerRecoveryCycle & {
    markerPath: string;
    status: RunMarkerRecoveryStatus;
    action: string;
    summary: FullSuiteValidationInterruptedRunSummary | null;
    cleanupCommand: string;
    nextRecoveryCommand: string;
    existingTerminalEvidence: CurrentSuccessfulFullSuiteTerminalEvidence | null;
    markerState: string;
    markerStateReason: string;
    cleanupPhase: 'PREPARED' | 'CLEARED' | null;
    cleanupTargetStatus: RunMarkerCleanupStatus | null;
}): Record<string, unknown> {
    return {
        schema_version: 1,
        task_id: options.taskId,
        status: options.status,
        action: options.action,
        created_at_utc: new Date().toISOString(),
        marker_path: gateHelpers.normalizePath(options.markerPath),
        preflight_path: gateHelpers.normalizePath(options.preflightPath),
        preflight_sha256: options.preflightSha256,
        compile_gate_timestamp: options.compileGateTimestamp,
        marker_state: options.markerState,
        marker_state_reason: options.markerStateReason,
        cleanup_phase: options.cleanupPhase,
        cleanup_target_status: options.cleanupTargetStatus,
        cleanup_completed_at_utc: options.cleanupPhase === 'CLEARED' ? new Date().toISOString() : null,
        terminal_full_suite_evidence: options.status === 'CLEARED_DEAD_MARKER'
            ? options.existingTerminalEvidence ?? {
                status: 'MATERIALIZED_TIMEOUT_FAILURE',
                artifact_path: gateHelpers.normalizePath(gateHelpers.joinOrchestratorPath(
                    options.repoRoot,
                    path.join('runtime', 'reviews', `${options.taskId}-full-suite-validation.json`)
                )),
                next_recovery_command: redactSecretText(options.nextRecoveryCommand),
                cleanup_command: redactSecretText(options.cleanupCommand)
            }
            : options.status === 'CLEARED_STALE_MARKER'
                ? {
                    status: 'NOT_APPLICABLE_STALE_MARKER',
                    next_recovery_command: redactSecretText(options.nextRecoveryCommand),
                    cleanup_command: redactSecretText(options.cleanupCommand)
                }
                : null,
        cleanup_command: redactSecretText(options.cleanupCommand),
        recovery_summary: options.summary
            ? {
                marker_path: options.summary.markerPath,
                started_at_utc: options.summary.startedAtUtc,
                updated_at_utc: options.summary.updatedAtUtc,
                command: redactSecretText(options.summary.command),
                timeout_ms: options.summary.timeoutMs,
                gate_pid: options.summary.gatePid,
                gate_process_alive: options.summary.gateProcessAlive,
                child_pid: options.summary.childPid,
                child_process_alive: options.summary.childProcessAlive,
                child_command: options.summary.childCommand ? redactSecretText(options.summary.childCommand) : null,
                descendant_process_candidates: options.summary.descendantProcessCandidates.map((candidate) => ({
                    ...candidate,
                    commandLine: redactSecretText(candidate.commandLine)
                })),
                process_scan_warning: options.summary.processScanWarning
                    ? redactSecretText(options.summary.processScanWarning)
                    : null,
                windows_ancestry_unverified: options.summary.windowsAncestryUnverified === true,
                process_check_warning: options.summary.processCheckWarning
                    ? redactSecretText(options.summary.processCheckWarning)
                    : null
            }
            : null
    };
}
