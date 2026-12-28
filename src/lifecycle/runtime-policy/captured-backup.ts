import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveBundleName } from '../../core/constants';
import type { ContainedDestination } from '../../core/contained-filesystem';
import { isPlainRecord } from '../../core/records';
import { ensureRelativeSafe, getRollbackRecordsPath } from '../common';
import {
    getBackupMetadataPath,
    inferReasonFromId,
    parseCreatedAtFromId,
    toRelativeTargetPath,
    type BackupHealthStatus,
    type BackupSummary
} from './backup-inventory';

/** One file or directory as it was read. Only the metadata files of a snapshot keep their bytes. */
export interface CapturedBackupMember {
    binding: ContainedDestination;
    metadata: string;
    directory: boolean;
    sizeBytes: number;
    sha256: string;
    names: string[];
    bytes?: Buffer;
}

export interface CapturedBackup {
    summary: BackupSummary;
    members: CapturedBackupMember[];
    digest: string;
}

export interface CapturedBackupInventory {
    root: ContainedDestination;
    names: string[];
    backups: CapturedBackup[];
}

export function backupDigest(value: string | Buffer): string {
    return createHash('sha256').update(value).digest('hex');
}

export function backupMemberKey(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function capturedBackupRecoveryPoint(
    snapshotPath: string, members: ReadonlyMap<string, CapturedBackupMember>
): number {
    const recordsFile = members.get(backupMemberKey(getRollbackRecordsPath(snapshotPath)));
    if (!recordsFile?.bytes) throw new Error('Rollback records file not found in captured snapshot.');
    const parsed: unknown = JSON.parse(recordsFile.bytes.toString('utf8'));
    if (!Array.isArray(parsed)) throw new Error('Rollback records file must contain an array.');
    const seen = new Set<string>();
    const records = parsed.map((value: unknown) => {
        if (!isPlainRecord(value) || typeof value.relativePath !== 'string' || !value.relativePath.trim()) {
            throw new Error('Rollback record is missing relativePath.');
        }
        const relativePath = value.relativePath.trim();
        ensureRelativeSafe(relativePath, 'Rollback record relativePath');
        const key = relativePath.replace(/\\/g, '/').toLowerCase();
        if (seen.has(key)) throw new Error('Duplicate rollback record.');
        seen.add(key);
        if (typeof value.existed !== 'boolean' || !['file', 'directory', 'missing'].includes(String(value.pathType))
            || (value.existed && value.pathType === 'missing') || (!value.existed && value.pathType !== 'missing')) {
            throw new Error('Rollback record has invalid existence or pathType.');
        }
        const member = members.get(backupMemberKey(path.join(snapshotPath, relativePath)));
        const kind = member ? member.directory ? 'directory' : 'file' : 'missing';
        if (value.existed ? kind !== value.pathType : kind !== 'missing') {
            throw new Error('Rollback snapshot entry type mismatch.');
        }
        return { relativePath, existed: value.existed, pathType: value.pathType as string,
            digest: { relativePath, kind, sha256: member?.sha256 ?? null } };
    });
    const versionRecord = records.find(record => record.relativePath.replace(/\\/g, '/') === `${resolveBundleName()}/VERSION`);
    let version: string | null = null;
    if (versionRecord?.existed && versionRecord.pathType === 'file') {
        version = members.get(backupMemberKey(path.join(snapshotPath, resolveBundleName(), 'VERSION')))?.bytes?.toString('utf8').trim() ?? '';
        if (!version) throw new Error('Rollback snapshot VERSION is empty or missing.');
    }
    const actual = { schemaVersion: 1, snapshotName: path.basename(snapshotPath),
        recordsSha256: recordsFile.sha256, version, entries: records.map(record => record.digest) };
    const integrityFile = members.get(backupMemberKey(path.join(snapshotPath, 'rollback-integrity.json')));
    if (!integrityFile?.bytes || JSON.stringify(JSON.parse(integrityFile.bytes.toString('utf8'))) !== JSON.stringify(actual)) {
        throw new Error('Rollback snapshot integrity mismatch in captured snapshot.');
    }
    return records.length;
}

export function buildCapturedBackupSummary(targetRoot: string, snapshotPath: string, captured: CapturedBackupMember[]): BackupSummary {
    const id = path.basename(snapshotPath);
    const members = new Map(captured.map(member => [backupMemberKey(member.binding.path), member]));
    let metadata: Record<string, unknown> | null = null;
    try {
        const bytes = members.get(backupMemberKey(getBackupMetadataPath(snapshotPath)))?.bytes;
        const value: unknown = bytes ? JSON.parse(bytes.toString('utf8')) : null;
        metadata = isPlainRecord(value) ? value : null;
    } catch { /* Optional display metadata never grants deletion or recovery authority. */ }
    let health: BackupHealthStatus = 'AVAILABLE';
    let healthMessage: string | null = null;
    let recordCount = 0;
    try { recordCount = capturedBackupRecoveryPoint(snapshotPath, members); }
    catch (error: unknown) {
        health = members.has(backupMemberKey(getRollbackRecordsPath(snapshotPath))) ? 'INVALID_RECORDS' : 'MISSING_RECORDS';
        healthMessage = error instanceof Error ? error.message : String(error);
    }
    const reason = metadata?.reason === 'update' || metadata?.reason === 'manual' || metadata?.reason === 'scheduled'
        ? metadata.reason : inferReasonFromId(id) ?? 'update';
    const createdAt = typeof metadata?.createdAt === 'string' && metadata.createdAt.length <= 64
        && Number.isFinite(Date.parse(metadata.createdAt)) ? metadata.createdAt.trim() : parseCreatedAtFromId(id)!;
    return { id, reason, createdAt, snapshotPath, relativeSnapshotPath: toRelativeTargetPath(targetRoot, snapshotPath),
        restoreSnapshotPath: snapshotPath, rollbackRecordsPath: getRollbackRecordsPath(snapshotPath),
        sizeBytes: captured.reduce((sum, member) => sum + member.sizeBytes, 0), recordCount, health, healthMessage };
}

export function capturedBackupDigest(members: readonly CapturedBackupMember[]): string {
    return backupDigest(JSON.stringify(members.map(member => [member.binding.path, member.metadata, member.sha256])
        .sort((left, right) => left[0].localeCompare(right[0]))));
}

export function backupInventoryDigest(inventory: CapturedBackupInventory): string {
    return backupDigest(JSON.stringify({ root: inventory.root.path,
        ancestry: inventory.root.existing.map(member => [member.path, member.dev.toString(), member.ino.toString(),
            member.mode.toString(), member.birthtimeNs.toString()]), names: inventory.names,
        backups: inventory.backups.map(backup => [backup.summary.id, backup.digest]) }));
}
