import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import { normalizeRelativePath } from '../../core/paths';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import type { ProjectDiscoveryOptions } from './discovery-contracts';
import { isExcludedDiscoveryRelativePath } from './discovery-exclusions';

const DEFAULT_FALLBACK_SCAN_MAX_FILES = 10000;
const DEFAULT_FALLBACK_SCAN_MAX_DIRECTORIES = 2000;
const DEFAULT_FALLBACK_SCAN_MAX_ELAPSED_MS = 5000;

interface FallbackScanResult {
    files: string[];
    diagnostics: string[];
}

interface ProjectFileList extends FallbackScanResult {
    source: string;
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
    return Number.isInteger(value) && Number(value) > 0 ? Number(value) : fallback;
}

/** Lists the project files known to Git, or found by a bounded filesystem scan when Git gives none. */
export function listProjectFiles(targetRoot: string, options: ProjectDiscoveryOptions): ProjectFileList {
    let relativeFiles: string[] = [];
    let source = 'filesystem_scan';
    const diagnostics: string[] = [];

    try {
        const gitDir = path.join(targetRoot, '.git');
        if (pathExists(gitDir)) {
            const files = spawnSyncWithTimeout('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
                cwd: targetRoot, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
                timeoutMs: DEFAULT_GIT_TIMEOUT_MS
            });
            if (files.status === 0) {
                relativeFiles = [...new Set((files.stdout || '').split('\0').filter(Boolean))].sort();
                source = 'git_index_and_worktree';
            } else {
                diagnostics.push('Git discovery failed; using bounded filesystem fallback scan.');
            }
        }
    } catch {
        diagnostics.push('Git discovery failed; using bounded filesystem fallback scan.');
    }

    if (relativeFiles.length === 0) {
        const scanResult = collectFilesRecursive(targetRoot, options);
        relativeFiles = scanResult.files;
        diagnostics.push(...scanResult.diagnostics);
    }

    const filteredFiles: string[] = relativeFiles
        .map((f: string) => normalizeRelativePath(f))
        .filter((f: string) => f && !isExcludedDiscoveryRelativePath(f));
    const uniqueFiles: string[] = [...new Set(filteredFiles)].sort();
    return { source, files: uniqueFiles, diagnostics };
}

function collectFilesRecursive(rootPath: string, options: ProjectDiscoveryOptions): FallbackScanResult {
    const results: string[] = [];
    const diagnostics: string[] = [];
    const stack: string[] = [rootPath];
    const maxFiles = normalizePositiveInteger(options.fallbackScanMaxFiles, DEFAULT_FALLBACK_SCAN_MAX_FILES);
    const maxDirectories = normalizePositiveInteger(options.fallbackScanMaxDirectories, DEFAULT_FALLBACK_SCAN_MAX_DIRECTORIES);
    const maxElapsedMs = normalizePositiveInteger(options.fallbackScanMaxElapsedMs, DEFAULT_FALLBACK_SCAN_MAX_ELAPSED_MS);
    const startedAt = Date.now();
    let scannedDirectories = 0;
    let stoppedReason: string | null = null;

    while (stack.length > 0) {
        if (results.length >= maxFiles) {
            stoppedReason = `file budget reached (${maxFiles})`;
            break;
        }
        if (scannedDirectories >= maxDirectories) {
            stoppedReason = `directory budget reached (${maxDirectories})`;
            break;
        }
        if (Date.now() - startedAt > maxElapsedMs) {
            stoppedReason = `elapsed budget reached (${maxElapsedMs} ms)`;
            break;
        }

        const current = stack.pop()!;
        const currentRelative = path.relative(rootPath, current).replace(/\\/g, '/');
        if (currentRelative && isExcludedDiscoveryRelativePath(currentRelative)) {
            continue;
        }
        scannedDirectories += 1;

        try {
            for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
                const fullPath = path.join(current, entry.name);
                const relativePath = path.relative(rootPath, fullPath).replace(/\\/g, '/');
                if (entry.isDirectory() && !isExcludedDiscoveryRelativePath(relativePath)) {
                    stack.push(fullPath);
                }
                if (!entry.isFile()) {
                    continue;
                }
                results.push(relativePath);
                if (results.length >= maxFiles) {
                    stoppedReason = `file budget reached (${maxFiles})`;
                    break;
                }
            }
        } catch {
            // Ignore unreadable dirs
        }
    }

    if (stoppedReason) {
        diagnostics.push(
            `Filesystem fallback scan stopped early: ${stoppedReason}; partial project discovery results were used.`
        );
    }
    return { files: results, diagnostics };
}
