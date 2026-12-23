import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { bindContainedDestination, assertContainedDestination, writeContainedFile } from '../../core/contained-filesystem';
import { readTransactionBytes } from '../../core/file-transaction-journal';
import { countNextStepWork } from '../../core/next-step-measurement';
import { readClosedReviewBytes, type ClosedReviewAuthentication } from '../review/review-closed-cycle-auth';
import { advanceCadenceHead, bootstrapCadenceHead, verifyCadenceHead } from '../review/review-cadence-admission';
import { captureTaskTimelineReadSnapshotByteLength, readTaskTimelineFileMetadataSnapshot,
    assertTaskTimelineAppendPrecondition } from './task-timeline-read-snapshot';
import { enclosingAuthentication, HEAD_LIMIT, taskCadenceHeadPath } from './task-cadence-reader';
export { beginCadenceVerifiedPass, CADENCE_WINDOW_LIMITS, taskCadenceHeadPath } from './task-cadence-reader';

const EMPTY_SHA = createHash('sha256').digest('hex');
const digest = (bytes: Buffer | null): string | null => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');

export interface CadenceAppendPublication {
    readonly auth: ClosedReviewAuthentication;
    readonly timelinePath: string;
    readonly taskId: string;
    readonly headPath: string;
    readonly previousFile: Buffer | null;
    readonly previousCertificate: Buffer;
    readonly beforeSha256: string;
    readonly beforeBytes: number;
    readonly appendedEvent: Readonly<Record<string, unknown>>;
}

/** Runs only inside the native task append lock; absent auth preserves the legacy append path. */
export function prepareCadenceAppend(timelinePath: string, taskId: string,
    appendedEvent: Readonly<Record<string, unknown>>): CadenceAppendPublication | null {
    try {
        const auth = enclosingAuthentication(timelinePath);
        if (!auth) return null;
        const headPath = taskCadenceHeadPath(timelinePath, taskId);
        const previousFile = readClosedReviewBytes(path.dirname(headPath), headPath, HEAD_LIMIT);
        const metadata = readTaskTimelineFileMetadataSnapshot(timelinePath);
        if (!metadata.valid) return null;
        const beforeSha256 = metadata.sha256 || EMPTY_SHA;
        const beforeBytes = captureTaskTimelineReadSnapshotByteLength(timelinePath);
        let previousCertificate = previousFile;
        try {
            if (!previousCertificate) throw new Error('No cadence head.');
            verifyCadenceHead(auth, taskId, beforeSha256, beforeBytes, previousCertificate);
        } catch {
            previousCertificate = bootstrapCadenceHead(auth, taskId, timelinePath);
        }
        return { auth, timelinePath, taskId, headPath, previousFile, previousCertificate,
            beforeSha256, beforeBytes, appendedEvent };
    } catch { return null; } // Invalid present proofs never become a new signed head.
}

/** Head publication is derived-index work AFTER the canonical append; rollback never truncates the timeline. */
export function commitCadenceAppend(publication: CadenceAppendPublication | null): void {
    if (!publication) return;
    const metadata = readTaskTimelineFileMetadataSnapshot(publication.timelinePath);
    if (!metadata.valid || !metadata.exists || !metadata.sha256) throw new Error('Cadence append snapshot is unavailable.');
    const next = advanceCadenceHead(publication.auth, publication.taskId, publication.previousCertificate, {
        beforeSha256: publication.beforeSha256, beforeBytes: publication.beforeBytes,
        afterSha256: metadata.sha256, afterBytes: captureTaskTimelineReadSnapshotByteLength(publication.timelinePath),
        appendedEvent: publication.appendedEvent
    });
    assertTaskTimelineAppendPrecondition(publication.timelinePath);
    const root = path.dirname(publication.headPath);
    try {
        writeContainedFile(root, publication.headPath, next);
        countNextStepWork('cadence_head_published');
    } catch (error) {
        try {
            const current = readTransactionBytes(root, publication.headPath, HEAD_LIMIT);
            if (digest(current) === digest(next)) {
                if (publication.previousFile !== null) writeContainedFile(root, publication.headPath, publication.previousFile);
                else {
                    const binding = bindContainedDestination(root, publication.headPath);
                    assertContainedDestination(binding);
                    fs.unlinkSync(publication.headPath);
                }
            } else if (digest(current) !== digest(publication.previousFile)) {
                throw new Error('Cadence head changed during publication rollback.');
            }
        } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], 'Cadence head publication and rollback failed.');
        }
        throw error;
    }
}
