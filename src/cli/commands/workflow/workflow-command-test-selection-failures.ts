import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizePath } from '../../../core/orchestrator-paths';
import { readValidationFile, validationDigest } from '../../../core/project-validation-identity';
import { isPlainRecord } from '../../../core/records';
import { stringSha256 } from '../../../gate-runtime/hash';
import type { TaskTimelineJsonlEntry } from '../../../gate-runtime/task-events';
import { fullSuiteArtifactSnapshotPath } from '../../../gates/full-suite/full-suite-report-evidence';
import { fullSuiteFailureExecuted, readRecordedOutOfScopeFailures, type RecordedOutOfScopeFailure } from '../../../gates/full-suite/recorded-out-of-scope-failures';
import { latestEntry } from './workflow-command-test-selection-scope';
import { fail } from './workflow-command-test-selection-targets';

/** Name the real reason a narrowed command was refused instead of a generic "in-scope failure". */
export function failCarriedTargets(error: unknown): never {
    const reason = (error instanceof Error ? error.message : String(error))
        .replace(/^Task-scoped test selection rejected: /u, '');
    fail('every test target of the earlier failed selection must still run under the new command, and this command '
        + 'could not be shown to run one of them: ' + reason
        + ' Include each required target or declare its entrypoint mapping with --task-test-plan, then select again.');
}

/** A failed command stays unresolved until it passes or is retained with a valid replacement selection. */
export function unresolvedOutOfScopeCommand(entries: readonly TaskTimelineJsonlEntry[], recorded: readonly RecordedOutOfScopeFailure[]): string | null {
    let blocked: string | null = null;
    let blockedEvent = '';
    for (const entry of entries) {
        const details = entry.record?.details;
        if (entry.record?.actor !== 'gate' || !isPlainRecord(details) || typeof details.command !== 'string') continue;
        if (entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED' && fullSuiteFailureExecuted(details)) {
            blocked = details.command;
            blockedEvent = stringSha256(entry.rawLine.trim()) || '';
        } else if (['FULL_SUITE_VALIDATION_PASSED', 'FULL_SUITE_VALIDATION_WARNED'].includes(String(entry.record?.event_type))
            && details.command === blocked) blocked = null;
    }
    return blocked && recorded.some(record => record.failure_event_sha256 === blockedEvent) ? null : blocked;
}

/**
 * A repeated selection cannot erase regression coverage while a run is failing.
 * Carry every target from failed selections until that command actually passes.
 */
export function readCarriedTargets(entries: readonly TaskTimelineJsonlEntry[], command: string): {
    requiredTargets: string[];
    /** Another failed command required targets that this command must run now. */
    retargeted: boolean;
    selectedIdentity: string | null;
} {
    const requiredByCommand = new Map<string, string[]>();
    let selected: { targets?: ReadonlyArray<{ path: string }> } | null = null;
    let selectedIdentity: string | null = null;
    for (const entry of entries) {
        const details = entry.record?.details;
        if (!isPlainRecord(details)) continue;
        if (entry.record?.event_type === 'TASK_TEST_SELECTION_RECORDED' && entry.record.actor === 'task-selection-command'
            && entry.record.outcome === 'PASS' && isPlainRecord(details.task_test_selection_authority)) {
            selected = details.task_test_selection_authority;
            selectedIdentity = validationDigest(selected);
        } else if (entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED' && entry.record.actor === 'gate'
            && entry.record.outcome === 'FAIL' && fullSuiteFailureExecuted(details) && typeof details.command === 'string') {
            requiredByCommand.set(details.command, [...new Set([...(requiredByCommand.get(details.command) ?? []),
                ...(selected?.targets?.map(target => target.path) ?? [])])]);
        } else if (['FULL_SUITE_VALIDATION_PASSED', 'FULL_SUITE_VALIDATION_WARNED'].includes(String(entry.record?.event_type))
            && entry.record?.actor === 'gate' && typeof details.command === 'string') requiredByCommand.delete(details.command);
    }
    return { selectedIdentity, requiredTargets: [...new Set([...requiredByCommand.values()].flat())],
        retargeted: [...requiredByCommand].some(([failedCommand, required]) => failedCommand !== command && required.length > 0) };
}

function latestSelection(entries: readonly TaskTimelineJsonlEntry[]): Record<string, unknown> | null {
    const details = latestEntry(entries, entry => entry.record?.event_type === 'TASK_TEST_SELECTION_RECORDED'
        && entry.record.actor === 'task-selection-command')?.record?.details;
    return isPlainRecord(details) && isPlainRecord(details.task_test_selection_authority) ? details.task_test_selection_authority : null;
}

function selectionTargetPaths(targets: readonly unknown[]): string[] {
    return targets.flatMap(target => isPlainRecord(target) && typeof target.path === 'string' ? [target.path] : []);
}

interface UnresolvedFailure {
    entry: TaskTimelineJsonlEntry;
    details: Record<string, unknown> & { artifact_path: string; artifact_sha256: string };
    /** Targets of the selection that ran the failed command. */
    selectedTargets: string[];
}

function findUnresolvedFailure(entries: readonly TaskTimelineJsonlEntry[], blockedCommand: string, entryHash: string): UnresolvedFailure {
    const failure = latestEntry(entries, entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED'
        && isPlainRecord(entry.record.details) && entry.record.details.command === blockedCommand
        && fullSuiteFailureExecuted(entry.record.details));
    const details = failure?.record?.details;
    if (failure?.record?.actor !== 'gate' || failure.record.outcome !== 'FAIL'
        || !isPlainRecord(details) || typeof details.artifact_path !== 'string'
        || typeof details.artifact_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(details.artifact_sha256)) {
        return fail(`the unresolved failure of '${blockedCommand}' lacks authenticated failure artifact evidence.`);
    }
    const failureIndex = entries.indexOf(failure);
    const cycle = latestEntry(entries.slice(0, failureIndex), entry => entry.record?.event_type === 'TASK_MODE_ENTERED');
    if (!cycle || stringSha256(cycle.rawLine.trim()) !== entryHash) return fail('the unresolved failure belongs to another task cycle.');
    const previous = latestSelection(entries.slice(entries.indexOf(cycle) + 1, failureIndex));
    return { entry: failure, details: details as UnresolvedFailure['details'],
        selectedTargets: Array.isArray(previous?.targets) ? selectionTargetPaths(previous.targets) : [] };
}

function readFailureRecord(root: string, taskId: string, entryHash: string, blockedCommand: string,
    { entry, details }: UnresolvedFailure): RecordedOutOfScopeFailure {
    const artifactPath = normalizePath(path.relative(root, details.artifact_path));
    let artifactFile = readValidationFile(root, artifactPath, 8 * 1024 * 1024);
    if (artifactFile.identity.sha256 !== details.artifact_sha256) {
        const snapshotPath = normalizePath(fullSuiteArtifactSnapshotPath(artifactPath, details.artifact_sha256));
        if (fs.existsSync(path.join(root, snapshotPath))) artifactFile = readValidationFile(root, snapshotPath, 8 * 1024 * 1024);
    }
    if (artifactFile.identity.sha256 !== details.artifact_sha256) fail('the failed task-test artifact differs from its authenticated event.');
    const artifact: unknown = JSON.parse(artifactFile.bytes.toString('utf8'));
    if (!isPlainRecord(artifact) || artifact.status !== 'FAILED' || !isPlainRecord(artifact.cycle_binding) || artifact.cycle_binding.task_id !== taskId || artifact.command !== blockedCommand
        || !isDeepStrictEqual(artifact.cycle_binding, details.cycle_binding)) return fail('invalid failed task-test artifact binding.');
    // Attribution is optional information, never authority to discard a required target.
    // Older events may omit it even when their authenticated artifact contains it.
    const optionalRefs = details.out_of_scope_failure_refs ?? artifact.out_of_scope_failure_refs;
    const refs = Array.isArray(optionalRefs) ? optionalRefs.filter((ref): ref is string => typeof ref === 'string') : [];
    return { task_id: taskId, task_mode_entry_sha256: entryHash,
        failure_event_sha256: stringSha256(entry.rawLine.trim())!, command: blockedCommand,
        failing_tests: refs, attribution: refs.length ? 'attributed' : 'not attributed',
        artifact_path: details.artifact_path, artifact_sha256: artifactFile.identity.sha256, artifact };
}

/** Targets selected for the latest executed run when it failed under another command. */
function failedSelectionTargets(entries: readonly TaskTimelineJsonlEntry[], command: string): string[] | null {
    const latest = latestEntry(entries, entry => entry.record?.actor === 'gate' && ['FULL_SUITE_VALIDATION_FAILED', 'FULL_SUITE_VALIDATION_PASSED',
        'FULL_SUITE_VALIDATION_WARNED'].includes(String(entry.record.event_type))
        && (entry.record.event_type !== 'FULL_SUITE_VALIDATION_FAILED' || fullSuiteFailureExecuted(entry.record.details)));
    if (latest?.record?.event_type !== 'FULL_SUITE_VALIDATION_FAILED') return null;
    const previous = latestSelection(entries.slice(0, entries.indexOf(latest)));
    return previous && previous.command !== command && Array.isArray(previous.targets) ? selectionTargetPaths(previous.targets) : null;
}

/** The new command must still run the targets of a failed selection; a failure outside the task stays on record. */
export function carryUnresolvedFailures(root: string, taskId: string, entryHash: string, entries: readonly TaskTimelineJsonlEntry[],
    command: string, assertCommandRuns: (targets: readonly string[]) => void): RecordedOutOfScopeFailure[] {
    const recordedFailures = readRecordedOutOfScopeFailures(root, taskId);
    const blockedCommand = unresolvedOutOfScopeCommand(entries, recordedFailures);
    if (blockedCommand && command !== blockedCommand) {
        const failure = findUnresolvedFailure(entries, blockedCommand, entryHash);
        // Explicit regression relationships survive narrowing as well as current changed tests.
        assertCommandRuns(failure.selectedTargets);
        return [...recordedFailures, readFailureRecord(root, taskId, entryHash, blockedCommand, failure)];
    }
    const carriedTargets = blockedCommand ? null : failedSelectionTargets(entries, command);
    if (carriedTargets) {
        try { assertCommandRuns(carriedTargets); }
        catch (error) { failCarriedTargets(error); }
    }
    return recordedFailures;
}
