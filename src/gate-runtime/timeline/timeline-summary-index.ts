import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomically } from '../../core/filesystem';
import {
    isTaskBoundFullSuiteValidationRequirement,
    validateTimelineCompleteness,
    type TimelineCompletenessResult
} from './lifecycle-events';
import { inspectTaskEventFile } from './task-events';
import { withFilesystemLock } from './task-events-locking';

const SUMMARY_VERSION = 2;
const SUMMARY_FILE_NAME = '.timeline-summary.json';
const SUMMARY_LOCK_FILE_NAME = '.timeline-summary.lock';
const DEFAULT_SUMMARY_LOCK_TIMEOUT_MS = 500;
const DEFAULT_SUMMARY_LOCK_RETRY_MS = 25;
const DEFAULT_SUMMARY_LOCK_STALE_MS = 30 * 1000;

export interface TimelineSummaryEntry {
    task_id: string;
    file_size_bytes: number;
    file_mtime_ms: number;
    code_changed: boolean;
    full_suite_validation_required?: boolean;
    completeness_status: TimelineCompletenessResult['status'];
    events_found: string[];
    events_missing: string[];
    completeness_violations: string[];
    integrity_status: string;
    events_scanned: number;
    integrity_event_count: number;
    integrity_violations: string[];
    /** Epoch-ms when this entry was last written; enables freshness comparison under concurrent writers. */
    written_at_ms?: number;
}

export interface TimelineSummaryIndex {
    version: number;
    updated_at_utc: string;
    entries: Record<string, TimelineSummaryEntry>;
}

export function getTimelineSummaryPath(eventsRoot: string): string {
    return path.join(eventsRoot, SUMMARY_FILE_NAME);
}

export function getTimelineSummaryLockPath(eventsRoot: string): string {
    return path.join(eventsRoot, SUMMARY_LOCK_FILE_NAME);
}

export function withTimelineSummaryLock<T>(eventsRoot: string, callback: () => T): T {
    const { result } = withFilesystemLock(getTimelineSummaryLockPath(eventsRoot), {
        timeoutMs: DEFAULT_SUMMARY_LOCK_TIMEOUT_MS,
        retryMs: DEFAULT_SUMMARY_LOCK_RETRY_MS,
        staleMs: DEFAULT_SUMMARY_LOCK_STALE_MS
    }, callback);
    return result;
}

/** False when the path cannot be inspected. */
export function isExistingFile(filePath: string): boolean {
    try {
        return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

export function createTimelineSummaryIndex(entries: Record<string, TimelineSummaryEntry> = {}): TimelineSummaryIndex {
    return { version: SUMMARY_VERSION, updated_at_utc: new Date().toISOString(), entries };
}

export function readTimelineSummaryIndex(eventsRoot: string): TimelineSummaryIndex | null {
    try {
        const summaryPath = getTimelineSummaryPath(eventsRoot);
        if (!fs.existsSync(summaryPath)) return null;
        const raw = fs.readFileSync(summaryPath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.version !== SUMMARY_VERSION) return null;
        if (typeof parsed.updated_at_utc !== 'string') return null;
        if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return null;
        return parsed as unknown as TimelineSummaryIndex;
    } catch {
        return null;
    }
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isTimelineSummaryEntryLike(value: unknown): value is TimelineSummaryEntry {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const entry = value as Record<string, unknown>;
    return typeof entry.task_id === 'string'
        && isFiniteNumber(entry.file_size_bytes)
        && isFiniteNumber(entry.file_mtime_ms)
        && typeof entry.code_changed === 'boolean'
        && typeof entry.completeness_status === 'string'
        && isStringArray(entry.events_found)
        && isStringArray(entry.events_missing)
        && isStringArray(entry.completeness_violations)
        && typeof entry.integrity_status === 'string'
        && isFiniteNumber(entry.events_scanned)
        && isFiniteNumber(entry.integrity_event_count)
        && isStringArray(entry.integrity_violations)
        && (entry.written_at_ms === undefined || isFiniteNumber(entry.written_at_ms));
}

interface CleanupPruneSummaryIndex {
    index: TimelineSummaryIndex;
    dropped_invalid_entry_keys: string[];
}

export function readTimelineSummaryIndexForCleanupPrune(eventsRoot: string): CleanupPruneSummaryIndex | null {
    const currentIndex = readTimelineSummaryIndex(eventsRoot);
    if (currentIndex) {
        return {
            index: currentIndex,
            dropped_invalid_entry_keys: []
        };
    }

    try {
        const summaryPath = getTimelineSummaryPath(eventsRoot);
        if (!fs.existsSync(summaryPath)) return null;
        const raw = fs.readFileSync(summaryPath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
            return null;
        }

        const normalizedEntries: Record<string, TimelineSummaryEntry> = {};
        const droppedInvalidEntryKeys: string[] = [];
        for (const [taskId, entry] of Object.entries(parsed.entries as Record<string, unknown>)) {
            if (!isTimelineSummaryEntryLike(entry)) {
                droppedInvalidEntryKeys.push(taskId);
                continue;
            }
            normalizedEntries[taskId] = entry;
        }

        return {
            index: {
                version: SUMMARY_VERSION,
                updated_at_utc: typeof parsed.updated_at_utc === 'string'
                    ? parsed.updated_at_utc
                    : new Date().toISOString(),
                entries: normalizedEntries
            },
            dropped_invalid_entry_keys: droppedInvalidEntryKeys
        };
    } catch {
        return null;
    }
}

export function writeTimelineSummaryIndex(eventsRoot: string, index: TimelineSummaryIndex): void {
    const summaryPath = getTimelineSummaryPath(eventsRoot);
    writeFileAtomically(summaryPath, JSON.stringify(index, null, 2) + '\n', { encoding: 'utf8', fsync: false });
}

export function isTimelineSummaryEntryCurrent(
    entry: TimelineSummaryEntry,
    timelinePath: string,
    fullSuiteValidationEnabled: boolean = false
): boolean {
    try {
        const stat = fs.statSync(path.resolve(timelinePath));
        if (!stat.isFile()) return false;
        if (stat.size !== entry.file_size_bytes) return false;
        if (Math.floor(stat.mtimeMs) !== entry.file_mtime_ms) return false;
        return isTaskBoundFullSuiteValidationRequirement(entry.events_found, entry.completeness_status)
            || (entry.full_suite_validation_required === true) === fullSuiteValidationEnabled;
    } catch {
        return false;
    }
}

export function buildTimelineSummaryEntry(
    timelinePath: string,
    taskId: string,
    codeChanged: boolean,
    fullSuiteValidationEnabled: boolean = false
): TimelineSummaryEntry | null {
    let preStat: fs.Stats;
    try {
        preStat = fs.statSync(path.resolve(timelinePath));
        if (!preStat.isFile()) return null;
    } catch {
        return null;
    }

    const completeness = validateTimelineCompleteness(timelinePath, taskId, {
        codeChanged,
        fullSuiteValidationEnabled
    });
    const inspect = inspectTaskEventFile(timelinePath, taskId);

    // Re-stat after read to detect concurrent modification
    let postStat: fs.Stats;
    try {
        postStat = fs.statSync(path.resolve(timelinePath));
    } catch {
        return null;
    }

    if (postStat.size !== preStat.size || Math.floor(postStat.mtimeMs) !== Math.floor(preStat.mtimeMs)) {
        return null;
    }

    return {
        task_id: taskId,
        file_size_bytes: preStat.size,
        file_mtime_ms: Math.floor(preStat.mtimeMs),
        code_changed: codeChanged,
        full_suite_validation_required: completeness.full_suite_validation_required === true ? true : undefined,
        completeness_status: completeness.status,
        events_found: completeness.events_found.slice(),
        events_missing: completeness.events_missing.slice(),
        completeness_violations: completeness.violations.slice(),
        integrity_status: inspect.status,
        events_scanned: inspect.events_scanned,
        integrity_event_count: inspect.integrity_event_count,
        integrity_violations: inspect.violations.slice(),
        written_at_ms: Date.now()
    };
}
