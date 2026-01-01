import {
    buildEventIntegrityHash,
    LEGACY_TASK_EVENT_INTEGRITY_SCHEMA_VERSION,
    TASK_EVENT_INTEGRITY_SCHEMA_VERSION,
    toTrimmedLowerCaseString
} from './task-events-helpers';


export interface InspectTaskEventResult {
    source_path: string;
    status: string;
    events_scanned: number;
    matching_events: number;
    parse_errors: number;
    task_id_mismatches: number;
    legacy_event_count: number;
    integrity_event_count: number;
    first_integrity_sequence: number | null;
    last_integrity_sequence: number | null;
    duplicate_event_hashes: string[];
    violations: string[];
}
export interface TaskEventIntegrityChain {
    lastEventHash: string | null;
    expectedSequence: number | null;
    started: boolean;
    latestSchemaVersion: number | null;
    seenHashes: Set<string>;
}

interface ChainableIntegrity {
    schemaVersion: number;
    taskSequence: number;
    prevEventSha256: string | null;
    eventSha256: string;
}

export function createTaskEventIntegrityChain(): TaskEventIntegrityChain {
    return {
        lastEventHash: null,
        expectedSequence: null,
        started: false,
        latestSchemaVersion: null,
        seenHashes: new Set<string>()
    };
}

function readChainableIntegrity(
    integrity: Readonly<Record<string, unknown>>,
    latestSchemaVersion: number | null,
    lineNumber: number,
    violations: string[]
): ChainableIntegrity | null {
    const schemaVersion = integrity.schema_version;
    const taskSequence = integrity.task_sequence;
    const prevEventSha256 = integrity.prev_event_sha256;
    const eventSha256 = toTrimmedLowerCaseString(integrity.event_sha256);

    if (
        schemaVersion !== LEGACY_TASK_EVENT_INTEGRITY_SCHEMA_VERSION
        && schemaVersion !== TASK_EVENT_INTEGRITY_SCHEMA_VERSION
    ) {
        violations.push(
            `Task timeline integrity schema mismatch at line ${lineNumber}: expected `
            + `${LEGACY_TASK_EVENT_INTEGRITY_SCHEMA_VERSION} or `
            + `${TASK_EVENT_INTEGRITY_SCHEMA_VERSION}, got '${schemaVersion}'.`
        );
        return null;
    }
    if (
        latestSchemaVersion === TASK_EVENT_INTEGRITY_SCHEMA_VERSION
        && schemaVersion === LEGACY_TASK_EVENT_INTEGRITY_SCHEMA_VERSION
    ) {
        violations.push(
            `Task timeline integrity schema downgrade at line ${lineNumber}: `
            + `${TASK_EVENT_INTEGRITY_SCHEMA_VERSION} to ${LEGACY_TASK_EVENT_INTEGRITY_SCHEMA_VERSION}.`
        );
        return null;
    }
    if (typeof taskSequence !== 'number' || taskSequence <= 0) {
        violations.push(`Task timeline has invalid task_sequence at line ${lineNumber}.`);
        return null;
    }
    const normalizedPrevHash = prevEventSha256 != null
        ? String(prevEventSha256).trim().toLowerCase() || null
        : null;
    if (!eventSha256) {
        violations.push(`Task timeline missing event_sha256 at line ${lineNumber}.`);
        return null;
    }
    return { schemaVersion, taskSequence, prevEventSha256: normalizedPrevHash, eventSha256 };
}

/** Checks one event of the task against the chain. Returns whether it continues the integrity chain. */
export function verifyTaskEventIntegrity(
    chain: TaskEventIntegrityChain,
    result: InspectTaskEventResult,
    event: Readonly<Record<string, unknown>>,
    lineNumber: number
): boolean {
    const integrity = event.integrity;
    if (!integrity || typeof integrity !== 'object') {
        if (chain.started) {
            result.violations.push(
                `Task timeline contains legacy/unverified event after integrity chain start at line ${lineNumber}.`
            );
        } else {
            result.legacy_event_count++;
        }
        return false;
    }
    const chainable = readChainableIntegrity(
        integrity as Record<string, unknown>,
        chain.latestSchemaVersion,
        lineNumber,
        result.violations
    );
    if (!chainable) {
        return false;
    }
    const { taskSequence, prevEventSha256, eventSha256 } = chainable;

    if (!chain.started) {
        chain.started = true;
        chain.expectedSequence = result.legacy_event_count + 1;
        if (prevEventSha256 != null) {
            result.violations.push(
                `Task timeline first integrity event must have null prev_event_sha256 (line ${lineNumber}).`
            );
        }
    }
    if (taskSequence !== chain.expectedSequence) {
        result.violations.push(
            `Task timeline sequence mismatch at line ${lineNumber}: expected ${chain.expectedSequence}, got ${taskSequence}.`
        );
    }
    if (prevEventSha256 !== chain.lastEventHash) {
        result.violations.push(`Task timeline prev_event_sha256 mismatch at line ${lineNumber}.`);
    }
    if (buildEventIntegrityHash(event) !== eventSha256) {
        result.violations.push(`Task timeline event_sha256 mismatch at line ${lineNumber}.`);
    }
    if (chain.seenHashes.has(eventSha256)) {
        result.duplicate_event_hashes.push(eventSha256);
        result.violations.push(`Task timeline duplicate/replayed event detected at line ${lineNumber}.`);
    }
    chain.seenHashes.add(eventSha256);

    result.integrity_event_count++;
    if (result.first_integrity_sequence == null) {
        result.first_integrity_sequence = taskSequence;
    }
    result.last_integrity_sequence = taskSequence;
    chain.lastEventHash = eventSha256;
    chain.expectedSequence = taskSequence + 1;
    chain.latestSchemaVersion = chainable.schemaVersion;
    return true;
}
