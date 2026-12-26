import { createHash, type Hash } from 'node:crypto';
import * as fs from 'node:fs';
import { completePathFileIdentitySync, lstatFileIdentitySync } from '../../core/file-stat';
import { countNextStepTimelineBytes, countNextStepWork } from '../../core/next-step-measurement';
import { isMissingPathError, isPathInside, sameSnapshotFileIdentity } from './snapshot-file-identity';
import {
    closeTaskTimelineDescriptor,
    hasExclusiveTimelineLink,
    hasTrustedWriteAuthority,
    isEventsRootBoundaryCurrent,
    MAX_TASK_TIMELINE_SNAPSHOT_BYTES,
    readTaskTimelineDescriptorRange,
    type TaskTimelineLocation
} from './task-timeline-file-authority';
import { isWindowsAclEvidenceUnavailable } from './windows-acl-batch';

type TimelineSnapshotState = 'valid' | 'missing' | 'invalid';

export interface CachedTaskTimelineRead {
    state: TimelineSnapshotState;
    identity: fs.Stats | null;
    content: Buffer | null;
    text: string | null;
    sha256: string | null;
    sha256State: Hash | null;
    memoizedValues: Map<symbol, Map<string, unknown>>;
}

function createCachedReadWithoutContent(state: 'missing' | 'invalid'): CachedTaskTimelineRead {
    return {
        state,
        identity: null,
        content: null,
        text: null,
        sha256: null,
        sha256State: null,
        memoizedValues: new Map()
    };
}

function invalidateCachedRead(cachedRead: CachedTaskTimelineRead): void {
    cachedRead.state = 'invalid';
    cachedRead.identity = null;
    cachedRead.content = null;
    cachedRead.text = null;
    cachedRead.sha256 = null;
    cachedRead.sha256State = null;
    cachedRead.memoizedValues.clear();
}

export function failChangedSnapshot(cachedRead: CachedTaskTimelineRead, timelinePath: string): never {
    invalidateCachedRead(cachedRead);
    throw new Error(`Task timeline snapshot changed while reading: ${timelinePath}`);
}

export function captureTaskTimelineRead(location: TaskTimelineLocation): CachedTaskTimelineRead {
    countNextStepWork('timeline_capture:' + location.timelinePath);
    if (!isEventsRootBoundaryCurrent(location)) {
        return createCachedReadWithoutContent('invalid');
    }
    let beforeRead: fs.Stats;
    try {
        beforeRead = fs.lstatSync(location.timelinePath);
    } catch (error: unknown) {
        return createCachedReadWithoutContent(isMissingPathError(error) ? 'missing' : 'invalid');
    }
    if (beforeRead.size > MAX_TASK_TIMELINE_SNAPSHOT_BYTES) {
        throw new Error(
            `Task timeline exceeds the ${MAX_TASK_TIMELINE_SNAPSHOT_BYTES} byte read limit: `
            + location.timelinePath
        );
    }
    if (
        !beforeRead.isFile()
        || beforeRead.isSymbolicLink()
        || !hasExclusiveTimelineLink(beforeRead)
        || !hasTrustedWriteAuthority(location.timelinePath, beforeRead)
    ) {
        return createCachedReadWithoutContent('invalid');
    }

    return readAdmittedTaskTimeline(location, beforeRead);
}

function readAdmittedTaskTimeline(location: TaskTimelineLocation, admittedIdentity: fs.Stats): CachedTaskTimelineRead {
    let fileDescriptor: number | null = null;
    try {
        const realPathBeforeRead = fs.realpathSync.native(location.timelinePath);
        if (!isPathInside(realPathBeforeRead, location.realEventsRoot)) {
            return createCachedReadWithoutContent('invalid');
        }
        const beforeRead = completePathFileIdentitySync(location.timelinePath, admittedIdentity);
        // Descriptor acquisition authenticates identity but does not transfer timeline payload bytes.
        // Keep the full payload transfer below to exactly one read per capture.
        // Reject a final-file FIFO replacement without waiting for a writer.
        fileDescriptor = fs.openSync(location.timelinePath,
            fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0));
        const openedIdentityBeforeRead = fs.fstatSync(fileDescriptor);
        if (
            openedIdentityBeforeRead.size > MAX_TASK_TIMELINE_SNAPSHOT_BYTES
            || !hasExclusiveTimelineLink(openedIdentityBeforeRead)
            || !hasTrustedWriteAuthority(location.timelinePath, openedIdentityBeforeRead)
            || !sameSnapshotFileIdentity(beforeRead, openedIdentityBeforeRead)
        ) {
            return createCachedReadWithoutContent('invalid');
        }
        countNextStepWork('timeline_payload_read:' + location.timelinePath);
        const content = readTaskTimelineDescriptorRange(
            fileDescriptor,
            0,
            openedIdentityBeforeRead.size
        );
        const openedIdentityAfterRead = fs.fstatSync(fileDescriptor);
        const afterRead = lstatFileIdentitySync(location.timelinePath);
        const realPathAfterRead = fs.realpathSync.native(location.timelinePath);
        if (
            !content
            || !hasExclusiveTimelineLink(openedIdentityAfterRead)
            || !hasExclusiveTimelineLink(afterRead)
            || !hasTrustedWriteAuthority(location.timelinePath, openedIdentityAfterRead)
            || !hasTrustedWriteAuthority(location.timelinePath, afterRead)
            || !sameSnapshotFileIdentity(openedIdentityBeforeRead, openedIdentityAfterRead)
            || !sameSnapshotFileIdentity(beforeRead, afterRead)
            || !sameSnapshotFileIdentity(openedIdentityAfterRead, afterRead)
            || afterRead.isSymbolicLink()
            || !isPathInside(realPathAfterRead, location.realEventsRoot)
        ) {
            return createCachedReadWithoutContent('invalid');
        }
        countNextStepTimelineBytes(content);
        const sha256State = createHash('sha256').update(content);
        return {
            state: 'valid',
            identity: afterRead,
            content,
            text: null,
            sha256: sha256State.copy().digest('hex').toLowerCase(),
            sha256State,
            memoizedValues: new Map()
        };
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return createCachedReadWithoutContent('invalid');
    } finally {
        closeTaskTimelineDescriptor(fileDescriptor);
    }
}

export function revalidateCachedRead(location: TaskTimelineLocation, cachedRead: CachedTaskTimelineRead): void {
    countNextStepWork('timeline_revalidate');
    countNextStepWork('timeline_revalidate:' + location.timelinePath);
    if (cachedRead.state === 'invalid') {
        return;
    }
    if (!isEventsRootBoundaryCurrent(location)) {
        invalidateCachedRead(cachedRead);
        return;
    }
    if (cachedRead.state === 'missing') {
        try {
            lstatFileIdentitySync(location.timelinePath);
            invalidateCachedRead(cachedRead);
        } catch (error: unknown) {
            if (!isMissingPathError(error)) {
                invalidateCachedRead(cachedRead);
            }
        }
        return;
    }

    try {
        const currentIdentity = lstatFileIdentitySync(location.timelinePath);
        const currentRealPath = fs.realpathSync.native(location.timelinePath);
        if (
            !cachedRead.identity
            || currentIdentity.isSymbolicLink()
            || !hasExclusiveTimelineLink(currentIdentity)
            || !hasTrustedWriteAuthority(location.timelinePath, currentIdentity)
            || !sameSnapshotFileIdentity(cachedRead.identity, currentIdentity)
            || !isPathInside(currentRealPath, location.realEventsRoot)
        ) {
            invalidateCachedRead(cachedRead);
        }
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        invalidateCachedRead(cachedRead);
    }
}
