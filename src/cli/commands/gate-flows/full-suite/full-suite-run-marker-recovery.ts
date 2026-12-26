import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../../../../core/filesystem';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { redactSecretText } from '../../../../core/redaction';
import { buildCliPrefix } from '../../../../gates/full-suite/full-suite-repair-contracts';
import { loadTaskFullSuiteConfig } from '../../../../gates/full-suite/task-full-suite-config';
import {
    inspectFullSuiteValidationRunMarker,
    resolveFullSuiteValidationRunMarkerPath,
    withFullSuiteValidationRunMarkerMutationLockAsync,
    type FullSuiteValidationRunMarkerInspectionOptions,
    type FullSuiteValidationRunMarkerInspection,
    type FullSuiteValidationInterruptedRunSummary
} from '../../../../gates/full-suite/full-suite-validation-run-marker';
import {
    materializeInterruptedFullSuiteTimeoutEvidence,
    readCurrentSuccessfulFullSuiteTerminalEvidence,
    type RunMarkerRecoveryCycle
} from './full-suite-interrupted-run-evidence';
import {
    buildRecoveryArtifact,
    finalizePreparedCleanupEvidence,
    readPreservedCleanupEvidence
} from './full-suite-run-marker-recovery-artifact';
import { decideRunMarkerRecovery, hasLiveOrUnknownChildTree } from './full-suite-run-marker-recovery-decision';
import {
    readLatestCompileGatePassedTimestamp
} from './full-suite-validation-cycle-binding';
import {
    normalizePathValue,
    ensureDirectoryExists,
    parseRequiredText
} from '../../cli-helpers';
import { requireResolvedPath } from '../../shared-command-utils';

export interface FullSuiteRunMarkerRecoveryCommandOptions {
    taskId?: string;
    preflightPath?: string;
    repoRoot?: string;
    artifactPath?: string;
    clearDeadMarker?: boolean;
    operatorConfirmed?: string;
    inspectionOptions?: FullSuiteValidationRunMarkerInspectionOptions;
    beforeCleanupLock?: () => void;
    beforeFinalArtifactWrite?: () => void;
}

export interface FullSuiteRunMarkerRecoveryCommandResult {
    outputLines: string[];
    exitCode: number;
}

export async function runFullSuiteRunMarkerRecoveryCommand(
    options: FullSuiteRunMarkerRecoveryCommandOptions
): Promise<FullSuiteRunMarkerRecoveryCommandResult> {
    const repoRoot = normalizePathValue(options.repoRoot || '.');
    ensureDirectoryExists(repoRoot, 'Repo root');
    const taskId = parseRequiredText(options.taskId, 'TaskId');
    const preflightPath = requireResolvedPath(
        gateHelpers.resolvePathInsideRepo(String(options.preflightPath || ''), repoRoot, { allowMissing: true }),
        'PreflightPath'
    );
    if (!fs.existsSync(preflightPath) || !fs.statSync(preflightPath).isFile()) {
        throw new Error(`Preflight artifact not found: ${gateHelpers.normalizePath(preflightPath)}`);
    }

    const markerPath = resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId);
    const preflightSha256 = gateHelpers.fileSha256(preflightPath) || '';
    const compileGateTimestamp = readLatestCompileGatePassedTimestamp(repoRoot, taskId);
    const cycle: RunMarkerRecoveryCycle = { repoRoot, taskId, preflightPath, preflightSha256, compileGateTimestamp };
    const inspectMarker = () => inspectFullSuiteValidationRunMarker(
        repoRoot,
        taskId,
        preflightPath,
        preflightSha256,
        compileGateTimestamp,
        options.inspectionOptions
    );
    const inspection = inspectMarker();
    const markerStateReason = redactSecretText(inspection.reason);
    const summary = inspection.summary;
    const requestedClear = options.clearDeadMarker === true;
    const operatorConfirmed = String(options.operatorConfirmed || '').trim().toLowerCase() === 'yes';
    const artifactPath = options.artifactPath
        ? requireResolvedPath(
            gateHelpers.resolvePathInsideRepo(String(options.artifactPath), repoRoot, { allowMissing: true }),
            'ArtifactPath'
        )
        : gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-full-suite-run-marker-recovery.json`));
    if (path.resolve(artifactPath) === path.resolve(markerPath)) {
        throw new Error('ArtifactPath must not equal the task-test run marker path; recovery evidence must survive marker cleanup.');
    }
    const preservedCleanupEvidence = inspection.state === 'MISSING'
        ? readPreservedCleanupEvidence(artifactPath, markerPath)
        : null;
    if (preservedCleanupEvidence?.phase === 'PREPARED') {
        finalizePreparedCleanupEvidence(artifactPath, preservedCleanupEvidence);
    }

    const { status, action, exitCode } = decideRunMarkerRecovery(
        inspection,
        markerStateReason,
        preservedCleanupEvidence?.status ?? null,
        { requested: requestedClear, operatorConfirmed }
    );
    const cliPrefix = buildCliPrefix(repoRoot);
    const cleanupCommand = [
        `${cliPrefix} gate full-suite-run-marker-recovery`,
        `--task-id "${taskId}"`,
        `--preflight-path "${gateHelpers.normalizePath(path.relative(repoRoot, preflightPath))}"`,
        '--clear-dead-marker',
        summary?.windowsAncestryUnverified ? '--operator-confirmed "<operator-confirmed yes>"' : '--operator-confirmed yes',
        '--repo-root "."'
    ].join(' ');
    const nextRecoveryCommand = `${cliPrefix} next-step "${taskId}" --repo-root "."`;
    const config = loadTaskFullSuiteConfig(repoRoot, taskId).config;
    const existingTerminalEvidence = status === 'CLEARED_DEAD_MARKER'
        ? readCurrentSuccessfulFullSuiteTerminalEvidence(cycle, config.command)
        : null;
    const cleanupTargetStatus = status === 'CLEARED_DEAD_MARKER' || status === 'CLEARED_STALE_MARKER' ? status : null;
    const recoveryContext = {
        ...cycle,
        markerPath,
        summary,
        cleanupCommand,
        nextRecoveryCommand,
        markerState: inspection.state,
        markerStateReason,
        cleanupTargetStatus
    };
    const artifact = buildRecoveryArtifact(cleanupTargetStatus ? {
        ...recoveryContext,
        status: cleanupTargetStatus === 'CLEARED_DEAD_MARKER' ? 'DEAD_MARKER' : 'STALE_MARKER',
        action: `${inspection.state === 'STALE' ? 'Stale' : 'Dead'} marker cleanup is in progress; final cleared evidence is written only after marker cleanup succeeds.`,
        existingTerminalEvidence: null,
        cleanupPhase: 'PREPARED'
    } : { ...recoveryContext, status, action, existingTerminalEvidence: null, cleanupPhase: null });
    if (!preservedCleanupEvidence) {
        fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
        writeFileAtomically(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, { encoding: 'utf8' });
    }

    if (cleanupTargetStatus) {
        options.beforeCleanupLock?.();
        await withFullSuiteValidationRunMarkerMutationLockAsync(repoRoot, taskId, async () => {
            assertCleanupInspectionUnchangedAndSafe(inspection, inspectMarker());
            if (status === 'CLEARED_DEAD_MARKER' && !existingTerminalEvidence) {
                await materializeInterruptedFullSuiteTimeoutEvidence({
                    ...cycle,
                    recoveryArtifactPath: artifactPath,
                    markerPath,
                    summary,
                    cleanupCommand,
                    nextRecoveryCommand
                });
            }
            fs.rmSync(markerPath, { force: true });
            const finalArtifact = buildRecoveryArtifact({
                ...recoveryContext, status, action, existingTerminalEvidence, cleanupPhase: 'CLEARED'
            });
            options.beforeFinalArtifactWrite?.();
            writeFileAtomically(artifactPath, `${JSON.stringify(finalArtifact, null, 2)}\n`, { encoding: 'utf8' });
        });
    }

    const outputLines = [
        'FULL_SUITE_RUN_MARKER_RECOVERY',
        `TaskId: ${taskId}`,
        `Status: ${status}`,
        `MarkerPath: ${gateHelpers.normalizePath(markerPath)}`,
        `ArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`,
        `MarkerState: ${inspection.state}`,
        `MarkerStateReason: ${markerStateReason}`,
        `Action: ${action}`
    ];
    if (summary) {
        outputLines.push(...formatSummaryLines(summary));
    }
    if (['DEAD_MARKER', 'STALE_MARKER', 'ANCESTRY_CONFIRMATION_REQUIRED'].includes(status) && !requestedClear) {
        outputLines.push(`CleanupCommand: ${cleanupCommand}`);
    }
    return { outputLines, exitCode };
}

function assertCleanupInspectionUnchangedAndSafe(
    original: FullSuiteValidationRunMarkerInspection,
    refreshed: FullSuiteValidationRunMarkerInspection
): void {
    if (
        !original.markerSha256
        || !refreshed.markerSha256
        || original.markerSha256 !== refreshed.markerSha256
    ) {
        throw new Error(
            'Task-test run marker changed after recovery inspection; cleanup was blocked and the current marker was preserved.'
        );
    }
    const summary = refreshed.summary;
    if (!summary || refreshed.state === 'MISSING' || refreshed.state === 'INVALID') {
        throw new Error(
            `Task-test run marker is no longer safely inspectable (${refreshed.state}: ${refreshed.reason}); cleanup was blocked.`
        );
    }
    if (
        summary.gateProcessAlive !== false
        || hasLiveOrUnknownChildTree(summary)
        || summary.windowsAncestryUnverified !== original.summary?.windowsAncestryUnverified
    ) {
        throw new Error(
            'Task-test run marker process ownership became live or unverifiable during cleanup; cleanup was blocked and the marker was preserved.'
        );
    }
}

function formatSummaryLines(summary: FullSuiteValidationInterruptedRunSummary): string[] {
    const descendants = summary.descendantProcessCandidates.length > 0
        ? summary.descendantProcessCandidates
            .slice(0, 5)
            .map((candidate) => {
                const processGroup = candidate.processGroupId == null
                    ? ''
                    : `,pgid=${candidate.processGroupId}`;
                return `pid=${candidate.pid},ppid=${candidate.parentPid ?? 'unknown'}${processGroup}`;
            })
            .join('; ')
        : 'none';
    return [
        `GatePid: ${summary.gatePid} alive=${summary.gateProcessAlive}`,
        `ChildPid: ${summary.childPid ?? 'none'} alive=${summary.childProcessAlive == null ? 'unknown' : summary.childProcessAlive}`,
        `DescendantCandidates: ${descendants}`,
        `ProcessScanWarning: ${summary.processScanWarning ? redactSecretText(summary.processScanWarning) : 'none'}`,
        `ProcessCheckWarning: ${summary.processCheckWarning ? redactSecretText(summary.processCheckWarning) : 'none'}`
    ];
}
