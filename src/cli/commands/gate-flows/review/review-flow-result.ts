import { emitMandatoryReviewPhaseStartedEvent, emitStatusChangedEvent } from '../../../../gate-runtime/lifecycle-events';
import { applyOutputFilterProfile } from '../../../../gate-runtime/output-filters';
import { appendMandatoryTaskEvent } from '../../../../gate-runtime/task-events';
import { buildOutputTelemetry, formatVisibleSavingsLine } from '../../../../gate-runtime/token-telemetry';
import type { buildReviewAuthorshipAttestation } from '../../../../gates/required-reviews/required-reviews-check';
import { findLostReviewGateEvidence, reviewerPromptRecovery } from '../../../../gates/review/review-artifact-recovery';
import type { getReviewLifecycleGuard } from '../../../../gates/review/review-lifecycle-guard';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import {
    normalizeOptionalPath,
    removeArtifactIfExists,
    writeReviewEvidence
} from '../../../gate-cli/gates-artifacts';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { appendMetricsIfEnabled, getErrorMessage } from '../compile/gate-flow-helpers';
import { readTaskQueueStatus, syncTaskQueueStatus } from '../task/task-queue-sync';
import type { CompileGateEvidenceResult, CompileScopeDriftResult } from './review-flow-compile-evidence';
import type { ReviewArtifactsAuditResult } from './review-flow-support';

export interface ReviewGateCommandResult {
    outputLines: string[];
    exitCode: number;
}

/** Where one required-reviews-check run reports, whatever its result is. */
export interface ReviewGateRun {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string | null;
    preflightPath: string;
    mode: string;
    metricsPath: string;
    outputFiltersPath: string;
    budgetTokens: number | null;
    emitMetrics: unknown;
}

export interface ReviewEvidenceContext extends Record<string, unknown> {
    preflight_path: string;
    preflight_hash_sha256: string | null;
    mode: string;
    task_mode: unknown;
    compile_evidence_path: string | null;
    compile_evidence_hash_sha256: string | null;
    output_filters_path: string | null;
    scope_drift: CompileScopeDriftResult | null;
    required_reviews: Record<string, boolean>;
    verdicts: Record<string, string>;
    review_checks: Record<string, unknown>;
    artifact_evidence: ReviewArtifactsAuditResult;
    review_authorship_attestation: ReturnType<typeof buildReviewAuthorshipAttestation>;
    zero_diff_guard: unknown;
}

export interface ReviewGateDecision {
    evidence: ReviewEvidenceContext;
    evidencePath: string | null;
    compileGateEvidence: CompileGateEvidenceResult;
}

interface ReviewGateConsole {
    outputLines: string[];
    telemetry: Record<string, unknown>;
    budgetTier: string | null;
}

/**
 * Recovery instructions are required output, not budgeted diagnostics. Even a very small console
 * profile must not leave the caller with only a truncated refusal and no executable way forward.
 */
function renderReviewGateConsole(
    run: ReviewGateRun,
    lines: string[],
    profile: string,
    recoveryLines: string[] = []
): ReviewGateConsole {
    const filtered = applyOutputFilterProfile(lines, run.outputFiltersPath, profile, { budgetTokens: run.budgetTokens });
    const outputLines = [...filtered.lines, ...recoveryLines];
    const telemetry = buildOutputTelemetry([...lines, ...recoveryLines], outputLines, {
        filterMode: filtered.filter_mode,
        fallbackMode: filtered.fallback_mode,
        parserMode: filtered.parser_mode,
        parserName: filtered.parser_name ?? undefined,
        parserStrategy: filtered.parser_strategy ?? undefined
    });
    const visibleSavingsLine = formatVisibleSavingsLine(telemetry);
    return {
        outputLines: visibleSavingsLine ? [...outputLines, visibleSavingsLine] : outputLines,
        telemetry,
        budgetTier: filtered.budget_tier ?? null
    };
}

export function reportBlockedReviewGate(
    run: ReviewGateRun,
    guard: ReturnType<typeof getReviewLifecycleGuard>
): ReviewGateCommandResult {
    const recoveryInstruction = guard.blocking_event
        ? `Recovery after ${guard.blocking_event}: run next-step to continue closing or obtain the required fresh-cycle recovery. Do not repeat required-reviews-check in place.`
        : 'Ask the operator to repair task timeline integrity before running next-step again.';
    const { outputLines, telemetry } = renderReviewGateConsole(run, [
        'REVIEW_GATE_FAILED',
        `Mode: ${run.mode}`,
        'Violations:',
        ...guard.violations.map((item) => `- ${item}`)
    ], 'review_gate_failure_console', [recoveryInstruction]);
    appendMetricsIfEnabled(run.repoRoot, run.metricsPath, {
        timestamp_utc: new Date().toISOString(),
        event_type: 'review_gate_rerun_blocked',
        status: 'FAILED',
        task_id: run.taskId,
        preflight_path: run.preflightPath,
        mode: run.mode,
        output_filters_path: normalizeOptionalPath(run.outputFiltersPath),
        violations: guard.violations,
        ...telemetry
    }, parseBooleanOption(run.emitMetrics, true));
    return { outputLines, exitCode: EXIT_GATE_FAILURE };
}

/** Writes the evidence artifact and the metrics event, and returns the details of the matching timeline event. */
function recordReviewGateEvidence(
    run: ReviewGateRun,
    decision: ReviewGateDecision,
    rendered: ReviewGateConsole,
    status: 'PASSED' | 'FAILED',
    violations: string[]
): Record<string, unknown> {
    const { evidence, evidencePath } = decision;
    writeReviewEvidence(evidencePath, run.taskId, {
        ...evidence,
        selected_budget_tier: rendered.budgetTier,
        output_telemetry: rendered.telemetry
    }, status, status === 'PASSED' ? 'PASS' : 'FAIL', violations);
    const scopeDetails = {
        review_evidence_path: normalizeOptionalPath(evidencePath),
        preflight_path: run.preflightPath,
        mode: run.mode
    };
    const evidenceDetails = {
        compile_gate: decision.compileGateEvidence,
        artifact_evidence: evidence.artifact_evidence,
        review_authorship_attestation: evidence.review_authorship_attestation,
        ...(status === 'FAILED' ? { violations } : {})
    };
    appendMetricsIfEnabled(run.repoRoot, run.metricsPath, {
        timestamp_utc: new Date().toISOString(),
        event_type: 'review_gate_check',
        status,
        task_id: run.taskId,
        ...scopeDetails,
        output_filters_path: normalizeOptionalPath(run.outputFiltersPath),
        ...evidenceDetails,
        ...rendered.telemetry
    }, parseBooleanOption(run.emitMetrics, true));
    return { ...scopeDetails, ...evidenceDetails };
}

/** Evidence without its timeline event must not survive: the artifacts of this run are removed when the append fails. */
function appendReviewGateEvent(
    orchestratorRoot: string,
    taskId: string,
    event: { type: string; outcome: string; message: string; details: Record<string, unknown> },
    writtenArtifactPaths: Array<string | null>
): void {
    try {
        appendMandatoryTaskEvent(orchestratorRoot, taskId, event.type, event.outcome, event.message, event.details);
    } catch (error: unknown) {
        writtenArtifactPaths.forEach((artifactPath) => removeArtifactIfExists(artifactPath));
        throw new Error(
            `required-reviews-check failed because mandatory lifecycle event '${event.type}' could not be appended. ${getErrorMessage(error)}`
        );
    }
}

export function publishFailedReviewGate(
    run: ReviewGateRun,
    decision: ReviewGateDecision,
    trustStatusLines: string[],
    violations: string[]
): ReviewGateCommandResult {
    const lostEvidence = findLostReviewGateEvidence(violations);
    // Keep the complete object name and recovery outside console truncation, just like lifecycle refusals.
    const recoveryLines = lostEvidence ? ['Recovery: ' + lostEvidence + ' ' + reviewerPromptRecovery('required-reviews-check')] : [];
    const rendered = renderReviewGateConsole(run, [
        'REVIEW_GATE_FAILED',
        `Mode: ${run.mode}`,
        ...trustStatusLines,
        'Violations:',
        ...violations.map((item) => `- ${item}`)
    ], 'review_gate_failure_console', recoveryLines);
    const details = recordReviewGateEvidence(run, decision, rendered, 'FAILED', violations);
    if (run.taskId) {
        appendReviewGateEvent(run.orchestratorRoot, run.taskId, {
            type: 'REVIEW_GATE_FAILED',
            outcome: 'FAIL',
            message: 'Required reviews gate failed.',
            details
        }, [decision.evidencePath]);
    }
    return { outputLines: rendered.outputLines, exitCode: EXIT_GATE_FAILURE };
}

export function publishPassedReviewGate(
    run: ReviewGateRun,
    decision: ReviewGateDecision,
    statusLines: string[]
): ReviewGateCommandResult {
    const { evidence, evidencePath } = decision;
    const compactionWarningCount = evidence.artifact_evidence.compaction_warning_count;
    const rendered = renderReviewGateConsole(run, [
        'REVIEW_GATE_PASSED',
        `Mode: ${run.mode}`,
        ...statusLines,
        ...(compactionWarningCount > 0 ? [`CompactionWarnings: ${compactionWarningCount}`] : [])
    ], 'review_gate_success_console');
    const details = recordReviewGateEvidence(run, decision, rendered, 'PASSED', []);
    if (run.taskId) {
        const hasRequiredReviews = Object.values(evidence.required_reviews).some((value) => value === true);
        if (!hasRequiredReviews) {
            emitMandatoryReviewPhaseStartedEvent(run.orchestratorRoot, run.taskId, {
                review_type: 'none',
                reason: 'no_required_reviews',
                mode: run.mode,
                preflight_path: run.preflightPath
            });
        }
        appendReviewGateEvent(run.orchestratorRoot, run.taskId, {
            type: 'REVIEW_GATE_PASSED',
            outcome: 'PASS',
            message: 'Required reviews gate passed.',
            details
        }, [evidencePath]);

        const previousStatus = readTaskQueueStatus(run.repoRoot, run.taskId);
        if (previousStatus && previousStatus !== 'IN_REVIEW') {
            emitStatusChangedEvent(run.orchestratorRoot, run.taskId, previousStatus, 'IN_REVIEW');
            syncTaskQueueStatus(run.repoRoot, run.taskId, 'IN_REVIEW');
        }
    }
    return { outputLines: rendered.outputLines, exitCode: 0 };
}
