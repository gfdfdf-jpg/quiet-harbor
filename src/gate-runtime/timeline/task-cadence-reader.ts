import * as fs from 'node:fs';
import * as path from 'node:path';
import { readInvocationPathObservation, observedInvocationValue } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { assertCanonicalTaskId } from '../../core/task-ids';
import { decodeClosedReviewEnvelope, readClosedReviewBytes, resolveClosedReviewAuthentication,
    type ClosedReviewAuthentication } from '../review/review-closed-cycle-auth';
import { ReviewCadenceWindowAccumulator } from '../review/review-cadence-window';
import { captureTaskTimelineReadSnapshotByteLength, readTaskTimelineFileMetadataSnapshot } from './task-timeline-read-snapshot';

export const CADENCE_WINDOW_LIMITS = Object.freeze({ maxBytes: 2 * 1024 * 1024, maxLines: 8192, maxEvents: 4096, maxParseAttempts: 8192 });
export const HEAD_LIMIT = 16 * 1024;

export function admissionHeader(event: Readonly<Record<string, unknown>>, taskId: string): boolean {
    return event.schema_version === 2 && event.event_source === 'task-events' && event.task_id === taskId
        && event.event_type === 'REVIEW_RECORDED' && event.actor === 'gate' && event.outcome === 'PASS';
}

export interface CadenceHead {
    schema_version: 1; purpose: 'head'; task_id: string; timeline_sha256: string; timeline_bytes: number;
    last_event_sha256: string | null; last_sequence: number;
}
const verifiedHead = Symbol('verified-cadence-head');
export interface VerifiedCadenceHead extends CadenceHead { readonly [verifiedHead]: true }

/** One constant-sized HMAC check in navigation; exact byte SHA is already captured by the timeline owner. */
export function verifyCadenceHead(auth: ClosedReviewAuthentication, taskId: string, timelineSha256: string,
    timelineBytes: number, certificate: Buffer): VerifiedCadenceHead {
    countNextStepWork('cadence_head_hmac_verify');
    const value = decodeClosedReviewEnvelope(auth, 'cadence', certificate);
    if (!isPlainRecord(value) || value.schema_version !== 1 || value.purpose !== 'head'
        || value.task_id !== taskId || value.timeline_sha256 !== timelineSha256
        || typeof value.timeline_bytes !== 'string' || !/^[0-9]{16}$/u.test(value.timeline_bytes)
        || Number(value.timeline_bytes) !== timelineBytes
        || (value.last_event_sha256 !== null && !/^[a-f0-9]{64}$/u.test(String(value.last_event_sha256)))
        || typeof value.last_sequence !== 'string' || !/^[0-9]{16}$/u.test(value.last_sequence)
        || !Number.isSafeInteger(Number(value.last_sequence)))
        throw new Error('Cadence head does not cover the current verified timeline.');
    return Object.freeze({ ...value, timeline_bytes: Number(value.timeline_bytes),
        last_sequence: Number(value.last_sequence), [verifiedHead]: true }) as unknown as VerifiedCadenceHead;
}

/** Called in the existing mandatory verification pass after a valid exact-head certificate was acquired. */
export function readCoveredReviewCadenceFailure(head: VerifiedCadenceHead,
    event: Readonly<Record<string, unknown>>): boolean | null {
    if (head[verifiedHead] !== true || !admissionHeader(event, head.task_id)) return null;
    const details = isPlainRecord(event.details) ? event.details : {};
    const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
    if (details.cadence_schema_version !== 1 || typeof details.cadence_failed !== 'boolean'
        || typeof details.cadence_admission !== 'string' || typeof integrity.event_sha256 !== 'string') return null;
    return details.cadence_failed;
}

export function taskCadenceHeadPath(timelinePath: string, taskId: string): string {
    return path.join(path.dirname(path.resolve(timelinePath)), assertCanonicalTaskId(taskId) + '.cadence-head.json');
}

export function enclosingAuthentication(timelinePath: string): ClosedReviewAuthentication | null {
    let current = path.dirname(path.resolve(timelinePath));
    while (true) {
        const git = path.join(current, '.git');
        try {
            const observed = readInvocationPathObservation(git);
            if (observed) observedInvocationValue(observed.stat); else fs.lstatSync(git);
            // An existing invalid closest .git/key must not select another ancestor's authority.
            try { return resolveClosedReviewAuthentication(current, false); }
            catch { return null; }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
    }
}

export function beginCadenceVerifiedPass(timelinePath: string, taskId: string): ReviewCadenceWindowAccumulator | null {
    try {
        const headPath = taskCadenceHeadPath(timelinePath, taskId);
        const bytes = readClosedReviewBytes(path.dirname(headPath), headPath, HEAD_LIMIT);
        if (!bytes) return null;
        const auth = enclosingAuthentication(timelinePath);
        const metadata = readTaskTimelineFileMetadataSnapshot(timelinePath);
        if (!auth || !metadata.valid || !metadata.exists || !metadata.sha256) return null;
        const head = verifyCadenceHead(auth, taskId, metadata.sha256,
            captureTaskTimelineReadSnapshotByteLength(timelinePath), bytes);
        return new ReviewCadenceWindowAccumulator(CADENCE_WINDOW_LIMITS,
            event => readCoveredReviewCadenceFailure(head, event));
    } catch { return null; }
}
