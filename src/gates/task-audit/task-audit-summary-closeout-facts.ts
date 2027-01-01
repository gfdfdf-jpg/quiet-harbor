import * as fs from 'node:fs';
import * as path from 'node:path';
import { getLastNodeTestSummaryCount } from '../../core/node-foundation-test-shard-log-analysis';
import { readValidationFile } from '../../core/project-validation-identity';
import { countNextStepWork } from '../../core/next-step-measurement';
import { normalizeExecutionProviderId } from '../../core/provider/execution-provider';
import { isConfirmedReviewFollowUpTaskSnapshot, resolveBoundParentTaskId } from '../../core/review-follow-up-task-closure-policy';
import { readTaskQueueEntries } from '../../core/task-queue-read';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { buildTaskTestEvidenceFormatSummary } from '../../core/task-test-evidence-format';
import { splitValidationConjunction } from '../../core/validation-command-contract';
import { keepWorkspacePlannedFiles } from '../../core/workspace-planned-files';
import { readOptionalSkillSelectionTimelineEvidence } from '../../runtime/optional-skill-selection';
import type { TaskCycleStatusSnapshot } from '../../validators/status';
import { readRequiredTaskPlanValidationCommands } from '../diagnostics/task-plan-diagnostics';
import { readTaskOwnedIntermediateExecutionEvidence, type NativeIntermediateExecutionEntry } from '../review/focused-intermediate-evidence';
import { normalizeDomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import { toPosix } from '../shared/helpers';
import { getCurrentTaskModeEvidence } from '../task-mode/task-mode-evidence';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { BuildFinalCloseoutArtifactInput } from './task-audit-summary-closeout-artifact';
import {
    readOptionalSkillsSummary,
    safeReadJson,
    type FinalCloseoutChangeMetrics,
    type FinalCloseoutOptionalSkillsSummary,
    type GateOutcome,
    type TaskQueueMetadata
} from './task-audit-summary-collectors';
import { buildNavigationCycleBinding, type AuditedCycle } from './task-audit-summary-cycle';
import type { TaskAuditEvent } from './task-audit-summary-lifecycle';
import type { PreflightSummary } from './task-audit-summary-preflight-collection';
import type { FinalCloseoutCheckResults, FinalCloseoutTaskCycleDiagnostics } from './task-audit-summary-types';

/** A single complete Node summary is optional presentation evidence, never authority for a check. */
function auditTestCount(repoRoot: string, entry: NativeIntermediateExecutionEntry): number | undefined {
    if (!/^node --test /u.test(entry.command) || entry.output_encoding) return;
    try {
        const file = path.relative(repoRoot, path.resolve(repoRoot, entry.output_artifact_path));
        const { identity, bytes } = readValidationFile(repoRoot, toPosix(file), 256 * 1024);
        if (identity.sha256 !== entry.output_artifact_sha256) return;
        const text = bytes.toString('utf8');
        if (text.match(/^(?:ℹ|#) tests \d+\r?$/gmu)?.length !== 1) return;
        const total = getLastNodeTestSummaryCount(text, 'tests');
        if (total && total === getLastNodeTestSummaryCount(text, 'pass')
            && getLastNodeTestSummaryCount(text, 'fail') === 0 && getLastNodeTestSummaryCount(text, 'cancelled') === 0) return total;
    } catch { /* Leave the confirmed command count when the optional output is unavailable. */ }
}

/**
 * Gate statuses come from the current-cycle lifecycle outcomes. Selected checks reuse the authenticated native
 * execution reader bound to the current preflight and file content: a stale or failed run is never listed, and a
 * repeated run of one command is one check. Without a current binding the result stays unavailable.
 */
export function readFinalCloseoutCheckResults(options: {
    taskQueueEntries?: ReadonlyMap<string, { status: string | null }>;
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    gates: ReadonlyArray<{ gate: string; status: 'PASS' | 'FAIL' | 'MISSING' }>;
    preflightPath: string | null;
    preflightSha256: string | null;
    scopeContentSha256: string | null;
    auditOnly?: boolean;
}): FinalCloseoutCheckResults {
    const gateStatus = (name: string) => options.gates.find(gate => gate.gate === name)?.status ?? 'NOT_REQUIRED';
    const selection = options.preflightPath && options.preflightSha256 && options.scopeContentSha256
        ? readTaskOwnedIntermediateExecutionEvidence({ repoRoot: options.repoRoot, reviewsRoot: options.reviewsRoot,
            inspection: readTaskQueueStatusToken((options.taskQueueEntries ?? readTaskQueueEntries(options.repoRoot)).get(options.taskId)?.status ?? null)
                === 'DONE' ? 'retained_completed' : 'active',
            eventsRoot: options.eventsRoot, taskId: options.taskId, latestPerCommand: true, commandSources: ['targeted-test', 'node-test'],
            expectedPreflightPath: options.preflightPath,
            expectedPreflightSha256: options.preflightSha256, expectedScopeContentSha256: options.scopeContentSha256 })
        : null;
    const commands = selection?.entries.map(entry => entry.command) ?? [];
    const passed = options.auditOnly && selection?.entries.length === 1 && !selection.truncated
        ? auditTestCount(options.repoRoot, selection.entries[0]) : undefined;
    const status = commands.length > 0 ? 'CONFIRMED'
        : selection && (selection.candidate_count > 0 || selection.warnings.length === 0) ? 'NONE' : 'UNAVAILABLE';
    return {
        compile_gate: gateStatus('compile-gate'),
        task_test_gate: gateStatus('full-suite-validation'),
        selected_checks: { status, commands, ...(passed ? { passed_tests: passed } : {}), count_complete: status !== 'UNAVAILABLE' && selection?.truncated === false }
    };
}

const EXECUTED_COMMAND_EVENT = /^(?:INTERMEDIATE_COMMAND_(?:STARTED|RUN)|FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED)|COMPILE_GATE_PASSED)$/u;

/** The commands that ran after the last preflight, whatever their result. A failed build or `a && b` may stop before a part. */
function readCommandsRunAfterLastPreflight(events: AuditedCycle['fileOrderedEvents']): Set<string> {
    const lastPreflight = events.map(event => event.event_type).lastIndexOf('PREFLIGHT_CLASSIFIED');
    return new Set(events.slice(lastPreflight + 1)
        .filter(event => EXECUTED_COMMAND_EVENT.test(String(event.event_type)))
        .flatMap(event => {
            const details = event.details as Record<string, unknown> | undefined;
            if (details?.command_executed === false || details?.reused_existing_evidence === true) return [];
            const passed = event.event_type === 'COMPILE_GATE_PASSED' || details?.exit_code === 0;
            return [details?.command, ...(Array.isArray(details?.compile_commands) ? details.compile_commands : [])]
                .map(command => String(command ?? '').trim())
                .flatMap(command => passed ? [command, ...splitValidationConjunction(command)] : [command]);
        }));
}

/** A follow-up task does not repeat its parent's required validation, so the report of one that changed code names it. */
function describeUnrepeatedParentValidation(
    repoRoot: string, taskId: string, preflight: Record<string, unknown> | null, events: AuditedCycle['fileOrderedEvents']
): string | null {
    const parentTaskId = resolveBoundParentTaskId(taskId);
    if (!parentTaskId || !isConfirmedReviewFollowUpTaskSnapshot(preflight?.profile_policy_snapshot)) return null;
    const metrics = preflight?.metrics as Record<string, unknown> | undefined;
    const domains = normalizeDomainScopeFingerprints(metrics?.domain_scope_fingerprints)?.domains;
    if (!domains?.implementation.changed_files.length && !domains?.config.changed_files.length) return null;
    let commands: string[];
    try {
        commands = keepWorkspacePlannedFiles(repoRoot, () => readRequiredTaskPlanValidationCommands(
            repoRoot, parentTaskId, getCurrentTaskModeEvidence(repoRoot, parentTaskId)));
    } catch {
        // Without a readable parent plan the report has nothing to name.
        return null;
    }
    const ran = readCommandsRunAfterLastPreflight(events);
    const missing = commands.filter(command => !ran.has(command.trim())
        && !splitValidationConjunction(command).every(part => ran.has(part)));
    return missing.length === 0 ? null
        : `Required validation of parent task ${parentTaskId} was not run after the last preflight of this follow-up task: `
            + `${missing.map(command => `'${command}'`).join(', ')}.`;
}

/** Closeout facts that only describe the task and never change its audit status. */
export function readReportOnlyCloseoutFacts(options: {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    cycle: AuditedCycle;
    events: TaskAuditEvent[];
    gates: GateOutcome[];
    preflight: Record<string, unknown> | null;
    fullSuiteValidation: Record<string, unknown> | null;
    taskQueueEntries?: ReadonlyMap<string, { status: string | null }>;
}): Pick<BuildFinalCloseoutArtifactInput, 'openedBy' | 'taskTestEvidence' | 'checkResults' | 'unrepeatedParentValidation'> {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, preflight, fullSuiteValidation } = options;
    const { fileOrderedEvents } = options.cycle;
    const currentCycle = buildNavigationCycleBinding(options.cycle);
    return {
        // Restarts append more entries. Only the first one identifies the task opener.
        openedBy: normalizeExecutionProviderId((fileOrderedEvents.find(event =>
            event.event_type === 'TASK_MODE_ENTERED')?.details as Record<string, unknown> | undefined)?.provider),
        unrepeatedParentValidation: describeUnrepeatedParentValidation(repoRoot, taskId, preflight, fileOrderedEvents),
        taskTestEvidence: buildTaskTestEvidenceFormatSummary({
            artifactPresent: fullSuiteValidation !== null
                || fs.existsSync(path.join(reviewsRoot, `${taskId}-full-suite-validation.json`)),
            artifact: fullSuiteValidation,
            events: options.events
        }),
        checkResults: readFinalCloseoutCheckResults({ repoRoot, reviewsRoot, eventsRoot, taskId, gates: options.gates,
            taskQueueEntries: options.taskQueueEntries,
            auditOnly: Boolean(currentCycle?.no_op_event_sha256),
            preflightPath: currentCycle?.preflight_path ?? null, preflightSha256: currentCycle?.preflight_sha256 ?? null,
            scopeContentSha256: preflight && typeof preflight.metrics === 'object' && preflight.metrics !== null
                && typeof (preflight.metrics as Record<string, unknown>).scope_content_sha256 === 'string'
                ? (preflight.metrics as Record<string, unknown>).scope_content_sha256 as string : null })
    };
}

export function readAuditOptionalSkills(options: {
    reviewsRoot: string;
    taskId: string;
    taskEventFile: string;
    preflight: PreflightSummary;
    taskMetadata: TaskQueueMetadata | null;
    taskFileExists: boolean;
}): FinalCloseoutOptionalSkillsSummary | null {
    const { reviewsRoot, taskId, taskMetadata } = options;
    const optionalSkillsPath = path.join(reviewsRoot, `${taskId}-optional-skill-selection.json`);
    const bundleRoot = path.dirname(path.dirname(reviewsRoot));
    const taskEventsTimelineEvidence = readOptionalSkillSelectionTimelineEvidence(bundleRoot, taskId, options.taskEventFile);
    return readOptionalSkillsSummary(
        bundleRoot,
        options.preflight.path,
        options.preflight.sha256,
        taskMetadata?.title || null,
        options.taskFileExists && taskMetadata == null,
        optionalSkillsPath,
        safeReadJson(optionalSkillsPath),
        taskEventsTimelineEvidence
    );
}

export function buildTaskCycleDiagnostics(options: {
    taskId: string;
    workspaceStatusSnapshot: TaskCycleStatusSnapshot;
}): FinalCloseoutTaskCycleDiagnostics {
    const warningDetails = options.workspaceStatusSnapshot.timelineWarningDetails || [];
    const matchingDetails = warningDetails.filter((detail) => (countNextStepWork('visit:task-audit-summary:265'), detail.task_id === options.taskId));
    const preferred = matchingDetails.find((detail) => (countNextStepWork('visit:task-audit-summary:266'), detail.kind === 'INCOMPLETE')) ?? matchingDetails[0] ?? null;
    const workspaceReady = options.workspaceStatusSnapshot.readyForTasks === true;

    if (!preferred) {
        return {
            status: 'NONE',
            task_status: null,
            timeline_warning_kind: null,
            missing_lifecycle_events: [],
            message: null,
            repair_guidance: null,
            timeline_path: null,
            workspace_ready_for_tasks: workspaceReady,
            visible_summary_line: `Task-cycle diagnostics: none; workspace_ready=${workspaceReady}`
        };
    }

    const status = preferred.kind === 'INCOMPLETE' ? 'PARTIAL' : 'DIAGNOSTIC';
    const taskStatus = preferred.task_status || null;
    return {
        status,
        task_status: taskStatus,
        timeline_warning_kind: preferred.kind,
        missing_lifecycle_events: preferred.kind === 'INCOMPLETE' ? preferred.details.slice() : [],
        message: preferred.message,
        repair_guidance: preferred.repair_guidance,
        timeline_path: preferred.timeline_path,
        workspace_ready_for_tasks: workspaceReady,
        visible_summary_line:
            `Task-cycle diagnostic: status=${status}; task_status=${taskStatus || 'unknown'}; ` +
            `timeline=${preferred.kind}; workspace_ready=${workspaceReady}; action=${preferred.repair_guidance}`
    };
}

export function buildFinalCloseoutChangeMetrics(options: {
    repoRoot: string;
    preflightChangedFiles: string[];
    preflightChangedLinesTotal: number;
    finalTrackedChangedFiles: string[];
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
}): FinalCloseoutChangeMetrics {
    const preflightFileSet = new Set(options.preflightChangedFiles.map((entry) => (countNextStepWork('visit:task-audit-summary:307'), toPosix(entry))).filter(Boolean));
    const lateEvidenceFiles = [...new Set(options.finalTrackedChangedFiles
        .map((entry) => (countNextStepWork('visit:task-audit-summary:308'), toPosix(entry)))
        .filter((entry) => (countNextStepWork('visit:task-audit-summary:308'), entry && !preflightFileSet.has(entry))))]
        .sort((left, right) => (countNextStepWork('visit:task-audit-summary:308'), left.localeCompare(right)));
    let finalTrackedChangedLinesTotal: number | null = null;
    let finalTrackedChangedLinesSource: FinalCloseoutChangeMetrics['final_tracked_changed_lines_source'] = 'unavailable';
    if (options.finalTrackedChangedFiles.length === 0) {
        finalTrackedChangedLinesTotal = 0;
        finalTrackedChangedLinesSource = 'workspace_snapshot';
    } else {
        try {
            const finalSnapshot = options.workspaceSnapshotRequest.read(
                'explicit_changed_files',
                true,
                options.finalTrackedChangedFiles
            );
            const lineTotal = Number(finalSnapshot.changed_lines_total);
            if (Number.isFinite(lineTotal)) {
                finalTrackedChangedLinesTotal = lineTotal;
                finalTrackedChangedLinesSource = 'workspace_snapshot';
            }
        } catch {
            finalTrackedChangedLinesTotal = null;
            finalTrackedChangedLinesSource = 'unavailable';
        }
    }
    return {
        preflight_changed_files_count: options.preflightChangedFiles.length,
        preflight_changed_lines_total: options.preflightChangedLinesTotal,
        final_tracked_changed_files_count: options.finalTrackedChangedFiles.length,
        final_tracked_changed_lines_total: finalTrackedChangedLinesTotal,
        final_tracked_changed_lines_source: finalTrackedChangedLinesSource,
        late_evidence_files: lateEvidenceFiles
    };
}
