import * as fs from 'node:fs';
import * as path from 'node:path';
import { lstatFileIdentitySync } from '../../../core/file-stat';

import {
    assertProfileBundleRootOwnershipCurrent,
    fsyncProfilesDirectoryBestEffort,
    profileFileIdentityMatches,
    type ProfileBundleRootOwnership
} from './profile-data';
import { hashProfilesData } from './profile-finding-policy';
import type { ProfilesData } from './profile-types';

const MAX_AUDIT_RECOVERY_BYTES = 256 * 1024;
const MAX_AUDIT_RECORD_BYTES = 2 * 1024;

export function resolveMutationAuditPath(bundleRoot: string): string {
    return path.join(bundleRoot, 'runtime', 'profile-finding-policy-audit.jsonl');
}

function pathExistsWithoutFollowing(filePath: string): boolean {
    try {
        fs.lstatSync(filePath);
        return true;
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}

function assertAuditDirectoryBoundary(
    auditPath: string,
    ownership?: ProfileBundleRootOwnership
): void {
    const auditDirectory = path.dirname(auditPath);
    const bundleRoot = path.dirname(auditDirectory);
    const bundleIdentity = fs.lstatSync(bundleRoot);
    if (!bundleIdentity.isDirectory() || bundleIdentity.isSymbolicLink()) {
        throw new Error('Profile policy bundle root must remain a real directory.');
    }
    const directoryIdentity = fs.lstatSync(auditDirectory);
    if (!directoryIdentity.isDirectory() || directoryIdentity.isSymbolicLink()) {
        throw new Error('Profile policy audit directory must be a real directory inside the bundle.');
    }
    if (ownership) {
        if (path.resolve(bundleRoot) !== path.resolve(ownership.bundleRoot)) {
            throw new Error('Profile policy audit path does not belong to the validated bundle.');
        }
        assertProfileBundleRootOwnershipCurrent(ownership);
    }
    const realBundleRoot = fs.realpathSync.native(bundleRoot);
    const realAuditDirectory = fs.realpathSync.native(auditDirectory);
    const expectedAuditDirectory = path.join(realBundleRoot, path.basename(auditDirectory));
    if (path.resolve(realAuditDirectory) !== path.resolve(expectedAuditDirectory)) {
        throw new Error('Profile policy audit directory resolves outside the bundle.');
    }
}

function assertOpenedAuditIdentity(
    auditPath: string,
    fd: number,
    ownership?: ProfileBundleRootOwnership
): void {
    const openedIdentity = fs.fstatSync(fd);
    const pathIdentity = lstatFileIdentitySync(auditPath);
    if (!openedIdentity.isFile() || !pathIdentity.isFile() || pathIdentity.isSymbolicLink()) {
        throw new Error('Profile policy audit must be a regular file.');
    }
    if (openedIdentity.nlink !== 1 || pathIdentity.nlink !== 1) {
        throw new Error('Profile policy audit must not have additional hard links.');
    }
    if (!profileFileIdentityMatches(openedIdentity, pathIdentity)) {
        throw new Error('Profile policy audit path changed while it was opened.');
    }
    assertAuditDirectoryBoundary(auditPath, ownership);
}

function openAuditFileSecurely(
    auditPath: string,
    flags: number,
    ownership?: ProfileBundleRootOwnership
): number {
    assertAuditDirectoryBoundary(auditPath, ownership);
    const fd = fs.openSync(auditPath, flags | fs.constants.O_NOFOLLOW, 0o600);
    try {
        assertOpenedAuditIdentity(auditPath, fd, ownership);
        return fd;
    } catch (error: unknown) {
        fs.closeSync(fd);
        throw error;
    }
}

export function appendAuditRecordDurably(
    auditPath: string,
    record: Record<string, unknown>,
    ownership?: ProfileBundleRootOwnership
): void {
    const auditDirectory = path.dirname(auditPath);
    if (ownership) assertProfileBundleRootOwnershipCurrent(ownership);
    const auditFileExisted = pathExistsWithoutFollowing(auditPath);
    fs.mkdirSync(auditDirectory, { recursive: true });
    const fd = openAuditFileSecurely(
        auditPath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT,
        ownership
    );
    let persisted = false;
    try {
        const serializedRecord = `${JSON.stringify(record)}\n`;
        assertAuditRecordFits(serializedRecord);
        fs.writeFileSync(fd, serializedRecord, 'utf8');
        fs.fsyncSync(fd);
        persisted = true;
    } finally {
        fs.closeSync(fd);
    }
    if (persisted && !auditFileExisted) fsyncProfilesDirectoryBestEffort(auditDirectory);
}

export function assertAuditRecordFits(serializedRecord: string): void {
    if (Buffer.byteLength(serializedRecord, 'utf8') > MAX_AUDIT_RECORD_BYTES) {
        throw new Error(`Profile policy audit record exceeds ${MAX_AUDIT_RECORD_BYTES} bytes.`);
    }
}

function readAuditTail(fd: number, size: number, readStart: number): { tail: Buffer; firstLineStart: number } {
    const tail = Buffer.alloc(size - readStart);
    if (tail.length > 0) fs.readSync(fd, tail, 0, tail.length, readStart);
    if (readStart === 0) return { tail, firstLineStart: 0 };
    const firstLineEnd = tail.indexOf(0x0a);
    if (firstLineEnd < 0) {
        throw new Error(`Profile policy audit record exceeds ${MAX_AUDIT_RECOVERY_BYTES} recovery bytes.`);
    }
    return { tail, firstLineStart: firstLineEnd + 1 };
}

function parseTerminatedAuditLine(line: string): Record<string, unknown> {
    try {
        return JSON.parse(line) as Record<string, unknown>;
    } catch (error: unknown) {
        throw new Error(
            `Profile policy audit contains invalid non-terminal JSON: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

/** Terminates a complete last line that lost its newline and cuts off one that cannot be read or terminated. */
function recoverUnterminatedAuditLine(
    fd: number,
    line: string,
    lineOffset: number,
    fileSize: number,
    records: Array<Record<string, unknown>>
): void {
    try {
        records.push(JSON.parse(line) as Record<string, unknown>);
        fs.writeSync(fd, '\n', fileSize, 'utf8');
        fs.fsyncSync(fd);
    } catch {
        fs.ftruncateSync(fd, lineOffset);
        fs.fsyncSync(fd);
    }
}

function readRecoverableAuditRecords(
    auditPath: string,
    ownership?: ProfileBundleRootOwnership
): Array<Record<string, unknown>> {
    if (ownership) assertProfileBundleRootOwnershipCurrent(ownership);
    if (!pathExistsWithoutFollowing(auditPath)) return [];
    const fd = openAuditFileSecurely(auditPath, fs.constants.O_RDWR, ownership);
    try {
        const size = fs.fstatSync(fd).size;
        const readStart = Math.max(0, size - MAX_AUDIT_RECOVERY_BYTES);
        const { tail, firstLineStart } = readAuditTail(fd, size, readStart);
        const records: Array<Record<string, unknown>> = [];
        let lineStart = firstLineStart;
        while (lineStart < tail.length) {
            const lineEnd = tail.indexOf(0x0a, lineStart);
            const terminalLine = lineEnd < 0;
            const end = terminalLine ? tail.length : lineEnd;
            const line = tail.subarray(lineStart, end).toString('utf8').trim();
            if (line && terminalLine) {
                recoverUnterminatedAuditLine(fd, line, readStart + lineStart, size, records);
            } else if (line) {
                records.push(parseTerminatedAuditLine(line));
            }
            if (terminalLine) break;
            lineStart = lineEnd + 1;
        }
        return records;
    } finally {
        fs.closeSync(fd);
    }
}

function recoverPendingMutationAudits(
    auditPath: string,
    currentConfigSha256: string,
    ownership?: ProfileBundleRootOwnership
): void {
    const latestByTransaction = new Map<string, Record<string, unknown>>();
    for (const record of readRecoverableAuditRecords(auditPath, ownership)) {
        if (record.event_source !== 'profile-finding-policy-mutation') continue;
        const transactionId = String(record.transaction_id || '').trim();
        if (transactionId) latestByTransaction.set(transactionId, record);
    }
    for (const [transactionId, record] of latestByTransaction.entries()) {
        if (record.transaction_state !== 'PREPARED') continue;
        const beforeSha256 = String(record.before_config_sha256 || '');
        const afterSha256 = String(record.after_config_sha256 || '');
        let transactionState: 'COMMITTED' | 'ABORTED';
        if (currentConfigSha256 === afterSha256) {
            transactionState = 'COMMITTED';
        } else if (currentConfigSha256 === beforeSha256) {
            transactionState = 'ABORTED';
        } else {
            throw new Error(`Cannot recover profile policy audit transaction '${transactionId}': config hash diverged.`);
        }
        appendAuditRecordDurably(auditPath, {
            ...record,
            timestamp_utc: new Date().toISOString(),
            transaction_state: transactionState,
            status: transactionState === 'COMMITTED' ? record.intended_status : 'ABORTED',
            recovered: true
        }, ownership);
    }
}

export function recoverPendingProfileFindingPolicyAudits(
    bundleRoot: string,
    currentData: ProfilesData,
    ownership?: ProfileBundleRootOwnership
): void {
    recoverPendingMutationAudits(resolveMutationAuditPath(bundleRoot), hashProfilesData(currentData), ownership);
}
