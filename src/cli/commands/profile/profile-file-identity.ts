import * as fs from 'node:fs';
import { lstatFileIdentitySync } from '../../../core/file-stat';

export interface ProfileDirectoryIdentity {
    dev: number;
    ino: number;
}

export function profileFileIdentityMatches(
    left: ProfileDirectoryIdentity,
    right: ProfileDirectoryIdentity
): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

export function openPathWithoutFollowing(filePath: string, flags: number): number {
    return fs.openSync(filePath, flags | fs.constants.O_NOFOLLOW);
}

export function unlinkObservedPath(filePath: string, observedIdentity: fs.Stats): boolean {
    const currentIdentity = lstatFileIdentitySync(filePath);
    if (!currentIdentity.isFile() || currentIdentity.isSymbolicLink()) return false;
    if (!profileFileIdentityMatches(currentIdentity, observedIdentity)) return false;
    fs.unlinkSync(filePath);
    return true;
}
