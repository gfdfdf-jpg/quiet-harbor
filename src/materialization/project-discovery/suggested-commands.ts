import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import {
    resolveGradleCompileGateSurfaces,
    resolveJvmTestCommands,
    resolveMavenCompileGateSurfaces
} from './jvm-project-commands';
import {
    resolveNodeCompileGateSurfaces,
    resolveNodeFullSuiteValidationCommands
} from './node-project-commands';
import {
    hasAnyRootFile,
    hasAnyRootFileByExtension,
    type CompileGateCommandSurface
} from './project-surfaces';

// Out-of-source CMake build into build/, which the default build-output exclusions keep out of task scope.
const CMAKE_BUILD_COMMAND = 'cmake -S . -B build && cmake --build build';

function buildOrderedCompileGateCommands(surfaces: readonly CompileGateCommandSurface[]): string[] {
    const uniqueSurfaceCommands = [...new Set(surfaces.flatMap((surface) => surface.commands))];
    const primarySurfaceCommands = surfaces
        .map((surface) => surface.commands[0])
        .filter((command): command is string => Boolean(command));
    if (primarySurfaceCommands.length <= 1) {
        return uniqueSurfaceCommands;
    }

    return [...new Set([
        primarySurfaceCommands.join(' && '),
        ...uniqueSurfaceCommands
    ])];
}

export function resolveSuggestedCompileGateCommands(
    targetRoot: string,
    runtimePlatform: NodeJS.Platform = process.platform
): string[] {
    const normalizedTargetRoot = path.resolve(targetRoot);
    const surfaces: CompileGateCommandSurface[] = [];

    surfaces.push(...resolveNodeCompileGateSurfaces(normalizedTargetRoot));

    if (hasAnyRootFile(normalizedTargetRoot, ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt'])) {
        surfaces.push({
            commands: ['python -m compileall .']
        });
    }

    surfaces.push(...resolveMavenCompileGateSurfaces(normalizedTargetRoot, runtimePlatform));

    if (pathExists(path.join(normalizedTargetRoot, 'go.mod'))) {
        surfaces.push({
            commands: ['go build ./...']
        });
    }

    if (pathExists(path.join(normalizedTargetRoot, 'Cargo.toml'))) {
        surfaces.push({
            commands: ['cargo check']
        });
    }

    if (hasAnyRootFileByExtension(normalizedTargetRoot, ['.sln', '.slnx', '.csproj', '.fsproj', '.vbproj'])) {
        surfaces.push({
            commands: ['dotnet build']
        });
    }

    surfaces.push(...resolveGradleCompileGateSurfaces(normalizedTargetRoot, runtimePlatform));

    if (pathExists(path.join(normalizedTargetRoot, 'CMakeLists.txt'))) {
        surfaces.push({
            commands: [CMAKE_BUILD_COMMAND]
        });
    }

    return buildOrderedCompileGateCommands(surfaces);
}

export function resolveSuggestedFullSuiteValidationCommand(
    targetRoot: string,
    runtimePlatform: NodeJS.Platform = process.platform
): string | null {
    const candidates = resolveSuggestedFullSuiteValidationCommands(targetRoot, runtimePlatform);
    return candidates.length === 1 ? candidates[0]! : null;
}

export function resolveSuggestedFullSuiteValidationCommands(
    targetRoot: string,
    runtimePlatform: NodeJS.Platform = process.platform
): string[] {
    const normalizedTargetRoot = path.resolve(targetRoot);
    const candidates = resolveNodeFullSuiteValidationCommands(normalizedTargetRoot);

    if (hasAnyRootFile(normalizedTargetRoot, ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt'])) {
        candidates.push('pytest');
    }

    candidates.push(...resolveJvmTestCommands(normalizedTargetRoot, runtimePlatform));

    if (pathExists(path.join(normalizedTargetRoot, 'go.mod'))) {
        candidates.push('go test ./...');
    }

    if (pathExists(path.join(normalizedTargetRoot, 'Cargo.toml'))) {
        candidates.push('cargo test');
    }

    if (hasAnyRootFileByExtension(normalizedTargetRoot, ['.sln', '.slnx', '.csproj', '.fsproj', '.vbproj'])) {
        candidates.push('dotnet test');
    }

    if (pathExists(path.join(normalizedTargetRoot, 'CMakeLists.txt'))) {
        candidates.push('ctest --test-dir build --output-on-failure');
    }

    return [...new Set(candidates)];
}
