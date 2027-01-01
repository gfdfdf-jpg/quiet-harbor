import { types } from 'node:util';
import { InvocationFileObservationChangedError } from '../../core/invocation-file-observation';

export class ConcurrentReviewPublicationError extends Error {
    constructor() {
        super('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
}

export function isSnapshotContention(error: unknown): error is Error {
    return error instanceof Error && (error instanceof ConcurrentReviewPublicationError
        || error instanceof InvocationFileObservationChangedError
        || error.message === 'Review artifact read snapshot was invalidated by a concurrent review publication.'
        || error.message.startsWith('Task timeline snapshot changed while reading: ')
        || error.message.startsWith('Task timeline snapshot is unavailable: '));
}

/** A gate can add context to an observation failure. Do not evaluate user-supplied cause accessors. */
export function snapshotFailure(error: unknown): Error | null {
    for (let depth = 0; depth < 8 && types.isNativeError(error); depth++) {
        if (isSnapshotContention(error)) return error;
        error = Object.getOwnPropertyDescriptor(error, 'cause')?.value;
    }
    return null;
}

/** The caller must open fresh snapshots on every attempt and publish nothing inside read(). */
export function retrySnapshotRead<T>(read: () => T): T {
    for (let attempt = 0; ; attempt++) {
        try { return read(); }
        catch (error) {
            const contention = snapshotFailure(error);
            if (!contention) throw error;
            if (attempt >= 2) throw contention;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        }
    }
}
