import { isPlainRecord } from './records';

/**
 * Files added before the task edits are ready. The restart records no compile.
 * The compile gate follows the edit, including when all the added files already exist.
 */
export const DEFERRED_COMPILE_FILES_FIELD = 'compile_deferred_for_files';

/** The files a restart without a compile waits for; empty for every restart that compiled. */
export function readDeferredCompileFiles(restartDetails: unknown): string[] {
    const files = isPlainRecord(restartDetails) ? restartDetails[DEFERRED_COMPILE_FILES_FIELD] : null;
    return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string' && file !== '') : [];
}
