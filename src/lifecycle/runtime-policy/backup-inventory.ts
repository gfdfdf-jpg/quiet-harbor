import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { isPlainRecord } from '../../core/records';
import { getRollbackRecordsPath, readRollbackRecords } from '../common';

export const BACKUP_METADATA_FILE_NAME = 'backup-metadata.json';
export const BACKUP_ID_PATTERN = /^(update|scheduled|manual)-(\d{8}-\d{6})(?:-(\d{3}))?$/i;

export type BackupReason = 'update' | 'scheduled' | 'manual';
export type BackupHealthStatus = 'AVAILABLE' | 'MISSING_RECORDS' | 'INVALID_RECORDS';

export interface BackupMetadata {
    schemaVersion: 1;
    reason: BackupReason;
    createdAt: string;
    source: 'backup-backend';
}

export interface BackupSummary {
    id: string;
    reason: BackupReason;
    createdAt: string;
    snapshotPath: string;
    relativeSnapshotPath: string;
    restoreSnapshotPath: string;
    rollbackRecordsPath: string;
    sizeBytes: number;
    recordCount: number;
    health: BackupHealthStatus;
    healthMessage: string | null;
}

export function getRuntimeRoot(targetRoot: string): string {
    return path.join(targetRoot, resolveBundleName(), 'runtime');
}

export function getBackupSnapshotsRoot(targetRoot: string): string {
    return path.join(getRuntimeRoot(targetRoot), 'update-rollbacks');
}

export function getBackupMetadataPath(snapshotPath: string): string {
    return path.join(snapshotPath, BACKUP_METADATA_FILE_NAME);
}

export function toRelativeTargetPath(targetRoot: string, absolutePath: string): string {
    return path.relative(targetRoot, absolutePath).replace(/\\/g, '/');
}

function calculatePathSizeBytes(targetPath: string): number {
    try {
        const stat = fs.statSync(targetPath);
        if (!stat.isDirectory()) {
            return stat.size;
        }
    } catch {
        return 0;
    }

    let total = 0;
    const stack = [targetPath];
    while (stack.length > 0) {
        const current = stack.pop()!;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(fullPath);
                continue;
            }
            try {
                total += fs.statSync(fullPath).size;
            } catch {
                // Ignore unreadable files while reporting best-effort inventory size.
            }
        }
    }
    return total;
}

export function parseCreatedAtFromId(id: string): string | null {
    const match = BACKUP_ID_PATTERN.exec(id);
    if (!match) {
        return null;
    }
    const [, , baseTimestamp, millis = '000'] = match;
    const compact = `${baseTimestamp}-${millis}`;
    const dateMatch = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})$/.exec(compact);
    if (!dateMatch) {
        return null;
    }
    const [, year, month, day, hour, minute, second, ms] = dateMatch;
    return new Date(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
        Number(ms)
    ).toISOString();
}

export function inferReasonFromId(id: string): BackupReason | null {
    const match = BACKUP_ID_PATTERN.exec(id);
    if (!match) {
        return null;
    }
    const reason = match[1].toLowerCase();
    return reason === 'scheduled' ? 'scheduled'
        : reason === 'manual' ? 'manual'
            : 'update';
}

function readBackupMetadata(snapshotPath: string): BackupMetadata | null {
    const metadataPath = getBackupMetadataPath(snapshotPath);
    if (!fs.existsSync(metadataPath)) {
        return null;
    }

    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        const parsedObject = isPlainRecord(parsed) ? parsed : null;
        const reason = parsedObject?.reason === 'scheduled' ? 'scheduled'
            : parsedObject?.reason === 'manual' ? 'manual'
                : parsedObject?.reason === 'update' ? 'update'
                : null;
        const createdAt = typeof parsedObject?.createdAt === 'string' && parsedObject.createdAt.trim()
            ? parsedObject.createdAt.trim()
            : null;
        if (!reason || !createdAt) {
            return null;
        }
        return {
            schemaVersion: 1,
            reason,
            createdAt,
            source: 'backup-backend'
        };
    } catch {
        return null;
    }
}

function getBackupDirectoryEntries(targetRoot: string): string[] {
    const snapshotsRoot = getBackupSnapshotsRoot(targetRoot);
    if (!fs.existsSync(snapshotsRoot)) {
        return [];
    }
    return fs.readdirSync(snapshotsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && BACKUP_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name)
        .sort();
}

export function buildBackupSummary(targetRoot: string, snapshotPath: string): BackupSummary {
    const id = path.basename(snapshotPath);
    const metadata = readBackupMetadata(snapshotPath);
    const reason = metadata?.reason ?? inferReasonFromId(id) ?? 'update';
    const createdAt = metadata?.createdAt ?? parseCreatedAtFromId(id) ?? fs.statSync(snapshotPath).mtime.toISOString();
    const rollbackRecordsPath = getRollbackRecordsPath(snapshotPath);

    let recordCount = 0;
    let health: BackupHealthStatus = 'AVAILABLE';
    let healthMessage: string | null = null;
    try {
        recordCount = readRollbackRecords(snapshotPath).length;
    } catch (error: unknown) {
        healthMessage = error instanceof Error ? error.message : String(error);
        health = fs.existsSync(rollbackRecordsPath) ? 'INVALID_RECORDS' : 'MISSING_RECORDS';
    }

    return {
        id,
        reason,
        createdAt,
        snapshotPath,
        relativeSnapshotPath: toRelativeTargetPath(targetRoot, snapshotPath),
        restoreSnapshotPath: snapshotPath,
        rollbackRecordsPath,
        sizeBytes: calculatePathSizeBytes(snapshotPath),
        recordCount,
        health,
        healthMessage
    };
}

export function compareBackupNewestFirst(left: BackupSummary, right: BackupSummary): number {
    const leftTime = Date.parse(left.createdAt);
    const rightTime = Date.parse(right.createdAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
        return rightTime - leftTime;
    }
    return right.id.localeCompare(left.id);
}

export function listBackups(targetRoot: string): BackupSummary[] {
    const normalizedTarget = path.resolve(targetRoot);
    const snapshotsRoot = getBackupSnapshotsRoot(normalizedTarget);
    return getBackupDirectoryEntries(normalizedTarget)
        .map((entryName) => buildBackupSummary(normalizedTarget, path.join(snapshotsRoot, entryName)))
        .sort(compareBackupNewestFirst);
}
