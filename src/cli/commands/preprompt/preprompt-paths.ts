import * as fs from 'node:fs';
import * as path from 'node:path';

export function toPortableRepoPath(targetRoot: string, filePath: string): string {
    const resolvedTargetRoot = path.resolve(targetRoot);
    const resolvedFilePath = path.resolve(filePath);
    const relative = path.relative(resolvedTargetRoot, resolvedFilePath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        return relative.replace(/\\/g, '/');
    }
    return filePath.replace(/\\/g, '/');
}

export function fileExists(filePath: string): boolean {
    try {
        return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}
