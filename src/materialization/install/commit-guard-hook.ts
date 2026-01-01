import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertContainedDestination } from '../../core/contained-filesystem';
import { pathExists, readTextFile } from '../../core/filesystem';
import { normalizeLineEndings } from '../../core/line-endings';
import {
    COMMIT_GUARD_END,
    COMMIT_GUARD_START,
    buildCommitGuardManagedBlock
} from '../content-builders';
import {
    applyMaterializationStage,
    createWriteTextFileStage
} from '../staged-side-effects';
import {
    assertCommitGuardHookMetadata,
    ensureCommitGuardHookExecutable,
    resolveCommitGuardHookDestination
} from './commit-guard-hook-path';
import type { BackupFileCallback } from './install-contracts';
import { escapeInstallRegex } from './install-filesystem-stage';

const LEGACY_COMMIT_GUARD_BUNDLE_NAMES = Object.freeze([
    ['ai', 'agent', 'orchestrator'].join('-'),
    ['agent', 'orchestrator'].join('-'),
    ['Octopus', 'agent', 'orchestrator'].join('-')
]);

function getCommitGuardManagedBlockPattern(global = false): RegExp {
    const markerPairs = [
        [COMMIT_GUARD_START, COMMIT_GUARD_END],
        ...LEGACY_COMMIT_GUARD_BUNDLE_NAMES.map((bundleName) => [
            `# ${bundleName}:commit-guard-start`,
            `# ${bundleName}:commit-guard-end`
        ])
    ];
    return new RegExp(
        markerPairs
            .map(([startMarker, endMarker]) => (
                `${escapeInstallRegex(startMarker)}[\\s\\S]*?${escapeInstallRegex(endMarker)}`
            ))
            .join('|'),
        global ? 'gm' : 'm'
    );
}

function replaceCommitGuardManagedBlocks(
    content: string,
    managedBlock: string
): string {
    let inserted = false;
    return content.replace(getCommitGuardManagedBlockPattern(true), function () {
        if (inserted) {
            return '';
        }
        inserted = true;
        return managedBlock;
    });
}

export function applyCommitGuardHook(
    targetRoot: string,
    enabled: boolean,
    dryRun: boolean,
    backupFile?: BackupFileCallback
): boolean {
    const gitDirPath = path.join(targetRoot, '.git');
    if (!fs.existsSync(gitDirPath)) {
        if (enabled) {
            throw new Error(
                `EnforceNoAutoCommit=true but .git directory is missing at '${gitDirPath}'. Initialize git or set EnforceNoAutoCommit=false in init answers.`
            );
        }
        return false;
    }

    const destination = resolveCommitGuardHookDestination(targetRoot);
    const { hookPath } = destination;
    const managedBlock = buildCommitGuardManagedBlock();
    const pattern = getCommitGuardManagedBlockPattern();

    function writeHook(content: string): void {
        assertCommitGuardHookMetadata(destination);
        assertContainedDestination(destination.binding);
        const stage = createWriteTextFileStage(hookPath, content, destination.root);
        applyMaterializationStage({
            label: stage.label,
            apply: () => {
                assertCommitGuardHookMetadata(destination);
                stage.apply();
                if (enabled) ensureCommitGuardHookExecutable(destination);
            },
            rollback: stage.rollback
        }, { dryRun });
    }

    if (!pathExists(hookPath)) {
        if (!enabled) return false;
        if (!dryRun) {
            const hookContent = `#!/usr/bin/env bash\n\n${managedBlock}\n`;
            writeHook(hookContent);
        }
        return true;
    }

    let content = normalizeLineEndings(readTextFile(hookPath), '\n');
    let updatedContent: string;

    if (enabled) {
        if (pattern.test(content)) {
            updatedContent = replaceCommitGuardManagedBlocks(
                content,
                managedBlock
            );
        } else if (!content.trim()) {
            updatedContent = `#!/usr/bin/env bash\n\n${managedBlock}\n`;
        } else {
            updatedContent = `${content.trimEnd()}\n\n${managedBlock}\n`;
        }
    } else if (pattern.test(content)) {
        updatedContent = `${content.replace(pattern, '').trimEnd()}\n`;
    } else {
        return false;
    }

    const needsExecutableMode = enabled && process.platform !== 'win32'
        && (fs.statSync(hookPath).mode & 0o111) !== 0o111;
    if (updatedContent === content && !needsExecutableMode) return false;
    if (backupFile) {
        backupFile(hookPath, '.git/hooks/pre-commit');
    }
    if (!dryRun) {
        writeHook(updatedContent);
    }
    return true;
}
