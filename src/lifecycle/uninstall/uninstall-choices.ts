import * as fs from 'node:fs';
import * as path from 'node:path';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { pathExists } from '../../core/filesystem';
import {
    ENTRYPOINT_FILES,
    parseBooleanAnswer,
    tryDetectCanonicalEntrypointFromManagedFiles,
    tryGetActiveAgentFilesFromJsonFile,
    tryGetCanonicalEntrypointFromJsonFile,
    tryGetImportingEntrypointFromJsonFile
} from './uninstall-helpers';

type KeepAnswer = string | boolean | null;

export interface UninstallKeepAnswers {
    keepPrimaryEntrypoint?: KeepAnswer;
    keepTaskFile?: KeepAnswer;
    keepRuntimeArtifacts?: KeepAnswer;
}

export interface InstalledEntrypoints {
    canonical: string | null;
    primary: string[];
    qwenManagedEntries: string[];
}

export interface UninstallChoices {
    keepPrimaryEntrypoint: boolean;
    keepTaskFile: boolean;
    taskFileDecision: 'PRESERVE_DEFAULT' | 'PRESERVE_EXPLICIT' | 'REMOVE_EXPLICIT';
    keepRuntimeArtifacts: boolean;
}

function assertSafeTaskFileForExplicitRemoval(targetRoot: string): void {
    const taskPath = path.join(targetRoot, TASK_QUEUE_FILENAME);
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(taskPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return;
        }
        throw error;
    }

    if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error(
            `GARDA_UNINSTALL_BLOCKED: TASK.md must be a regular file inside target root before explicit removal: ${taskPath}`
        );
    }
}

export function detectInstalledEntrypoints(
    targetRoot: string, orchestratorRoot: string, initAnswersPath: string
): InstalledEntrypoints {
    const liveVersionPath = path.join(orchestratorRoot, 'live', 'version.json');
    const canonical = tryGetCanonicalEntrypointFromJsonFile(initAnswersPath, false)
        || tryGetCanonicalEntrypointFromJsonFile(liveVersionPath, true)
        || tryDetectCanonicalEntrypointFromManagedFiles(targetRoot, ENTRYPOINT_FILES);

    let activeAgentFiles: string[] = [];
    if (pathExists(initAnswersPath)) {
        activeAgentFiles = tryGetActiveAgentFilesFromJsonFile(initAnswersPath, null);
    }
    if (activeAgentFiles.length === 0 && pathExists(liveVersionPath)) {
        activeAgentFiles = tryGetActiveAgentFilesFromJsonFile(liveVersionPath, null);
    }
    if (activeAgentFiles.length === 0 && canonical) {
        activeAgentFiles = [canonical];
    }

    return {
        canonical,
        // The primary entrypoint includes the provider file that imports the canonical one, so a kept AGENTS.md stays read.
        primary: [canonical, tryGetImportingEntrypointFromJsonFile(initAnswersPath)]
            .filter((file): file is string => Boolean(file)),
        qwenManagedEntries: [...new Set([TASK_QUEUE_FILENAME, ...activeAgentFiles])].sort()
    };
}

function parseExplicitAnswer(answer: KeepAnswer | undefined, fieldName: string): boolean | null {
    return answer !== undefined && answer !== null && String(answer).trim()
        ? parseBooleanAnswer(answer, fieldName)
        : null;
}

export function resolveUninstallChoices(
    targetRoot: string, orchestratorRoot: string, primaryEntrypoints: readonly string[], answers: UninstallKeepAnswers
): UninstallChoices {
    const keepPrimaryEntrypoint = primaryEntrypoints.some((file) => pathExists(path.join(targetRoot, file)))
        && (parseExplicitAnswer(answers.keepPrimaryEntrypoint, 'KeepPrimaryEntrypoint') ?? false);

    const explicitKeepTaskFile = parseExplicitAnswer(answers.keepTaskFile, 'KeepTaskFile');
    if (explicitKeepTaskFile === false) {
        assertSafeTaskFileForExplicitRemoval(targetRoot);
    }

    const keepRuntimeArtifacts = pathExists(path.join(orchestratorRoot, 'runtime'))
        && (parseExplicitAnswer(answers.keepRuntimeArtifacts, 'KeepRuntimeArtifacts') ?? false);

    return {
        keepPrimaryEntrypoint,
        keepTaskFile: explicitKeepTaskFile ?? true,
        taskFileDecision: explicitKeepTaskFile === null
            ? 'PRESERVE_DEFAULT'
            : explicitKeepTaskFile ? 'PRESERVE_EXPLICIT' : 'REMOVE_EXPLICIT',
        keepRuntimeArtifacts
    };
}

export function describeSkippedBackups(
    orchestratorRoot: string, choices: Pick<UninstallChoices, 'keepTaskFile' | 'keepRuntimeArtifacts'>
): string[] {
    const warnings = ['--skip-backups active: no user-facing backup will be created. Recovery after successful completion is not possible.'];
    if (!choices.keepTaskFile) {
        warnings.push(
            '--keep-task-file no with --skip-backups explicitly removes the managed TASK.md queue without a recovery copy.'
        );
    }
    if (!choices.keepRuntimeArtifacts) {
        warnings.push('--skip-backups with keepRuntimeArtifacts=no: runtime artifacts (reports, logs, rollback snapshots) will be permanently deleted.');
        const projectMemoryPath = path.join(orchestratorRoot, 'live', 'docs', 'project-memory');
        if (fs.existsSync(projectMemoryPath) && fs.lstatSync(projectMemoryPath).isDirectory()) {
            warnings.push('--skip-backups with keepRuntimeArtifacts=no: project-memory will be permanently deleted.');
        }
    }
    return warnings;
}
