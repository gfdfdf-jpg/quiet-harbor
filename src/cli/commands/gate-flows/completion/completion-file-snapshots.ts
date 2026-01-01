import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomically } from '../../../../core/filesystem';

export interface FileSnapshot {
    path: string;
    existed: boolean;
    content: string | null;
}

export function captureFileSnapshot(filePath: string): FileSnapshot {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return {
            path: filePath,
            existed: false,
            content: null
        };
    }
    return {
        path: filePath,
        existed: true,
        content: fs.readFileSync(filePath, 'utf8')
    };
}

export function restoreFileSnapshot(snapshot: FileSnapshot): void {
    if (fs.existsSync(snapshot.path)) {
        const stat = fs.statSync(snapshot.path);
        if (!stat.isFile()) {
            fs.rmSync(snapshot.path, { recursive: true, force: true });
        }
    }
    if (!snapshot.existed) {
        if (fs.existsSync(snapshot.path)) {
            fs.rmSync(snapshot.path, { recursive: true, force: true });
        }
        return;
    }
    fs.mkdirSync(path.dirname(snapshot.path), { recursive: true });
    writeFileAtomically(snapshot.path, snapshot.content || '', { encoding: 'utf8' });
}

export function restoreSnapshots(snapshots: readonly FileSnapshot[]): string[] {
    const rollbackErrors: string[] = [];
    for (const snapshot of snapshots) {
        try {
            restoreFileSnapshot(snapshot);
        } catch (rollbackError: unknown) {
            rollbackErrors.push(
                `${path.basename(snapshot.path)} restore failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
            );
        }
    }
    return rollbackErrors;
}

export function readCurrentSnapshotContent(snapshot: FileSnapshot): string {
    if (!fs.existsSync(snapshot.path)) {
        if (!snapshot.existed) {
            return '';
        }
        throw new Error(
            `rollback target '${path.basename(snapshot.path)}' no longer matches the captured snapshot: expected file is missing`
        );
    }
    const stat = fs.statSync(snapshot.path);
    if (!stat.isFile()) {
        throw new Error(
            `rollback target '${path.basename(snapshot.path)}' no longer matches the captured snapshot: expected file but found non-file`
        );
    }
    return fs.readFileSync(snapshot.path, 'utf8');
}

export function getAppendedRawLinesSinceSnapshot(snapshot: FileSnapshot): string[] {
    const baselineContent = snapshot.existed ? (snapshot.content || '') : '';
    const currentContent = readCurrentSnapshotContent(snapshot);
    if (!currentContent.startsWith(baselineContent)) {
        throw new Error(
            `rollback target '${path.basename(snapshot.path)}' no longer matches the captured snapshot prefix`
        );
    }
    return currentContent
        .slice(baselineContent.length)
        .split('\n')
        .filter((line) => line.trim().length > 0);
}

export function buildSnapshotRestoredContent(snapshot: FileSnapshot, appendedLines: readonly string[]): string {
    const baselineContent = snapshot.existed ? (snapshot.content || '') : '';
    if (appendedLines.length === 0) {
        return baselineContent;
    }
    const separator = baselineContent.length > 0 && !baselineContent.endsWith('\n')
        ? '\n'
        : '';
    return `${baselineContent}${separator}${appendedLines.join('\n')}\n`;
}
