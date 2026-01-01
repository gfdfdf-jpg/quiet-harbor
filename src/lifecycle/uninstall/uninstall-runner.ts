import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { SHARED_START_TASK_WORKFLOW_RELATIVE_PATH } from '../../materialization/common';
import { getClaudeOrchestratorAllowEntries } from '../../materialization/content-builders';
import {
    createRollbackSnapshot,
    ensureWithinRoot,
    getTimestamp,
    readUninstallSentinel,
    removePathRecursive,
    removeUninstallSentinel,
    restoreRollbackSnapshot,
    type RollbackRecord,
    validateTargetRoot,
    withLifecycleOperationLock,
    writeRollbackRecords,
    writeUninstallSentinel
} from '../common';
import {
    describeSkippedBackups,
    detectInstalledEntrypoints,
    type InstalledEntrypoints,
    resolveUninstallChoices,
    type UninstallChoices,
    type UninstallKeepAnswers
} from './uninstall-choices';
import {
    removeCommitGuardBlock,
    removeManagedAgentignoreBlocks,
    removeManagedGitignoreEntries
} from './uninstall-content-cleanup';
import {
    cleanUpSettingsFile,
    cleanUpTextFile,
    createUninstallChanges,
    ignoreUninstallBackups,
    type InitializationBackup,
    isBackedUp,
    removeBundleDirectory,
    removeManagedFile,
    restoreItemFromInitializationBackup,
    type UninstallChanges
} from './uninstall-file-changes';
import {
    CLAUDE_LOCAL_SETTINGS_RELATIVE,
    ENTRYPOINT_FILES,
    getInitializationBackupManifest,
    getInitializationBackupRoot,
    getUninstallRollbackItems,
    GITHUB_SKILL_BRIDGE_FILES,
    PRE_COMMIT_HOOK_RELATIVE,
    PROVIDER_AGENT_FILES,
    QWEN_SETTINGS_RELATIVE
} from './uninstall-helpers';

interface UninstallTestHooks {
    afterFileCleanup?: () => void;
}

export interface RunUninstallOptions extends UninstallKeepAnswers {
    targetRoot: string;
    bundleRoot: string;
    initAnswersPath?: string;
    dryRun?: boolean;
    skipBackups?: boolean;
    noPrompt?: boolean;
    _testHooks?: UninstallTestHooks;
}

export interface RunUninstallResult {
    targetRoot: string;
    orchestratorRoot: string;
    initAnswersPath: string;
    initializationBackupRoot: string;
    canonicalEntrypoint: string;
    keepPrimaryEntrypoint: boolean;
    keepTaskFile: boolean;
    taskFileDecision: 'PRESERVE_DEFAULT' | 'PRESERVE_EXPLICIT' | 'REMOVE_EXPLICIT';
    taskFileRecoveryPath: string;
    keepRuntimeArtifacts: boolean;
    dryRun: boolean;
    skipBackups: boolean;
    backupRoot: string;
    preservedRuntimePath: string;
    preservedProjectMemoryPath: string;
    filesUpdated: number;
    filesDeleted: number;
    filesRestored: number;
    directoriesDeleted: number;
    itemsBackedUp: number;
    rollbackStatus: string;
    warningsCount: number;
    warnings: string[];
    result: 'DRY_RUN' | 'SUCCESS';
    previewAffectedFiles: string[];
}

interface UninstallJournal {
    root: string;
    snapshotPath: string;
    records: RollbackRecord[];
}

function openUninstallJournal(
    targetRoot: string, timestamp: string, skipBackups: boolean, choices: UninstallChoices
): UninstallJournal {
    const root = path.join(targetRoot, `${resolveBundleName()}-uninstall-journal`);
    const snapshotPath = path.join(root, timestamp);
    const records = createRollbackSnapshot(targetRoot, snapshotPath, getUninstallRollbackItems());
    writeRollbackRecords(snapshotPath, records);

    writeUninstallSentinel(targetRoot, {
        startedAt: new Date().toISOString(),
        operation: 'uninstall',
        rollbackSnapshotPath: snapshotPath,
        timestamp,
        skipBackups,
        keepPrimaryEntrypoint: choices.keepPrimaryEntrypoint,
        keepTaskFile: choices.keepTaskFile,
        keepRuntimeArtifacts: choices.keepRuntimeArtifacts
    });
    return { root, snapshotPath, records };
}

function closeUninstallJournal(targetRoot: string, journal: UninstallJournal): void {
    removeUninstallSentinel(targetRoot);
    removePathRecursive(journal.root);
}

function restoreWorkspaceAfterFailure(
    targetRoot: string, journal: UninstallJournal, phase: string, error: unknown
): never {
    const errorMessage = error instanceof Error ? error.message : String(error);
    try {
        restoreRollbackSnapshot(targetRoot, journal.snapshotPath, journal.records);
    } catch (rollbackError: unknown) {
        const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(
            `Uninstall failed during ${phase}. Original error: ${errorMessage}. ` +
            `Rollback also failed: ${rollbackMsg}. Journal preserved at: ${journal.snapshotPath}`
        );
    }
    closeUninstallJournal(targetRoot, journal);

    throw new Error(
        `Uninstall failed during ${phase} and workspace was restored to pre-uninstall state. ` +
        `Error: ${errorMessage}`
    );
}

function cleanUpProjectFiles(
    changes: UninstallChanges,
    initializationBackup: InitializationBackup,
    entrypoints: InstalledEntrypoints,
    choices: UninstallChoices
): void {
    const restore = (relativePath: string): boolean => (
        restoreItemFromInitializationBackup(changes, initializationBackup, relativePath)
    );

    if (!choices.keepTaskFile) {
        removeManagedFile(changes, TASK_QUEUE_FILENAME);
    }

    const removedEntrypoints = ENTRYPOINT_FILES.filter((rel) => !(
        choices.keepPrimaryEntrypoint && entrypoints.primary.some((file) => file.toLowerCase() === rel.toLowerCase())
    ));
    for (const rel of [
        ...removedEntrypoints,
        ...PROVIDER_AGENT_FILES,
        ...GITHUB_SKILL_BRIDGE_FILES,
        SHARED_START_TASK_WORKFLOW_RELATIVE_PATH
    ]) {
        if (!restore(rel)) {
            removeManagedFile(changes, rel);
        }
    }

    if (!restore(QWEN_SETTINGS_RELATIVE)) {
        cleanUpSettingsFile(changes, QWEN_SETTINGS_RELATIVE, 'context', 'fileName', entrypoints.qwenManagedEntries);
    }
    if (!restore(CLAUDE_LOCAL_SETTINGS_RELATIVE)) {
        cleanUpSettingsFile(
            changes, CLAUDE_LOCAL_SETTINGS_RELATIVE, 'permissions', 'allow', getClaudeOrchestratorAllowEntries(true)
        );
    }
    if (!restore(PRE_COMMIT_HOOK_RELATIVE)) {
        cleanUpTextFile(changes, PRE_COMMIT_HOOK_RELATIVE, removeCommitGuardBlock);
    }
    if (!restore('.gitignore')) {
        cleanUpTextFile(changes, '.gitignore', removeManagedGitignoreEntries);
    }
    cleanUpTextFile(changes, '.agentignore', removeManagedAgentignoreBlocks);
    ignoreUninstallBackups(changes);
}

export function runUninstall(options: RunUninstallOptions): RunUninstallResult {
    const {
        targetRoot,
        bundleRoot,
        initAnswersPath = path.join(resolveBundleName(), 'runtime', 'init-answers.json'),
        dryRun = false,
        skipBackups = false
    } = options;

    const normalizedTarget = validateTargetRoot(targetRoot, bundleRoot);
    return withLifecycleOperationLock(normalizedTarget, 'uninstall', () => {
        const orchestratorRoot = path.join(normalizedTarget, resolveBundleName());
        const initAnswersCandidatePath = path.isAbsolute(initAnswersPath)
            ? initAnswersPath
            : path.resolve(normalizedTarget, initAnswersPath);
        ensureWithinRoot(normalizedTarget, initAnswersCandidatePath, 'Uninstall init answers path');

        const timestamp = getTimestamp();
        const changes = createUninstallChanges({
            targetRoot: normalizedTarget,
            backupRoot: path.join(normalizedTarget, `${resolveBundleName()}-uninstall-backups`, timestamp),
            dryRun,
            skipBackups
        });
        const { warnings } = changes;

        if (!dryRun) {
            const existingSentinel = readUninstallSentinel(normalizedTarget);
            if (existingSentinel) {
                warnings.push(
                    `Detected interrupted uninstall from ${existingSentinel.startedAt || 'unknown time'}. ` +
                    `Previous journal: ${existingSentinel.rollbackSnapshotPath || 'unknown'}. Proceeding with fresh uninstall.`
                );
            }
        }

        const initBackupRoot = getInitializationBackupRoot(orchestratorRoot);
        const initializationBackup = { root: initBackupRoot, manifest: getInitializationBackupManifest(initBackupRoot) };
        const entrypoints = detectInstalledEntrypoints(normalizedTarget, orchestratorRoot, initAnswersCandidatePath);
        const choices = resolveUninstallChoices(normalizedTarget, orchestratorRoot, entrypoints.primary, options);
        if (skipBackups) {
            warnings.push(...describeSkippedBackups(orchestratorRoot, choices));
        }

        const journal = dryRun ? null : openUninstallJournal(normalizedTarget, timestamp, skipBackups, choices);

        let currentPhase = 'CLEANUP_FILES';
        let preserved: ReturnType<typeof removeBundleDirectory>;
        try {
            cleanUpProjectFiles(changes, initializationBackup, entrypoints, choices);

            if (options._testHooks && typeof options._testHooks.afterFileCleanup === 'function') {
                options._testHooks.afterFileCleanup();
            }

            currentPhase = 'CLEANUP_BUNDLE';
            preserved = removeBundleDirectory(changes, orchestratorRoot, choices.keepRuntimeArtifacts);
        } catch (error: unknown) {
            if (!journal || journal.records.length === 0) throw error;
            restoreWorkspaceAfterFailure(normalizedTarget, journal, currentPhase, error);
        }

        if (journal) {
            closeUninstallJournal(normalizedTarget, journal);
        }

        const taskFileRecoveryPath = !choices.keepTaskFile && isBackedUp(changes, TASK_QUEUE_FILENAME)
            ? path.join(changes.backupRoot, TASK_QUEUE_FILENAME)
            : '<none>';
        if (taskFileRecoveryPath !== '<none>') {
            warnings.push(
                dryRun
                    ? `Explicit TASK.md removal preview: recovery copy would be written to '${taskFileRecoveryPath}'.`
                    : `Explicit TASK.md removal completed. Recovery copy: '${taskFileRecoveryPath}'.`
            );
        }

        return {
            targetRoot: normalizedTarget,
            orchestratorRoot,
            initAnswersPath: initAnswersCandidatePath,
            initializationBackupRoot: initBackupRoot || '<none>',
            canonicalEntrypoint: entrypoints.canonical || '<unknown>',
            keepPrimaryEntrypoint: choices.keepPrimaryEntrypoint,
            keepTaskFile: choices.keepTaskFile,
            taskFileDecision: choices.taskFileDecision,
            taskFileRecoveryPath,
            keepRuntimeArtifacts: choices.keepRuntimeArtifacts,
            dryRun,
            skipBackups,
            backupRoot: changes.backedUp.size > 0 ? changes.backupRoot : '<none>',
            preservedRuntimePath: preserved.runtimePath || '<none>',
            preservedProjectMemoryPath: preserved.projectMemoryPath || '<none>',
            filesUpdated: changes.filesUpdated,
            filesDeleted: changes.filesDeleted,
            filesRestored: changes.filesRestored,
            directoriesDeleted: changes.directoriesDeleted,
            itemsBackedUp: changes.backedUp.size,
            rollbackStatus: dryRun ? 'NOT_NEEDED' : 'NOT_TRIGGERED',
            warningsCount: warnings.length,
            warnings,
            result: dryRun ? 'DRY_RUN' : 'SUCCESS',
            previewAffectedFiles: dryRun ? [...new Set(changes.previewAffectedFiles)] : []
        };
    }, { readOnly: dryRun });
}
