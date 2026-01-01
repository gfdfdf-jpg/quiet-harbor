import { isUtf8 } from 'node:buffer';

import {
    buildEventIntegrityHash,
    LEGACY_TASK_EVENT_INTEGRITY_SCHEMA_VERSION,
    MAX_TASK_TIMELINE_JSONL_LINES,
    parseTaskTimelineJsonlContent,
    TASK_EVENT_INTEGRITY_SCHEMA_VERSION,
    toTrimmedLowerCaseString,
    toTrimmedString,
    type TaskTimelineJsonlEntry
} from '../../../gate-runtime/timeline/task-events-helpers';
import { isUnfinishedAppend } from '../../../gate-runtime/timeline/task-timeline-recovery';

export const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface TimelineAnalysis {
    status: 'READY' | 'REJECTED' | 'ALREADY_CURRENT';
    reasonCode: string;
    diagnostic: string;
    anchorLine: number | null;
    suffixStartLine: number | null;
    suffixEventCount: number;
    migratedContent: Buffer | null;
}

function rejectAnalysis(reasonCode: string, diagnostic: string): TimelineAnalysis {
    return {
        status: 'REJECTED',
        reasonCode,
        diagnostic,
        anchorLine: null,
        suffixStartLine: null,
        suffixEventCount: 0,
        migratedContent: null
    };
}

function normalizePreviousHash(value: unknown): string | null {
    if (value == null || !String(value).trim()) {
        return null;
    }
    return String(value).trim().toLowerCase();
}

function cloneEventWithMigratedIntegrity(
    event: Record<string, unknown>,
    previousHash: string
): { event: Record<string, unknown>; eventHash: string } {
    const sourceIntegrity = event.integrity as Record<string, unknown>;
    const integrity: Record<string, unknown> = {
        ...sourceIntegrity,
        schema_version: TASK_EVENT_INTEGRITY_SCHEMA_VERSION,
        prev_event_sha256: previousHash
    };
    delete integrity.event_sha256;
    const migratedEvent = { ...event, integrity };
    const eventHash = buildEventIntegrityHash(migratedEvent);
    if (!eventHash) {
        throw new Error('Unable to build migrated task-event integrity hash.');
    }
    integrity.event_sha256 = eventHash;
    return { event: migratedEvent, eventHash };
}

interface EventIntegrity {
    schemaVersion: unknown;
    sequence: number;
    eventHash: string;
}

/** Checks one event on its own; its place in the chain is checked by the caller. */
function readEventIntegrity(
    event: Readonly<Record<string, unknown>>,
    integrity: Record<string, unknown>,
    lineNumber: number
): EventIntegrity | TimelineAnalysis {
    const schemaVersion = integrity.schema_version;
    if (
        schemaVersion !== LEGACY_TASK_EVENT_INTEGRITY_SCHEMA_VERSION
        && schemaVersion !== TASK_EVENT_INTEGRITY_SCHEMA_VERSION
    ) {
        return rejectAnalysis(
            'unknown_integrity_schema',
            `Task timeline has an unsupported integrity schema at line ${lineNumber}.`
        );
    }

    const taskSequence = integrity.task_sequence;
    if (!Number.isSafeInteger(taskSequence) || Number(taskSequence) <= 0) {
        return rejectAnalysis(
            'invalid_sequence',
            `Task timeline has an invalid task_sequence at line ${lineNumber}.`
        );
    }
    const sequence = Number(taskSequence);
    const eventHash = toTrimmedLowerCaseString(integrity.event_sha256);
    if (!SHA256_PATTERN.test(eventHash) || buildEventIntegrityHash(event) !== eventHash) {
        return rejectAnalysis(
            'invalid_event_hash',
            `Task timeline event_sha256 mismatch at line ${lineNumber}.`
        );
    }
    return { schemaVersion, sequence, eventHash };
}

/** Index of the first event of the terminal legacy suffix, or the reason why the timeline has none. */
function findLegacySuffix(taskId: string, entries: readonly TaskTimelineJsonlEntry[]): number | TimelineAnalysis {
    let legacyPrefixCount = 0;
    let integrityStarted = false;
    let expectedSequence: number | null = null;
    let previousHash: string | null = null;
    let sawCurrentSchema = false;
    let suffixStartIndex: number | null = null;
    const seenHashes = new Set<string>();

    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const event = entry.record;
        if (!event) {
            return rejectAnalysis(
                'invalid_json',
                `Task timeline contains invalid JSON at line ${entry.lineNumber}.`
            );
        }
        if (toTrimmedString(event.task_id) !== taskId) {
            return rejectAnalysis(
                'foreign_task',
                `Task timeline contains a foreign or missing task_id at line ${entry.lineNumber}.`
            );
        }

        const integrityValue = event.integrity;
        if (!integrityValue || typeof integrityValue !== 'object' || Array.isArray(integrityValue)) {
            if (integrityStarted) {
                return rejectAnalysis(
                    'mixed_unverified_suffix',
                    `Task timeline contains an unverified event after integrity started at line ${entry.lineNumber}.`
                );
            }
            legacyPrefixCount += 1;
            continue;
        }

        integrityStarted = true;
        const integrity = integrityValue as Record<string, unknown>;
        const eventIntegrity = readEventIntegrity(event, integrity, entry.lineNumber);
        if ('status' in eventIntegrity) {
            return eventIntegrity;
        }
        const { schemaVersion, sequence, eventHash } = eventIntegrity;
        if (seenHashes.has(eventHash)) {
            return rejectAnalysis(
                'replayed_event',
                `Task timeline contains a duplicate or replayed event at line ${entry.lineNumber}.`
            );
        }
        if (expectedSequence == null) {
            expectedSequence = legacyPrefixCount + 1;
        }
        if (sequence !== expectedSequence) {
            return rejectAnalysis(
                'invalid_sequence',
                `Task timeline sequence mismatch at line ${entry.lineNumber}: expected ${expectedSequence}, got ${sequence}.`
            );
        }

        const prevEventHash = normalizePreviousHash(integrity.prev_event_sha256);
        if (prevEventHash !== previousHash) {
            return rejectAnalysis(
                'invalid_hash_chain',
                `Task timeline prev_event_sha256 mismatch at line ${entry.lineNumber}.`
            );
        }
        seenHashes.add(eventHash);

        if (schemaVersion === TASK_EVENT_INTEGRITY_SCHEMA_VERSION) {
            if (suffixStartIndex !== null) {
                return rejectAnalysis(
                    'mixed_legacy_suffix',
                    `Task timeline legacy suffix is non-terminal at line ${entry.lineNumber}.`
                );
            }
            sawCurrentSchema = true;
        } else if (sawCurrentSchema && suffixStartIndex === null) {
            suffixStartIndex = index;
        }

        previousHash = eventHash;
        expectedSequence = sequence + 1;
    }

    if (!sawCurrentSchema) {
        return rejectAnalysis(
            'unanchored_legacy_timeline',
            'Task timeline has no trusted current-schema event before a legacy suffix.'
        );
    }
    if (suffixStartIndex === null) {
        return {
            status: 'ALREADY_CURRENT',
            reasonCode: 'already_current',
            diagnostic: 'Task timeline has no authenticated legacy suffix to migrate.',
            anchorLine: null,
            suffixStartLine: null,
            suffixEventCount: 0,
            migratedContent: null
        };
    }
    return suffixStartIndex;
}

function migrateSuffix(
    sourceContent: Buffer,
    entries: readonly TaskTimelineJsonlEntry[],
    suffixStartIndex: number,
    anchorHash: string
): Buffer {
    const replacements = new Map<number, Buffer>();
    let migratedPreviousHash = anchorHash;
    for (let index = suffixStartIndex; index < entries.length; index += 1) {
        const entry = entries[index];
        const event = entry.record as Record<string, unknown>;
        const migrated = cloneEventWithMigratedIntegrity(event, migratedPreviousHash);
        replacements.set(entry.lineNumber, Buffer.from(JSON.stringify(migrated.event), 'utf8'));
        migratedPreviousHash = migrated.eventHash;
    }

    const migratedChunks: Buffer[] = [];
    let lineNumber = 1;
    let lineStart = 0;
    let unchangedStart = 0;
    for (let offset = 0; offset <= sourceContent.length; offset += 1) {
        if (offset < sourceContent.length && sourceContent[offset] !== 0x0A) {
            continue;
        }
        const replacement = replacements.get(lineNumber);
        if (replacement) {
            const lineEndingStart = offset > lineStart && sourceContent[offset - 1] === 0x0D
                ? offset - 1
                : offset;
            migratedChunks.push(
                sourceContent.subarray(unchangedStart, lineStart),
                replacement,
                sourceContent.subarray(lineEndingStart, offset)
            );
            unchangedStart = offset;
        }
        lineStart = offset + 1;
        lineNumber += 1;
    }
    migratedChunks.push(sourceContent.subarray(unchangedStart));
    return Buffer.concat(migratedChunks);
}

export function analyzeTimeline(taskId: string, sourceContent: Buffer): TimelineAnalysis {
    const tailOffset = sourceContent.lastIndexOf(0x0A) + 1;
    if (tailOffset > 0 && tailOffset < sourceContent.length && isUnfinishedAppend(sourceContent.subarray(tailOffset))) {
        const prefix = sourceContent.subarray(0, tailOffset);
        const analysis = analyzeTimeline(taskId, prefix);
        if (analysis.status === 'ALREADY_CURRENT') {
            return {
                ...analysis,
                status: 'READY',
                reasonCode: 'crash_tail_ready',
                diagnostic: `Trim ${sourceContent.length - tailOffset} bytes after the last complete authenticated timeline line.`,
                migratedContent: prefix
            };
        }
    }
    if (!isUtf8(sourceContent)) {
        return rejectAnalysis('invalid_utf8', 'Task timeline is not valid UTF-8.');
    }
    const entries = parseTaskTimelineJsonlContent(sourceContent.toString('utf8'));
    if (entries.length === 0) {
        return rejectAnalysis('timeline_empty', 'Task timeline contains no event records.');
    }
    if (entries.length > MAX_TASK_TIMELINE_JSONL_LINES) {
        return rejectAnalysis(
            'timeline_oversized',
            `Task timeline exceeds the ${MAX_TASK_TIMELINE_JSONL_LINES} event-line limit.`
        );
    }

    const suffixStartIndex = findLegacySuffix(taskId, entries);
    if (typeof suffixStartIndex !== 'number') {
        return suffixStartIndex;
    }

    const anchorEntry = entries[suffixStartIndex - 1];
    const anchorIntegrity = anchorEntry?.record?.integrity as Record<string, unknown> | undefined;
    if (!anchorEntry || anchorIntegrity?.schema_version !== TASK_EVENT_INTEGRITY_SCHEMA_VERSION) {
        return rejectAnalysis(
            'ambiguous_anchor',
            'Task timeline legacy suffix is not immediately anchored to a current-schema event.'
        );
    }

    return {
        status: 'READY',
        reasonCode: 'legacy_suffix_ready',
        diagnostic: 'Authenticated terminal legacy suffix is eligible for migration.',
        anchorLine: anchorEntry.lineNumber,
        suffixStartLine: entries[suffixStartIndex].lineNumber,
        suffixEventCount: entries.length - suffixStartIndex,
        migratedContent: migrateSuffix(sourceContent, entries, suffixStartIndex, toTrimmedLowerCaseString(anchorIntegrity.event_sha256))
    };
}
