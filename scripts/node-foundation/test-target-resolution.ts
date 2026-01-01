import * as fs from 'node:fs';
import * as path from 'node:path';

import type { BuildResult } from './build';

function normalizeCliPath(value: string): string {
    return value.replace(/\\/g, '/');
}

export function collectCompiledNodeFoundationTestFiles(buildResult: BuildResult): string[] {
    return buildResult.copiedFiles
        .filter((relativePath: string) => relativePath.startsWith('tests/node/') && relativePath.endsWith('.test.js'))
        .map((relativePath: string) => path.join(buildResult.buildRoot, ...relativePath.split('/')));
}

/** Names a compiled test file by its repository source path. */
export function compiledTestFileToTelemetryKey(buildResult: BuildResult, file: string): string {
    const relativeToBuildRoot = normalizeCliPath(path.relative(buildResult.buildRoot, file));
    if (!relativeToBuildRoot.startsWith('../') && !relativeToBuildRoot.startsWith('..\\')) {
        return relativeToBuildRoot.replace(/\.js$/i, '.ts');
    }
    return normalizeCliPath(path.relative(buildResult.repoRoot, file)).replace(/\.js$/i, '.ts');
}

function buildCompiledTestLookup(buildResult: BuildResult, compiledTestFiles: string[]): Map<string, string> {
    const lookup = new Map<string, string>();

    const addCandidate = (candidate: string, compiledPath: string): void => {
        const normalized = normalizeCliPath(candidate).replace(/^\.\//, '');
        if (!normalized || lookup.has(normalized)) {
            return;
        }
        lookup.set(normalized, compiledPath);
    };

    for (const compiledPath of compiledTestFiles) {
        const compiledRelative = normalizeCliPath(path.relative(buildResult.buildRoot, compiledPath));
        const compiledRepoRelative = normalizeCliPath(path.relative(buildResult.repoRoot, compiledPath));
        const sourceRelativeTs = compiledRelative.replace(/\.js$/i, '.ts');

        addCandidate(compiledRelative, compiledPath);
        addCandidate(`./${compiledRelative}`, compiledPath);
        addCandidate(compiledRepoRelative, compiledPath);
        addCandidate(`./${compiledRepoRelative}`, compiledPath);
        addCandidate(sourceRelativeTs, compiledPath);
        addCandidate(`./${sourceRelativeTs}`, compiledPath);
    }

    return lookup;
}

function collectTestFilesUnderDir(dirPath: string): string[] {
    if (!fs.existsSync(dirPath)) {
        return [];
    }
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) {
        return [];
    }
    const results: string[] = [];
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const entryPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            results.push(...collectTestFilesUnderDir(entryPath));
        } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
            results.push(entryPath);
        }
    }
    return results.sort();
}

function resolveCompiledTestDirectoryTargets(
    buildResult: BuildResult,
    target: string
): string[] {
    const normalizedTarget = normalizeCliPath(target).replace(/^\.\//,  '');
    const repoRelativeTarget = normalizeCliPath(path.relative(buildResult.repoRoot, path.resolve(buildResult.repoRoot, target)));

    const dirCandidates = [normalizedTarget, repoRelativeTarget];
    for (const candidate of dirCandidates) {
        const strippedCandidate = candidate.replace(/^\.\//,  '');
        let compiledDirPath: string | null = null;
        if (strippedCandidate.startsWith('tests/node/')) {
            compiledDirPath = path.join(buildResult.buildRoot, ...strippedCandidate.split('/'));
        } else if (strippedCandidate.startsWith('.node-build/tests/node/')) {
            compiledDirPath = path.join(buildResult.repoRoot, ...strippedCandidate.split('/'));
        }
        if (compiledDirPath !== null) {
            const files = collectTestFilesUnderDir(compiledDirPath);
            if (files.length > 0) {
                return files;
            }
        }
    }
    return [];
}

function resolveCompiledTestTarget(
    buildResult: BuildResult,
    compiledTestLookup: Map<string, string>,
    target: string
): string | null {
    const normalizedTarget = normalizeCliPath(target).replace(/^\.\//,  '');
    const repoRelativeTarget = normalizeCliPath(path.relative(buildResult.repoRoot, path.resolve(buildResult.repoRoot, target)));
    const candidates = new Set<string>([normalizedTarget, repoRelativeTarget]);

    if (path.isAbsolute(target)) {
        const absoluteTarget = path.resolve(target);
        const relativeToBuildRoot = normalizeCliPath(path.relative(buildResult.buildRoot, absoluteTarget));
        if (!relativeToBuildRoot.startsWith('../') && !relativeToBuildRoot.startsWith('..\\')) {
            return absoluteTarget;
        }
    }

    for (const candidate of Array.from(candidates)) {
        if (candidate.endsWith('.ts')) {
            candidates.add(candidate.replace(/\.ts$/i, '.js'));
        }
    }

    for (const candidate of candidates) {
        const compiledPath = compiledTestLookup.get(candidate);
        if (compiledPath) {
            return compiledPath;
        }
    }

    for (const candidate of candidates) {
        const normalizedCandidate = candidate.replace(/^\.\//,  '');
        if (normalizedCandidate.startsWith('tests/node/')) {
            const compiledPath = path.join(buildResult.buildRoot, ...normalizedCandidate.replace(/\.ts$/i, '.js').split('/'));
            if (fs.existsSync(compiledPath)) {
                return compiledPath;
            }
        }
        if (normalizedCandidate.startsWith('.node-build/tests/node/')) {
            const compiledPath = path.join(buildResult.repoRoot, ...normalizedCandidate.split('/'));
            if (fs.existsSync(compiledPath)) {
                return compiledPath;
            }
        }
    }

    return null;
}

export function resolveSelectedTestFiles(buildResult: BuildResult, compiledTestFiles: string[], fileTargets: string[]): string[] {
    if (fileTargets.length === 0) {
        return compiledTestFiles;
    }

    const compiledTestLookup = buildCompiledTestLookup(buildResult, compiledTestFiles);
    const selectedTestFiles: string[] = [];
    const seen = new Set<string>();

    for (const fileTarget of fileTargets) {
        // First, try to expand as a directory target.
        const dirFiles = resolveCompiledTestDirectoryTargets(buildResult, fileTarget);
        if (dirFiles.length > 0) {
            for (const dirFile of dirFiles) {
                if (!seen.has(dirFile)) {
                    seen.add(dirFile);
                    selectedTestFiles.push(dirFile);
                }
            }
            continue;
        }

        // Fall back to single file resolution.
        const compiledPath = resolveCompiledTestTarget(buildResult, compiledTestLookup, fileTarget);
        if (!compiledPath) {
            throw new Error(`Unable to resolve targeted Node foundation test path: ${fileTarget}`);
        }
        if (seen.has(compiledPath)) {
            continue;
        }
        seen.add(compiledPath);
        selectedTestFiles.push(compiledPath);
    }

    if (selectedTestFiles.length === 0) {
        throw new Error('No targeted Node foundation tests matched the requested file filters.');
    }

    return selectedTestFiles;
}
