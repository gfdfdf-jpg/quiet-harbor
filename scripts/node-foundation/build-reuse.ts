import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PRIMARY_COMPILED_CLI_RELATIVE_PATH, readFileIfExists } from './repo-cli-sync';

const BUILD_FINGERPRINT_SCHEMA_VERSION = 1 as const;
export const SCRIPT_RUNTIME_SUPPORT_FILES = Object.freeze(['build-root-lock.cjs', 'build-scripts.cjs', 'package-root-lock.cjs']);
const INPUT_FILE_EXTENSIONS = new Set(['.cjs', '.js', '.json', '.ts']);

export interface BuildInputFingerprint {
    schemaVersion: 1;
    kind: 'node-foundation' | 'publish-runtime';
    nodeVersion: string;
    platform: NodeJS.Platform;
    arch: string;
    nodeEngineRange: string;
    typescriptVersion: string;
    fileCount: number;
    files: Array<{
        path: string;
        size: number;
        sha256: string;
    }>;
    sha256: string;
}

interface BuildManifest {
    nodeEngineRange?: string;
    sourceRoots?: string[];
    files?: string[];
    inputFingerprint?: BuildInputFingerprint;
    publishedManifestSha256?: string;
}

export interface ReusableBuildCheck {
    accepted: boolean;
    reason: string;
    manifest?: BuildManifest;
}

export function getNodeEngineRange(repoRoot: string): string {
    const pkg: { engines?: { node?: string } } =
        JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    return (pkg.engines && pkg.engines.node) || '>=24.0.0';
}

function collectFiles(rootPath: string, extension: string = '.js'): string[] {
    if (!fs.existsSync(rootPath)) {
        return [];
    }

    const entries = fs.readdirSync(rootPath, { withFileTypes: true });
    const files: string[] = [];

    for (const entry of entries) {
        const entryPath = path.join(rootPath, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectFiles(entryPath, extension));
            continue;
        }

        if (entry.isFile() && entry.name.endsWith(extension)) {
            files.push(entryPath);
        }
    }

    return files.sort();
}

export function collectFilesByExtensions(rootPath: string, extensions: readonly string[]): string[] {
    return extensions.flatMap((extension) => collectFiles(rootPath, extension)).sort();
}

function toRepoRelativePath(repoRoot: string, filePath: string): string {
    return path.relative(repoRoot, filePath).split(path.sep).join('/');
}

export function hashText(value: string): string {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashFile(filePath: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readJsonFileIfExists<T>(filePath: string): T | null {
    if (!fs.existsSync(filePath)) {
        return null;
    }
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch {
        return null;
    }
}

function readTypescriptVersion(repoRoot: string): string {
    const pkg = readJsonFileIfExists<{ version?: unknown }>(path.join(repoRoot, 'node_modules', 'typescript', 'package.json'));
    return typeof pkg?.version === 'string' ? pkg.version : 'unknown';
}

function shouldFingerprintFile(filePath: string): boolean {
    return INPUT_FILE_EXTENSIONS.has(path.extname(filePath));
}

function collectInputFiles(repoRoot: string, inputPaths: string[]): string[] {
    const files: string[] = [];
    const visit = (absolutePath: string): void => {
        if (!fs.existsSync(absolutePath)) {
            return;
        }
        const stat = fs.statSync(absolutePath);
        if (stat.isDirectory()) {
            for (const entry of fs.readdirSync(absolutePath, { withFileTypes: true })) {
                if (entry.name === 'node_modules' || entry.name === '.git') {
                    continue;
                }
                visit(path.join(absolutePath, entry.name));
            }
            return;
        }
        if (stat.isFile() && shouldFingerprintFile(absolutePath)) {
            files.push(absolutePath);
        }
    };

    for (const inputPath of inputPaths) {
        visit(path.join(repoRoot, ...inputPath.split('/')));
    }
    return Array.from(new Set(files.map((filePath) => path.resolve(filePath)))).sort((a, b) =>
        toRepoRelativePath(repoRoot, a).localeCompare(toRepoRelativePath(repoRoot, b))
    );
}

export function buildInputFingerprint(
    repoRoot: string,
    kind: BuildInputFingerprint['kind'],
    inputPaths: string[]
): BuildInputFingerprint {
    const files = collectInputFiles(repoRoot, inputPaths).map((filePath) => {
        const stat = fs.statSync(filePath);
        return {
            path: toRepoRelativePath(repoRoot, filePath),
            size: stat.size,
            sha256: hashFile(filePath)
        };
    });
    const payload = {
        schemaVersion: BUILD_FINGERPRINT_SCHEMA_VERSION,
        kind,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        nodeEngineRange: getNodeEngineRange(repoRoot),
        typescriptVersion: readTypescriptVersion(repoRoot),
        fileCount: files.length,
        files
    };
    return {
        ...payload,
        sha256: hashText(JSON.stringify(payload))
    };
}

function readBuildManifest(manifestPath: string): BuildManifest | null {
    return readJsonFileIfExists<BuildManifest>(manifestPath);
}

function manifestFilesExist(buildRoot: string, manifest: BuildManifest): boolean {
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
        return false;
    }
    return manifest.files.every((relativePath) =>
        typeof relativePath === 'string'
            && fs.existsSync(path.join(buildRoot, ...relativePath.split('/')))
            && fs.statSync(path.join(buildRoot, ...relativePath.split('/'))).isFile()
    );
}

function getExpectedBuildSourceRoots(requiresScriptSupport: boolean): string[] {
    return requiresScriptSupport ? ['src', 'tests/node', 'scripts/node-foundation'] : ['src'];
}

function manifestCoversDiscoveredBuildFiles(
    buildRoot: string,
    manifest: BuildManifest,
    requiresScriptSupport: boolean
): boolean {
    if (!Array.isArray(manifest.files)) {
        return false;
    }
    const manifestFiles = new Set(manifest.files.filter((filePath): filePath is string => typeof filePath === 'string'));
    const discoveredFiles: string[] = [];
    for (const sourceRoot of getExpectedBuildSourceRoots(requiresScriptSupport)) {
        const absoluteRoot = path.join(buildRoot, ...sourceRoot.split('/'));
        if (!fs.existsSync(absoluteRoot)) {
            continue;
        }
        for (const absolutePath of collectFilesByExtensions(absoluteRoot, ['.js', '.json'])) {
            discoveredFiles.push(path.relative(buildRoot, absolutePath).split(path.sep).join('/'));
        }
    }
    if (discoveredFiles.length === 0) {
        return false;
    }
    return discoveredFiles.every((relativePath) => manifestFiles.has(relativePath));
}

function supportFilesExist(buildRoot: string): boolean {
    return SCRIPT_RUNTIME_SUPPORT_FILES.every((fileName) => {
        const supportPath = path.join(buildRoot, 'scripts', 'node-foundation', fileName);
        return fs.existsSync(supportPath) && fs.statSync(supportPath).isFile();
    });
}

export function checkReusableBuildRoot(
    buildRoot: string,
    manifestPath: string,
    expectedFingerprint: BuildInputFingerprint,
    forceRebuildEnvName: string,
    requiresScriptSupport: boolean,
    publishedManifestPath?: string
): ReusableBuildCheck {
    if (process.env[forceRebuildEnvName] === '1') {
        return { accepted: false, reason: `${forceRebuildEnvName}=1` };
    }
    const manifest = readBuildManifest(manifestPath);
    if (!manifest) {
        return { accepted: false, reason: 'manifest_missing_or_unreadable' };
    }
    if (manifest.inputFingerprint?.sha256 !== expectedFingerprint.sha256) {
        return { accepted: false, reason: 'input_fingerprint_mismatch', manifest };
    }
    if (publishedManifestPath) {
        const publishedManifest = readFileIfExists(publishedManifestPath, fs);
        const publishedManifestSha256 = publishedManifest
            ? crypto.createHash('sha256').update(publishedManifest).digest('hex')
            : undefined;
        if (!publishedManifestSha256 || manifest.publishedManifestSha256 !== publishedManifestSha256) {
            return { accepted: false, reason: 'published_manifest_mismatch', manifest };
        }
    }
    if (!manifestFilesExist(buildRoot, manifest)) {
        return { accepted: false, reason: 'compiled_files_missing', manifest };
    }
    if (!manifestCoversDiscoveredBuildFiles(buildRoot, manifest, requiresScriptSupport)) {
        return { accepted: false, reason: 'manifest_incomplete', manifest };
    }
    if (requiresScriptSupport && !supportFilesExist(buildRoot)) {
        return { accepted: false, reason: 'script_support_missing', manifest };
    }
    const compiledCliPath = path.join(buildRoot, PRIMARY_COMPILED_CLI_RELATIVE_PATH);
    if (!fs.existsSync(compiledCliPath) || !fs.statSync(compiledCliPath).isFile()) {
        return { accepted: false, reason: 'compiled_cli_missing', manifest };
    }
    return { accepted: true, reason: 'input_fingerprint_match', manifest };
}

export function printReuseDiagnostic(label: string, check: ReusableBuildCheck, fingerprint: BuildInputFingerprint): void {
    const status = check.accepted ? 'accepted' : 'rejected';
    console.log(`${label}_REUSE ${status} reason=${check.reason} fingerprint=${fingerprint.sha256.slice(0, 16)}`);
}

export function copiedFilesFromManifest(manifest: BuildManifest | undefined): string[] {
    return Array.isArray(manifest?.files)
        ? manifest.files.filter((filePath): filePath is string => typeof filePath === 'string').slice()
        : [];
}
