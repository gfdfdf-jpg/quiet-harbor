import assert from 'node:assert/strict';
import mutableFs from 'node:fs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import {
    readRestorePreimage,
    spoolRestorePreimage,
    type RestoreBackupStore
} from '../../../../src/gates/split-required/split-required-wip-restore-backup-spool';

const RELATIVE_PATH = 'src/a.ts';

function openDetachedStore(context: TestContext): RestoreBackupStore {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-wip-restore-spool-'));
    const spoolPath = path.join(directory, 'spool');
    const descriptor = fs.openSync(spoolPath, 'wx+', 0o600);
    context.after(() => {
        fs.closeSync(descriptor);
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    fs.unlinkSync(spoolPath);
    return { descriptor, identity: fs.fstatSync(descriptor), bytes: 0 };
}

function seal(store: RestoreBackupStore): void {
    fs.fsyncSync(store.descriptor);
    store.identity = fs.fstatSync(store.descriptor);
}

function appendForeignByte(store: RestoreBackupStore): void {
    fs.writeSync(store.descriptor, Buffer.from('x'), 0, 1, store.bytes);
}

describe('split-required WIP restore backup spool', () => {
    it('reads every preimage back from its own range of the shared descriptor', (context) => {
        const store = openDetachedStore(context);
        const contents = [Buffer.alloc(64 * 1024 + 1, 'a'), Buffer.alloc(0), Buffer.from('last preimage\n')];
        const preimages = contents.map(content => spoolRestorePreimage(store, content));
        seal(store);

        assert.deepEqual(preimages.map(preimage => preimage.offset), [0, 64 * 1024 + 1, 64 * 1024 + 1]);
        assert.equal(store.bytes, contents.reduce((sum, content) => sum + content.length, 0));
        for (const [index, preimage] of preimages.entries()) {
            assert.deepEqual(readRestorePreimage(store, { exists: true, preimage }, RELATIVE_PATH), contents[index]);
        }
        assert.equal(readRestorePreimage(store, { exists: false, preimage: null }, RELATIVE_PATH), null);
    });

    it('rejects a preimage beyond the disk limit before writing any bytes', (context) => {
        const store = openDetachedStore(context);
        const maxBytes = 4 * 1024 * 1024 * 1024;
        store.bytes = maxBytes - 2;

        assert.throws(() => spoolRestorePreimage(store, Buffer.alloc(3)), {
            message: `restore backup exceeds the ${maxBytes}-byte disk limit`
        });

        assert.equal(store.bytes, maxBytes - 2);
        assert.equal(fs.fstatSync(store.descriptor).size, 0);
    });

    it('rejects an existing original that has no recorded preimage', (context) => {
        const store = openDetachedStore(context);
        assert.throws(() => readRestorePreimage(store, { exists: true, preimage: null }, RELATIVE_PATH), {
            message: `restore rollback snapshot is missing bytes: ${RELATIVE_PATH}`
        });
    });

    it('rejects a backup that changed after sealing', (context) => {
        const store = openDetachedStore(context);
        const preimage = spoolRestorePreimage(store, Buffer.from('original\n'));
        seal(store);
        appendForeignByte(store);

        assert.throws(() => readRestorePreimage(store, { exists: true, preimage }, RELATIVE_PATH), {
            message: `restore backup identity changed before readback: ${RELATIVE_PATH}`
        });
    });

    it('rejects a backup that ends during readback', (context) => {
        const store = openDetachedStore(context);
        const preimage = spoolRestorePreimage(store, Buffer.from('original\n'));
        seal(store);
        context.mock.method(mutableFs, 'readSync', () => 0);

        assert.throws(() => readRestorePreimage(store, { exists: true, preimage }, RELATIVE_PATH), {
            message: `restore backup ended during readback: ${RELATIVE_PATH}`
        });
    });

    it('rejects a backup that changes during readback even when the preimage bytes are intact', (context) => {
        const store = openDetachedStore(context);
        const preimage = spoolRestorePreimage(store, Buffer.from('original\n'));
        seal(store);
        const originalRead = mutableFs.readSync;
        context.mock.method(mutableFs, 'readSync', (
            descriptor: number, buffer: Buffer, offset: number, length: number, position: number
        ) => {
            const bytesRead = originalRead(descriptor, buffer, offset, length, position);
            appendForeignByte(store);
            return bytesRead;
        });

        assert.throws(() => readRestorePreimage(store, { exists: true, preimage }, RELATIVE_PATH), {
            message: `restore backup digest mismatch: ${RELATIVE_PATH}`
        });
    });
});
