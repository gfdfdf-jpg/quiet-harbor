import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { completePathFileIdentitySync, lstatFileIdentitySync } from '../../core/file-stat';
import { isMissingPathError, isPathInside, sameSnapshotFileIdentity } from './snapshot-file-identity';
import {
    captureEventsRootBoundary,
    closeTaskTimelineDescriptor,
    hasExclusiveTimelineLink,
    hasTrustedWriteAuthority,
    isEventsRootBoundaryCurrent,
    MAX_TASK_TIMELINE_SNAPSHOT_BYTES,
    readAuthenticatedDescriptorIdentity,
    readTaskTimelineDescriptorRange,
    sameNodeIdentity,
    sameResolvedPath,
    type TaskTimelineLocation
} from './task-timeline-file-authority';
import { isWindowsAclEvidenceUnavailable } from './windows-acl-batch';

export const TASK_TIMELINE_FILE_CREATE_MODE = 0o600;

export interface TaskTimelineAppendAuthority extends TaskTimelineLocation {
    timelineIdentity: fs.Stats | null;
}

export function taskTimelineAppendExceedsSnapshotLimit(
    existingSize: number,
    appendByteLength: number
): boolean {
    return (
        !Number.isSafeInteger(existingSize)
        || existingSize < 0
        || !Number.isSafeInteger(appendByteLength)
        || appendByteLength < 0
        || existingSize > MAX_TASK_TIMELINE_SNAPSHOT_BYTES - appendByteLength
    );
}

function failChangedAppendAuthority(timelinePath: string): never {
    throw new Error(`Task timeline append authority changed before write: ${timelinePath}`);
}

export function captureTaskTimelineAppendAuthority(filePath: string): TaskTimelineAppendAuthority {
    const timelinePath = path.resolve(filePath);
    const boundary = captureEventsRootBoundary(path.dirname(timelinePath), false);
    let beforeCapture: fs.Stats;
    try {
        beforeCapture = fs.lstatSync(timelinePath);
    } catch (error: unknown) {
        if (isMissingPathError(error)) {
            if (!isEventsRootBoundaryCurrent(boundary)) {
                return failChangedAppendAuthority(timelinePath);
            }
            return {
                ...boundary,
                timelinePath,
                timelineIdentity: null
            };
        }
        return failChangedAppendAuthority(timelinePath);
    }

    if (
        !beforeCapture.isFile()
        || beforeCapture.isSymbolicLink()
        || !hasExclusiveTimelineLink(beforeCapture)
        || beforeCapture.size > MAX_TASK_TIMELINE_SNAPSHOT_BYTES
        || !hasTrustedWriteAuthority(timelinePath, beforeCapture)
    ) {
        return failChangedAppendAuthority(timelinePath);
    }
    try {
        const realTimelinePath = fs.realpathSync.native(timelinePath);
        if (!isPathInside(realTimelinePath, boundary.realEventsRoot)) {
            return failChangedAppendAuthority(timelinePath);
        }
        beforeCapture = completePathFileIdentitySync(timelinePath, beforeCapture);
        const afterCapture = lstatFileIdentitySync(timelinePath);
        if (
            !isPathInside(realTimelinePath, boundary.realEventsRoot)
            || !sameSnapshotFileIdentity(beforeCapture, afterCapture)
            || !hasExclusiveTimelineLink(afterCapture)
            || !hasTrustedWriteAuthority(timelinePath, afterCapture)
            || !isEventsRootBoundaryCurrent(boundary)
        ) {
            return failChangedAppendAuthority(timelinePath);
        }
        return {
            ...boundary,
            timelinePath,
            timelineIdentity: afterCapture
        };
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return failChangedAppendAuthority(timelinePath);
    }
}

export function assertTaskTimelineAppendAuthorityCurrent(
    filePath: string,
    authority: TaskTimelineAppendAuthority
): void {
    const timelinePath = path.resolve(filePath);
    if (
        !sameResolvedPath(timelinePath, authority.timelinePath)
        || !isEventsRootBoundaryCurrent(authority)
    ) {
        return failChangedAppendAuthority(authority.timelinePath);
    }

    let currentIdentity: fs.Stats;
    try {
        currentIdentity = lstatFileIdentitySync(authority.timelinePath);
    } catch (error: unknown) {
        if (isMissingPathError(error) && !authority.timelineIdentity) {
            return;
        }
        return failChangedAppendAuthority(authority.timelinePath);
    }
    if (!authority.timelineIdentity) {
        return failChangedAppendAuthority(authority.timelinePath);
    }
    try {
        const currentRealPath = fs.realpathSync.native(authority.timelinePath);
        if (
            !currentIdentity.isFile()
            || currentIdentity.isSymbolicLink()
            || !hasExclusiveTimelineLink(currentIdentity)
            || !hasTrustedWriteAuthority(authority.timelinePath, currentIdentity)
            || !sameSnapshotFileIdentity(authority.timelineIdentity, currentIdentity)
            || !isPathInside(currentRealPath, authority.realEventsRoot)
        ) {
            return failChangedAppendAuthority(authority.timelinePath);
        }
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return failChangedAppendAuthority(authority.timelinePath);
    }
}

function assertAppendAuthorityDescriptorIdentity(
    authority: TaskTimelineAppendAuthority,
    fileDescriptor: number
): fs.Stats {
    const descriptorIdentity = readAuthenticatedDescriptorIdentity(authority, fileDescriptor);
    if (
        !descriptorIdentity
        || (authority.timelineIdentity
            && !sameSnapshotFileIdentity(authority.timelineIdentity, descriptorIdentity))
    ) {
        return failChangedAppendAuthority(authority.timelinePath);
    }
    return descriptorIdentity;
}

function assertAppendAuthorityPostWriteIdentity(
    authority: TaskTimelineAppendAuthority,
    fileDescriptor: number,
    expectedSize: number
): void {
    const descriptorIdentity = readAuthenticatedDescriptorIdentity(authority, fileDescriptor);
    if (
        !descriptorIdentity
        || descriptorIdentity.size !== expectedSize
        || (authority.timelineIdentity
            && !sameNodeIdentity(authority.timelineIdentity, descriptorIdentity))
    ) {
        return failChangedAppendAuthority(authority.timelinePath);
    }
}

export function writeTaskTimelineAppendBytes(
    fileDescriptor: number,
    appendBytes: Buffer,
    timelinePath: string
): void {
    let offset = 0;
    while (offset < appendBytes.length) {
        const written = fs.writeSync(fileDescriptor, appendBytes, offset, appendBytes.length - offset);
        if (written <= 0) {
            throw new Error(`Failed to append task timeline: ${timelinePath}`);
        }
        offset += written;
    }
}

export function buildTaskTimelineAppendBytes(existingContent: Buffer, serializedLine: string): Buffer {
    const separator = existingContent.length > 0 && existingContent[existingContent.length - 1] !== 0x0A
        ? '\n'
        : '';
    return Buffer.from(`${separator}${serializedLine}\n`, 'utf8');
}

/** Append and read back the whole file when no read snapshot is active. */
export function appendTaskTimelineLineWithAuthority(
    authority: TaskTimelineAppendAuthority,
    serializedLine: string
): void {
    const existingSize = authority.timelineIdentity?.size || 0;
    const flags = authority.timelineIdentity
        ? fs.constants.O_RDWR | fs.constants.O_APPEND
        : fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL;
    let fileDescriptor: number | null = null;
    try {
        fileDescriptor = fs.openSync(authority.timelinePath, flags, TASK_TIMELINE_FILE_CREATE_MODE);
        const descriptorIdentity = assertAppendAuthorityDescriptorIdentity(authority, fileDescriptor);
        if (descriptorIdentity.size !== existingSize) {
            return failChangedAppendAuthority(authority.timelinePath);
        }
        const existingContent = readTaskTimelineDescriptorRange(fileDescriptor, 0, existingSize);
        if (existingContent == null) {
            return failChangedAppendAuthority(authority.timelinePath);
        }
        assertAppendAuthorityDescriptorIdentity(authority, fileDescriptor);
        const appendBytes = buildTaskTimelineAppendBytes(existingContent, serializedLine);
        if (taskTimelineAppendExceedsSnapshotLimit(existingContent.length, appendBytes.length)) {
            throw new Error(
                `Task timeline append exceeds the ${MAX_TASK_TIMELINE_SNAPSHOT_BYTES} byte snapshot limit: `
                + authority.timelinePath
            );
        }
        const expectedSize = existingContent.length + appendBytes.length;
        const expectedSha256 = createHash('sha256')
            .update(existingContent)
            .update(appendBytes)
            .digest('hex')
            .toLowerCase();
        writeTaskTimelineAppendBytes(fileDescriptor, appendBytes, authority.timelinePath);
        assertAppendAuthorityPostWriteIdentity(
            authority,
            fileDescriptor,
            expectedSize
        );
        const authenticatedContent = readTaskTimelineDescriptorRange(
            fileDescriptor,
            0,
            expectedSize
        );
        assertAppendAuthorityPostWriteIdentity(
            authority,
            fileDescriptor,
            expectedSize
        );
        if (
            !authenticatedContent
            || createHash('sha256').update(authenticatedContent).digest('hex').toLowerCase() !== expectedSha256
        ) {
            return failChangedAppendAuthority(authority.timelinePath);
        }
    } finally {
        closeTaskTimelineDescriptor(fileDescriptor);
    }
}
