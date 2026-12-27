import {
    RuntimeMutationGenerationError,
    type RuntimeMutationGenerationState,
    type RuntimeMutationIntent
} from './runtime-mutation-journal-records';

export function assertInitialState(state: RuntimeMutationGenerationState): void {
    if (
        state.generation !== 0
        || state.active_mutations.length !== 0
        || state.previous_state_sha256 !== null
        || state.transition.type !== 'INITIALIZE'
        || state.transition.mutation_id !== null
        || state.transition.mutation_kind !== null
    ) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Initial runtime mutation generation state is invalid.');
    }
}

function activeMutationMap(state: RuntimeMutationGenerationState): Map<string, RuntimeMutationIntent> {
    return new Map(state.active_mutations.map((entry) => [entry.mutation_id, entry]));
}

function assertUnchangedMutationEntries(
    previous: Map<string, RuntimeMutationIntent>,
    current: Map<string, RuntimeMutationIntent>,
    excludedMutationId: string
): void {
    for (const [mutationId, entry] of previous) {
        if (mutationId === excludedMutationId) {
            continue;
        }
        if (JSON.stringify(current.get(mutationId)) !== JSON.stringify(entry)) {
            throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation generation active intent set changed unexpectedly.');
        }
    }
}

export function assertValidTransition(previous: RuntimeMutationGenerationState, current: RuntimeMutationGenerationState): void {
    if (current.transition_sequence !== previous.transition_sequence + 1) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation transition sequence is discontinuous or rolled back.');
    }
    if (current.previous_state_sha256 !== previous.state_sha256) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation state hash chain is discontinuous or rolled back.');
    }
    const transition = current.transition;
    if (transition.type === 'INITIALIZE' || transition.mutation_id === null || transition.mutation_kind === null) {
        throw new RuntimeMutationGenerationError('CORRUPT', 'Non-initial runtime mutation transition metadata is incomplete.');
    }
    const previousEntries = activeMutationMap(previous);
    const currentEntries = activeMutationMap(current);
    if (transition.type === 'BEGIN') {
        if (
            current.generation !== previous.generation
            || previousEntries.has(transition.mutation_id)
            || currentEntries.size !== previousEntries.size + 1
            || currentEntries.get(transition.mutation_id)?.mutation_kind !== transition.mutation_kind
        ) {
            throw new RuntimeMutationGenerationError('CORRUPT', 'Runtime mutation BEGIN transition is inconsistent.');
        }
        assertUnchangedMutationEntries(previousEntries, currentEntries, transition.mutation_id);
        return;
    }
    if (
        !previousEntries.has(transition.mutation_id)
        || currentEntries.has(transition.mutation_id)
        || currentEntries.size !== previousEntries.size - 1
        || previousEntries.get(transition.mutation_id)?.mutation_kind !== transition.mutation_kind
    ) {
        throw new RuntimeMutationGenerationError('CORRUPT', `Runtime mutation ${transition.type} transition is inconsistent.`);
    }
    assertUnchangedMutationEntries(previousEntries, currentEntries, transition.mutation_id);
    const expectedGeneration = transition.type === 'COMMIT'
        ? previous.generation + 1
        : previous.generation;
    if (current.generation !== expectedGeneration) {
        throw new RuntimeMutationGenerationError('CORRUPT', `Runtime mutation ${transition.type} generation is inconsistent.`);
    }
}

export function assertJournalSlotPairConsistency(
    current: RuntimeMutationGenerationState,
    other: RuntimeMutationGenerationState
): void {
    if (other.transition_sequence === current.transition_sequence - 1) {
        assertValidTransition(other, current);
        return;
    }
    if (other.transition_sequence === current.transition_sequence + 1) {
        // An unpublished transition is validated against the anchor's state, never adopted as authority.
        assertValidTransition(current, other);
        return;
    }
    throw new RuntimeMutationGenerationError(
        'CORRUPT',
        'Runtime mutation transition sequence is discontinuous or rolled back.'
    );
}
