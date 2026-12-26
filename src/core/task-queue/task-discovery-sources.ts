import * as fs from 'node:fs';
import * as path from 'node:path';

function isMissingPathError(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/**
 * ENOENT alone is not proof of absence: a dangling link anywhere on the path reports it too.
 * Absence is confirmed only when the nearest existing ancestor is a real directory without the entry.
 */
function isConfirmedAbsentPath(targetPath: string): boolean {
    const target = path.resolve(targetPath);
    const ancestor = findNearestExistingPath(target);
    if (ancestor === undefined) {
        return false;
    }
    if (ancestor === null) {
        return true;
    }
    if (ancestor === target) {
        return false;
    }
    try {
        // The nearest existing entry may be a valid link to a directory; a dangling one throws here.
        return fs.statSync(ancestor).isDirectory();
    } catch {
        return false;
    }
}

/** The nearest path whose entry exists, null when nothing on the path exists, undefined when an entry cannot be read. */
function findNearestExistingPath(targetPath: string): string | null | undefined {
    let current = path.resolve(targetPath);
    for (;;) {
        try {
            fs.lstatSync(current);
            return current;
        } catch (error) {
            if (!isMissingPathError(error)) {
                return undefined;
            }
            const parent = path.dirname(current);
            if (parent === current) {
                return null;
            }
            current = parent;
        }
    }
}

const MISSING_TASK_EVENTS_ENTRY = '\0missing-task-events-entry';

/**
 * The first entry strictly below the bundle on the way to `targetPath` that is a link (junctions included), or null.
 * Entries are checked one by one with lstat, so no spelling or case comparison decides the identity; a link above the
 * bundle keeps the whole bundle together and is allowed. Read failures other than a missing entry propagate.
 */
function findLinkedBundleComponent(bundleRoot: string, targetPath: string): string | null {
    const resolvedBundleRoot = path.resolve(bundleRoot);
    const relativeTarget = path.relative(resolvedBundleRoot, path.resolve(targetPath));
    if (!relativeTarget || relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) {
        return null;
    }
    let current = resolvedBundleRoot;
    for (const segment of relativeTarget.split(path.sep)) {
        current = path.join(current, segment);
        try {
            if (fs.lstatSync(current).isSymbolicLink()) {
                return current;
            }
        } catch (error) {
            if (isMissingPathError(error)) {
                return null;
            }
            throw error;
        }
    }
    return null;
}

/**
 * A linked task-events entry, or a linked runtime ancestor, may point at another inventory, so only the real
 * runtime/task-events directory of this bundle is authoritative.
 */
function describeTaskEventsContainmentError(bundleRoot: string, taskEventsDir: string): string | null {
    try {
        if (fs.lstatSync(taskEventsDir).isSymbolicLink()) {
            return `runtime task-events directory: is a link (${taskEventsDir}). Remove the link and restore the local task-events directory.`;
        }
        const linkedAncestor = findLinkedBundleComponent(bundleRoot, path.dirname(taskEventsDir));
        if (linkedAncestor) {
            return `runtime task-events directory: resolves through a linked runtime ancestor (${linkedAncestor}) at '${taskEventsDir}'. `
                + 'Remove the link and restore the local runtime directory.';
        }
        return null;
    } catch (error) {
        if (isMissingPathError(error) && isConfirmedAbsentPath(taskEventsDir)) {
            return describeMissingTaskEventsContainmentError(bundleRoot, taskEventsDir) ?? MISSING_TASK_EVENTS_ENTRY;
        }
        return describeDiscoveryError('runtime task-events directory entry', taskEventsDir, error);
    }
}

/**
 * Absence proves nothing when the existing part of the path leaves this bundle: a linked runtime without task-events
 * would otherwise read as missing, and cleanup would then delete inside the link target.
 */
function describeMissingTaskEventsContainmentError(bundleRoot: string, taskEventsDir: string): string | null {
    try {
        const linkedAncestor = findLinkedBundleComponent(bundleRoot, taskEventsDir);
        return linkedAncestor
            ? `runtime task-events directory: is absent under a linked runtime ancestor (${linkedAncestor}) at '${taskEventsDir}'. `
                + 'Remove the link and restore the local runtime directory.'
            : null;
    } catch (error) {
        return describeDiscoveryError('runtime task-events ancestor', taskEventsDir, error);
    }
}

/**
 * Timelines and the task queue are authoritative only as regular files with a single link: a symbolic or hard link
 * may share another task's or workspace's contents, and a special file (for example a FIFO) cannot be read safely.
 */
export function isSingleLinkRegularFile(entry: fs.Stats): boolean {
    return entry.isFile() && entry.nlink <= 1;
}

export function describeDiscoveryError(source: string, filePath: string, error: unknown): string {
    const { code, path: errorPath } = (error as NodeJS.ErrnoException | null) ?? {};
    const message = error instanceof Error ? error.message : String(error);
    const repair = code === 'ENOTDIR' || code === 'EISDIR' || code === 'ENOENT'
        ? 'Restore the expected file or directory.'
        : 'Check read permissions and restore the file or directory if damaged.';
    return `${source}: ${code ? `${code} ` : ''}${message} (${errorPath || filePath}). ${repair}`;
}

/** `missing` is a confirmed absence; `unknown` names a linked or unreadable directory. */
export type TaskEventsListing =
    | { status: 'complete'; entries: string[] }
    | { status: 'missing' }
    | { status: 'unknown'; error: string };

export function listTaskEventsDirectory(bundleRoot: string, taskEventsDir: string): TaskEventsListing {
    // The entry type is checked before enumeration, so a linked inventory is never followed.
    const containmentError = describeTaskEventsContainmentError(bundleRoot, taskEventsDir);
    if (containmentError === MISSING_TASK_EVENTS_ENTRY) {
        return { status: 'missing' };
    }
    if (containmentError) {
        return { status: 'unknown', error: containmentError };
    }
    try {
        return { status: 'complete', entries: fs.readdirSync(taskEventsDir) };
    } catch (error) {
        return isMissingPathError(error) && isConfirmedAbsentPath(taskEventsDir)
            ? { status: 'missing' }
            : { status: 'unknown', error: describeDiscoveryError('runtime task-events directory', taskEventsDir, error) };
    }
}

/**
 * Null content without an error is a confirmed absence, so there is no queue to read; any other failure hides
 * queue-only active tasks.
 */
export function readTaskQueueContent(taskPath: string): { content: string | null; error: string | null } {
    try {
        const entry = fs.lstatSync(taskPath);
        if (!isSingleLinkRegularFile(entry)) {
            // A linked queue may belong to another workspace and a special file cannot be read safely, so neither can
            // prove which local tasks are inactive; the entry is not opened.
            return {
                content: null,
                error: entry.isSymbolicLink() || entry.isFile()
                    ? `task queue TASK.md: is a link (${taskPath}). Remove the link and restore TASK.md as a regular file.`
                    : `task queue TASK.md: is not a regular file (${taskPath}). Restore TASK.md as a regular file.`
            };
        }
    } catch (error) {
        return {
            content: null,
            error: isMissingPathError(error) && isConfirmedAbsentPath(taskPath)
                ? null
                : describeDiscoveryError('task queue TASK.md', taskPath, error)
        };
    }
    try {
        return { content: fs.readFileSync(taskPath, 'utf8'), error: null };
    } catch (error) {
        return { content: null, error: describeDiscoveryError('task queue TASK.md', taskPath, error) };
    }
}
