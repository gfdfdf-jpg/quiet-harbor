import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from './records';

/**
 * Files added before the task edits are ready. The restart records no compile.
 * The compile gate follows the edit, including when all the added files already exist.
 */
export const DEFERRED_COMPILE_FILES_FIELD = 'compile_deferred_for_files';

/** Wait for the first real edit, then only for new paths that are still missing. */
export function pendingScopeEdits(repoRoot: string, added: readonly string[], changed: readonly string[]): string[] {
    const untouched = added.filter(file => !changed.includes(file));
    return untouched.length === added.length ? untouched : untouched.filter(file => !fs.existsSync(path.resolve(repoRoot, file)));
}

/** The files a restart without a compile waits for; empty for every restart that compiled. */
export function readDeferredCompileFiles(restartDetails: unknown): string[] {
    const files = isPlainRecord(restartDetails) ? restartDetails[DEFERRED_COMPILE_FILES_FIELD] : null;
    return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string' && file !== '') : [];
}
