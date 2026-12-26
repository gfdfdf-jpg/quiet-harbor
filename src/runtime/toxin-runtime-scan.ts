import * as fs from 'node:fs';
import * as path from 'node:path';
import { RUNTIME_TOXIN_SCAN_DIRECTORIES, type RuntimeToxinScanCacheValue } from './toxin-snapshot-cache';

export const NOISY_ARTIFACT_THRESHOLD_BYTES = 512 * 1024; // 512 KB

// Average bytes per JSONL event line for estimation (avoids full-file reads)
const ESTIMATED_BYTES_PER_EVENT_LINE = 350;

const CLEANUP_CANDIDATE_SUBDIRS = new Set([
    'backups',
    'bundle-backups',
    'update-rollbacks',
    'update-reports'
]);

interface DirectoryTally {
    bytes: number;
    count: number;
}

/** What a scanned runtime directory counts about its direct children. */
interface TopLevelObserver {
    onFile?: (name: string, stat: fs.Stats) => void;
    onDirectory?: (directoryPath: string, bytes: number) => void;
}

function estimateFileLineCountFromBytes(sizeBytes: number): number {
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return 0;
    return Math.max(1, Math.round(sizeBytes / ESTIMATED_BYTES_PER_EVENT_LINE));
}

function tallyDirectory(directoryPath: string, observer: TopLevelObserver = {}): DirectoryTally {
    const tally: DirectoryTally = { bytes: 0, count: 0 };
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(directoryPath, { withFileTypes: true });
    } catch {
        return tally;
    }

    for (const entry of entries) {
        const fullPath = path.join(directoryPath, entry.name);
        if (entry.isDirectory()) {
            const child = tallyDirectory(fullPath);
            tally.bytes += child.bytes;
            tally.count += child.count;
            observer.onDirectory?.(fullPath, child.bytes);
            continue;
        }
        try {
            const stat = fs.statSync(fullPath);
            if (!stat.isFile()) continue;
            tally.bytes += stat.size;
            tally.count++;
            observer.onFile?.(entry.name, stat);
        } catch {
            // skip unreadable file
        }
    }
    return tally;
}

function recordRetentionState(
    scan: RuntimeToxinScanCacheValue,
    mtimeMs: number,
    bytes: number,
    maxAgeMs: number,
    nowMs: number
): void {
    if (mtimeMs < nowMs - maxAgeMs) {
        scan.cleanupCandidateCount++;
        scan.cleanupCandidateBytes += bytes;
        return;
    }
    const eligibleAtMs = Math.floor(mtimeMs + maxAgeMs) + 1;
    scan.nextRetentionTransitionAtMs = scan.nextRetentionTransitionAtMs === null
        ? eligibleAtMs
        : Math.min(scan.nextRetentionTransitionAtMs, eligibleAtMs);
}

function createTopLevelObserver(
    directory: string,
    scan: RuntimeToxinScanCacheValue,
    maxAgeMs: number,
    nowMs: number
): TopLevelObserver {
    if (directory === 'reviews') {
        return {
            onFile: (_name, stat) => {
                if (stat.size <= NOISY_ARTIFACT_THRESHOLD_BYTES) return;
                scan.noisyArtifactCount++;
                scan.noisyArtifactBytes += stat.size;
            }
        };
    }
    if (directory === 'task-events') {
        return {
            onFile: (name, stat) => {
                if (!name.endsWith('.jsonl') || name === 'all-tasks.jsonl') return;
                scan.gateEventCount += estimateFileLineCountFromBytes(stat.size);
            }
        };
    }
    if (!CLEANUP_CANDIDATE_SUBDIRS.has(directory)) return {};
    return {
        onFile: (_name, stat) => recordRetentionState(scan, stat.mtimeMs, stat.size, maxAgeMs, nowMs),
        onDirectory: (directoryPath, bytes) => {
            try {
                recordRetentionState(scan, fs.statSync(directoryPath).mtimeMs, bytes, maxAgeMs, nowMs);
            } catch {
                // skip unreadable top-level entry
            }
        }
    };
}

export function scanRuntimeTreeForToxins(
    runtimeRoot: string,
    maxAgeDays: number,
    nowMs: number
): RuntimeToxinScanCacheValue {
    const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
    const scan: RuntimeToxinScanCacheValue = {
        diskSummaries: [],
        runtimeTotalBytes: 0,
        cleanupCandidateCount: 0,
        cleanupCandidateBytes: 0,
        noisyArtifactCount: 0,
        noisyArtifactBytes: 0,
        gateEventCount: 0,
        nextRetentionTransitionAtMs: null
    };

    for (const directory of RUNTIME_TOXIN_SCAN_DIRECTORIES) {
        const directoryPath = path.join(runtimeRoot, directory);
        if (!fs.existsSync(directoryPath)) continue;

        const tally = tallyDirectory(directoryPath, createTopLevelObserver(directory, scan, maxAgeMs, nowMs));
        scan.runtimeTotalBytes += tally.bytes;
        scan.diskSummaries.push({
            directory,
            file_count: tally.count,
            total_bytes: tally.bytes
        });
    }
    return scan;
}
