import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    assertContainedDestination,
    assertExistingPathIdentity,
    bindContainedDestination,
    ensureContainedDirectory,
    removeBoundContainedPath,
    type ContainedDestination
} from '../../../../core/contained-filesystem';
import * as gateHelpers from '../../../../gates/shared/helpers';

export interface IntermediateCommandArtifacts {
    artifactPath: string;
    outputPath: string;
}

interface ReservedIntermediateFile {
    descriptor: number;
    binding: ContainedDestination;
}

export interface ReservedIntermediateArtifacts {
    artifact: ReservedIntermediateFile;
    output: ReservedIntermediateFile;
}

function buildDefaultArtifacts(
    repoRoot: string,
    taskId: string,
    commandSource: string,
    command: string,
): IntermediateCommandArtifacts {
    const commandHash = createHash('sha256').update(command).digest('hex').slice(0, 12);
    const safeSource = commandSource.replace(/[^a-z0-9-]/gi, '-');
    const baseName = `${taskId}-intermediate-command-${safeSource}-${commandHash}`;
    const attemptDirectory = path.join('runtime', 'reviews', 'intermediate-attempts', randomUUID());
    const artifactPath = gateHelpers.joinOrchestratorPath(repoRoot, path.join(attemptDirectory, `${baseName}.json`));
    const outputPath = gateHelpers.joinOrchestratorPath(repoRoot, path.join(attemptDirectory, `${baseName}.log`));
    return { artifactPath, outputPath };
}

function ensureIntermediateDirectory(repoRoot: string, directoryPath: string): void {
    const binding = bindContainedDestination(repoRoot, directoryPath);
    const componentCount = path.relative(binding.root, binding.path).split(path.sep).length;
    for (let remainingRaces = componentCount; ; remainingRaces -= 1) {
        try {
            ensureContainedDirectory(repoRoot, directoryPath);
            break;
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || remainingRaces === 0) throw error;
            assertExistingPathIdentity(binding);
            bindContainedDestination(repoRoot, directoryPath);
        }
    }
    assertExistingPathIdentity(binding);
}

function reserveIntermediateFile(repoRoot: string, filePath: string): ReservedIntermediateFile {
    bindContainedDestination(repoRoot, filePath);
    ensureIntermediateDirectory(repoRoot, path.dirname(filePath));
    const destination = bindContainedDestination(repoRoot, filePath);
    if (!destination.missingAt) {
        throw new Error(`Intermediate evidence destination already exists: ${filePath}`);
    }
    assertContainedDestination(destination);
    const descriptor = fs.openSync(filePath, 'wx');
    try {
        const binding = bindContainedDestination(repoRoot, filePath);
        const identity = binding.existing[binding.existing.length - 1];
        const opened = fs.fstatSync(descriptor, { bigint: true });
        if (!identity || identity.dev !== opened.dev || identity.ino !== opened.ino
            || identity.birthtimeNs !== opened.birthtimeNs || !opened.isFile() || opened.nlink !== 1n) {
            throw new Error(`Intermediate evidence destination identity changed: ${filePath}`);
        }
        return { descriptor, binding };
    } catch (error: unknown) {
        fs.closeSync(descriptor);
        throw error;
    }
}

export function reserveIntermediateArtifacts(
    repoRoot: string, artifacts: IntermediateCommandArtifacts
): ReservedIntermediateArtifacts {
    const pathKey = (filePath: string): string => process.platform === 'win32'
        ? filePath.toLowerCase() : filePath;
    if (pathKey(artifacts.artifactPath) === pathKey(artifacts.outputPath)) {
        throw new Error('Intermediate JSON and raw-log destinations must use distinct paths.');
    }
    const artifact = reserveIntermediateFile(repoRoot, artifacts.artifactPath);
    try {
        const output = reserveIntermediateFile(repoRoot, artifacts.outputPath);
        return { artifact, output };
    } catch (error: unknown) {
        fs.closeSync(artifact.descriptor);
        removeBoundContainedPath(artifact.binding);
        throw error;
    }
}

export function writeReservedIntermediateFile(file: ReservedIntermediateFile, content: string): void {
    assertContainedDestination(file.binding);
    fs.writeFileSync(file.descriptor, content, 'utf8');
    assertContainedDestination(file.binding);
}

export function closeReservedIntermediateArtifacts(reserved: ReservedIntermediateArtifacts): void {
    try {
        fs.closeSync(reserved.output.descriptor);
    } finally {
        fs.closeSync(reserved.artifact.descriptor);
    }
}

export function resolveArtifacts(
    repoRoot: string,
    taskId: string,
    commandSource: string,
    command: string,
    artifactPathInput: string | undefined,
    outputPathInput: string | undefined,
): IntermediateCommandArtifacts {
    const defaults = buildDefaultArtifacts(repoRoot, taskId, commandSource, command);
    const artifactPath = path.resolve(repoRoot, artifactPathInput ?? defaults.artifactPath);
    const outputPath = path.resolve(repoRoot, outputPathInput ?? defaults.outputPath);
    return { artifactPath, outputPath };
}
