import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isPathRealpathInsideRoot } from '../shared/helpers';

const CACHE_AUTH_KEY_RELATIVE_PATH = path.join('garda-agent-orchestrator', 'workspace-snapshot-cache.key');

function resolveGitMetadataDirectory(repoRoot: string): string | null {
    try {
        const dotGitPath = path.join(path.resolve(repoRoot), '.git');
        const dotGitStat = fs.lstatSync(dotGitPath);
        if (dotGitStat.isDirectory() && !dotGitStat.isSymbolicLink()) {
            return fs.realpathSync.native(dotGitPath);
        }
        if (!dotGitStat.isFile() || dotGitStat.isSymbolicLink()) return null;
        const match = fs.readFileSync(dotGitPath, 'utf8').trim().match(/^gitdir:\s*(.+)$/u);
        if (!match) return null;
        const gitDirectory = path.resolve(path.dirname(dotGitPath), match[1]);
        const gitDirectoryStat = fs.lstatSync(gitDirectory);
        return gitDirectoryStat.isDirectory() && !gitDirectoryStat.isSymbolicLink()
            ? fs.realpathSync.native(gitDirectory)
            : null;
    } catch {
        return null;
    }
}

function resolveWorkspaceSnapshotCacheAuthKeyPath(repoRoot: string): {
    gitDirectory: string;
    keyPath: string;
} | null {
    const gitDirectory = resolveGitMetadataDirectory(repoRoot);
    if (!gitDirectory) return null;
    const keyPath = path.join(gitDirectory, CACHE_AUTH_KEY_RELATIVE_PATH);
    return isPathRealpathInsideRoot(keyPath, gitDirectory, { allowMissing: true })
        ? { gitDirectory, keyPath }
        : null;
}

function readWorkspaceSnapshotCacheAuthKeyFile(keyPath: string, gitDirectory: string): Buffer | null {
    try {
        const keyStat = fs.lstatSync(keyPath);
        if (!keyStat.isFile() || keyStat.isSymbolicLink()) return null;
        const keyRealPath = fs.realpathSync.native(keyPath);
        if (!isPathRealpathInsideRoot(keyRealPath, gitDirectory)) return null;
        const encodedKey = fs.readFileSync(keyRealPath, 'utf8').trim().toLowerCase();
        return /^[0-9a-f]{64}$/u.test(encodedKey) ? Buffer.from(encodedKey, 'hex') : null;
    } catch {
        return null;
    }
}

export function readWorkspaceSnapshotCacheAuthKey(repoRoot: string, createIfMissing: boolean): Buffer | null {
    const resolved = resolveWorkspaceSnapshotCacheAuthKeyPath(repoRoot);
    if (!resolved) return null;
    const existingKey = readWorkspaceSnapshotCacheAuthKeyFile(resolved.keyPath, resolved.gitDirectory);
    if (existingKey || !createIfMissing || fs.existsSync(resolved.keyPath)) return existingKey;

    const keyDirectory = path.dirname(resolved.keyPath);
    try {
        if (fs.existsSync(keyDirectory)) {
            const directoryStat = fs.lstatSync(keyDirectory);
            if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return null;
        } else {
            fs.mkdirSync(keyDirectory, { mode: 0o700 });
        }
        if (!isPathRealpathInsideRoot(keyDirectory, resolved.gitDirectory)) return null;
        const candidateKey = randomBytes(32);
        let descriptor: number | undefined;
        try {
            descriptor = fs.openSync(resolved.keyPath, 'wx', 0o600);
            fs.writeFileSync(descriptor, `${candidateKey.toString('hex')}\n`, 'utf8');
            fs.fsyncSync(descriptor);
        } finally {
            if (descriptor !== undefined) fs.closeSync(descriptor);
        }
        return candidateKey;
    } catch (error: unknown) {
        if (String((error as NodeJS.ErrnoException | undefined)?.code || '').toUpperCase() !== 'EEXIST') {
            return null;
        }
        return readWorkspaceSnapshotCacheAuthKeyFile(resolved.keyPath, resolved.gitDirectory);
    }
}
