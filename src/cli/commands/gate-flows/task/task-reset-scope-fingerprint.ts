import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
    assertExistingPathIdentity, bindContainedDestination, readBoundedContainedDirectory
} from '../../../../core/contained-filesystem';
import { completePathFileIdentitySync, lstatFileIdentitySync } from '../../../../core/file-stat';
import { parseAggregateTaskId, type TaskResetArtifact, type TaskResetScope } from './task-reset-scope';

const RESET_SCOPE_READ_BUFFER_BYTES = 64 * 1024;
const RESET_SCOPE_MAX_DIRECTORY_ENTRIES = 4096;

function resetScopeMetadata(stat: fs.Stats): number[] {
    return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size,
        stat.birthtimeMs, stat.mtimeMs, stat.ctimeMs];
}

function readResetScopeFile(repoRoot: string, filePath: string, consume: (chunk: Buffer) => void): fs.Stats {
    const binding = bindContainedDestination(repoRoot, filePath);
    const before = lstatFileIdentitySync(filePath);
    if (!before.isFile() || before.nlink !== 1) {
        throw new Error('Task reset scope input must be an ordinary unlinked file.');
    }
    const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const opened = completePathFileIdentitySync(filePath, fs.fstatSync(descriptor));
        if (!opened.isFile() || JSON.stringify(resetScopeMetadata(opened)) !== JSON.stringify(resetScopeMetadata(before))) {
            throw new Error('Task reset scope file identity changed before authority binding.');
        }
        const buffer = Buffer.alloc(RESET_SCOPE_READ_BUFFER_BYTES);
        let offset = 0;
        while (offset < before.size) {
            const length = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, before.size - offset), offset);
            if (!length) throw new Error('Task reset scope file was truncated during authority binding.');
            consume(buffer.subarray(0, length));
            offset += length;
        }
        const after = completePathFileIdentitySync(filePath, fs.fstatSync(descriptor));
        const current = lstatFileIdentitySync(binding.path);
        if (JSON.stringify(resetScopeMetadata(before)) !== JSON.stringify(resetScopeMetadata(after))
            || JSON.stringify(resetScopeMetadata(current)) !== JSON.stringify(resetScopeMetadata(after))) {
            throw new Error('Task reset scope file changed during authority binding.');
        }
        assertExistingPathIdentity(binding);
        return after;
    } finally { fs.closeSync(descriptor); }
}

function resetArtifactFingerprint(repoRoot: string, artifact: TaskResetArtifact, budget = { remaining: RESET_SCOPE_MAX_DIRECTORY_ENTRIES }): unknown[] {
    const binding = bindContainedDestination(repoRoot, artifact.path);
    const before = lstatFileIdentitySync(artifact.path);
    if (before.isFile()) {
        const hash = createHash('sha256');
        const after = readResetScopeFile(repoRoot, artifact.path, (chunk) => { hash.update(chunk); });
        return [artifact.path, artifact.type, resetScopeMetadata(after), hash.digest('hex')];
    }
    if (!before.isDirectory()) throw new Error('Task reset scratch must contain only ordinary files and directories.');
    const names = readBoundedContainedDirectory(binding, budget.remaining);
    budget.remaining -= names.length;
    const descendants = names.map((name) => resetArtifactFingerprint(repoRoot,
        { path: path.join(artifact.path, name), type: artifact.type }, budget));
    const after = lstatFileIdentitySync(artifact.path);
    assertExistingPathIdentity(binding);
    if (JSON.stringify(resetScopeMetadata(before)) !== JSON.stringify(resetScopeMetadata(after))) {
        throw new Error('Task reset scratch directory changed during authority binding.');
    }
    return [artifact.path, artifact.type, resetScopeMetadata(after), descendants];
}

function aggregateTaskFingerprint(repoRoot: string, aggregatePath: string, taskId: string): string {
    bindContainedDestination(repoRoot, aggregatePath);
    const hash = createHash('sha256');
    if (!fs.existsSync(aggregatePath)) return hash.digest('hex');
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const consumeLine = (line: string): void => {
        if (parseAggregateTaskId(line) === taskId) hash.update(JSON.stringify(line) + '\n');
    };
    readResetScopeFile(repoRoot, aggregatePath, (chunk) => {
        pending += decoder.write(chunk);
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
            consumeLine(pending.slice(0, newline));
            pending = pending.slice(newline + 1);
        }
    });
    consumeLine(pending + decoder.end());
    return hash.digest('hex');
}

/** Binds a one-action authority to the exact evidence bytes and queue state the reset would act on. */
export function fingerprintTaskResetScope(repoRoot: string, scope: TaskResetScope): string {
    const fingerprint = scope.artifacts.map((artifact) => resetArtifactFingerprint(repoRoot, artifact));
    return createHash('sha256').update(JSON.stringify([
        scope.previousStatus, fingerprint, scope.aggregateLineCount,
        aggregateTaskFingerprint(repoRoot, scope.aggregatePath, scope.taskId),
        scope.pendingFollowUpTaskIds, scope.preservedFollowUpTaskIds, scope.openFollowUpTaskIds
    ])).digest('hex');
}
