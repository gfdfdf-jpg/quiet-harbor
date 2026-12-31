import * as fs from 'node:fs';
import * as path from 'node:path';
import { ALL_AGENT_ENTRYPOINT_FILES, resolveBundleName } from '../../core/constants';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { getProviderBridgeDirectoryPaths, RETIRED_PROVIDER_ORCHESTRATOR_PROFILES } from '../../core/provider-registry';
import { RETIRED_PUBLIC_BUNDLE_ASSETS } from '../../core/public-bundle-assets';
import { BUNDLE_SYNC_ITEMS } from '../common';

export function isGitPointerFile(rootPath: string): boolean {
    try {
        return !fs.lstatSync(path.join(rootPath, '.git')).isDirectory();
    } catch {
        return false;
    }
}

export function getUpdateRollbackItems(rootPath: string, initAnswersResolvedPath: string): string[] {
    // A linked worktree's .git is a gitdir file: its hooks live in the shared Git directory,
    // outside this root, so a root-relative snapshot cannot contain them.
    const hookItems = isGitPointerFile(rootPath) ? [] : ['.git/hooks/pre-commit'];
    const items = [
        ...ALL_AGENT_ENTRYPOINT_FILES,
        TASK_QUEUE_FILENAME,
        '.claude/settings.local.json',
        '.qwen/settings.json',
        ...getProviderBridgeDirectoryPaths(),
        ...Object.keys(RETIRED_PROVIDER_ORCHESTRATOR_PROFILES).map(file => path.posix.dirname(file)),
        '.gitignore',
        ...hookItems,
        resolveBundleName() + '/runtime/agent-init-state.json',
        resolveBundleName() + '/live',
        resolveBundleName() + '/live/docs/project-memory',
        ...BUNDLE_SYNC_ITEMS.map((item) => `${resolveBundleName()}/${item}`),
        ...RETIRED_PUBLIC_BUNDLE_ASSETS.map((item) => `${resolveBundleName()}/${item}`)
    ];

    const rootResolved = path.resolve(rootPath);
    const answersResolved = path.resolve(initAnswersResolvedPath);
    const rel = path.relative(rootResolved, answersResolved).replace(/\\/g, '/');
    items.push(rel);

    return [...new Set(items)].sort();
}
