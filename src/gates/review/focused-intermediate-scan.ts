import { assertCurrentIntermediateSelection, latestMatchingIntermediateAttempt } from '../../core/intermediate-selected-cases';
import { countNextStepWork } from '../../core/next-step-measurement';
import { validationDigest } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { selectVerifiedEvents } from '../../gate-runtime/timeline/task-verified-event-index';
import { readImmutableValidationEventSnapshot, type ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { declaredValidationTestPaths, readFocusedRecipeEntry } from '../project-validation/focused';
import { normalizePath } from '../shared/helpers';
import type { TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import { readBoundIntermediateCommandEvidence } from './bound-intermediate-command';
import type { FocusedIntermediateEvidenceEntry, FocusedIntermediateEvidenceSelection } from './focused-intermediate-evidence';
import { focusedPathsMatchScope, isCheapEligibleFocusedEvent, isFocusedReviewTestPath, isPassedIntermediateCommandEvent,
    readTaskSequence, recordedRunLabel, type FocusedTestScope } from './focused-intermediate-events';
import { isOutsideEvidenceWindow, positiveIntegerOr, readBoundedTaskTimeline, resolveIntermediateEvidenceWindow, selectIntermediateCandidates,
    type BoundedTaskTimeline, type IntermediateEvidenceWindow, type ValidationEventSnapshot } from './focused-intermediate-window';
import { readCarriedExecutionPreflight, readPolicyValidationCarry, type PolicyValidationCarry } from './policy-validation-carry';

const DEFAULT_MAX_ENTRIES = 8;
const MAX_WARNINGS = 16;
const DEFAULT_MAX_INTERMEDIATE_CANDIDATES_SCANNED = 128;

export interface IntermediateEvidenceOptions {
    latestPerCommand?: boolean;
    commandSources?: readonly string[];
    eventTaskSequences?: ReadonlySet<number>;
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    changedFiles: readonly string[];
    additionalTargetPaths?: readonly string[];
    requiredTestPath?: string | null;
    minimumTimestampExclusive?: number | null;
    minimumTaskSequenceExclusive?: number | null;
    maxEntries?: number;
    maxTimelineBytes?: number;
    maxTimelineEvents?: number;
    maxIntermediateCandidatesScanned?: number;
    expectedPreflightPath?: string | null;
    expectedPreflightSha256?: string | null;
    expectedCoverageContractSha256?: string | null;
    expectedScopeContentSha256?: string;
    inspection?: ValidationEvidenceInspection;
}

interface EvidenceScope extends FocusedTestScope {
    /** Every changed or additionally targeted path, whether or not it looks like a test. */
    candidatePaths: readonly string[];
}

/** One newest-first pass; the evidence loop and the surplus count share its limit and totals. */
interface CandidateScan {
    options: IntermediateEvidenceOptions;
    executionOnly: boolean;
    window: IntermediateEvidenceWindow;
    scope: EvidenceScope;
    maxCandidates: number;
    isSuperseded: (event: TaskAuditEvent) => boolean;
    warnings: string[];
    candidateCount: number;
    rejectedCandidateCount: number;
    eligibleCount: number;
    limitReached: boolean;
}

function appendWarning(warnings: string[], warning: string): void {
    if (warnings.length < MAX_WARNINGS) {
        warnings.push(warning);
    }
}

function rejectCandidate(scan: CandidateScan, warning: string): void {
    scan.rejectedCandidateCount += 1;
    appendWarning(scan.warnings, warning);
}

function resolveEvidenceScope(options: IntermediateEvidenceOptions, executionOnly: boolean, warnings: string[]): EvidenceScope {
    let declaredTests = new Set<string>();
    try { if (!executionOnly) declaredTests = declaredValidationTestPaths(options.repoRoot); } catch (error) {
        appendWarning(warnings, `Declared test scope rejected: ${String(error)}`);
    }
    const additionalTargets = (options.additionalTargetPaths ?? []).map(normalizePath);
    const changedTestPaths = new Set(
        options.changedFiles
            .map((filePath) => normalizePath(filePath).replace(/^\.\/?/u, ''))
            .filter(filePath => isFocusedReviewTestPath(filePath) || declaredTests.has(filePath))
    );
    for (const target of additionalTargets) changedTestPaths.add(target);
    return {
        changedTestPaths,
        requiredTestPath: normalizePath(options.requiredTestPath || '').replace(/^\.\/?/u, ''),
        candidatePaths: [...options.changedFiles.map(normalizePath), ...additionalTargets]
    };
}

/** Walk newest first. Even a failed or incomplete rerun supersedes an earlier pass. */
function createSupersededCommandCheck(options: Pick<IntermediateEvidenceOptions, 'latestPerCommand' | 'commandSources'>) {
    const seenCommands = options.latestPerCommand ? new Set<string>() : null;
    return (event: TaskAuditEvent): boolean => {
        if (!isPlainRecord(event.details)) return false;
        const command = String(event.details.command || '').trim();
        if (seenCommands?.has(command)) return true;
        seenCommands?.add(command);
        return options.commandSources !== undefined && !options.commandSources.includes(String(event.details.command_source));
    };
}

function isCandidateEvent(event: TaskAuditEvent, executionOnly: boolean): boolean {
    return ['INTERMEDIATE_COMMAND_RUN', 'PROJECT_VALIDATION_RESULTS_EVALUATED'].includes(String(event.event_type || '').trim())
        && !(executionOnly && event.event_type !== 'INTERMEDIATE_COMMAND_RUN');
}

/** `undefined` for an execution of the current task-mode epoch, `null` for a historical one the carry does not bind. */
function resolveCarriedPreflight(event: TaskAuditEvent, sequence: number, window: IntermediateEvidenceWindow,
    repoRoot: string): PolicyValidationCarry | null | undefined {
    if (!window.carried || window.latestTaskModeSequence == null || sequence > window.latestTaskModeSequence
        || event.event_type !== 'INTERMEDIATE_COMMAND_RUN') return undefined;
    return readCarriedExecutionPreflight(window.carried.snapshot, window.carried.carry, event, repoRoot);
}

function readCandidateEvidence(event: TaskAuditEvent, scan: CandidateScan, carried: PolicyValidationCarry | undefined) {
    const { options, scope } = scan;
    if (event.event_type === 'PROJECT_VALIDATION_RESULTS_EVALUATED') {
        return readFocusedRecipeEntry({ repoRoot: options.repoRoot, taskId: options.taskId, event,
            expectedPreflightSha256: options.expectedPreflightSha256 });
    }
    return readBoundIntermediateCommandEvidence({
        event,
        repoRoot: options.repoRoot,
        reviewsRoot: options.reviewsRoot,
        taskId: options.taskId,
        expectedPreflightPath: carried?.source_preflight_path ?? options.expectedPreflightPath,
        expectedPreflightSha256: carried?.source_preflight_sha256 ?? options.expectedPreflightSha256,
        expectedCoverageContractSha256: options.expectedCoverageContractSha256,
        expectedScopeContentSha256: carried?.scope_content_sha256 ?? options.expectedScopeContentSha256,
        candidateTestPaths: [...scope.candidatePaths, ...(scope.requiredTestPath ? [scope.requiredTestPath] : [])],
        executionOnly: scan.executionOnly, inspection: options.inspection, policyCarry: carried
    });
}

/**
 * An admitted capture already proves its refresh lineage. Later overlapping attempts
 * can veto that success even when they name a different raw preflight in the same run.
 */
function assertLatestFocusedAttempt(entry: FocusedIntermediateEvidenceEntry, event: TaskAuditEvent, taskId: string,
    timeline: BoundedTaskTimeline, evidenceModeSequence: number | null): void {
    const attemptEvents = timeline.indexed
        ? selectVerifiedEvents(timeline.indexed, ['INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_STARTED'], { ordered: true }) : timeline.events;
    const attempts = attemptEvents.filter(attempt => {
        countNextStepWork('visit:focused_intermediate_attempt_event');
        return ['INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_STARTED'].includes(String(attempt.event_type))
            && attempt.task_id === taskId
            && (readTaskSequence(attempt) ?? -1) > (evidenceModeSequence ?? Infinity);
    });
    for (const source of entry.focused_test_paths) {
        const latest = latestMatchingIntermediateAttempt(attempts, source);
        if (readTaskSequence(latest ?? {}) !== entry.event_task_sequence)
            throw new Error('Latest matching focused attempt is failed, unfinished or supersedes this execution.');
    }
    if (!entry.selected_case_binding) return;
    const start = attempts.find(attempt => attempt.event_type === 'INTERMEDIATE_COMMAND_STARTED'
        && isPlainRecord(attempt.details) && attempt.details.execution_id === entry.execution_id);
    const data = start && isPlainRecord(start.details) ? start.details : {};
    if (!start || (readTaskSequence(start) ?? Infinity) >= entry.event_task_sequence
        || data.command !== entry.command || data.artifact_path !== (isPlainRecord(event.details) ? event.details.artifact_path : null)
        || JSON.stringify(data.selected_case_selection) !== JSON.stringify(entry.selected_case_binding.before)
        || validationDigest(data.report_evidence ?? null) !== validationDigest(entry.report_evidence ?? null))
        throw new Error('Focused selected execution has no matching authenticated prior start.');
}

function isInsideReviewScope(entry: FocusedIntermediateEvidenceEntry, scope: EvidenceScope): boolean {
    if (!scope.requiredTestPath && entry.selected_case_binding?.before.cases.length) return true;
    return focusedPathsMatchScope(entry.focused_test_paths, entry.selected_case_binding
        ? { changedTestPaths: new Set(scope.candidatePaths), requiredTestPath: scope.requiredTestPath } : scope);
}

function isEligibleSurplus(event: TaskAuditEvent, scan: CandidateScan): boolean {
    if (scan.executionOnly) return isPassedIntermediateCommandEvent(event);
    if (event.event_type !== 'PROJECT_VALIDATION_RESULTS_EVALUATED') return isCheapEligibleFocusedEvent(event, scan.scope);
    const { entry } = readFocusedRecipeEntry({ repoRoot: scan.options.repoRoot, taskId: scan.options.taskId,
        event, expectedPreflightSha256: scan.options.expectedPreflightSha256 });
    return !!entry && focusedPathsMatchScope(entry.focused_test_paths, scan.scope);
}

/** Once every entry slot is filled, older candidates are only counted, without reading their artifacts. */
function countSurplusCandidates(scan: CandidateScan, candidates: readonly TaskAuditEvent[], newestIndex: number): void {
    for (let index = newestIndex; index >= 0; index -= 1) {
        countNextStepWork('visit:focused_intermediate_surplus_event');
        const event = candidates[index];
        if (!isCandidateEvent(event, scan.executionOnly)) continue;
        if (scan.candidateCount >= scan.maxCandidates) {
            scan.limitReached = true;
            appendWarning(scan.warnings, `focused intermediate evidence surplus scan stopped after ${scan.maxCandidates} intermediate candidates`);
            break;
        }
        scan.candidateCount += 1;
        const sequence = readTaskSequence(event);
        if (sequence == null || isOutsideEvidenceWindow(event, sequence, scan.window, scan.options)) {
            rejectCandidate(scan, `focused intermediate evidence candidate seq=${sequence ?? 'missing'} rejected: stale or foreign task/cycle binding`);
            continue;
        }
        if (scan.isSuperseded(event)) continue;
        if (isEligibleSurplus(event, scan)) {
            scan.eligibleCount += 1;
        } else {
            scan.rejectedCandidateCount += 1;
        }
    }
}

/** An admitted entry, or `null` once a rejected or superseded candidate has been accounted for. */
function admitCandidate(scan: CandidateScan, event: TaskAuditEvent, timeline: BoundedTaskTimeline,
    nativeSnapshot: ValidationEventSnapshot | undefined): FocusedIntermediateEvidenceEntry | null {
    const { options, scope, window } = scan;
    const sequence = readTaskSequence(event);
    if (sequence == null || isOutsideEvidenceWindow(event, sequence, window, options)
        || (nativeSnapshot && (!isPlainRecord(event.details) || !isPlainRecord(event.details.execution_preflight))
            && sequence <= nativeSnapshot.preflight_sequence)) {
        rejectCandidate(scan, `focused intermediate evidence candidate seq=${sequence ?? 'missing'} (${recordedRunLabel(event)}) `
            + 'rejected: stale or foreign task/cycle binding');
        return null;
    }
    const carried = resolveCarriedPreflight(event, sequence, window, options.repoRoot);
    if (carried === null) {
        rejectCandidate(scan, `focused intermediate evidence candidate seq=${sequence} (${recordedRunLabel(event)}) `
            + 'rejected: carried classification binding differs');
        return null;
    }
    if (scan.isSuperseded(event)) return null;
    const { entry, violation } = readCandidateEvidence(event, scan, carried);
    if (!entry) {
        rejectCandidate(scan, `focused intermediate evidence candidate seq=${sequence} (${recordedRunLabel(event)}) `
            + `rejected: ${violation || 'invalid evidence'}`);
        return null;
    }
    if (scan.executionOnly) return entry;
    if (entry.selected_case_binding || carried) {
        try {
            assertLatestFocusedAttempt(entry, event, options.taskId, timeline, window.evidenceModeSequence);
        } catch (error) {
            rejectCandidate(scan, String(error));
            return null;
        }
    }
    if (!isInsideReviewScope(entry, scope)) {
        rejectCandidate(scan, `focused intermediate evidence candidate seq=${sequence} rejected: focused test path is outside the current review scope`);
        return null;
    }
    return entry;
}

function scanCandidates(scan: CandidateScan, candidates: readonly TaskAuditEvent[], timeline: BoundedTaskTimeline,
    nativeSnapshot: ValidationEventSnapshot | undefined): FocusedIntermediateEvidenceEntry[] {
    const maxEntries = positiveIntegerOr(scan.options.maxEntries, DEFAULT_MAX_ENTRIES);
    const entries: FocusedIntermediateEvidenceEntry[] = [];
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:focused_intermediate_event');
        const event = candidates[index];
        if (!isCandidateEvent(event, scan.executionOnly)) continue;
        if (scan.candidateCount >= scan.maxCandidates) {
            scan.limitReached = true;
            appendWarning(scan.warnings, `focused intermediate evidence scan stopped after ${scan.maxCandidates} intermediate candidates`);
            break;
        }
        scan.candidateCount += 1;
        const entry = admitCandidate(scan, event, timeline, nativeSnapshot);
        if (!entry) continue;
        scan.eligibleCount += 1;
        entries.push(entry);
        if (entries.length >= maxEntries) {
            countSurplusCandidates(scan, candidates, index - 1);
            break;
        }
    }
    return entries;
}

function assertEvidenceStillCurrent(options: IntermediateEvidenceOptions, timelineSha256: string,
    carry: PolicyValidationCarry | undefined, entries: readonly FocusedIntermediateEvidenceEntry[]): void {
    const current = readImmutableValidationEventSnapshot(options.repoRoot, options.taskId, options.inspection);
    if (current.timeline_sha256 !== timelineSha256)
        throw new Error('Focused native timeline changed during evidence inspection.');
    if (carry && validationDigest(readPolicyValidationCarry(options.repoRoot, options.taskId, current)) !== validationDigest(carry))
        throw new Error('Carried execution state changed during evidence inspection.');
    for (const entry of entries) if (entry.selected_case_binding)
        assertCurrentIntermediateSelection(options.repoRoot, entry.selected_case_binding, entry.focused_test_paths);
}

export function readIntermediateEvidence(options: IntermediateEvidenceOptions, executionOnly: boolean,
    nativeSnapshot?: ValidationEventSnapshot): FocusedIntermediateEvidenceSelection {
    const timeline = readBoundedTaskTimeline(options);
    if ('rejection' in timeline) {
        return {
            entries: [],
            warnings: [`focused intermediate evidence rejected: ${timeline.rejection}`],
            latest_task_mode_sequence: null,
            candidate_count: 0,
            rejected_candidate_count: 0,
            truncated: timeline.truncated
        };
    }
    const window = resolveIntermediateEvidenceWindow(timeline, options);
    const warnings: string[] = [];
    if (window.latestTaskModeSequence == null) {
        appendWarning(warnings, 'focused intermediate evidence rejected: current task-mode sequence is missing');
    }
    const scan: CandidateScan = {
        options, executionOnly, window, warnings,
        scope: resolveEvidenceScope(options, executionOnly, warnings),
        maxCandidates: positiveIntegerOr(options.maxIntermediateCandidatesScanned, DEFAULT_MAX_INTERMEDIATE_CANDIDATES_SCANNED),
        isSuperseded: createSupersededCommandCheck(options),
        candidateCount: 0, rejectedCandidateCount: 0, eligibleCount: 0, limitReached: false
    };
    const candidates = selectIntermediateCandidates(timeline, window.carried !== null, nativeSnapshot, options.eventTaskSequences);
    const entries = scanCandidates(scan, candidates, timeline, nativeSnapshot);
    const carry = window.carried?.carry;
    if (carry || !executionOnly && entries.some(entry => entry.selected_case_binding)) {
        try {
            assertEvidenceStillCurrent(options, timeline.sha256, carry, entries);
        } catch (error) { entries.length = 0; appendWarning(warnings, String(error)); }
    }
    return {
        entries,
        warnings,
        latest_task_mode_sequence: window.latestTaskModeSequence,
        ...(carry ? { carried_task_mode_sequence: carry.source_mode_sequence,
            carried_preflight_sha256: carry.source_preflight_sha256 } : {}),
        candidate_count: scan.candidateCount,
        rejected_candidate_count: scan.rejectedCandidateCount,
        truncated: scan.limitReached || scan.eligibleCount > entries.length
    };
}
