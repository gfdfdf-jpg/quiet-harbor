import * as fs from 'node:fs';
import * as path from 'node:path';
import { inspectFilesystemLock } from '../gate-runtime/task-events-locking';
import { isFileTransactionOwned } from './recoverable-file-transaction';

export function workflowTransactionPaths(bundleRoot: string): { journalPath: string; lockPath: string } {
    return {
        journalPath: path.resolve(bundleRoot, 'runtime/workflow-config-transaction.json'),
        lockPath: path.resolve(bundleRoot, 'runtime/workflow-config-transaction.lock')
    };
}

export function assertWorkflowTransactionReadable(bundleRoot: string): void {
    const { journalPath, lockPath } = workflowTransactionPaths(bundleRoot);
    if (isFileTransactionOwned(journalPath)) return;
    if (!fs.existsSync(journalPath)) {
        if (!fs.existsSync(lockPath)) return;
        const directory = fs.lstatSync(lockPath, { throwIfNoEntry: false });
        if (!directory && !fs.existsSync(journalPath)) return;
        if (directory?.isDirectory() && !directory.isSymbolicLink()) {
            // A writer may exit before starting or after committing. Only writers reclaim the lock.
            const lock = inspectFilesystemLock(lockPath);
            if (lock.metadata.metadata_status === 'ok' && lock.metadata.lock_id && lock.metadata.pid !== null
                && lock.ownerHostMatchesCurrent === true && lock.ownerAlive === false && !fs.existsSync(journalPath)) return;
        }
    }
    if (fs.existsSync(journalPath) || fs.existsSync(lockPath)) {
        throw new Error('Workflow configuration transaction is in progress or recovery is pending; retry workflow set to recover before reading settings.');
    }
}
