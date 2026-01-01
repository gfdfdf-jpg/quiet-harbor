import * as crypto from 'node:crypto';

import { parseRuntimeMutationOwnerIdentity, type RuntimeMutationOwnerIdentity } from './runtime-mutation-owner';

const JOURNAL_SCHEMA_VERSION = 1;
export const MAX_ACTIVE_MUTATIONS = 4096;

export type RuntimeMutationGenerationSlot = 'a' | 'b';
type RuntimeMutationTransitionType = 'INITIALIZE' | 'BEGIN' | 'COMMIT' | 'ABORT';

export interface RuntimeMutationIntent {
    mutation_id: string;
    mutation_kind: string;
    started_at_utc: string;
    owner?: RuntimeMutationOwnerIdentity | null;
}

interface RuntimeMutationTransition {
    type: RuntimeMutationTransitionType;
    mutation_id: string | null;
    mutation_kind: string | null;
}

export interface RuntimeMutationGenerationState {
    schema_version: 1;
    transition_sequence: number;
    generation: number;
    active_mutations: RuntimeMutationIntent[];
    transitioned_at_utc: string;
    transition: RuntimeMutationTransition;
    previous_state_sha256: string | null;
    state_sha256: string;
}

export interface RuntimeMutationGenerationHead {
    schema_version: 1;
    active_slot: RuntimeMutationGenerationSlot;
    transition_sequence: number;
    state_sha256: string;
    head_sha256: string;
}

export interface RuntimeMutationGenerationAnchor {
    schema_version: 1;
    transition_sequence: number;
    generation: number;
    state_sha256: string;
    head_sha256: string;
    anchor_sha256: string;
}

export class RuntimeMutationGenerationError extends Error {
    readonly code: 'MISSING' | 'CORRUPT' | 'BUSY';

    constructor(code: RuntimeMutationGenerationError['code'], message: string) {
        super(message);
        this.name = 'RuntimeMutationGenerationError';
        this.code = code;
    }
}

function sha256(value: string): string {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertExactKeys(value: Record<string, unknown>, expectedKeys: readonly string[], subject: string): void {
    const actualKeys = Object.keys(value).sort();
    const normalizedExpected = [...expectedKeys].sort();
    if (JSON.stringify(actualKeys) !== JSON.stringify(normalizedExpected)) {
        throw new RuntimeMutationGenerationError('CORRUPT', `${subject} has an unexpected shape.`);
    }
}

function assertNonNegativeSafeInteger(value: unknown, subject: string): asserts value is number {
    if (!Number.isSafeInteger(value) || Number(value) < 0) {
        throw new RuntimeMutationGenerationError('CORRUPT', `${subject} must be a non-negative safe integer.`);
    }
}

function assertSha256OrNull(value: unknown, subject: string): asserts value is string | null {
    if (value !== null && (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value))) {
        throw new RuntimeMutationGenerationError('CORRUPT', `${subject} must be null or a lowercase SHA-256 digest.`);
    }
}

function assertNonEmptyString(value: unknown, subject: string): asserts value is string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new RuntimeMutationGenerationError('CORRUPT', `${subject} must be a non-empty string.`);
    }
}

function buildStateHash(state: Omit<RuntimeMutationGenerationState, 'state_sha256'>): string {
    return sha256(JSON.stringify(state));
}

function buildHeadHash(head: Omit<RuntimeMutationGenerationHead, 'head_sha256'>): string {
    return sha256(JSON.stringify(head));
}

function buildAnchorHash(anchor: Omit<RuntimeMutationGenerationAnchor, 'anchor_sha256'>): string {
    return sha256(JSON.stringify(anchor));
}

function parseMutationIntent(value: unknown, index: number): RuntimeMutationIntent {
    if (!isRecord(value)) {
        throw new RuntimeMutationGenerationError('CORRUPT', `active_mutations[${index}] must be an object.`);
    }
    const hasOwner = Object.prototype.hasOwnProperty.call(value, 'owner');
    assertExactKeys(value, ['mutation_id', 'mutation_kind', 'started_at_utc', ...(hasOwner ? ['owner'] : [])], `active_mutations[${index}]`);
    assertNonEmptyString(value.mutation_id, `active_mutations[${index}].mutation_id`);
    assertNonEmptyString(value.mutation_kind, `active_mutations[${index}].mutation_kind`);
    assertNonEmptyString(value.started_at_utc, `active_mutations[${index}].started_at_utc`);
    const parsed: RuntimeMutationIntent = {
        mutation_id: value.mutation_id,
        mutation_kind: value.mutation_kind,
        started_at_utc: value.started_at_utc
    };
    if (hasOwner) {
        try {
            parsed.owner = parseRuntimeMutationOwnerIdentity(value.owner);
        } catch (error: unknown) {
            throw new RuntimeMutationGenerationError('CORRUPT', `active_mutations[${index}].owner is invalid: ${String(error)}`);
        }
    }
    return parsed;
}

function parseTransition(value: unknown): RuntimeMutationTransition {
    if (!isRecord(value)) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'transition must be an object.');
    }
    assertExactKeys(value, ['type', 'mutation_id', 'mutation_kind'], 'transition');
    if (!['INITIALIZE', 'BEGIN', 'COMMIT', 'ABORT'].includes(String(value.type))) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'transition.type is invalid.');
    }
    if (value.mutation_id !== null) {
        assertNonEmptyString(value.mutation_id, 'transition.mutation_id');
    }
    if (value.mutation_kind !== null) {
        assertNonEmptyString(value.mutation_kind, 'transition.mutation_kind');
    }
    return {
        type: value.type as RuntimeMutationTransitionType,
        mutation_id: value.mutation_id,
        mutation_kind: value.mutation_kind
    };
}

export function parseState(value: Record<string, unknown>, fileName: string): RuntimeMutationGenerationState {
    assertExactKeys(value, [
        'schema_version',
        'transition_sequence',
        'generation',
        'active_mutations',
        'transitioned_at_utc',
        'transition',
        'previous_state_sha256',
        'state_sha256'
    ], fileName);
    if (value.schema_version !== JOURNAL_SCHEMA_VERSION) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation state schema version is unsupported.');
    }
    assertNonNegativeSafeInteger(value.transition_sequence, 'transition_sequence');
    assertNonNegativeSafeInteger(value.generation, 'generation');
    if (!Array.isArray(value.active_mutations) || value.active_mutations.length > MAX_ACTIVE_MUTATIONS) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'active_mutations must be a bounded array.');
    }
    assertNonEmptyString(value.transitioned_at_utc, 'transitioned_at_utc');
    assertSha256OrNull(value.previous_state_sha256, 'previous_state_sha256');
    assertSha256OrNull(value.state_sha256, 'state_sha256');
    if (value.state_sha256 === null) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'state_sha256 cannot be null.');
    }
    const activeMutations = value.active_mutations.map(parseMutationIntent);
    const activeMutationIds = activeMutations.map((entry) => entry.mutation_id);
    if (new Set(activeMutationIds).size !== activeMutationIds.length) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'active_mutations contains duplicate mutation IDs.');
    }
    if (JSON.stringify(activeMutationIds) !== JSON.stringify([...activeMutationIds].sort())) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'active_mutations must be ordered by mutation ID.');
    }
    const parsed: RuntimeMutationGenerationState = {
        schema_version: 1,
        transition_sequence: value.transition_sequence,
        generation: value.generation,
        active_mutations: activeMutations,
        transitioned_at_utc: value.transitioned_at_utc,
        transition: parseTransition(value.transition),
        previous_state_sha256: value.previous_state_sha256,
        state_sha256: value.state_sha256
    };
    const { state_sha256: expectedHash, ...hashInput } = parsed;
    if (buildStateHash(hashInput) !== expectedHash) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation state integrity check failed.');
    }
    return parsed;
}

export function parseHead(value: Record<string, unknown>, fileName: string): RuntimeMutationGenerationHead {
    assertExactKeys(value, ['schema_version', 'active_slot', 'transition_sequence', 'state_sha256', 'head_sha256'], fileName);
    if (value.schema_version !== JOURNAL_SCHEMA_VERSION || (value.active_slot !== 'a' && value.active_slot !== 'b')) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation head schema or slot is invalid.');
    }
    assertNonNegativeSafeInteger(value.transition_sequence, 'head.transition_sequence');
    assertSha256OrNull(value.state_sha256, 'head.state_sha256');
    assertSha256OrNull(value.head_sha256, 'head.head_sha256');
    if (value.state_sha256 === null || value.head_sha256 === null) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation head hashes cannot be null.');
    }
    const parsed: RuntimeMutationGenerationHead = {
        schema_version: 1,
        active_slot: value.active_slot,
        transition_sequence: value.transition_sequence,
        state_sha256: value.state_sha256,
        head_sha256: value.head_sha256
    };
    const { head_sha256: expectedHash, ...hashInput } = parsed;
    if (buildHeadHash(hashInput) !== expectedHash) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation head integrity check failed.');
    }
    return parsed;
}

export function parseAnchor(value: Record<string, unknown>, fileName: string): RuntimeMutationGenerationAnchor {
    assertExactKeys(value, [
        'schema_version',
        'transition_sequence',
        'generation',
        'state_sha256',
        'head_sha256',
        'anchor_sha256'
    ], fileName);
    if (value.schema_version !== JOURNAL_SCHEMA_VERSION) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation anchor schema version is unsupported.');
    }
    assertNonNegativeSafeInteger(value.transition_sequence, 'anchor.transition_sequence');
    assertNonNegativeSafeInteger(value.generation, 'anchor.generation');
    assertSha256OrNull(value.state_sha256, 'anchor.state_sha256');
    assertSha256OrNull(value.head_sha256, 'anchor.head_sha256');
    assertSha256OrNull(value.anchor_sha256, 'anchor.anchor_sha256');
    if (value.state_sha256 === null || value.head_sha256 === null || value.anchor_sha256 === null) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation anchor hashes cannot be null.');
    }
    const parsed: RuntimeMutationGenerationAnchor = {
        schema_version: 1,
        transition_sequence: value.transition_sequence,
        generation: value.generation,
        state_sha256: value.state_sha256,
        head_sha256: value.head_sha256,
        anchor_sha256: value.anchor_sha256
    };
    const { anchor_sha256: expectedHash, ...hashInput } = parsed;
    if (buildAnchorHash(hashInput) !== expectedHash) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation anchor integrity check failed.');
    }
    return parsed;
}

export function slotForSequence(sequence: number): RuntimeMutationGenerationSlot {
    return sequence % 2 === 0 ? 'a' : 'b';
}

export function createInitialState(): RuntimeMutationGenerationState {
    const hashInput: Omit<RuntimeMutationGenerationState, 'state_sha256'> = {
        schema_version: 1,
        transition_sequence: 0,
        generation: 0,
        active_mutations: [],
        transitioned_at_utc: new Date().toISOString(),
        transition: {
            type: 'INITIALIZE',
            mutation_id: null,
            mutation_kind: null
        },
        previous_state_sha256: null
    };
    return {
        ...hashInput,
        state_sha256: buildStateHash(hashInput)
    };
}

export function createHead(state: RuntimeMutationGenerationState): RuntimeMutationGenerationHead {
    const hashInput: Omit<RuntimeMutationGenerationHead, 'head_sha256'> = {
        schema_version: 1,
        active_slot: slotForSequence(state.transition_sequence),
        transition_sequence: state.transition_sequence,
        state_sha256: state.state_sha256
    };
    return {
        ...hashInput,
        head_sha256: buildHeadHash(hashInput)
    };
}

export function createAnchor(
    state: RuntimeMutationGenerationState,
    head: RuntimeMutationGenerationHead
): RuntimeMutationGenerationAnchor {
    const hashInput: Omit<RuntimeMutationGenerationAnchor, 'anchor_sha256'> = {
        schema_version: 1,
        transition_sequence: state.transition_sequence,
        generation: state.generation,
        state_sha256: state.state_sha256,
        head_sha256: head.head_sha256
    };
    return {
        ...hashInput,
        anchor_sha256: buildAnchorHash(hashInput)
    };
}

export function createTransitionState(
    previous: RuntimeMutationGenerationState,
    transition: RuntimeMutationTransition,
    activeMutations: RuntimeMutationIntent[],
    generation: number
): RuntimeMutationGenerationState {
    const hashInput: Omit<RuntimeMutationGenerationState, 'state_sha256'> = {
        schema_version: 1,
        transition_sequence: previous.transition_sequence + 1,
        generation,
        active_mutations: [...activeMutations].sort((left, right) => left.mutation_id.localeCompare(right.mutation_id)),
        transitioned_at_utc: new Date().toISOString(),
        transition,
        previous_state_sha256: previous.state_sha256
    };
    return {
        ...hashInput,
        state_sha256: buildStateHash(hashInput)
    };
}
