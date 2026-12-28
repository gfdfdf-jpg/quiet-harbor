import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import {
    getRelativeSurfacePath,
    hasAnyRootFile,
    listImmediateProjectRootsWithMarker,
    quoteCommandPath,
    type CompileGateCommandSurface
} from './project-surfaces';

function readPackageJsonSafe(packageJsonPath: string): Record<string, unknown> | null {
    if (!pathExists(packageJsonPath)) {
        return null;
    }

    try {
        const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function readRootPackageJsonSafe(targetRoot: string): Record<string, unknown> | null {
    return readPackageJsonSafe(path.join(targetRoot, 'package.json'));
}

export function readNodePackageDependencies(packageRoot: string): Set<string> {
    const manifest = readRootPackageJsonSafe(packageRoot);
    return new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(field => {
        const dependencies = manifest?.[field];
        return dependencies && typeof dependencies === 'object' && !Array.isArray(dependencies)
            ? Object.keys(dependencies) : [];
    }));
}

function detectNodePackageManager(targetRoot: string, packageJson: Record<string, unknown> | null): 'npm' | 'pnpm' | 'yarn' | 'bun' {
    const packageManagerField = String(packageJson?.packageManager || '').trim().toLowerCase();
    if (packageManagerField.startsWith('pnpm@')) return 'pnpm';
    if (packageManagerField.startsWith('yarn@')) return 'yarn';
    if (packageManagerField.startsWith('bun@')) return 'bun';
    if (packageManagerField.startsWith('npm@')) return 'npm';

    if (pathExists(path.join(targetRoot, 'pnpm-lock.yaml')) || pathExists(path.join(targetRoot, 'pnpm-workspace.yaml'))) {
        return 'pnpm';
    }
    if (pathExists(path.join(targetRoot, 'yarn.lock'))) {
        return 'yarn';
    }
    if (pathExists(path.join(targetRoot, 'bun.lock')) || pathExists(path.join(targetRoot, 'bun.lockb'))) {
        return 'bun';
    }
    if (pathExists(path.join(targetRoot, 'package-lock.json')) || pathExists(path.join(targetRoot, 'npm-shrinkwrap.json'))) {
        return 'npm';
    }

    return 'npm';
}

function getPackageJsonScripts(packageJson: Record<string, unknown> | null): Record<string, unknown> {
    if (!packageJson || typeof packageJson.scripts !== 'object' || Array.isArray(packageJson.scripts) || packageJson.scripts === null) {
        return {};
    }
    return packageJson.scripts as Record<string, unknown>;
}

function buildNodeRunCommand(
    runner: 'npm' | 'pnpm' | 'yarn' | 'bun',
    scriptName: string,
    relativeSurfacePath: string
): string {
    if (!relativeSurfacePath) {
        return `${runner} run ${scriptName}`;
    }

    const surfaceArg = quoteCommandPath(relativeSurfacePath);
    if (runner === 'npm') {
        return `npm --prefix ${surfaceArg} run ${scriptName}`;
    }
    if (runner === 'pnpm') {
        return `pnpm --dir ${surfaceArg} run ${scriptName}`;
    }
    return `${runner} --cwd ${surfaceArg} run ${scriptName}`;
}

function buildTscCompileCommand(relativeSurfacePath: string): string {
    if (!relativeSurfacePath) {
        return 'npx tsc --noEmit';
    }
    return `npx tsc --noEmit -p ${quoteCommandPath(`${relativeSurfacePath}/tsconfig.json`)}`;
}

function normalizeScriptForHeuristic(scriptValue: string): string {
    return String(scriptValue || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function isHeavyweightCompileGateScript(scriptName: string, scriptValue: string): boolean {
    const normalizedName = String(scriptName || '').trim().toLowerCase();
    const normalizedScript = normalizeScriptForHeuristic(scriptValue);
    if (!normalizedScript) {
        return true;
    }

    const heavyweightNamePattern = /(^|[:_-])(test|tests|e2e|integration|integrated|perf|performance|benchmark|bench|deploy|release|publish|package|pack|docker|image|migration|migrate)([:_-]|$)/;
    if (heavyweightNamePattern.test(normalizedName)) {
        return true;
    }

    const heavyweightScriptPatterns = [
        /\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:test(?::[\w:-]+)?|e2e|coverage|integration)(?:\s|$)/,
        /\b(?:jest|vitest|ava|mocha|playwright\s+test|cypress\s+run|pytest|tox|go\s+test|cargo\s+test|dotnet\s+test)(?:\s|$)/,
        /\b(?:mvn|\.\/mvnw|mvnw|mvnw\.cmd)\b.*\b(?:test|package|verify|install|deploy)\b/,
        /\b(?:gradle|\.\/gradlew|gradlew|gradlew\.bat)\b.*\b(?:test|check|build)\b/,
        /\b(?:docker|docker-compose|podman|buildx)(?:\s|$)|\bimage(?:s)?\b/,
        /\b(?:deploy|deployment|release|publish|npm\s+pack|package)\b/,
        /\b(?:integration|e2e|perf|performance|benchmark|migration|migrate|full[-_\s]?suite)\b/,
        /(?:^|\s)(?:bash|sh|pwsh|powershell)(?:\.exe)?\s+\.?\/?scripts\/build\.sh\s+-f(?:\s|$)/,
        /(?:^|\s)\.?\/?scripts\/build\.sh\s+-f(?:\s|$)/,
        /\bci-build[\w:-]*\b/,
        /\bartifacts?[-_\s]*(?:lock|rebuild|package|build)\b|\b(?:lock|rebuild|package|build)[-_\s]*artifacts?\b/
    ];

    return heavyweightScriptPatterns.some((pattern) => pattern.test(normalizedScript));
}

export function resolveNodeCompileGateSurfaces(targetRoot: string): CompileGateCommandSurface[] {
    const packageRoots = listImmediateProjectRootsWithMarker(targetRoot, ['package.json'], true);
    const surfaces: CompileGateCommandSurface[] = [];

    for (const packageRoot of packageRoots) {
        const packageJson = readPackageJsonSafe(path.join(packageRoot, 'package.json'));
        const runner = detectNodePackageManager(packageRoot, packageJson);
        const scripts = getPackageJsonScripts(packageJson);
        const relativeSurfacePath = getRelativeSurfacePath(targetRoot, packageRoot);
        const preferredScripts = ['build', 'compile', 'typecheck', 'type-check'];
        const commands = preferredScripts
            .filter((scriptName) => {
                const scriptValue = scripts[scriptName];
                return typeof scriptValue === 'string'
                    && !isHeavyweightCompileGateScript(scriptName, scriptValue);
            })
            .map((scriptName) => buildNodeRunCommand(runner, scriptName, relativeSurfacePath));

        if (commands.length === 0 && pathExists(path.join(packageRoot, 'tsconfig.json'))) {
            commands.push(buildTscCompileCommand(relativeSurfacePath));
        }

        if (commands.length > 0) {
            surfaces.push({
                commands
            });
        }
    }

    if (packageRoots.length === 0 && hasAnyRootFile(targetRoot, ['tsconfig.json'])) {
        surfaces.push({
            commands: [buildTscCompileCommand('')]
        });
    }

    return surfaces;
}

function resolveNodeFullSuiteValidationCommand(targetRoot: string): string | null {
    if (!pathExists(path.join(targetRoot, 'package.json'))) {
        return null;
    }

    const packageJson = readRootPackageJsonSafe(targetRoot);
    const testScript = getPackageJsonScripts(packageJson).test;
    if (typeof testScript !== 'string' || !testScript.trim()) {
        return null;
    }
    const runner = detectNodePackageManager(targetRoot, packageJson);
    return `${runner} test`;
}

export function resolveNodeFullSuiteValidationCommands(targetRoot: string): string[] {
    const commands: string[] = [];
    for (const packageRoot of listImmediateProjectRootsWithMarker(targetRoot, ['package.json'], true)) {
        const nodeCommand = resolveNodeFullSuiteValidationCommand(packageRoot);
        if (nodeCommand) {
            const relativeSurfacePath = getRelativeSurfacePath(targetRoot, packageRoot);
            commands.push(relativeSurfacePath
                ? buildNodeRunCommand(detectNodePackageManager(packageRoot, readRootPackageJsonSafe(packageRoot)), 'test', relativeSurfacePath)
                : nodeCommand);
        }
    }
    return commands;
}

export function resolveNodeScriptCommands(targetRoot: string, scriptNames: readonly string[]): string[] {
    const commands: string[] = [];
    for (const packageRoot of listImmediateProjectRootsWithMarker(targetRoot, ['package.json'], true)) {
        const packageJson = readRootPackageJsonSafe(packageRoot);
        const scripts = getPackageJsonScripts(packageJson);
        for (const script of scriptNames) {
            if (typeof scripts[script] === 'string' && String(scripts[script]).trim()) {
                commands.push(buildNodeRunCommand(
                    detectNodePackageManager(packageRoot, packageJson), script, getRelativeSurfacePath(targetRoot, packageRoot)
                ));
            }
        }
    }
    return commands;
}
