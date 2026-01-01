import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../../core/file-stat';

export function normalizeOutputPath(filePath: string): string {
    return path.resolve(filePath).replace(/\\/gu, '/');
}

export function sameManagedReviewCatalogFileIdentity(
    left: Pick<fs.BigIntStats, 'dev' | 'ino'>,
    right: Pick<fs.BigIntStats, 'dev' | 'ino'>
): boolean {
    return left.ino === right.ino && left.dev === right.dev;
}

/** Rejects a descriptor whose path no longer names the same single-link regular file. */
export function assertOpenedFileUnchanged(fd: number, filePath: string, failureMessage: string): void {
    const openedIdentity = fs.fstatSync(fd, { bigint: true });
    const pathIdentity = lstatFileIdentitySync(filePath, { bigint: true });
    if (
        !openedIdentity.isFile()
        || !pathIdentity.isFile()
        || pathIdentity.isSymbolicLink()
        || openedIdentity.nlink !== 1n
        || pathIdentity.nlink !== 1n
        || !sameManagedReviewCatalogFileIdentity(openedIdentity, pathIdentity)
    ) {
        throw new Error(failureMessage);
    }
}

export function ensureRealDirectoryInsideBundle(bundleRoot: string, directoryPath: string, label: string): void {
    const absoluteBundleRoot = path.resolve(bundleRoot);
    const absoluteDirectoryPath = path.resolve(directoryPath);
    const relativePath = path.relative(absoluteBundleRoot, absoluteDirectoryPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        throw new Error(`${label} must stay inside the review catalog bundle.`);
    }

    const resolvedBundleRoot = fs.realpathSync.native(absoluteBundleRoot);
    let currentPath = absoluteBundleRoot;
    let expectedRealPath = path.resolve(resolvedBundleRoot);
    const segments = relativePath.split(path.sep).filter(Boolean);
    for (const segment of segments) {
        currentPath = path.join(currentPath, segment);
        expectedRealPath = path.join(expectedRealPath, segment);
        if (!fs.existsSync(currentPath)) {
            fs.mkdirSync(currentPath);
        }
        const identity = fs.lstatSync(currentPath);
        if (!identity.isDirectory() || identity.isSymbolicLink()) {
            throw new Error(`${label} must be a real directory.`);
        }
        const actualRealPath = fs.realpathSync.native(currentPath);
        if (path.resolve(actualRealPath) !== path.resolve(expectedRealPath)) {
            throw new Error(`${label} resolves outside the review catalog bundle.`);
        }
    }
}

export function assertExistingRealDirectoryInsideBundle(bundleRoot: string, directoryPath: string, label: string): void {
    const absoluteBundleRoot = path.resolve(bundleRoot);
    const absoluteDirectoryPath = path.resolve(directoryPath);
    const relativePath = path.relative(absoluteBundleRoot, absoluteDirectoryPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        throw new Error(`${label} must stay inside the review catalog bundle.`);
    }
    const identity = fs.lstatSync(absoluteDirectoryPath);
    if (!identity.isDirectory() || identity.isSymbolicLink()) {
        throw new Error(`${label} must be a real directory.`);
    }
    const expectedRealPath = path.resolve(fs.realpathSync.native(absoluteBundleRoot), relativePath);
    const actualRealPath = path.resolve(fs.realpathSync.native(absoluteDirectoryPath));
    if (actualRealPath !== expectedRealPath) {
        throw new Error(`${label} resolves outside the review catalog bundle.`);
    }
}
