import * as fs from 'node:fs';
import * as path from 'node:path';

import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { resolveFullSuiteRepairDecompositionState } from '../full-suite/full-suite-repair-decomposition';
import { readFullSuiteRepairTaskMaterializationEvidence } from '../full-suite/full-suite-repair-task';
import {
    readRecoverableFullSuiteValidationRunMarker,
    resolveFullSuiteValidationRunMarkerPath,
    type FullSuiteValidationInterruptedRunSummary
} from '../full-suite/full-suite-validation-run-marker';
import { isPassedIntermediateCommandEvent } from '../review/focused-intermediate-evidence';
import { fileSha256, joinOrchestratorPath, normalizePath } from '../shared/helpers';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import { readImmutableOrderedTaskEvents, type TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import {
    getFullSuiteTimeoutPolicy,
    type FullSuiteReadiness,
    type FullSuiteScopeExemption,
    type FullSuiteSettings
} from './next-step-full-suite-readiness';
import type { NextStepResolutionContext } from './next-step-resolution-context';

export interface FullSuiteTimeoutRepairTaskProposal {
    suggestedTaskId: string | null;
    summary: string | null;
    repeatedBlockerAnalysis: string | null;
}

export interface FullSuiteRetryEvidence {
    available: boolean;
    reason: string | null;
}

/** How an unfinished or failed validation can continue: a retry, a repair handoff or a run-marker recovery. */
export interface FullSuiteRecovery {
    timedOutRetryAvailable: boolean;
    timeoutBlockerExhausted: boolean;
    timeoutRepairTaskProposal: FullSuiteTimeoutRepairTaskProposal;
    timeoutRepairTaskMaterialized: boolean;
    manualRetryEvidence: FullSuiteRetryEvidence;
    targetedDiagnosticEvidence: FullSuiteRetryEvidence;
    interruptedRun: FullSuiteValidationInterruptedRunSummary | null;
    unresolvedRunMarkerPath: string | null;
}

const NO_RETRY_EVIDENCE: Readonly<FullSuiteRetryEvidence> = Object.freeze({ available: false, reason: null });
const MANUAL_RETRY_REASON_KINDS: ReadonlySet<string> = new Set([
    'transient', 'out_of_scope', 'harness', 'focused_pass_after_failure'
]);

export function readFullSuiteRecovery(context: NextStepResolutionContext, options: {
    settings: FullSuiteSettings;
    exemption: FullSuiteScopeExemption;
    readiness: FullSuiteReadiness;
    summary: TaskAuditSummaryResult;
    taskEntries: Map<string, TaskQueueEntry>;
}): FullSuiteRecovery {
    const { repoRoot, taskId, preflightPath, preflightSha256 } = context;
    const { settings, exemption, readiness, summary, taskEntries } = options;
    const artifact = context.readinessArtifacts.fullSuiteValidation;
    const timeoutRepairTaskProposal = getFullSuiteTimeoutRepairTaskProposal(getFullSuiteTimeoutPolicy(artifact));
    const timeoutRepairTaskMaterialized = isFullSuiteTimeoutRepairTaskMaterialized(
        context, taskEntries, timeoutRepairTaskProposal
    );
    const manualRetryEvidence = readiness.currentRunFailed
        ? readFullSuiteManualRetryEvidence(context) : NO_RETRY_EVIDENCE;
    const targetedDiagnosticEvidence = readiness.currentRunFailed
        ? readFullSuiteTargetedDiagnosticEvidence(context.taskEventsPath, taskId) : NO_RETRY_EVIDENCE;

    const runStillRequired = settings.config.enabled && !readiness.gatePassed && !exemption.applies;
    const compileGateTimestamp = String(
        summary.gates.find(gate => gate.gate === 'compile-gate')?.timestamp_utc || ''
    ).trim() || null;
    const interruptedRun = runStillRequired
        ? readRecoverableFullSuiteValidationRunMarker(repoRoot, taskId, preflightPath, preflightSha256, compileGateTimestamp)
        : null;
    const unresolvedMarkerPath = runStillRequired && !interruptedRun
        ? resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId) : null;

    return {
        timedOutRetryAvailable: fullSuiteFailedTimeoutRetryAvailable(artifact, settings.timeoutForecast),
        timeoutBlockerExhausted: isFullSuiteTimeoutBlockerExhaustedArtifact(artifact, readiness.timeoutAttributable),
        timeoutRepairTaskProposal,
        timeoutRepairTaskMaterialized,
        manualRetryEvidence,
        targetedDiagnosticEvidence,
        interruptedRun,
        unresolvedRunMarkerPath: unresolvedMarkerPath && fs.existsSync(unresolvedMarkerPath)
            ? normalizePath(unresolvedMarkerPath) : null
    };
}

function fullSuiteFailedTimeoutRetryAvailable(
    artifact: Record<string, unknown> | null,
    forecast: { recommended_timeout_seconds?: unknown; configured_timeout_seconds?: unknown } | null
): boolean {
    if (!isPlainRecord(artifact) || artifact.status !== 'FAILED' || artifact.timed_out !== true || !forecast) {
        return false;
    }

    const recommendedTimeoutSeconds = Number(forecast.recommended_timeout_seconds);
    if (!Number.isFinite(recommendedTimeoutSeconds) || recommendedTimeoutSeconds <= 0) {
        return false;
    }

    const artifactForecast = isPlainRecord(artifact.timeout_forecast) ? artifact.timeout_forecast : null;
    const priorConfiguredTimeoutSeconds = Number(artifactForecast?.configured_timeout_seconds);
    if (Number.isFinite(priorConfiguredTimeoutSeconds) && priorConfiguredTimeoutSeconds > 0) {
        return recommendedTimeoutSeconds > priorConfiguredTimeoutSeconds;
    }

    const durationMs = Number(artifact.duration_ms);
    return Number.isFinite(durationMs) && durationMs > 0 && recommendedTimeoutSeconds * 1000 > durationMs;
}

function isFullSuiteTimeoutBlockerExhaustedArtifact(
    artifact: Record<string, unknown> | null,
    timeoutAttributable: boolean
): boolean {
    const timeoutPolicy = getFullSuiteTimeoutPolicy(artifact);
    const status = String(artifact?.status || '').trim();
    return timeoutAttributable
        && (status === 'FAILED' || status === 'WARNED')
        && artifact?.timed_out === true
        && timeoutPolicy?.timeout_blocker !== false
        && timeoutPolicy?.attempts_exhausted === true;
}

function getFullSuiteTimeoutRepairTaskProposal(
    timeoutPolicy: Record<string, unknown> | null
): FullSuiteTimeoutRepairTaskProposal {
    const proposal = isPlainRecord(timeoutPolicy?.repair_task_proposal)
        ? timeoutPolicy.repair_task_proposal
        : null;
    if (!proposal) {
        return {
            suggestedTaskId: null,
            summary: null,
            repeatedBlockerAnalysis: null
        };
    }
    const taskId = String(proposal.suggested_task_id || '').trim();
    const title = String(proposal.title || '').trim();
    const area = String(proposal.area || '').trim();
    const rationale = String(proposal.rationale || '').trim();
    const summary = [
        taskId ? `id=${taskId}` : null,
        title ? `title=${title}` : null,
        area ? `area=${area}` : null,
        rationale ? `rationale=${rationale}` : null
    ].filter(Boolean).join('; ') || null;
    const repeatedBlocker = isPlainRecord(timeoutPolicy?.repeated_blocker_analysis)
        ? timeoutPolicy.repeated_blocker_analysis
        : null;
    const repeatedBlockerAnalysis = repeatedBlocker?.status === 'REPEATED_BLOCKER'
        ? [
            `source_task_id=${String(repeatedBlocker.source_task_id || '').trim() || '<missing>'}`,
            `observed_task_id=${String(repeatedBlocker.observed_task_id || '').trim() || '<missing>'}`,
            `matched_ancestor_task_id=${String(repeatedBlocker.matched_ancestor_task_id || '').trim() || '<missing>'}`,
            `fingerprint=${String(repeatedBlocker.blocker_fingerprint_sha256 || '').trim() || '<missing>'}`,
            `gate=${String(repeatedBlocker.gate || '').trim() || '<missing>'}`,
            `failure_class=${String(repeatedBlocker.failure_class || '').trim() || '<missing>'}`,
            `required_resolution=${String(repeatedBlocker.required_resolution || '').trim() || '<missing>'}`
        ].join('; ')
        : null;
    return {
        suggestedTaskId: taskId || null,
        summary,
        repeatedBlockerAnalysis
    };
}

function isFullSuiteTimeoutRepairTaskMaterialized(
    context: NextStepResolutionContext,
    taskEntries: Map<string, TaskQueueEntry>,
    proposal: FullSuiteTimeoutRepairTaskProposal
): boolean {
    if (!proposal.suggestedTaskId) {
        return false;
    }
    const { repoRoot, reviewsRoot, taskId } = context;
    const decomposition = resolveFullSuiteRepairDecompositionState(
        repoRoot,
        taskId,
        { allowCompletedChildren: true }
    );
    if (
        !decomposition.ready
        || decomposition.child_task_ids.some((childTaskId) => !taskEntries.has(childTaskId))
    ) {
        return false;
    }
    return readFullSuiteRepairTaskMaterializationEvidence({
        repoRoot,
        reviewsRoot,
        taskId,
        fullSuiteArtifactPath: context.readinessArtifacts.paths.fullSuiteValidationPath,
        childTaskId: null,
        childTaskIds: decomposition.child_task_ids
    }).materialized;
}

function normalizeSha256(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

/** Supported retry evidence must name this exact failure artifact and preflight and carry a passed focused run. */
function readFullSuiteManualRetryEvidence(context: NextStepResolutionContext): FullSuiteRetryEvidence {
    const evidencePath = joinOrchestratorPath(
        context.repoRoot,
        path.join('runtime', 'manual-validation', context.taskId, 'full-suite-retry-evidence.json')
    );
    if (!fs.existsSync(evidencePath) || !fs.statSync(evidencePath).isFile()) {
        return NO_RETRY_EVIDENCE;
    }
    let evidence: unknown;
    try {
        evidence = JSON.parse(readInvocationTextFile(evidencePath));
    } catch {
        return NO_RETRY_EVIDENCE;
    }
    if (!isPlainRecord(evidence) || String(evidence.task_id || '').trim() !== context.taskId) {
        return NO_RETRY_EVIDENCE;
    }
    const reasonKind = String(evidence.reason_kind || '').trim();
    if (!MANUAL_RETRY_REASON_KINDS.has(reasonKind)) {
        return NO_RETRY_EVIDENCE;
    }
    const failureArtifactSha256 = normalizeSha256(fileSha256(context.readinessArtifacts.paths.fullSuiteValidationPath));
    if (!failureArtifactSha256 || normalizeSha256(evidence.full_suite_failure_artifact_sha256) !== failureArtifactSha256) {
        return NO_RETRY_EVIDENCE;
    }
    const preflightSha256 = normalizeSha256(context.preflightSha256);
    if (!preflightSha256 || normalizeSha256(evidence.preflight_sha256) !== preflightSha256) {
        return NO_RETRY_EVIDENCE;
    }
    const focusedValidation = isPlainRecord(evidence.focused_validation) ? evidence.focused_validation : {};
    const focusedCommand = String(focusedValidation.command || '').trim();
    if (!focusedCommand || !isFocusedValidationPassed(focusedValidation)) {
        return NO_RETRY_EVIDENCE;
    }
    return {
        available: true,
        reason: `Evidence: ${normalizePath(evidencePath)}; reason_kind=${reasonKind}; focused_command=${focusedCommand}.`
    };
}

/** A recorded exit code decides, unless the status contradicts it; the status alone counts only without an exit code. */
function isFocusedValidationPassed(focusedValidation: Record<string, unknown>): boolean {
    const status = String(focusedValidation.status || '').trim().toUpperCase();
    if (Object.prototype.hasOwnProperty.call(focusedValidation, 'exit_code')) {
        return focusedValidation.exit_code === 0 && !['FAILED', 'FAIL', 'ERROR'].includes(status);
    }
    return status === 'PASSED' || status === 'PASS';
}

/** The latest passed intermediate command recorded after the current validation failure. */
function readFullSuiteTargetedDiagnosticEvidence(timelinePath: string, taskId: string): FullSuiteRetryEvidence {
    const events = readImmutableOrderedTaskEvents(timelinePath).events;
    const failedIndex = findLatestCurrentTaskEventIndex(events, taskId, 'FULL_SUITE_VALIDATION_FAILED');
    if (failedIndex < 0) {
        return NO_RETRY_EVIDENCE;
    }
    for (let index = events.length - 1; index > failedIndex; index -= 1) {
        countNextStepWork('visit:next-step:event:1122');
        const event = events[index];
        if (String(event.task_id || '').trim() !== taskId
            || String(event.event_type || '') !== 'INTERMEDIATE_COMMAND_RUN'
            || !isPassedIntermediateCommandEvent(event)) {
            continue;
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        const artifactPath = String(details.artifact_path || '').trim();
        const commandSource = String(details.command_source || '').trim();
        const command = String(details.command || '').trim();
        const evidenceParts = [
            artifactPath ? `artifact=${normalizePath(artifactPath)}` : null,
            commandSource ? `command_source=${commandSource}` : null,
            command ? `command=${command}` : null
        ].filter((part): part is string => !!part);
        return { available: true, reason: evidenceParts.length > 0 ? `Evidence: ${evidenceParts.join('; ')}.` : null };
    }
    return NO_RETRY_EVIDENCE;
}

function findLatestCurrentTaskEventIndex(
    events: TaskAuditEvent[],
    taskId: string,
    eventType: string
): number {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step:event:1155');
        const event = events[index];
        if (
            String(event.task_id || '').trim() === taskId
            && String(event.event_type || '') === eventType
        ) {
            return index;
        }
    }
    return -1;
}
