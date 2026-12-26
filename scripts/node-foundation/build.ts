import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    buildInputFingerprint,
    checkReusableBuildRoot,
    collectFilesByExtensions,
    copiedFilesFromManifest,
    getNodeEngineRange,
    hashText,
    printReuseDiagnostic,
    SCRIPT_RUNTIME_SUPPORT_FILES,
    type BuildInputFingerprint
} from './build-reuse';
import { buildRuntimeBundle } from './build-runtime-bundle';
import { syncRepoCliEntrypoint } from './repo-cli-sync';

const NODE_FOUNDATION_FORCE_REBUILD_ENV = 'GARDA_NODE_FOUNDATION_FORCE_REBUILD';
const PUBLISH_RUNTIME_FORCE_REBUILD_ENV = 'GARDA_PUBLISH_RUNTIME_FORCE_REBUILD';
const BUILD_TSC_TIMEOUT_MS = 10 * 60 * 1000;
const {
    resetBuildRoot,
    withBuildRootLock
} = require('./build-root-lock.cjs') as {
    resetBuildRoot: (buildRoot: string) => void;
    withBuildRootLock: <T>(buildRoot: string, operation: () => T) => T;
};

export { withBuildRootLock };
export {
    checkReusableBuildRoot,
    printReuseDiagnostic,
    type BuildInputFingerprint,
    type ReusableBuildCheck
} from './build-reuse';
export { syncRepoCliEntrypoint, type RepoCliSyncFsLike } from './repo-cli-sync';

export interface BuildResult {
    buildRoot: string;
    copiedFiles: string[];
    generatedCliPath: string;
    manifestPath: string;
    repoRoot: string;
}

export function getRepoRoot(): string {
    let current = __dirname;
    while (current !== path.dirname(current)) {
        if (fs.existsSync(path.join(current, 'package.json')) && fs.existsSync(path.join(current, 'VERSION'))) {
            return current;
        }
        current = path.dirname(current);
    }
    throw new Error('Cannot resolve repo root from ' + __dirname);
}

export function buildNodeFoundationInputFingerprint(repoRoot: string = getRepoRoot()): BuildInputFingerprint {
    return buildInputFingerprint(repoRoot, 'node-foundation', [
        'package.json',
        'package-lock.json',
        'tsconfig.json',
        'tsconfig.tests.json',
        'src',
        'tests/node',
        'scripts/node-foundation'
    ]);
}

export function buildPublishRuntimeInputFingerprint(repoRoot: string = getRepoRoot()): BuildInputFingerprint {
    return buildInputFingerprint(repoRoot, 'publish-runtime', [
        'package.json',
        'package-lock.json',
        'tsconfig.json',
        'tsconfig.build.json',
        'VERSION',
        'src',
        'scripts/node-foundation'
    ]);
}

interface BoundedSpawnSyncResult {
    error?: Error;
    signal: NodeJS.Signals | null;
    status: number | null;
    timedOut?: boolean;
}

type TscProcessRunner = (
    command: string,
    args: string[],
    options: {
        cwd: string;
        stdio: 'inherit';
        timeoutMs: number;
        windowsHide: true;
        env: NodeJS.ProcessEnv;
    }
) => BoundedSpawnSyncResult;

function formatTscCommand(tscCliPath: string, args: string[]): string {
    return [process.execPath, tscCliPath, ...args].join(' ');
}

function runBoundedSpawnSync(
    command: string,
    args: string[],
    options: {
        cwd: string;
        stdio: 'inherit';
        timeoutMs: number;
        windowsHide: true;
        env: NodeJS.ProcessEnv;
    }
): BoundedSpawnSyncResult {
    const result = childProcess.spawnSync(command, args, {
        cwd: options.cwd,
        stdio: options.stdio,
        timeout: options.timeoutMs,
        windowsHide: options.windowsHide,
        env: options.env
    }) as BoundedSpawnSyncResult;
    const errorCode = result.error && typeof result.error === 'object' && 'code' in result.error
        ? String((result.error as NodeJS.ErrnoException).code || '')
        : '';
    result.timedOut = errorCode === 'ETIMEDOUT' || (result.signal === 'SIGTERM' && options.timeoutMs > 0);
    return result;
}

export function runTsc(
    args: string[],
    repoRoot: string,
    options?: { processRunner?: TscProcessRunner; timeoutMs?: number }
): void {
    const tscCliPath = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    if (!fs.existsSync(tscCliPath)) {
        throw new Error(`TypeScript CLI not found: ${tscCliPath}`);
    }

    const timeoutMs = options?.timeoutMs ?? BUILD_TSC_TIMEOUT_MS;
    const processRunner = options?.processRunner ?? runBoundedSpawnSync;
    const result = processRunner(process.execPath, [tscCliPath, ...args], {
        cwd: repoRoot,
        stdio: 'inherit',
        timeoutMs,
        env: {
            ...process.env,
            NODE_OPTIONS: ''
        },
        windowsHide: true
    });
    if (result.timedOut) {
        throw new Error(
            `TypeScript compilation timed out after ${timeoutMs} ms: ${formatTscCommand(tscCliPath, args)}`
        );
    }
    if (result.error) {
        throw new Error(`TypeScript compilation failed to start: ${result.error.message}`);
    }
    if (result.signal) {
        throw new Error(`TypeScript compilation terminated by signal ${result.signal}: ${formatTscCommand(tscCliPath, args)}`);
    }
    if (result.status !== 0) {
        throw new Error('TypeScript compilation failed (exit ' + result.status + ')');
    }
}

function copyUiLanguagePacksFromSource(repoRoot: string, buildRoot: string): void {
    const sourceDirectory = path.join(repoRoot, 'src', 'reports', 'ui', 'lang-packs');
    const destinationDirectory = path.join(buildRoot, 'src', 'reports', 'ui', 'lang-packs');
    if (!fs.existsSync(sourceDirectory)) {
        throw new Error(`Missing UI language packs source directory: ${sourceDirectory}`);
    }

    fs.mkdirSync(destinationDirectory, { recursive: true });
    for (const fileName of fs.readdirSync(sourceDirectory)) {
        if (!/^garda-ui-.+\.json$/u.test(fileName)) {
            continue;
        }
        fs.copyFileSync(path.join(sourceDirectory, fileName), path.join(destinationDirectory, fileName));
    }
}

function copyTestEvidenceParser(repoRoot: string, buildRoot: string): void {
    const packageRoot = path.join(repoRoot, 'node_modules', 'typescript');
    const library = fs.readFileSync(path.join(packageRoot, 'lib', 'typescript.js'), 'utf8');
    const notices = ['LICENSE.txt', 'ThirdPartyNoticeText.txt']
        .map((filename) => fs.readFileSync(path.join(packageRoot, filename), 'utf8'))
        .join('\n');
    const noticeComments = notices.split(/\r?\n/u).map((line) => `// ${line}`).join('\n');
    const outputPath = path.join(buildRoot, 'src', 'core', 'vendor-typescript.js');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, library + '\n' + noticeComments + '\n', 'utf8');
}

function copyScriptRuntimeSupportFiles(compiledRoot: string, repoRoot: string): void {
    const compiledScriptsRoot = path.join(compiledRoot, 'scripts', 'node-foundation');
    fs.mkdirSync(compiledScriptsRoot, { recursive: true });

    for (const fileName of SCRIPT_RUNTIME_SUPPORT_FILES) {
        const sourcePath = path.join(repoRoot, 'scripts', 'node-foundation', fileName);
        if (!fs.existsSync(sourcePath)) {
            throw new Error(`Script runtime support file not found: ${sourcePath}`);
        }
        fs.copyFileSync(sourcePath, path.join(compiledScriptsRoot, fileName));
    }
}

export function syncRepoCliFromScriptsBuild(): string {
    const repoRoot = getRepoRoot();
    return syncRepoCliEntrypoint(path.join(repoRoot, '.scripts-build'), repoRoot);
}

export function buildNodeFoundation(): BuildResult {
    const repoRoot = getRepoRoot();
    const buildRoot = path.join(repoRoot, '.node-build');
    return withBuildRootLock(buildRoot, () => {
        const inputFingerprint = buildNodeFoundationInputFingerprint(repoRoot);
        const manifestPath = path.join(buildRoot, 'node-foundation-manifest.json');
        const reusable = checkReusableBuildRoot(
            buildRoot,
            manifestPath,
            inputFingerprint,
            NODE_FOUNDATION_FORCE_REBUILD_ENV,
            true
        );
        printReuseDiagnostic('NODE_FOUNDATION_BUILD', reusable, inputFingerprint);
        if (reusable.accepted) {
            const generatedCliPath = syncRepoCliEntrypoint(buildRoot, repoRoot);
            return {
                buildRoot,
                copiedFiles: copiedFilesFromManifest(reusable.manifest),
                generatedCliPath,
                manifestPath,
                repoRoot
            };
        }

        resetBuildRoot(buildRoot);

        // Compile the maintained runtime/test/build graph into .node-build.
        runTsc(['-p', 'tsconfig.tests.json'], repoRoot);
        copyUiLanguagePacksFromSource(repoRoot, buildRoot);
        copyTestEvidenceParser(repoRoot, buildRoot);
        copyScriptRuntimeSupportFiles(buildRoot, repoRoot);
        const generatedCliPath = syncRepoCliEntrypoint(buildRoot, repoRoot);

        const allFiles: string[] = [];

        for (const subdir of ['src', 'tests/node', 'scripts/node-foundation']) {
            const compiledRoot = path.join(buildRoot, ...subdir.split('/'));
            if (fs.existsSync(compiledRoot)) {
                for (const absPath of collectFilesByExtensions(compiledRoot, ['.js', '.json'])) {
                    allFiles.push(path.relative(buildRoot, absPath).split(path.sep).join('/'));
                }
            }
        }

        fs.writeFileSync(
            manifestPath,
            JSON.stringify({
                nodeEngineRange: getNodeEngineRange(repoRoot),
                sourceRoots: ['src', 'tests/node', 'scripts/node-foundation'],
                files: allFiles,
                inputFingerprint
            }, null, 2) + '\n',
            'utf8'
        );

        return { buildRoot, copiedFiles: allFiles, generatedCliPath, manifestPath, repoRoot };
    });
}

export function buildPublishRuntime(): BuildResult {
    const repoRoot = getRepoRoot();
    const buildRoot = path.join(repoRoot, 'dist');
    return withBuildRootLock(buildRoot, () => {
        const inputFingerprint = buildPublishRuntimeInputFingerprint(repoRoot);
        const manifestPath = path.join(buildRoot, 'publish-runtime-manifest.json');
        const cacheManifestPath = path.join(repoRoot, '.scripts-build', 'publish-runtime-build-cache.json');
        const reusable = checkReusableBuildRoot(
            buildRoot,
            cacheManifestPath,
            inputFingerprint,
            PUBLISH_RUNTIME_FORCE_REBUILD_ENV,
            false,
            manifestPath
        );
        printReuseDiagnostic('PUBLISH_RUNTIME_BUILD', reusable, inputFingerprint);
        if (reusable.accepted) {
            const generatedCliPath = syncRepoCliEntrypoint(buildRoot, repoRoot);
            return {
                buildRoot,
                copiedFiles: copiedFilesFromManifest(reusable.manifest),
                generatedCliPath,
                manifestPath,
                repoRoot
            };
        }

        resetBuildRoot(buildRoot);

        runTsc(['-p', 'tsconfig.build.json'], repoRoot);
        copyUiLanguagePacksFromSource(repoRoot, buildRoot);
        copyTestEvidenceParser(repoRoot, buildRoot);

        const srcBuildRoot = path.join(buildRoot, 'src');
        const bundle = buildRuntimeBundle(srcBuildRoot, collectFilesByExtensions(srcBuildRoot, ['.js', '.json']));
        const generatedCliPath = syncRepoCliEntrypoint(buildRoot, repoRoot);
        const copiedFiles: string[] = fs.existsSync(srcBuildRoot)
            ? collectFilesByExtensions(srcBuildRoot, ['.js', '.json']).map((f: string) =>
                path.relative(buildRoot, f).split(path.sep).join('/')
            )
            : [];

        const publishedManifest = {
            nodeEngineRange: getNodeEngineRange(repoRoot),
            sourceRoots: ['src'],
            files: copiedFiles,
            bundle
        };
        const publishedManifestContent = JSON.stringify(publishedManifest, null, 2) + '\n';
        fs.writeFileSync(manifestPath, publishedManifestContent, 'utf8');
        fs.mkdirSync(path.dirname(cacheManifestPath), { recursive: true });
        fs.writeFileSync(cacheManifestPath, JSON.stringify({
            ...publishedManifest,
            inputFingerprint,
            publishedManifestSha256: hashText(publishedManifestContent)
        }, null, 2) + '\n', 'utf8');

        return { buildRoot, copiedFiles, generatedCliPath, manifestPath, repoRoot };
    });
}

export function runNodeFoundationBuild(): BuildResult {
    const result = buildNodeFoundation();
    console.log('NODE_FOUNDATION_BUILD_OK');
    console.log(`OutputRoot: ${path.relative(result.repoRoot, result.buildRoot).split(path.sep).join('/')}`);
    console.log(`GeneratedCliPath: ${path.relative(result.repoRoot, result.generatedCliPath).split(path.sep).join('/')}`);
    console.log(`ManifestPath: ${path.relative(result.repoRoot, result.manifestPath).split(path.sep).join('/')}`);
    console.log(`Files: ${result.copiedFiles.length}`);
    return result;
}

export function runPublishRuntimeBuild(): BuildResult {
    const result = buildPublishRuntime();
    console.log('PUBLISH_RUNTIME_BUILD_OK');
    console.log(`OutputRoot: ${path.relative(result.repoRoot, result.buildRoot).split(path.sep).join('/')}`);
    console.log(`GeneratedCliPath: ${path.relative(result.repoRoot, result.generatedCliPath).split(path.sep).join('/')}`);
    console.log(`ManifestPath: ${path.relative(result.repoRoot, result.manifestPath).split(path.sep).join('/')}`);
    console.log(`Files: ${result.copiedFiles.length}`);
    return result;
}

// CLI entry point: dispatch based on argv when run directly
if (require.main === module) {
    const command = process.argv[2];
    if (command === 'publish-runtime') {
        runPublishRuntimeBuild();
    } else if (command === 'node-foundation') {
        runNodeFoundationBuild();
    } else if (command === 'sync-repo-cli') {
        const repoCliPath = syncRepoCliFromScriptsBuild();
        console.log('REPO_CLI_SYNC_OK');
        console.log(`GeneratedCliPath: ${path.relative(getRepoRoot(), repoCliPath).split(path.sep).join('/')}`);
    } else {
        console.error(`Usage: node build.js <publish-runtime|node-foundation|sync-repo-cli>`);
        process.exit(1);
    }
}
