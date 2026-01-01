import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../core/filesystem';
import {
    createAnchor,
    createHead,
    createInitialState,
    isRecord,
    parseAnchor,
    parseHead,
    parseState,
    RuntimeMutationGenerationError,
    slotForSequence,
    type RuntimeMutationGenerationAnchor,
    type RuntimeMutationGenerationHead,
    type RuntimeMutationGenerationSlot,
    type RuntimeMutationGenerationState
} from './runtime-mutation-journal-records';
import {
    assertInitialState,
    assertJournalSlotPairConsistency,
    assertValidTransition
} from './runtime-mutation-journal-transitions';

const JOURNAL_DIRECTORY_NAME = '.runtime-mutation-generation';
const JOURNAL_LOCK_NAME = '.runtime-mutation-generation.lock';
const JOURNAL_ANCHOR_NAME = '.runtime-mutation-generation.anchor.json';
const HEAD_FILE_NAME = 'head.json';
const SLOT_FILE_NAMES = {
    a: 'state-a.json',
    b: 'state-b.json'
} as const;
const MAX_JOURNAL_FILE_BYTES = 1024 * 1024;

export interface RuntimeMutationGenerationPaths {
    runtimeRoot: string;
    journalDirectory: string;
    lockPath: string;
    anchorPath: string;
    headPath: string;
    slotPaths: Record<RuntimeMutationGenerationSlot, string>;
}

export function getRuntimeMutationGenerationPaths(orchestratorRoot: string): RuntimeMutationGenerationPaths {
    const resolvedOrchestratorRoot = path.resolve(orchestratorRoot);
    const runtimeRoot = path.join(resolvedOrchestratorRoot, 'runtime');
    const journalDirectory = path.join(runtimeRoot, JOURNAL_DIRECTORY_NAME);
    return {
        runtimeRoot,
        journalDirectory,
        lockPath: path.join(runtimeRoot, JOURNAL_LOCK_NAME),
        anchorPath: path.join(runtimeRoot, JOURNAL_ANCHOR_NAME),
        headPath: path.join(journalDirectory, HEAD_FILE_NAME),
        slotPaths: {
            a: path.join(journalDirectory, SLOT_FILE_NAMES.a),
            b: path.join(journalDirectory, SLOT_FILE_NAMES.b)
        }
    };
}

function assertJournalDirectory(journalDirectory: string, allowMissing: boolean): void {
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(journalDirectory);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && allowMissing) {
            return;
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new RuntimeMutationGenerationError('MISSING', 'Runtime mutation generation journal is missing.');
        }
        throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation journal directory must be a real directory.');
    }
}

function assertRegularJournalFile(filePath: string, allowMissing: boolean): fs.Stats | null {
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(filePath);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && allowMissing) {
            return null;
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new RuntimeMutationGenerationError('MISSING', `Runtime mutation generation file '${path.basename(filePath)}' is missing.`);
        }
        throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new RuntimeMutationGenerationError('CORRUPT', `Runtime mutation generation file '${path.basename(filePath)}' must be a regular file.`);
    }
    if (stat.size > MAX_JOURNAL_FILE_BYTES) {
        throw new RuntimeMutationGenerationError('CORRUPT', `Runtime mutation generation file '${path.basename(filePath)}' is too large.`);
    }
    return stat;
}

function readJsonRecord(filePath: string): Record<string, unknown> {
    assertRegularJournalFile(filePath, false);
    try {
        const value: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!isRecord(value)) {
            throw new Error('expected a JSON object');
        }
        return value;
    } catch (error: unknown) {
        if (error instanceof RuntimeMutationGenerationError) {
            throw error;
        }
        throw new RuntimeMutationGenerationError(
            'CORRUPT',
            `Runtime mutation generation file '${path.basename(filePath)}' is invalid JSON: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

function readAnchor(anchorPath: string): RuntimeMutationGenerationAnchor {
    return parseAnchor(readJsonRecord(anchorPath), JOURNAL_ANCHOR_NAME);
}

function readState(statePath: string): RuntimeMutationGenerationState {
    return parseState(readJsonRecord(statePath), path.basename(statePath));
}

function oppositeSlot(slot: RuntimeMutationGenerationSlot): RuntimeMutationGenerationSlot {
    return slot === 'a' ? 'b' : 'a';
}

function anchorMatches(
    anchor: RuntimeMutationGenerationAnchor,
    head: RuntimeMutationGenerationHead,
    state: RuntimeMutationGenerationState
): boolean {
    return anchor.transition_sequence === state.transition_sequence
        && anchor.generation === state.generation
        && anchor.state_sha256 === state.state_sha256
        && anchor.head_sha256 === head.head_sha256;
}

function resolveAnchorCommittedState(
    paths: RuntimeMutationGenerationPaths,
    head: RuntimeMutationGenerationHead,
    headState: RuntimeMutationGenerationState
): RuntimeMutationGenerationState {
    try {
        if (headState.state_sha256 !== head.state_sha256) {
            throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation head does not match the active state.');
        }
        if (!anchorMatches(readAnchor(paths.anchorPath), head, headState)) {
            throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation anchor detected missing, stale, or rolled-back journal state.');
        }
        return headState;
    } catch (error: unknown) {
        const anchor = readAnchor(paths.anchorPath);
        const previous = readState(paths.slotPaths[oppositeSlot(head.active_slot)]);
        if (
            anchorMatches(anchor, createHead(previous), previous)
            && headState.transition_sequence === previous.transition_sequence + 1
        ) {
            // A retry can replace an unpublished slot before replacing its stale head.
            // Only the exactly anchored previous state remains authoritative here.
            assertValidTransition(previous, headState);
            return previous;
        }
        throw error;
    }
}

export function readCurrentState(paths: RuntimeMutationGenerationPaths): RuntimeMutationGenerationState {
    return readPublishedState(paths, true);
}

function readPublishedState(paths: RuntimeMutationGenerationPaths, retryPublication: boolean): RuntimeMutationGenerationState {
    assertJournalDirectory(paths.journalDirectory, false);
    const head = parseHead(readJsonRecord(paths.headPath), HEAD_FILE_NAME);
    if (head.active_slot !== slotForSequence(head.transition_sequence)) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation head slot does not match its sequence.');
    }
    const headState = readState(paths.slotPaths[head.active_slot]);
    if (headState.transition_sequence !== head.transition_sequence) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation head does not match the active state.');
    }
    // The complete initial journal can become visible just before its anchor moves outside the directory.
    const pending = head.transition_sequence === 0 && assertRegularJournalFile(paths.anchorPath, true) === null;
    let current: RuntimeMutationGenerationState;
    try {
        if (pending && assertRegularJournalFile(paths.slotPaths.b, true)) {
            throw new RuntimeMutationGenerationError('CORRUPT', 'Pending runtime mutation anchor does not belong to an initial journal.');
        }
        current = resolveAnchorCommittedState(
            pending ? { ...paths, anchorPath: path.join(paths.journalDirectory, JOURNAL_ANCHOR_NAME) } : paths, head, headState);
    } catch (error) {
        // The first writer may have moved the anchor between the two reads.
        if (retryPublication && pending && assertRegularJournalFile(paths.anchorPath, true)) return readPublishedState(paths, false);
        throw error;
    }
    const otherSlotPath = paths.slotPaths[oppositeSlot(slotForSequence(current.transition_sequence))];
    if (current.transition_sequence === 0) {
        assertInitialState(current);
        if (assertRegularJournalFile(otherSlotPath, true) === null) {
            return current;
        }
    }
    assertJournalSlotPairConsistency(current, readState(otherSlotPath));
    return current;
}

function serializeJson(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
}

function assertSafeJournalWriteTarget(filePath: string): void {
    assertRegularJournalFile(filePath, true);
}

export function persistState(paths: RuntimeMutationGenerationPaths, state: RuntimeMutationGenerationState): void {
    const slot = slotForSequence(state.transition_sequence);
    const statePath = paths.slotPaths[slot];
    const head = createHead(state);
    const stateContents = serializeJson(state);
    if (Buffer.byteLength(stateContents, 'utf8') > MAX_JOURNAL_FILE_BYTES) {
        throw new RuntimeMutationGenerationError('BUSY', 'Runtime mutation generation has reached its bounded journal capacity.');
    }
    assertSafeJournalWriteTarget(statePath);
    assertSafeJournalWriteTarget(paths.headPath);
    assertSafeJournalWriteTarget(paths.anchorPath);
    writeFileAtomically(statePath, stateContents, { encoding: 'utf8' });
    writeFileAtomically(paths.headPath, serializeJson(head), { encoding: 'utf8' });
    writeFileAtomically(paths.anchorPath, serializeJson(createAnchor(state, head)), { encoding: 'utf8' });
}

export function loadOrInitializeState(paths: RuntimeMutationGenerationPaths): RuntimeMutationGenerationState {
    assertJournalDirectory(paths.journalDirectory, true);
    if (!fs.existsSync(paths.journalDirectory)) {
        if (assertRegularJournalFile(paths.anchorPath, true) !== null) {
            throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation journal is missing while its monotonic anchor exists.');
        }
        const staging = fs.mkdtempSync(paths.journalDirectory + '.tmp-');
        try {
            persistState({
                ...paths,
                journalDirectory: staging,
                anchorPath: path.join(staging, JOURNAL_ANCHOR_NAME),
                headPath: path.join(staging, HEAD_FILE_NAME),
                slotPaths: { a: path.join(staging, SLOT_FILE_NAMES.a), b: path.join(staging, SLOT_FILE_NAMES.b) }
            }, createInitialState());
            fs.renameSync(staging, paths.journalDirectory);
        } catch (error) {
            fs.rmSync(staging, { recursive: true, force: true });
            throw error;
        }
    }
    const current = readCurrentState(paths);
    if (current.transition_sequence === 0 && assertRegularJournalFile(paths.anchorPath, true) === null) {
        fs.renameSync(path.join(paths.journalDirectory, JOURNAL_ANCHOR_NAME), paths.anchorPath);
    }
    return current;
}
