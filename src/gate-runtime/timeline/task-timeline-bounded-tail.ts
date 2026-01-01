import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    readBoundedJsonlTailBuffer,
    type BoundedJsonlTailLimits,
    type BoundedJsonlTailResult
} from '../../core/bounded-jsonl-tail';
import { completePathFileIdentitySync, lstatFileIdentitySync } from '../../core/file-stat';
import { isPathInside, sameSnapshotFileIdentity } from './snapshot-file-identity';
import {
    assertTaskTimelinePathMatchesTaskId,
    captureEventsRootBoundary,
    closeTaskTimelineDescriptor,
    hasExclusiveTimelineLink,
    hasTrustedWriteAuthority,
    isEventsRootBoundaryCurrent,
    MAX_TASK_TIMELINE_SNAPSHOT_BYTES,
    readTaskTimelineDescriptorRange,
    type TaskTimelineLocation
} from './task-timeline-file-authority';
import { isWindowsAclEvidenceUnavailable } from './windows-acl-batch';

function admitTimelineFile(timelinePath: string): fs.Stats {
    let identity: fs.Stats;
    try {
        identity = fs.lstatSync(timelinePath);
    } catch {
        throw new Error(`Task timeline snapshot is unavailable: ${timelinePath}`);
    }
    if (identity.size > MAX_TASK_TIMELINE_SNAPSHOT_BYTES) {
        throw new Error(
            `Task timeline exceeds the ${MAX_TASK_TIMELINE_SNAPSHOT_BYTES} byte read limit: ${timelinePath}`
        );
    }
    if (
        !identity.isFile()
        || identity.isSymbolicLink()
        || !hasExclusiveTimelineLink(identity)
        || !hasTrustedWriteAuthority(timelinePath, identity)
    ) {
        throw new Error(`Task timeline snapshot is unavailable: ${timelinePath}`);
    }
    return identity;
}

function readAuthenticatedTailBytes(
    location: TaskTimelineLocation,
    admittedIdentity: fs.Stats,
    maxBytes: number
): { content: Buffer; identity: fs.Stats } {
    const { timelinePath } = location;
    let fileDescriptor: number | null = null;
    try {
        const realPathBeforeRead = fs.realpathSync.native(timelinePath);
        if (!isPathInside(realPathBeforeRead, location.realEventsRoot)) {
            throw new Error(`Task timeline snapshot is unavailable: ${timelinePath}`);
        }
        const beforeRead = completePathFileIdentitySync(timelinePath, admittedIdentity);
        fileDescriptor = fs.openSync(timelinePath, 'r');
        const descriptorBeforeRead = fs.fstatSync(fileDescriptor);
        if (
            !sameSnapshotFileIdentity(beforeRead, descriptorBeforeRead)
            || !hasExclusiveTimelineLink(descriptorBeforeRead)
            || !hasTrustedWriteAuthority(timelinePath, descriptorBeforeRead)
        ) {
            throw new Error(`Task timeline snapshot changed while reading: ${timelinePath}`);
        }
        const bytesRead = Math.min(descriptorBeforeRead.size, maxBytes);
        const start = descriptorBeforeRead.size - bytesRead;
        const content = readTaskTimelineDescriptorRange(fileDescriptor, start, bytesRead);
        const descriptorAfterRead = fs.fstatSync(fileDescriptor);
        const afterRead = lstatFileIdentitySync(timelinePath);
        const realPathAfterRead = fs.realpathSync.native(timelinePath);
        if (
            !content
            || !sameSnapshotFileIdentity(descriptorBeforeRead, descriptorAfterRead)
            || !sameSnapshotFileIdentity(descriptorAfterRead, afterRead)
            || afterRead.isSymbolicLink()
            || !hasExclusiveTimelineLink(descriptorAfterRead)
            || !hasExclusiveTimelineLink(afterRead)
            || !hasTrustedWriteAuthority(timelinePath, descriptorAfterRead)
            || !hasTrustedWriteAuthority(timelinePath, afterRead)
            || !isEventsRootBoundaryCurrent(location)
            || !isPathInside(realPathAfterRead, location.realEventsRoot)
        ) {
            throw new Error(`Task timeline snapshot changed while reading: ${timelinePath}`);
        }
        return { content, identity: afterRead };
    } finally {
        closeTaskTimelineDescriptor(fileDescriptor);
    }
}

function assertTailUnchangedAfterParse(location: TaskTimelineLocation, authenticatedIdentity: fs.Stats): void {
    const { timelinePath } = location;
    try {
        const afterParse = lstatFileIdentitySync(timelinePath);
        const realPathAfterParse = fs.realpathSync.native(timelinePath);
        if (
            !sameSnapshotFileIdentity(authenticatedIdentity, afterParse)
            || afterParse.isSymbolicLink()
            || !hasExclusiveTimelineLink(afterParse)
            || !hasTrustedWriteAuthority(timelinePath, afterParse)
            || !isEventsRootBoundaryCurrent(location)
            || !isPathInside(realPathAfterParse, location.realEventsRoot)
        ) {
            throw new Error(`Task timeline snapshot changed while reading: ${timelinePath}`);
        }
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        if (error instanceof Error && error.message.includes('snapshot changed while reading')) {
            throw error;
        }
        throw new Error(`Task timeline snapshot changed while reading: ${timelinePath}`);
    }
}

/** Reads the tail once without an active snapshot. */
export function readAuthenticatedTaskTimelineBoundedJsonlTail<T>(
    filePath: string,
    limits: BoundedJsonlTailLimits
): BoundedJsonlTailResult<T> {
    const timelinePath = path.resolve(filePath);
    const taskId = path.basename(timelinePath, path.extname(timelinePath));
    assertTaskTimelinePathMatchesTaskId(timelinePath, taskId);
    const location = { ...captureEventsRootBoundary(path.dirname(timelinePath), false, timelinePath), timelinePath };
    const { content, identity } = readAuthenticatedTailBytes(location, admitTimelineFile(timelinePath), limits.maxBytes);
    const result = readBoundedJsonlTailBuffer<T>(content, identity.size, limits);
    assertTailUnchangedAfterParse(location, identity);
    return result;
}
