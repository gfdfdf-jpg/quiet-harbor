import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomically } from '../../core/filesystem';
import { loadBundleFullSuiteValidationConfig } from '../../core/full-suite-validation-config';
import { resolveGardaCliPrefix } from '../../core/garda-cli-prefix';
import { readInvocationFileContent } from '../../core/invocation-file-observation';
// Keep this dependency-safe helper import; gate barrels load classification modules into status/report paths.
// noinspection ES6PreferShortImport
import { detectCodeChanged } from '../../core/preflight-code-change';
import { parseTaskIdJsonlFileName, RESERVED_TASK_EVENT_TIMELINE_NAMES } from '../../core/task-ids';
import { validateTimelineCompleteness } from './lifecycle-events';
import { inspectTaskEventFile } from './task-events';
import {
    buildInvalidTimelineFileWarningDetail,
    buildTimelineWarningDetail,
    type TimelineIssueInput,
    type TimelineWarningDetail
} from './timeline-issue-details';
import {
    buildTimelineSummaryEntry,
    createTimelineSummaryIndex,
    getTimelineSummaryPath,
    isExistingFile,
    isTimelineSummaryEntryCurrent,
    readTimelineSummaryIndex,
    readTimelineSummaryIndexForCleanupPrune,
    type TimelineSummaryEntry,
    withTimelineSummaryLock,
    writeTimelineSummaryIndex
} from './timeline-summary-index';

export type { TimelineIssueKind, TimelineWarningDetail } from './timeline-issue-details';
export {
    buildTimelineSummaryEntry,
    getTimelineSummaryLockPath,
    getTimelineSummaryPath,
    isTimelineSummaryEntryCurrent,
    readTimelineSummaryIndex,
    type TimelineSummaryEntry,
    type TimelineSummaryIndex,
    writeTimelineSummaryIndex
} from './timeline-summary-index';

const preflightCodeChangedCache = new Map<string, { file_size_bytes: number; file_mtime_ms: number; code_changed: boolean }>();

export interface StatusTimelineSummary {
    taskCount: number;
    healthy: number;
    warnings: string[];
    warningDetails: TimelineWarningDetail[];
}

export interface TimelineSummaryCollectionOptions {
    taskStatuses?: ReadonlyMap<string, string>;
    taskIds?: ReadonlySet<string>;
}

export interface DoctorTimelineEvidence {
    task_id: string;
    timeline_path: string;
    status: string;
    completeness_status: string;
    events_missing: string[];
    code_changed: boolean;
    events_scanned: number;
    integrity_event_count: number;
    violations: string[];
}

export interface DoctorTimelineSummary {
    evidence: DoctorTimelineEvidence[];
    warnings: string[];
}

interface TimelineSummaryTestHooks {
    beforeMerge?: (eventsRoot: string, taskId: string, entry: TimelineSummaryEntry) => void;
    afterWrite?: (eventsRoot: string, taskId: string, entry: TimelineSummaryEntry, attempt: number) => void;
}

let timelineSummaryTestHooks: TimelineSummaryTestHooks | null = null;

// Test-only hook for deterministic race simulation; no production callers should use this.
export function __setTimelineSummaryTestHooks(hooks: TimelineSummaryTestHooks | null): void {
    timelineSummaryTestHooks = hooks;
}

// Called after appendTaskEvent, best-effort. Summary mutations are
// serialized under a dedicated summary lock so append and cleanup do
// not clobber each other.
export function updateTimelineSummaryForTask(
    eventsRoot: string,
    taskId: string,
    codeChanged?: boolean
): void {
    // Prefer an explicit hint from the latest PREFLIGHT_CLASSIFIED event.
    // Otherwise reuse the current summary entry's stable code_changed bit
    // to avoid re-reading preflight JSON on every append, and only fall
    // back to preflight parsing when no summary entry exists yet.
    const effectiveCodeChanged = resolveEffectiveCodeChangedForTask(eventsRoot, taskId, codeChanged);
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const fullSuiteValidationEnabled = loadBundleFullSuiteValidationConfig(path.resolve(eventsRoot, '..', '..')).enabled;
    const entry = buildTimelineSummaryEntry(timelinePath, taskId, effectiveCodeChanged, fullSuiteValidationEnabled);
    if (!entry) return;

    timelineSummaryTestHooks?.beforeMerge?.(eventsRoot, taskId, entry);

    try {
        withTimelineSummaryLock(eventsRoot, () => {
            if (!isTimelineSummaryEntryCurrent(entry, timelinePath, fullSuiteValidationEnabled)) {
                return;
            }
            mergeEntryWithRetry(eventsRoot, taskId, entry);
        });
    } catch {
        // Lock contention or transient filesystem issues are best-effort only.
    }
}

function resolveEffectiveCodeChangedForTask(
    eventsRoot: string,
    taskId: string,
    codeChanged?: boolean
): boolean {
    if (typeof codeChanged === 'boolean') {
        return codeChanged;
    }
    const existingSummaryCodeChanged = readTimelineSummaryIndex(eventsRoot)?.entries?.[taskId]?.code_changed;
    if (typeof existingSummaryCodeChanged === 'boolean') {
        return existingSummaryCodeChanged;
    }
    const bundlePath = path.resolve(eventsRoot, '..', '..');
    return detectCodeChangedFromPreflight(bundlePath, taskId);
}

/** Called under the summary lock by rollback or a confirmed index rebuild. */
function rebuildMalformedTimelineSummary(
    eventsRoot: string,
    summaryPath: string,
    fullSuiteValidationEnabled: boolean
): boolean {
    if (!fs.lstatSync(summaryPath).isFile()) return false;
    const malformed = fs.readFileSync(summaryPath);
    try {
        JSON.parse(malformed.toString('utf8'));
        // Do not overwrite a readable JSON object with an unknown schema.
        return false;
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
    }

    const bundlePath = path.resolve(eventsRoot, '..', '..');
    const listCanonicalFiles = () => fs.readdirSync(eventsRoot).filter(name => {
        const taskId = parseTaskIdJsonlFileName(name);
        return taskId !== null && name === `${taskId}.jsonl`;
    }).sort();
    const files = listCanonicalFiles();
    const entries = Object.create(null) as Record<string, TimelineSummaryEntry>;
    const timelineStats = new Map<string, fs.Stats>();
    for (const file of files) {
        const taskId = parseTaskIdJsonlFileName(file)!;
        const timelinePath = path.join(eventsRoot, file);
        const stat = fs.lstatSync(timelinePath);
        const entry = stat.isFile()
            ? buildTimelineSummaryEntry(timelinePath, taskId,
                detectCodeChangedFromPreflight(bundlePath, taskId), fullSuiteValidationEnabled)
            : null;
        if (!entry || entry.integrity_status === 'FAILED' || entry.integrity_status === 'MISSING') {
            throw new Error(`Cannot rebuild timeline summary from unsafe or invalid canonical timeline '${file}'.`);
        }
        timelineStats.set(file, stat);
        entries[taskId] = entry;
    }

    // Other task writers take their own task locks; do not publish an incomplete inventory
    // or entries that changed during the scan while we were holding the summary lock.
    if (JSON.stringify(listCanonicalFiles()) !== JSON.stringify(files)
        || [...timelineStats].some(([file, before]) => {
            const current = fs.lstatSync(path.join(eventsRoot, file));
            return !current.isFile() || current.dev !== before.dev || current.ino !== before.ino
                || current.size !== before.size || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs;
        })
        || !fs.lstatSync(summaryPath).isFile()
        || !fs.readFileSync(summaryPath).equals(malformed)) {
        throw new Error('Timeline summary or canonical timelines changed during rollback recovery.');
    }
    writeFileAtomically(summaryPath, JSON.stringify(createTimelineSummaryIndex(entries), null, 2) + '\n', { encoding: 'utf8' });
    return true;
}

export function reconcileTimelineSummaryForTask(
    eventsRoot: string,
    taskId: string,
    codeChanged?: boolean,
    options: { recoverMalformedIndex?: boolean } = {}
): void {
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const summaryPath = getTimelineSummaryPath(eventsRoot);
    const fullSuiteValidationEnabled = loadBundleFullSuiteValidationConfig(path.resolve(eventsRoot, '..', '..')).enabled;
    withTimelineSummaryLock(eventsRoot, () => {
        const summaryFileExists = isExistingFile(summaryPath);
        const timelineExists = isExistingFile(timelinePath);

        const cleanupIndex = readTimelineSummaryIndexForCleanupPrune(eventsRoot);
        if (summaryFileExists && !cleanupIndex && options.recoverMalformedIndex
            && rebuildMalformedTimelineSummary(eventsRoot, summaryPath, fullSuiteValidationEnabled)) {
            return;
        }

        if (!timelineExists) {
            if (summaryFileExists && !cleanupIndex) {
                throw new Error(`Unable to safely read existing timeline summary index before removing '${taskId}'.`);
            }
            const index = cleanupIndex?.index ?? null;
            if (!index || !Object.prototype.hasOwnProperty.call(index.entries, taskId)) {
                return;
            }
            delete index.entries[taskId];
            index.updated_at_utc = new Date().toISOString();
            writeTimelineSummaryIndex(eventsRoot, index);
            return;
        }

        const entry = buildTimelineSummaryEntry(
            timelinePath,
            taskId,
            resolveEffectiveCodeChangedForTask(eventsRoot, taskId, codeChanged),
            fullSuiteValidationEnabled
        );
        if (!entry) {
            throw new Error(`Unable to rebuild timeline summary entry for '${taskId}'.`);
        }

        if (summaryFileExists && !cleanupIndex) {
            throw new Error(`Unable to safely read existing timeline summary index before reconciling '${taskId}'.`);
        }
        const index = cleanupIndex?.index ?? createTimelineSummaryIndex();
        index.entries[taskId] = entry;
        index.updated_at_utc = new Date().toISOString();
        writeTimelineSummaryIndex(eventsRoot, index);
    });
}

const MAX_MERGE_ATTEMPTS = 2;

function mergeEntryWithRetry(
    eventsRoot: string,
    taskId: string,
    entry: TimelineSummaryEntry
): void {
    for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
        const summaryPath = getTimelineSummaryPath(eventsRoot);
        const summaryFileExists = isExistingFile(summaryPath);
        const cleanupIndex = readTimelineSummaryIndexForCleanupPrune(eventsRoot);
        if (summaryFileExists && !cleanupIndex) {
            return;
        }
        const index = cleanupIndex?.index ?? createTimelineSummaryIndex();

        // Skip write if existing entry is already at least as fresh
        const existing = index.entries[taskId];
        if (
            existing &&
            existing.written_at_ms &&
            entry.written_at_ms &&
            existing.written_at_ms >= entry.written_at_ms &&
            existing.file_size_bytes === entry.file_size_bytes &&
            existing.file_mtime_ms === entry.file_mtime_ms
        ) {
            return;
        }

        index.entries[taskId] = entry;
        index.updated_at_utc = new Date().toISOString();

        try {
            writeTimelineSummaryIndex(eventsRoot, index);
        } catch {
            // Write failed (e.g. EPERM contention on Windows) — best-effort, skip
            return;
        }
        timelineSummaryTestHooks?.afterWrite?.(eventsRoot, taskId, entry, attempt);

        // Verify our entry persisted (another writer may have clobbered it)
        const verification = readTimelineSummaryIndex(eventsRoot);
        if (verification?.entries[taskId]?.written_at_ms === entry.written_at_ms) {
            return; // Success — our entry is present
        }
        // Entry was clobbered; retry with fresh state on next iteration
    }
    // Exhausted retries — best-effort contract: stale entry is acceptable
}

export function pruneTimelineSummaryEntries(eventsRoot: string): void {
    if (!fs.existsSync(eventsRoot)) return;

    try {
        withTimelineSummaryLock(eventsRoot, () => {
            const cleanupIndex = readTimelineSummaryIndexForCleanupPrune(eventsRoot);
            if (!cleanupIndex) return;

            const { index, dropped_invalid_entry_keys: droppedInvalidEntryKeys } = cleanupIndex;
            const taskIds = Object.keys(index.entries);
            if (taskIds.length === 0 && droppedInvalidEntryKeys.length === 0) return;

            let pruned = droppedInvalidEntryKeys.length > 0;
            for (const taskId of taskIds) {
                const jsonlPath = path.join(eventsRoot, `${taskId}.jsonl`);
                if (!fs.existsSync(jsonlPath)) {
                    delete index.entries[taskId];
                    pruned = true;
                }
            }

            if (pruned) {
                index.updated_at_utc = new Date().toISOString();
                writeTimelineSummaryIndex(eventsRoot, index);
            }
        });
    } catch {
        // Cleanup-time summary pruning is also best-effort.
    }
}

function detectCodeChangedFromPreflight(bundlePath: string, taskId: string): boolean {
    const preflightPath = path.join(bundlePath, 'runtime', 'reviews', `${taskId}-preflight.json`);
    try {
        if (!fs.existsSync(preflightPath)) return false;
        const stat = fs.statSync(preflightPath);
        if (!stat.isFile()) return false;
        const cached = preflightCodeChangedCache.get(preflightPath);
        const file_size_bytes = stat.size;
        const file_mtime_ms = Math.floor(stat.mtimeMs);
        if (cached && cached.file_size_bytes === file_size_bytes && cached.file_mtime_ms === file_mtime_ms) {
            return cached.code_changed;
        }
        // Inside an observed invocation this reuses the preflight bytes already captured for the call.
        const observed = readInvocationFileContent(preflightPath);
        const bytes = observed ? observed.copyBytes() : fs.readFileSync(preflightPath);
        const code_changed = detectCodeChanged(JSON.parse(bytes.toString('utf8')) as Record<string, unknown>, bundlePath);
        // Cache only a result whose bytes carry the size/mtime that key the entry.
        if (observed && (Number(observed.identity.size) !== file_size_bytes
            || Math.floor(Number(observed.identity.mtimeMs)) !== file_mtime_ms)) return code_changed;
        preflightCodeChangedCache.set(preflightPath, {
            file_size_bytes,
            file_mtime_ms,
            code_changed
        });
        return code_changed;
    } catch {
        return false;
    }
}

type TimelineIssueEvidence = Pick<
    TimelineIssueInput,
    'integrityStatus' | 'completenessStatus' | 'eventsMissing' | 'integrityViolations'
>;

function isReservedTimelineJsonlFile(fileName: string): boolean {
    if (!fileName.endsWith('.jsonl')) {
        return false;
    }
    const stem = fileName.slice(0, -'.jsonl'.length).trim().toLowerCase();
    return RESERVED_TASK_EVENT_TIMELINE_NAMES.has(stem);
}

function listTimelineJsonlFiles(eventsRoot: string): string[] {
    try {
        return fs.readdirSync(eventsRoot)
            .filter((name: string) => name.endsWith('.jsonl') && !isReservedTimelineJsonlFile(name));
    } catch {
        return [];
    }
}

function listTaskTimelineFiles(eventsRoot: string, taskIds: ReadonlySet<string>): string[] {
    return [...taskIds]
        .map((taskId) => ({ taskId, fileName: `${taskId}.jsonl` }))
        .filter(({ taskId, fileName }) => (
            parseTaskIdJsonlFileName(fileName) === taskId
            && fs.existsSync(path.join(eventsRoot, fileName))
        ))
        .map(({ fileName }) => fileName)
        .sort((left, right) => left.localeCompare(right));
}

function buildCachedIssueEvidence(cached: TimelineSummaryEntry): TimelineIssueEvidence {
    return {
        integrityStatus: cached.integrity_status,
        completenessStatus: cached.completeness_status,
        eventsMissing: cached.events_missing,
        integrityViolations: cached.integrity_violations
    };
}

function buildScanErrorIssueEvidence(error: unknown): TimelineIssueEvidence {
    const message = error instanceof Error ? error.message : String(error);
    return {
        integrityStatus: 'MISSING',
        completenessStatus: 'INCOMPLETE',
        eventsMissing: [],
        integrityViolations: [`scan error: ${message}`]
    };
}

function readStatusIssueEvidence(
    bundlePath: string,
    timelinePath: string,
    taskId: string,
    fullSuiteValidationEnabled: boolean
): TimelineIssueEvidence {
    const stat = fs.statSync(path.resolve(timelinePath));
    if (!stat.isFile() || stat.size <= 0) {
        return { integrityStatus: 'EMPTY', completenessStatus: 'INCOMPLETE', eventsMissing: [], integrityViolations: [] };
    }
    const codeChanged = detectCodeChangedFromPreflight(bundlePath, taskId);
    const completeness = validateTimelineCompleteness(timelinePath, taskId, {
        codeChanged,
        fullSuiteValidationEnabled
    });
    const inspectResult = inspectTaskEventFile(timelinePath, taskId);
    return {
        integrityStatus: inspectResult.status,
        completenessStatus: completeness.status,
        eventsMissing: completeness.events_missing,
        integrityViolations: inspectResult.violations
    };
}

// Read-only — never writes to disk.
export function collectTimelineSummaryForStatus(
    bundlePath: string,
    options: TimelineSummaryCollectionOptions = {}
): StatusTimelineSummary {
    const eventsRoot = path.join(bundlePath, 'runtime', 'task-events');
    const cliPrefix = resolveGardaCliPrefix(path.dirname(path.resolve(bundlePath)));
    const fullSuiteValidationEnabled = loadBundleFullSuiteValidationConfig(bundlePath).enabled;
    if (!fs.existsSync(eventsRoot)) {
        return { taskCount: 0, healthy: 0, warnings: [], warningDetails: [] };
    }

    const files = options.taskIds === undefined
        ? listTimelineJsonlFiles(eventsRoot)
        : listTaskTimelineFiles(eventsRoot, options.taskIds);
    if (files.length === 0) {
        return { taskCount: 0, healthy: 0, warnings: [], warningDetails: [] };
    }

    const summary = readTimelineSummaryIndex(eventsRoot);
    let healthy = 0;
    const warningDetails: TimelineWarningDetail[] = [];

    for (const fileName of files) {
        const taskId = parseTaskIdJsonlFileName(fileName);
        const timelinePath = path.join(eventsRoot, fileName);
        if (!taskId) {
            warningDetails.push(buildInvalidTimelineFileWarningDetail(fileName, timelinePath));
            continue;
        }
        const cached = summary?.entries[taskId] ?? null;
        const buildIssue = (evidence: TimelineIssueEvidence): TimelineWarningDetail | null => buildTimelineWarningDetail({
            taskId,
            cliPrefix,
            fileName,
            timelinePath,
            taskStatus: options.taskStatuses?.get(taskId) ?? null,
            taskStatusScopeProvided: options.taskStatuses !== undefined,
            taskStatusKnown: options.taskStatuses?.has(taskId) ?? false,
            statusSurface: true,
            ...evidence
        });

        let issue: TimelineWarningDetail | null;
        if (cached && isTimelineSummaryEntryCurrent(cached, timelinePath, fullSuiteValidationEnabled)) {
            issue = buildIssue(buildCachedIssueEvidence(cached));
        } else {
            // Stale or missing — fall back to per-file validation (read-only)
            try {
                issue = buildIssue(readStatusIssueEvidence(bundlePath, timelinePath, taskId, fullSuiteValidationEnabled));
            } catch (err: unknown) {
                issue = buildIssue(buildScanErrorIssueEvidence(err));
            }
        }
        if (issue) {
            warningDetails.push(issue);
        } else {
            healthy++;
        }
    }

    return {
        taskCount: files.filter((fileName) => parseTaskIdJsonlFileName(fileName) !== null).length,
        healthy,
        warnings: warningDetails.map((detail) => detail.message),
        warningDetails
    };
}

function readDoctorTimelineEvidence(
    bundlePath: string,
    timelinePath: string,
    taskId: string,
    fullSuiteValidationEnabled: boolean
): DoctorTimelineEvidence {
    const codeChanged = detectCodeChangedFromPreflight(bundlePath, taskId);
    const inspectResult = inspectTaskEventFile(timelinePath, taskId);
    const completeness = validateTimelineCompleteness(timelinePath, taskId, {
        codeChanged,
        fullSuiteValidationEnabled
    });
    return {
        task_id: taskId,
        timeline_path: timelinePath.replace(/\\/g, '/'),
        status: inspectResult.status,
        completeness_status: completeness.status,
        events_missing: completeness.events_missing.slice(),
        code_changed: codeChanged,
        events_scanned: inspectResult.events_scanned,
        integrity_event_count: inspectResult.integrity_event_count,
        violations: inspectResult.violations.slice()
    };
}

// Read-only — never writes to disk.
export function collectTimelineSummaryForDoctor(
    bundlePath: string,
    options: TimelineSummaryCollectionOptions = {}
): DoctorTimelineSummary {
    const eventsRoot = path.join(bundlePath, 'runtime', 'task-events');
    const cliPrefix = resolveGardaCliPrefix(path.dirname(path.resolve(bundlePath)));
    const fullSuiteValidationEnabled = loadBundleFullSuiteValidationConfig(bundlePath).enabled;
    if (!fs.existsSync(eventsRoot)) {
        return { evidence: [], warnings: [] };
    }

    const files = listTimelineJsonlFiles(eventsRoot);
    if (files.length === 0) {
        return { evidence: [], warnings: [] };
    }

    const summary = readTimelineSummaryIndex(eventsRoot);
    const evidence: DoctorTimelineEvidence[] = [];
    const warnings: string[] = [];

    for (const fileName of files) {
        const taskId = parseTaskIdJsonlFileName(fileName);
        const timelinePath = path.join(eventsRoot, fileName);
        if (!taskId) {
            warnings.push(buildInvalidTimelineFileWarningDetail(fileName, timelinePath).message);
            continue;
        }
        const cached = summary?.entries[taskId] ?? null;
        const recordIssue = (issueEvidence: TimelineIssueEvidence): void => {
            const issue = buildTimelineWarningDetail({
                taskId,
                cliPrefix,
                fileName,
                timelinePath,
                taskStatus: options.taskStatuses?.get(taskId) ?? null,
                ...issueEvidence
            });
            if (issue) {
                warnings.push(issue.message);
            }
        };

        if (cached && isTimelineSummaryEntryCurrent(cached, timelinePath, fullSuiteValidationEnabled)) {
            evidence.push({
                task_id: taskId,
                timeline_path: timelinePath.replace(/\\/g, '/'),
                status: cached.integrity_status,
                completeness_status: cached.completeness_status,
                events_missing: cached.events_missing.slice(),
                code_changed: cached.code_changed,
                events_scanned: cached.events_scanned,
                integrity_event_count: cached.integrity_event_count,
                violations: cached.integrity_violations.slice()
            });
            recordIssue(buildCachedIssueEvidence(cached));
            continue;
        }

        // Stale or missing — fall back to full validation (read-only)
        try {
            const item = readDoctorTimelineEvidence(bundlePath, timelinePath, taskId, fullSuiteValidationEnabled);
            evidence.push(item);
            recordIssue({
                integrityStatus: item.status,
                completenessStatus: item.completeness_status,
                eventsMissing: item.events_missing,
                integrityViolations: item.violations
            });
        } catch (err: unknown) {
            recordIssue(buildScanErrorIssueEvidence(err));
        }
    }

    return { evidence, warnings };
}
