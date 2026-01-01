import { isPlainRecord } from './records';

/**
 * Names the files a restart added to the task before they exist. Compiling without them would only be repeated after
 * they are written, so that restart records no compile and the compile gate runs once when the files are ready.
 */
export const DEFERRED_COMPILE_FILES_FIELD = 'compile_deferred_for_files';

/** The files a restart without a compile waits for; empty for every restart that compiled. */
export function readDeferredCompileFiles(restartDetails: unknown): string[] {
    const files = isPlainRecord(restartDetails) ? restartDetails[DEFERRED_COMPILE_FILES_FIELD] : null;
    return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string' && file !== '') : [];
}
