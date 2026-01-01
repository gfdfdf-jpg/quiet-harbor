import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { resolveInputPathInsideRepo } from './review-follow-up-input-files';

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function tryWriteFollowUpArtifact(filePath: string, artifact: unknown, repoRoot: string, label: string): string | null {
    return tryWriteFollowUpArtifactContent(filePath, `${JSON.stringify(artifact, null, 2)}\n`, repoRoot, label);
}

function tryWriteFollowUpArtifactContent(
    filePath: string,
    content: string | Buffer,
    repoRoot: string,
    label: string
): string | null {
    let temporaryPath: string | null = null;
    try {
        const parentPath = fs.realpathSync(path.dirname(filePath));
        resolveInputPathInsideRepo(fs.realpathSync(repoRoot), parentPath, 'Follow-up artifact parent');
        if (fs.existsSync(filePath)) {
            const stat = fs.lstatSync(filePath);
            if (stat.isSymbolicLink() || stat.nlink > 1) throw new Error('Follow-up artifact path is an unsafe file link.');
        }
        temporaryPath = path.join(parentPath, `.garda-follow-up-${randomUUID()}.tmp`);
        fs.writeFileSync(temporaryPath, content, typeof content === 'string' ? { encoding: 'utf8', flag: 'wx' } : { flag: 'wx' });
        // Rename replaces the directory entry rather than following a substituted
        // destination link between the ownership check and the final write.
        fs.renameSync(temporaryPath, path.join(parentPath, path.basename(filePath)));
        return null;
    } catch (error) {
        return `${label} write failed: ${errorMessage(error)}`;
    } finally {
        if (temporaryPath && fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
    }
}

export function readPublishedFollowUpArtifactBytes(filePath: string): Buffer | null {
    try {
        const stat = fs.lstatSync(filePath);
        return stat.isFile() && !stat.isSymbolicLink() ? fs.readFileSync(filePath) : null;
    } catch {
        return null;
    }
}

export function restorePublishedFollowUpArtifact(
    filePath: string,
    previousBytes: Buffer | null,
    repoRoot: string
): string | null {
    if (previousBytes) {
        return tryWriteFollowUpArtifactContent(
            filePath, previousBytes, repoRoot, 'Review findings follow-up artifact restore'
        );
    }
    try {
        // Unlinking removes only the directory entry this run published.
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        return null;
    } catch (error) {
        return `Review findings follow-up artifact restore failed: ${errorMessage(error)}`;
    }
}
