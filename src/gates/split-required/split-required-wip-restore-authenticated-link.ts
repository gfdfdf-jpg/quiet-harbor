import * as fs from 'node:fs';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { sameFileIdentity, sameFileSnapshot } from './split-required-wip-file-snapshot-identity';
import { unlinkTargetBoundToOpenedParent } from './split-required-wip-restore-bound-removal';
import { readDescriptorBuffer } from './split-required-wip-restore-descriptor-io';
import { NO_FOLLOW_FLAG } from './split-required-wip-restore-parent-binding';
import type { RepoParentDescriptorTarget } from './split-required-wip-restore-parent-binding';

/** An open working file that may be published at the target only while path, descriptor and bytes still agree. */
export interface AuthenticatedLinkSource {
    path: string;
    descriptor: number;
    identity: fs.Stats;
    content: Buffer;
}

function assertAuthenticatedLinkSource(
    source: AuthenticatedLinkSource,
    relativePath: string,
    sourceLabel: string
): void {
    const descriptorIdentity = fs.fstatSync(source.descriptor);
    const pathIdentity = lstatFileIdentitySync(source.path);
    if (!descriptorIdentity.isFile()
        || pathIdentity.isSymbolicLink()
        || !pathIdentity.isFile()
        || !sameFileSnapshot(source.identity, descriptorIdentity)
        || !sameFileSnapshot(descriptorIdentity, pathIdentity)) {
        throw new Error(
            `restore ${sourceLabel} changed before authenticated no-clobber link: ${relativePath}`
        );
    }
    const sourceContent = readDescriptorBuffer(source.descriptor, descriptorIdentity, relativePath);
    if (!sourceContent.equals(source.content)) {
        throw new Error(
            `restore ${sourceLabel} bytes changed before authenticated no-clobber link: ${relativePath}`
        );
    }
}

// Node links by pathname, not by the retained descriptor. These checks detect
// substitutions but cannot prevent transient publication between link and check.
// Callers require exclusive operational access to targets and restore working files.
export function linkAuthenticatedSourceNoClobber(
    parentTarget: RepoParentDescriptorTarget,
    source: AuthenticatedLinkSource,
    relativePath: string,
    sourceLabel: string
): fs.Stats {
    assertAuthenticatedLinkSource(source, relativePath, sourceLabel);
    fs.linkSync(source.path, parentTarget.targetPath);
    let targetDescriptor: number | null = null;
    try {
        targetDescriptor = fs.openSync(
            parentTarget.targetPath,
            fs.constants.O_RDONLY | NO_FOLLOW_FLAG
        );
        const linkedIdentity = fs.fstatSync(targetDescriptor);
        const descriptorIdentity = fs.fstatSync(source.descriptor);
        const sourcePathMatches = authenticatedLinkSourcePathMatches(source, relativePath);
        let sourceContentMatches = false;
        try {
            sourceContentMatches = readDescriptorBuffer(
                source.descriptor,
                descriptorIdentity,
                relativePath
            ).equals(source.content);
        } catch {
            sourceContentMatches = false;
        }
        if (linkedIdentity.isFile()
            && sameFileIdentity(source.identity, linkedIdentity)
            && descriptorIdentity.isFile()
            && sameFileIdentity(source.identity, descriptorIdentity)
            && linkedIdentity.size === source.content.length
            && descriptorIdentity.size === source.content.length
            && linkedIdentity.mode === descriptorIdentity.mode
            && descriptorIdentity.mode === source.identity.mode
            && sourceContentMatches
            && sourcePathMatches) {
            return linkedIdentity;
        }

        const targetIsAuthenticatedSource = linkedIdentity.isFile()
            && sameFileIdentity(source.identity, linkedIdentity);
        if (!targetIsAuthenticatedSource && sourcePathMatches) {
            throw new Error(
                `restore target changed after authenticated no-clobber link: ${relativePath}`
            );
        }
        if (!unlinkTargetBoundToOpenedParent(
            parentTarget,
            linkedIdentity,
            targetDescriptor,
            false
        )) {
            throw new Error(`restore target changed before failed authenticated link cleanup: ${relativePath}`);
        }
        throw new Error(
            `restore ${sourceLabel} changed during authenticated no-clobber link: ${relativePath}`
        );
    } finally {
        if (targetDescriptor !== null) {
            fs.closeSync(targetDescriptor);
        }
    }
}

export function authenticatedLinkSourcePathMatches(source: AuthenticatedLinkSource, relativePath: string): boolean {
    try {
        const descriptorIdentity = fs.fstatSync(source.descriptor);
        const pathIdentity = lstatFileIdentitySync(source.path);
        return descriptorIdentity.isFile()
            && !pathIdentity.isSymbolicLink()
            && pathIdentity.isFile()
            && sameFileIdentity(source.identity, descriptorIdentity)
            && sameFileIdentity(descriptorIdentity, pathIdentity)
            && descriptorIdentity.size === source.content.length
            && descriptorIdentity.mode === source.identity.mode
            && readDescriptorBuffer(
                source.descriptor,
                descriptorIdentity,
                relativePath
            ).equals(source.content);
    } catch {
        return false;
    }
}

export function removeAuthenticatedLinkSourceIfMatches(
    sourcePath: string,
    sourceDescriptor: number,
    expectedIdentity: fs.Stats
): boolean {
    return unlinkTargetBoundToOpenedParent(
        { descriptor: -1, targetPath: sourcePath },
        expectedIdentity,
        sourceDescriptor,
        false
    );
}
