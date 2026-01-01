import * as fs from 'node:fs';
import * as path from 'node:path';
import { readdirRecursiveFiles } from '../common';

function listRelativeFiles(directoryPath: string): string[] {
    return readdirRecursiveFiles(directoryPath)
        .map((filePath) => path.relative(directoryPath, filePath).replace(/\\/g, '/'))
        .sort();
}

function areFilesEquivalent(leftPath: string, rightPath: string): boolean {
    const leftStats = fs.lstatSync(leftPath);
    const rightStats = fs.lstatSync(rightPath);

    if (leftStats.isSymbolicLink() || rightStats.isSymbolicLink()) {
        return leftStats.isSymbolicLink()
            && rightStats.isSymbolicLink()
            && fs.readlinkSync(leftPath) === fs.readlinkSync(rightPath);
    }

    if (!leftStats.isFile() || !rightStats.isFile()) {
        return false;
    }

    if (leftStats.size !== rightStats.size) {
        return false;
    }

    return fs.readFileSync(leftPath).equals(fs.readFileSync(rightPath));
}

function areDirectoriesEquivalent(
    sourceDirectory: string,
    destinationDirectory: string,
    options: { allowExtraDestinationFiles: boolean }
): boolean {
    if (!fs.existsSync(destinationDirectory) || !fs.lstatSync(destinationDirectory).isDirectory()) {
        return false;
    }

    const sourceFiles = listRelativeFiles(sourceDirectory);
    const destinationFiles = listRelativeFiles(destinationDirectory);
    const destinationFileSet = new Set(destinationFiles);

    for (const relativeFile of sourceFiles) {
        if (!destinationFileSet.has(relativeFile)) {
            return false;
        }

        if (!areFilesEquivalent(
            path.join(sourceDirectory, relativeFile),
            path.join(destinationDirectory, relativeFile)
        )) {
            return false;
        }
    }

    return options.allowExtraDestinationFiles || sourceFiles.length === destinationFiles.length;
}

function isDirectoryEquivalentAllowingOnlyExtraFiles(
    sourceDirectory: string,
    destinationDirectory: string,
    allowedExtraDestinationFiles: readonly string[]
): boolean {
    if (!fs.existsSync(destinationDirectory) || !fs.lstatSync(destinationDirectory).isDirectory()) {
        return false;
    }

    const sourceFiles = listRelativeFiles(sourceDirectory);
    const destinationFiles = listRelativeFiles(destinationDirectory);
    const sourceFileSet = new Set(sourceFiles);
    const allowedExtraSet = new Set(allowedExtraDestinationFiles.map((filePath) => filePath.replace(/\\/g, '/')));

    for (const relativeFile of sourceFiles) {
        if (!destinationFiles.includes(relativeFile)) {
            return false;
        }

        if (!areFilesEquivalent(
            path.join(sourceDirectory, relativeFile),
            path.join(destinationDirectory, relativeFile)
        )) {
            return false;
        }
    }

    for (const relativeFile of destinationFiles) {
        if (!sourceFileSet.has(relativeFile) && !allowedExtraSet.has(relativeFile)) {
            return false;
        }
    }

    return true;
}

export function doesSyncItemMatchSource(sourceRoot: string, deployedBundleRoot: string, item: string): boolean {
    const sourceItemPath = path.join(sourceRoot, item);
    if (!fs.existsSync(sourceItemPath)) {
        return true;
    }

    const deployedItemPath = path.join(deployedBundleRoot, item);
    if (!fs.existsSync(deployedItemPath)) {
        return false;
    }

    const sourceStats = fs.lstatSync(sourceItemPath);
    const deployedStats = fs.lstatSync(deployedItemPath);
    if (sourceStats.isDirectory() !== deployedStats.isDirectory()) {
        return false;
    }

    if (sourceStats.isDirectory()) {
        return areDirectoriesEquivalent(sourceItemPath, deployedItemPath, {
            allowExtraDestinationFiles: item.toLowerCase() === 'src'
        });
    }

    return areFilesEquivalent(sourceItemPath, deployedItemPath);
}

function isPathInsideDirectory(directoryPath: string, candidatePath: string): boolean {
    const relative = path.relative(path.resolve(directoryPath), path.resolve(candidatePath));
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function verifySyncedItemsRestoredFromBackup(
    deployedBundleRoot: string,
    syncBackupRoot: string,
    preexistingMap: Record<string, boolean>,
    runningScriptPath: string | null
): void {
    for (const item of Object.keys(preexistingMap)) {
        const destinationPath = path.join(deployedBundleRoot, item);
        const existedBeforeSync = Boolean(preexistingMap[item]);

        if (!existedBeforeSync) {
            if (fs.existsSync(destinationPath)) {
                throw new Error(`Synced item '${item}' still exists after rollback`);
            }
            continue;
        }

        const backupPath = path.join(syncBackupRoot, item);
        if (!fs.existsSync(backupPath)) {
            throw new Error(`Missing backup entry for '${item}': ${backupPath}`);
        }
        if (!fs.existsSync(destinationPath)) {
            throw new Error(`Synced item '${item}' was not restored`);
        }

        const backupStats = fs.lstatSync(backupPath);
        const destinationStats = fs.lstatSync(destinationPath);
        if (backupStats.isDirectory() !== destinationStats.isDirectory()) {
            throw new Error(`Synced item '${item}' restored with mismatched path type`);
        }

        if (backupStats.isDirectory()) {
            const allowedExtraDestinationFiles = item.toLowerCase() === 'src'
                && runningScriptPath !== null
                && isPathInsideDirectory(destinationPath, runningScriptPath)
                ? [path.relative(destinationPath, runningScriptPath).replace(/\\/g, '/')]
                : [];
            if (!isDirectoryEquivalentAllowingOnlyExtraFiles(
                backupPath,
                destinationPath,
                allowedExtraDestinationFiles
            )) {
                throw new Error(`Synced item '${item}' differs from rollback backup after restore`);
            }
            continue;
        }

        if (!areFilesEquivalent(backupPath, destinationPath)) {
            throw new Error(`Synced item '${item}' differs from rollback backup after restore`);
        }
    }
}
