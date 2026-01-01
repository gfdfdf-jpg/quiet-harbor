import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    createTransitionState,
    MAX_ACTIVE_MUTATIONS,
    RuntimeMutationGenerationError,
    type RuntimeMutationGenerationState
} from './runtime-mutation-journal-records';
import {
    getRuntimeMutationGenerationPaths,
    loadOrInitializeState,
    persistState,
    readCurrentState,
    type RuntimeMutationGenerationPaths
} from './runtime-mutation-journal-storage';
import { captureRuntimeMutationOwnerIdentity, createRuntimeMutationOwnerProbe } from './runtime-mutation-owner';
import { withFilesystemLock } from './timeline/task-events-locking';

export { RuntimeMutationGenerationError };

export interface RuntimeMutationGenerationTicket {
    orchestrator_root: string;
    mutation_id: string;
    mutation_kind: string;
}

export interface RuntimeMutationGenerationSnapshot {
    schema_version: 1;
    generation: number;
    transition_sequence: number;
    state_sha256: string;
}

function pathSegmentEquals(left: string, right: string): boolean {
    return process.platform === 'win32'
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
}

export function resolveOrchestratorRootFromRuntimePath(
    targetPath: string,
    runtimeSubtreeName: string
): string | null {
    const expectedSubtree = runtimeSubtreeName.trim();
    if (!expectedSubtree || expectedSubtree.includes('/') || expectedSubtree.includes('\\')) {
        throw new Error('runtimeSubtreeName must be one path segment.');
    }

    let cursor = path.dirname(path.resolve(targetPath));
    while (true) {
        const parent = path.dirname(cursor);
        if (
            pathSegmentEquals(path.basename(cursor), expectedSubtree)
            && pathSegmentEquals(path.basename(parent), 'runtime')
        ) {
            return path.dirname(parent);
        }
        if (parent === cursor) {
            return null;
        }
        cursor = parent;
    }
}

function withGenerationMutationLock<T>(orchestratorRoot: string, callback: (paths: RuntimeMutationGenerationPaths) => T): T {
    const paths = getRuntimeMutationGenerationPaths(orchestratorRoot);
    fs.mkdirSync(paths.runtimeRoot, { recursive: true });
    const { result } = withFilesystemLock(paths.lockPath, {
        timeoutMs: 30_000,
        retryMs: 2,
        ownerLabel: 'runtime-mutation-generation'
    }, () => callback(paths));
    return result;
}

function toSnapshot(state: RuntimeMutationGenerationState): RuntimeMutationGenerationSnapshot {
    return {
        schema_version: 1,
        generation: state.generation,
        transition_sequence: state.transition_sequence,
        state_sha256: state.state_sha256
    };
}

export function readRuntimeMutationGeneration(orchestratorRoot: string): RuntimeMutationGenerationSnapshot {
    const paths = getRuntimeMutationGenerationPaths(orchestratorRoot);
    const state = readCurrentState(paths);
    if (state.active_mutations.length > 0) {
        throw new RuntimeMutationGenerationError(
            'BUSY',
            `Runtime mutation generation has ${state.active_mutations.length} uncommitted mutation(s).`
        );
    }
    return toSnapshot(state);
}

function recoverProvenDeadMutations(
    paths: RuntimeMutationGenerationPaths,
    initial: RuntimeMutationGenerationState
): RuntimeMutationGenerationState {
    if (initial.active_mutations.length === 0) return initial;
    const inspectOwner = createRuntimeMutationOwnerProbe();
    let previous = initial;
    for (const intent of initial.active_mutations) {
        if (inspectOwner(intent.owner ?? null) !== 'dead') continue;
        // The owner may have persisted canonical bytes before exiting; invalidate derived caches.
        const next = createTransitionState(previous, {
            type: 'COMMIT',
            mutation_id: intent.mutation_id,
            mutation_kind: intent.mutation_kind
        }, previous.active_mutations.filter((entry) => entry.mutation_id !== intent.mutation_id), previous.generation + 1);
        persistState(paths, next);
        previous = next;
    }
    return previous;
}

/**
 * Opens a ticket before canonical runtime files change. While any ticket is open, readRuntimeMutationGeneration throws
 * BUSY, so commit or abort every ticket. The next begin settles, as a commit, only tickets whose owner process is
 * proven dead.
 */
export function beginRuntimeMutationGeneration(
    orchestratorRoot: string,
    mutationKind: string
): RuntimeMutationGenerationTicket {
    const normalizedMutationKind = mutationKind.trim();
    if (!normalizedMutationKind) {
        throw new Error('mutationKind is required.');
    }
    const resolvedOrchestratorRoot = path.resolve(orchestratorRoot);
    const mutationId = crypto.randomUUID();
    withGenerationMutationLock(resolvedOrchestratorRoot, (paths) => {
        const previous = recoverProvenDeadMutations(paths, loadOrInitializeState(paths));
        if (previous.active_mutations.length >= MAX_ACTIVE_MUTATIONS) {
            throw new RuntimeMutationGenerationError('BUSY', 'Runtime mutation generation has too many active mutations.');
        }
        // A legacy parent must still be able to read both slots when its new-runtime child returns.
        const legacyWriterActive = previous.active_mutations.some((intent) => !Object.prototype.hasOwnProperty.call(intent, 'owner'));
        const next = createTransitionState(previous, {
            type: 'BEGIN',
            mutation_id: mutationId,
            mutation_kind: normalizedMutationKind
        }, [...previous.active_mutations, {
            mutation_id: mutationId,
            mutation_kind: normalizedMutationKind,
            started_at_utc: new Date().toISOString(),
            ...(legacyWriterActive ? {} : { owner: captureRuntimeMutationOwnerIdentity() })
        }], previous.generation);
        persistState(paths, next);
    });
    return {
        orchestrator_root: resolvedOrchestratorRoot,
        mutation_id: mutationId,
        mutation_kind: normalizedMutationKind
    };
}

function settleRuntimeMutationGeneration(
    ticket: RuntimeMutationGenerationTicket,
    transitionType: 'COMMIT' | 'ABORT'
): RuntimeMutationGenerationSnapshot {
    return withGenerationMutationLock(ticket.orchestrator_root, (paths) => {
        const previous = loadOrInitializeState(paths);
        const activeMutation = previous.active_mutations.find((entry) => entry.mutation_id === ticket.mutation_id);
        if (
            !activeMutation
            && previous.transition.type === transitionType
            && previous.transition.mutation_id === ticket.mutation_id
            && previous.transition.mutation_kind === ticket.mutation_kind
        ) {
            // Only the latest anchor-committed settlement can acknowledge a repeated ticket.
            return toSnapshot(previous);
        }
        if (!activeMutation || activeMutation.mutation_kind !== ticket.mutation_kind) {
            throw new RuntimeMutationGenerationError('CORRUPT', `Runtime mutation ticket '${ticket.mutation_id}' is not active.`);
        }
        const next = createTransitionState(previous, {
            type: transitionType,
            mutation_id: ticket.mutation_id,
            mutation_kind: ticket.mutation_kind
        }, previous.active_mutations.filter((entry) => entry.mutation_id !== ticket.mutation_id),
        transitionType === 'COMMIT' ? previous.generation + 1 : previous.generation);
        persistState(paths, next);
        return toSnapshot(next);
    });
}

/**
 * Closes the ticket, advances the generation and schedules the derived SQLite catalog refresh; a scheduling failure is
 * only a stderr warning. Repeating a settlement is safe only while it is
 * the latest transition; after another begin or settlement it throws CORRUPT.
 */
export function commitRuntimeMutationGeneration(
    ticket: RuntimeMutationGenerationTicket
): RuntimeMutationGenerationSnapshot {
    const snapshot = settleRuntimeMutationGeneration(ticket, 'COMMIT');
    try {
        const scheduler = require('../runtime/sqlite-catalog/sqlite-catalog-reconciliation') as {
            scheduleDerivedSqliteCatalogReconciliation(repoRoot: string): void;
        };
        scheduler.scheduleDerivedSqliteCatalogReconciliation(ticket.orchestrator_root);
    } catch (error: unknown) {
        const diagnostic = (error instanceof Error ? error.message : String(error))
            .replace(/\s+/gu, ' ')
            .trim()
            .slice(0, 512);
        process.stderr.write(
            `WARNING: Canonical mutation committed but derived SQLite catalog scheduling failed: `
            + `${diagnostic || 'unknown projection error'}\n`
        );
    }
    return snapshot;
}

/** Closes the ticket without advancing the generation. Use it only when canonical files are unchanged or fully restored. */
export function abortRuntimeMutationGeneration(
    ticket: RuntimeMutationGenerationTicket
): RuntimeMutationGenerationSnapshot {
    return settleRuntimeMutationGeneration(ticket, 'ABORT');
}

export function withRuntimeMutationGeneration<T>(
    orchestratorRoot: string,
    mutationKind: string,
    callback: () => T
): T {
    const ticket = beginRuntimeMutationGeneration(orchestratorRoot, mutationKind);
    let callbackCompleted = false;
    try {
        const result = callback();
        callbackCompleted = true;
        commitRuntimeMutationGeneration(ticket);
        return result;
    } catch (error: unknown) {
        if (!callbackCompleted) {
            try {
                abortRuntimeMutationGeneration(ticket);
            } catch {
                // A journal settlement failure is intentionally left fail-closed.
            }
        }
        throw error;
    }
}

/** Resolve the existing lazy dependency without scheduling work or changing mutation state. */
export function prepareRuntimeMutationGenerationCode(): void {
    require('../runtime/sqlite-catalog/sqlite-catalog-reconciliation');
}
