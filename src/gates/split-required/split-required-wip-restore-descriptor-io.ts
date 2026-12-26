import * as fs from 'node:fs';

import { sameFileIdentity, sameFileSnapshot } from './split-required-wip-file-snapshot-identity';
import { GIT_RESTORE_MAX_BUFFER_BYTES } from './split-required-wip-restore-index';

export function writeDescriptorBuffer(descriptor: number, content: Buffer): void {
    let offset = 0;
    while (offset < content.length) {
        const written = fs.writeSync(
            descriptor,
            content,
            offset,
            content.length - offset,
            offset
        );
        if (written <= 0) {
            throw new Error('restore descriptor write made no forward progress');
        }
        offset += written;
    }
}

export function readDescriptorBuffer(
    descriptor: number,
    identity: fs.Stats,
    relativePath: string
): Buffer {
    if (!Number.isSafeInteger(identity.size)
        || identity.size < 0
        || identity.size > GIT_RESTORE_MAX_BUFFER_BYTES) {
        throw new Error(
            `restore target exceeds the ${GIT_RESTORE_MAX_BUFFER_BYTES}-byte rollback limit: ${relativePath}`
        );
    }
    const content = Buffer.alloc(identity.size);
    let offset = 0;
    while (offset < content.length) {
        const bytesRead = fs.readSync(
            descriptor,
            content,
            offset,
            content.length - offset,
            offset
        );
        if (bytesRead <= 0) {
            throw new Error(`restore target ended while capturing rollback bytes: ${relativePath}`);
        }
        offset += bytesRead;
    }
    const identityAfterRead = fs.fstatSync(descriptor);
    if (!sameFileSnapshot(identity, identityAfterRead)) {
        throw new Error(`restore target changed while capturing rollback bytes: ${relativePath}`);
    }
    return content;
}

export function replaceDescriptorBytes(
    descriptor: number,
    content: Buffer,
    mode: number
): void {
    fs.ftruncateSync(descriptor, 0);
    writeDescriptorBuffer(descriptor, content);
    fs.ftruncateSync(descriptor, content.length);
    fs.fchmodSync(descriptor, mode);
    fs.fsyncSync(descriptor);
}

export function compensateDescriptorMutation(
    descriptor: number,
    identity: fs.Stats,
    content: Buffer,
    mode: number,
    relativePath: string
): void {
    replaceDescriptorBytes(descriptor, content, mode);
    const compensatedIdentity = fs.fstatSync(descriptor);
    if (!compensatedIdentity.isFile()
        || !sameFileIdentity(identity, compensatedIdentity)
        || compensatedIdentity.size !== content.length) {
        throw new Error(`restore descriptor compensation failed verification: ${relativePath}`);
    }
}
