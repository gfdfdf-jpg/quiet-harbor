import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveActiveTaskIds } from '../../core/active-task-state';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { getErrorMessage } from '../../gate-runtime/timeline/task-events-io-result';
import { resolveReviewScratchRoot, resolveReviewScratchRoots } from '../../gates/review/review-scratch-paths';
import * as gateHelpers from '../../gates/shared/helpers';

interface ReviewTempOwnership {
    task_id: string | null;
    task_id_key: string | null;
    review_type: string | null;
}

export interface ReviewTempFileScan {
    taskOwnedPaths: string[];
    stalePaths: string[];
    retainedPaths: string[];
    errors: string[];
}

const REVIEW_TEMP_STALE_AGE_MS = 24 * 60 * 60 * 1000;
const REVIEW_TEMP_REVIEW_TYPES = [
    'code',
    'db',
    'security',
    'refactor',
    'api',
    'test',
    'performance',
    'infra',
    'dependency'
] as const;

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
    const normalizedCandidatePath = gateHelpers.normalizePath(path.resolve(candidatePath)).toLowerCase();
    const normalizedRootPath = gateHelpers.normalizePath(path.resolve(rootPath)).toLowerCase();
    return normalizedCandidatePath === normalizedRootPath || normalizedCandidatePath.startsWith(`${normalizedRootPath}/`);
}

function normalizeTaskIdForComparison(taskId: unknown): string | null {
    const rawTaskId = String(taskId || '').trim();
    if (!rawTaskId) {
        return null;
    }
    try {
        return assertValidTaskId(rawTaskId).toLowerCase();
    } catch {
        return null;
    }
}

function normalizeReviewTypeForComparison(reviewType: string | null | undefined): string | null {
    const normalized = String(reviewType || '').trim().toLowerCase();
    return REVIEW_TEMP_REVIEW_TYPES.includes(normalized as typeof REVIEW_TEMP_REVIEW_TYPES[number])
        ? normalized
        : null;
}

function parseReviewTempFileNameOwnership(fileName: string): ReviewTempOwnership {
    const normalizedFileName = String(fileName || '').trim();
    const normalizedLowerFileName = normalizedFileName.toLowerCase();
    for (const reviewType of REVIEW_TEMP_REVIEW_TYPES) {
        for (const marker of [`-${reviewType}-`, `-${reviewType}.`]) {
            let searchFromIndex = normalizedLowerFileName.length;
            while (searchFromIndex > 0) {
                const markerIndex = normalizedLowerFileName.lastIndexOf(marker, searchFromIndex - 1);
                if (markerIndex <= 0) {
                    break;
                }
                const candidateTaskId = normalizedFileName.slice(0, markerIndex);
                const candidateTaskIdKey = normalizeTaskIdForComparison(candidateTaskId);
                if (candidateTaskIdKey) {
                    return {
                        task_id: candidateTaskId,
                        task_id_key: candidateTaskIdKey,
                        review_type: reviewType
                    };
                }
                searchFromIndex = markerIndex;
            }
        }
    }

    return {
        task_id: null,
        task_id_key: null,
        review_type: null
    };
}

function getReviewTempRelativeSegments(reviewTempRoot: string, candidatePath: string): string[] {
    const resolvedReviewTempRoot = path.resolve(reviewTempRoot);
    const resolvedCandidatePath = path.resolve(candidatePath);
    if (!isPathInsideRoot(resolvedCandidatePath, resolvedReviewTempRoot)) {
        return [];
    }
    const relativePath = gateHelpers.normalizePath(path.relative(resolvedReviewTempRoot, resolvedCandidatePath));
    if (!relativePath || relativePath === '.') {
        return [];
    }
    return relativePath.split('/').filter((segment) => segment.length > 0);
}

function inspectReviewTempOwnership(reviewTempRoot: string, candidatePath: string): ReviewTempOwnership {
    const relativeSegments = getReviewTempRelativeSegments(reviewTempRoot, candidatePath);
    let taskId: string | null = null;
    let taskIdKey: string | null = null;
    let reviewType: string | null = null;
    const lastSegmentIndex = relativeSegments.length - 1;

    for (let index = 0; index < lastSegmentIndex; index += 1) {
        const segment = relativeSegments[index];
        const segmentTaskIdKey = normalizeTaskIdForComparison(segment);
        const nextSegmentReviewType = normalizeReviewTypeForComparison(relativeSegments[index + 1] || '');
        if (segmentTaskIdKey && nextSegmentReviewType) {
            taskId = segment;
            taskIdKey = segmentTaskIdKey;
            reviewType = nextSegmentReviewType;
        }
    }

    const fileNameOwnership = parseReviewTempFileNameOwnership(path.basename(candidatePath));
    if (!taskIdKey && fileNameOwnership.task_id_key) {
        taskId = fileNameOwnership.task_id;
        taskIdKey = fileNameOwnership.task_id_key;
    }
    if (!reviewType && fileNameOwnership.review_type) {
        reviewType = fileNameOwnership.review_type;
    }

    return {
        task_id: taskId,
        task_id_key: taskIdKey,
        review_type: reviewType
    };
}

export function isReviewTempPathOwnedByTask(reviewTempRoot: string, candidatePath: string, taskId: string): boolean {
    const normalizedTaskId = normalizeTaskIdForComparison(taskId);
    if (!normalizedTaskId) {
        return false;
    }

    const ownership = inspectReviewTempOwnership(reviewTempRoot, candidatePath);
    if (ownership.task_id_key === normalizedTaskId) {
        return true;
    }

    const relativeSegments = getReviewTempRelativeSegments(reviewTempRoot, candidatePath);
    if (relativeSegments.some((segment) => segment.toLowerCase() === normalizedTaskId)) {
        return true;
    }

    return path.basename(candidatePath).toLowerCase().startsWith(`${normalizedTaskId}-`);
}

export function isTaskOwnedReviewTempPath(repoRoot: string, taskId: string, candidatePath: string): boolean {
    let resolvedCandidatePath: string | null;
    try {
        resolvedCandidatePath = gateHelpers.resolvePathInsideRepo(candidatePath, repoRoot, { allowMissing: true });
    } catch {
        return false;
    }
    if (!resolvedCandidatePath) {
        return false;
    }
    if (!gateHelpers.isPathRealpathInsideRoot(resolvedCandidatePath, repoRoot, { allowMissing: true })) {
        return false;
    }
    const reviewScratchRoot = resolveReviewScratchRoot(repoRoot);
    if (!isPathInsideRoot(resolvedCandidatePath, reviewScratchRoot)) {
        return false;
    }
    if (!gateHelpers.isPathRealpathInsideRoot(resolvedCandidatePath, reviewScratchRoot, { allowMissing: true })) {
        return false;
    }
    return isReviewTempPathOwnedByTask(reviewScratchRoot, resolvedCandidatePath, taskId);
}

function resolveReviewTempActiveTaskIdKeys(repoRoot: string, currentTaskId: string): Set<string> {
    const activeTaskIds = resolveActiveTaskIds(repoRoot, gateHelpers.joinOrchestratorPath(repoRoot, ''), undefined,
        { respectTerminalQueueStatus: true });
    const currentTaskIdKey = normalizeTaskIdForComparison(currentTaskId);
    const activeTaskIdKeys = new Set<string>();
    for (const activeTaskId of activeTaskIds) {
        const activeTaskIdKey = normalizeTaskIdForComparison(activeTaskId);
        if (!activeTaskIdKey || activeTaskIdKey === currentTaskIdKey) {
            continue;
        }
        activeTaskIdKeys.add(activeTaskIdKey);
    }
    return activeTaskIdKeys;
}

function fileNameStartsWithTaskId(fileName: string, taskIdKey: string): boolean {
    return fileName.toLowerCase().startsWith(taskIdKey) && !/^[a-z0-9]/iu.test(fileName.slice(taskIdKey.length));
}

function isReviewTempPathOwnedByAnyTask(reviewTempRoot: string, candidatePath: string, taskIdKeys: ReadonlySet<string>): boolean {
    const ownership = inspectReviewTempOwnership(reviewTempRoot, candidatePath);
    if (ownership.task_id_key && taskIdKeys.has(ownership.task_id_key)) {
        return true;
    }

    const relativeSegments = getReviewTempRelativeSegments(reviewTempRoot, candidatePath);
    if (relativeSegments.some((segment) => taskIdKeys.has(segment.toLowerCase()))) {
        return true;
    }

    const fileName = path.basename(candidatePath);
    return [...taskIdKeys].some((taskIdKey) => fileNameStartsWithTaskId(fileName, taskIdKey));
}

/** Another active task may own a name that starts with its id: the longer id always, a shorter one through a dashed review type. */
function isNamedByAnotherActiveTask(fileName: string, taskId: string, activeTaskIdKeys: ReadonlySet<string>): boolean {
    return [...activeTaskIdKeys].some((otherKey) => fileNameStartsWithTaskId(fileName, otherKey)
        && (otherKey.length > taskId.length || /^-[a-z]/u.test(fileName.slice(otherKey.length))));
}

/**
 * Cleanup deletes only a file whose owner is certain. A task directory names its owner; a flat name does so unless
 * another active task fits it too or the text after the task id reads like one more id segment (`3`, `F1`).
 */
function isReviewTempFileCertainlyOwnedByTask(
    reviewTempRoot: string,
    filePath: string,
    taskId: string,
    activeTaskIdKeys: ReadonlySet<string>
): boolean {
    if (!isReviewTempPathOwnedByTask(reviewTempRoot, filePath, taskId)) {
        return false;
    }
    const directories = getReviewTempRelativeSegments(reviewTempRoot, filePath).slice(0, -1);
    const taskIdKey = taskId.toLowerCase();
    if (directories.some((segment) => segment.toLowerCase() === taskIdKey)) {
        return true;
    }
    if (directories.some((segment) => /^T-/iu.test(segment) && normalizeTaskIdForComparison(segment))) {
        return false;
    }
    const fileName = path.basename(filePath);
    return !/^-[0-9A-Z]/u.test(fileName.slice(taskId.length))
        && !isNamedByAnotherActiveTask(fileName, taskId, activeTaskIdKeys);
}

function isReviewTempFileStale(candidatePath: string, nowMs: number): boolean {
    try {
        const stat = fs.statSync(candidatePath);
        return nowMs - stat.mtimeMs >= REVIEW_TEMP_STALE_AGE_MS;
    } catch {
        return false;
    }
}

function classifyReviewTempFile(
    reviewTempRoot: string,
    filePath: string,
    taskId: string,
    activeTaskIdKeys: ReadonlySet<string>,
    nowMs: number
): 'task_owned' | 'stale' | 'retained' {
    if (isReviewTempFileCertainlyOwnedByTask(reviewTempRoot, filePath, taskId, activeTaskIdKeys)) {
        return 'task_owned';
    }
    if (!isReviewTempFileStale(filePath, nowMs)
        || isReviewTempPathOwnedByAnyTask(reviewTempRoot, filePath, activeTaskIdKeys)
        || !inspectReviewTempOwnership(reviewTempRoot, filePath).task_id_key) {
        return 'retained';
    }
    return 'stale';
}

function* walkReviewTempFiles(reviewTempRoot: string, errors: string[]): Generator<string> {
    const directoryQueue = [reviewTempRoot];
    while (directoryQueue.length > 0) {
        const currentDirectory = directoryQueue.pop() as string;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(currentDirectory, { withFileTypes: true });
        } catch (error) {
            errors.push(
                `Failed to read review temp directory '${gateHelpers.normalizePath(currentDirectory)}': ${getErrorMessage(error)}`
            );
            continue;
        }

        for (const entry of entries) {
            const entryPath = path.join(currentDirectory, entry.name);
            if (entry.isDirectory()) {
                directoryQueue.push(entryPath);
            } else if (entry.isFile()) {
                yield entryPath;
            }
        }
    }
}

export function scanReviewTempFiles(repoRoot: string, taskId: string): ReviewTempFileScan {
    const taskOwnedPaths = new Set<string>();
    const stalePaths = new Set<string>();
    const retainedPaths = new Set<string>();
    const errors: string[] = [];
    const nowMs = Date.now();
    const activeTaskIdKeys = resolveReviewTempActiveTaskIdKeys(repoRoot, taskId);

    for (const reviewTempRoot of resolveReviewScratchRoots(repoRoot)) {
        if (!fs.existsSync(reviewTempRoot) || !fs.statSync(reviewTempRoot).isDirectory()) {
            continue;
        }
        for (const filePath of walkReviewTempFiles(reviewTempRoot, errors)) {
            const ownership = classifyReviewTempFile(reviewTempRoot, filePath, taskId, activeTaskIdKeys, nowMs);
            if (ownership === 'task_owned') {
                taskOwnedPaths.add(filePath);
            } else if (ownership === 'stale') {
                stalePaths.add(filePath);
            } else {
                retainedPaths.add(gateHelpers.normalizePath(filePath));
            }
        }
    }

    return {
        taskOwnedPaths: [...taskOwnedPaths].sort(),
        stalePaths: [...stalePaths].sort(),
        retainedPaths: [...retainedPaths].sort(),
        errors
    };
}
