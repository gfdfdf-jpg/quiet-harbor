import { createHash } from 'node:crypto';
import * as fs from 'node:fs';

import { sameFileSnapshot } from './split-required-wip-file-snapshot-identity';

const RESTORE_BACKUP_IO_CHUNK_BYTES = 64 * 1024;
const RESTORE_BACKUP_MAX_BYTES = 4 * 1024 * 1024 * 1024;

export interface RestorePreimage {
    offset: number;
    bytes: number;
    sha256: string;
}

export interface RestoreBackupStore {
    descriptor: number;
    identity: fs.Stats;
    bytes: number;
}

export function spoolRestorePreimage(store: RestoreBackupStore, content: Buffer): RestorePreimage {
    if (!Number.isSafeInteger(store.bytes + content.length)
        || store.bytes + content.length > RESTORE_BACKUP_MAX_BYTES) {
        throw new Error(`restore backup exceeds the ${RESTORE_BACKUP_MAX_BYTES}-byte disk limit`);
    }
    const preimage = {
        offset: store.bytes,
        bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex')
    };
    let offset = 0;
    while (offset < content.length) {
        const written = fs.writeSync(
            store.descriptor, content, offset,
            Math.min(RESTORE_BACKUP_IO_CHUNK_BYTES, content.length - offset), preimage.offset + offset
        );
        if (written <= 0) throw new Error('restore backup write made no forward progress');
        offset += written;
    }
    store.bytes += content.length;
    return preimage;
}

export function readRestorePreimage(
    store: RestoreBackupStore,
    original: { exists: boolean; preimage: RestorePreimage | null },
    relativePath: string
): Buffer | null {
    if (!original.exists) return null;
    const preimage = original.preimage;
    if (preimage === null) throw new Error(`restore rollback snapshot is missing bytes: ${relativePath}`);
    const before = fs.fstatSync(store.descriptor);
    if (!sameFileSnapshot(before, store.identity) || before.nlink !== 0 || before.size !== store.bytes) {
        throw new Error(`restore backup identity changed before readback: ${relativePath}`);
    }
    const content = Buffer.alloc(preimage.bytes);
    let offset = 0;
    while (offset < content.length) {
        const bytesRead = fs.readSync(
            store.descriptor, content, offset,
            Math.min(RESTORE_BACKUP_IO_CHUNK_BYTES, content.length - offset), preimage.offset + offset
        );
        if (bytesRead <= 0) throw new Error(`restore backup ended during readback: ${relativePath}`);
        offset += bytesRead;
    }
    if (!sameFileSnapshot(before, fs.fstatSync(store.descriptor))
        || createHash('sha256').update(content).digest('hex') !== preimage.sha256) {
        throw new Error(`restore backup digest mismatch: ${relativePath}`);
    }
    return content;
}
