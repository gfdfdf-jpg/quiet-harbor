import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import {
    getRelativeSurfacePath,
    hasAnyRootFile,
    listImmediateProjectRootsWithMarker,
    quoteCommandPath,
    type CompileGateCommandSurface
} from './project-surfaces';

function resolveJvmWrapperCommand(options: {
    targetRoot: string;
    wrapperName: string;
    windowsWrapperName: string;
    fallbackCommand: string;
    runtimePlatform: NodeJS.Platform;
    taskName: string;
}): string {
    const { targetRoot, wrapperName, windowsWrapperName, fallbackCommand, runtimePlatform, taskName } = options;
    const posixWrapperExists = pathExists(path.join(targetRoot, wrapperName));
    const windowsWrapperExists = pathExists(path.join(targetRoot, windowsWrapperName));

    if (runtimePlatform === 'win32') {
        if (windowsWrapperExists) {
            return `.\\${windowsWrapperName} ${taskName}`;
        }
        if (posixWrapperExists) {
            return `./${wrapperName} ${taskName}`;
        }
        return fallbackCommand;
    }

    if (posixWrapperExists) {
        return `./${wrapperName} ${taskName}`;
    }

    return fallbackCommand;
}

function resolveMavenCompileCommand(
    targetRoot: string,
    projectRoot: string,
    runtimePlatform: NodeJS.Platform
): string {
    const relativeSurfacePath = getRelativeSurfacePath(targetRoot, projectRoot);
    if (!relativeSurfacePath) {
        return resolveJvmWrapperCommand({
            targetRoot,
            wrapperName: 'mvnw',
            windowsWrapperName: 'mvnw.cmd',
            fallbackCommand: 'mvn compile',
            runtimePlatform,
            taskName: 'compile'
        });
    }

    const pomArg = quoteCommandPath(`${relativeSurfacePath}/pom.xml`);
    return resolveJvmWrapperCommand({
        targetRoot,
        wrapperName: 'mvnw',
        windowsWrapperName: 'mvnw.cmd',
        fallbackCommand: `mvn -f ${pomArg} compile`,
        runtimePlatform,
        taskName: `-f ${pomArg} compile`
    });
}

function resolveGradleCompileCommand(
    targetRoot: string,
    projectRoot: string,
    runtimePlatform: NodeJS.Platform
): string {
    const relativeSurfacePath = getRelativeSurfacePath(targetRoot, projectRoot);
    if (!relativeSurfacePath) {
        return resolveJvmWrapperCommand({
            targetRoot,
            wrapperName: 'gradlew',
            windowsWrapperName: 'gradlew.bat',
            fallbackCommand: 'gradle assemble',
            runtimePlatform,
            taskName: 'assemble'
        });
    }

    const projectArg = quoteCommandPath(relativeSurfacePath);
    return resolveJvmWrapperCommand({
        targetRoot,
        wrapperName: 'gradlew',
        windowsWrapperName: 'gradlew.bat',
        fallbackCommand: `gradle -p ${projectArg} assemble`,
        runtimePlatform,
        taskName: `-p ${projectArg} assemble`
    });
}

export function resolveMavenCompileGateSurfaces(
    targetRoot: string,
    runtimePlatform: NodeJS.Platform
): CompileGateCommandSurface[] {
    return listImmediateProjectRootsWithMarker(targetRoot, ['pom.xml'], false)
        .map((projectRoot) => {
            return {
                commands: [resolveMavenCompileCommand(targetRoot, projectRoot, runtimePlatform)]
            };
        });
}

export function resolveGradleCompileGateSurfaces(
    targetRoot: string,
    runtimePlatform: NodeJS.Platform
): CompileGateCommandSurface[] {
    return listImmediateProjectRootsWithMarker(
        targetRoot,
        ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
        false
    ).map((projectRoot) => {
        return {
            commands: [resolveGradleCompileCommand(targetRoot, projectRoot, runtimePlatform)]
        };
    });
}

function resolveJvmWrapperTestCommand(options: {
    targetRoot: string;
    wrapperName: string;
    windowsWrapperName: string;
    fallbackCommand: string;
    runtimePlatform: NodeJS.Platform;
}): string {
    return resolveJvmWrapperCommand({ ...options, taskName: 'test' });
}

export function resolveJvmTestCommands(targetRoot: string, runtimePlatform: NodeJS.Platform): string[] {
    const commands: string[] = [];
    if (pathExists(path.join(targetRoot, 'pom.xml'))) {
        if (hasAnyRootFile(targetRoot, ['mvnw', 'mvnw.cmd'])) {
            commands.push(resolveJvmWrapperTestCommand({
                targetRoot,
                wrapperName: 'mvnw',
                windowsWrapperName: 'mvnw.cmd',
                fallbackCommand: 'mvn test',
                runtimePlatform
            }));
        } else {
            commands.push('mvn test');
        }
    }

    if (hasAnyRootFile(targetRoot, ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'])) {
        if (hasAnyRootFile(targetRoot, ['gradlew', 'gradlew.bat'])) {
            commands.push(resolveJvmWrapperTestCommand({
                targetRoot,
                wrapperName: 'gradlew',
                windowsWrapperName: 'gradlew.bat',
                fallbackCommand: 'gradle test',
                runtimePlatform
            }));
        } else {
            commands.push('gradle test');
        }
    }

    return commands;
}
