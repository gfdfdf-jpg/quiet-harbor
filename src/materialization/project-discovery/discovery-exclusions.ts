import { resolveBundleName } from '../../core/constants';
import { normalizeRelativePath } from '../../core/paths';

const _BASE_EXCLUDED_PATH_FRAGMENTS = Object.freeze([
    '/.git/', '/node_modules/', '/.next/', '/dist/', '/build/',
    '/target/', '/bin/', '/obj/', '/runtime/'
]);

export function getExcludedPathFragments(): readonly string[] {
    return [..._BASE_EXCLUDED_PATH_FRAGMENTS, `/${resolveBundleName()}/`];
}

const _STATIC_EXCLUDED_TOP_LEVEL_DIRS = ['.git', 'node_modules', 'dist', 'build', 'target', 'bin', 'obj', 'runtime'];

export function getExcludedTopLevelDirs(): Set<string> {
    return new Set([resolveBundleName(), ..._STATIC_EXCLUDED_TOP_LEVEL_DIRS]);
}

export function isExcludedDiscoveryRelativePath(relativePath: string): boolean {
    const normalized = normalizeRelativePath(relativePath);
    if (!normalized) {
        return false;
    }
    const wrapped = `/${normalized}/`;
    return getExcludedPathFragments().some((fragment) => wrapped.includes(fragment));
}
