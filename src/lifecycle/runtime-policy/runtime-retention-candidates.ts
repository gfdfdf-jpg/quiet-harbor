import * as fs from 'node:fs';
import * as path from 'node:path';
import { rebuildIndex } from '../../gate-runtime/reviews-index';
import {
    assertCanonicalTaskId,
    parseStructuredTaskArtifactTaskId
} from '../../core/task-ids';
import { isTaskScopedRuntimeCandidateCategory } from '../cleanup/runtime-cleanup-ownership';

export interface CandidateGroup {
    categories: Set<string>;
    count: number;
    newestMtimeMs: number;
}

function parseTaskIdFromTaskEvents(fileName: string): string | null {
    if (!fileName.endsWith('.jsonl') || fileName === 'all-tasks.jsonl') {
        return null;
    }
    try {
        return assertCanonicalTaskId(fileName.slice(0, -'.jsonl'.length));
    } catch {
        return null;
    }
}

function parseTaskIdFromWorkingPlan(fileName: string): string | null {
    if (!fileName.endsWith('.md')) {
        return null;
    }
    try {
        return assertCanonicalTaskId(fileName.slice(0, -'.md'.length));
    } catch {
        return null;
    }
}

function parseTaskIdFromProjectMemoryArtifact(fileName: string): string | null {
    for (const suffix of ['-impact.json', '-update.json']) {
        if (!fileName.endsWith(suffix)) {
            continue;
        }
        try {
            return assertCanonicalTaskId(fileName.slice(0, -suffix.length));
        } catch {
            return null;
        }
    }
    return null;
}

function parseTaskIdFromTaskDirectory(fileName: string): string | null {
    try {
        return assertCanonicalTaskId(fileName);
    } catch {
        return null;
    }
}

function parseTaskIdFromTaskLedgerArtifact(fileName: string): string | null {
    if (!fileName.endsWith('.json')) {
        return null;
    }
    try {
        return assertCanonicalTaskId(fileName.slice(0, -'.json'.length));
    } catch {
        return null;
    }
}

function parseTaskIdFromTmpArtifact(candidatePath: string, fileName: string): string | null {
    try {
        if (assertCanonicalTaskId(fileName)) {
            return fileName;
        }
    } catch {
        // Fall through to structured task artifact parsing.
    }
    if (path.basename(path.dirname(candidatePath)) === 'reviews') {
        return null;
    }
    return parseStructuredTaskArtifactTaskId(fileName);
}

function parseTaskIdFromCandidatePath(
    candidatePath: string,
    category: string,
    indexedReviewTaskIds: ReadonlyMap<string, string> = new Map()
): string | null {
    if (!isTaskScopedRuntimeCandidateCategory(category)) {
        return null;
    }
    const fileName = path.basename(candidatePath);
    switch (category) {
        case 'manual-validation':
        case 'compact':
            return parseTaskIdFromTaskDirectory(fileName);
        case 'reviews':
            return indexedReviewTaskIds.get(fileName) || null;
        case 'task-events':
            return parseTaskIdFromTaskEvents(fileName)
                ?? (fileName.endsWith('.completeness.json')
                    ? parseTaskIdFromTaskEvents(fileName.replace(/\.completeness\.json$/, '.jsonl'))
                    : null);
        case 'plans':
            return parseTaskIdFromWorkingPlan(fileName);
        case 'project-memory':
            return parseTaskIdFromProjectMemoryArtifact(fileName);
        case 'task-ledger':
            return parseTaskIdFromTaskLedgerArtifact(fileName);
        case 'tmp':
            return parseTaskIdFromTmpArtifact(candidatePath, fileName);
        default:
            return null;
    }
}

export function newestArtifactMtime(file: string): number {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return Number.MAX_SAFE_INTEGER;
    let newest = stat.mtimeMs;
    if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file)) newest = Math.max(newest, newestArtifactMtime(path.join(file, name)));
    }
    return newest;
}

export function contributesToRetentionAge(category: string): boolean {
    return category !== 'task-ledger';
}

export function groupRetentionCandidatesByTask(
    candidates: ReadonlyArray<{ path: string; category: string; taskId?: string }>
): Map<string, CandidateGroup> {
    const candidateGroups = new Map<string, CandidateGroup>();
    const reviewTaskIdsByDirectory = new Map<string, ReadonlyMap<string, string>>();
    for (const candidate of candidates) {
        const reviewDirectory = !candidate.taskId && candidate.category === 'reviews'
            ? path.dirname(candidate.path)
            : null;
        let indexedReviewTaskIds: ReadonlyMap<string, string> = new Map();
        if (reviewDirectory) {
            indexedReviewTaskIds = reviewTaskIdsByDirectory.get(reviewDirectory) || new Map();
            if (!reviewTaskIdsByDirectory.has(reviewDirectory)) {
                indexedReviewTaskIds = new Map(
                    rebuildIndex(reviewDirectory).entries.map((entry) => [entry.fileName, entry.taskId])
                );
                reviewTaskIdsByDirectory.set(reviewDirectory, indexedReviewTaskIds);
            }
        }
        // The inventory has already validated ownership, including trees outside the review index.
        const taskId = candidate.taskId ? assertCanonicalTaskId(candidate.taskId) : parseTaskIdFromCandidatePath(
            candidate.path,
            candidate.category,
            indexedReviewTaskIds
        );
        if (!taskId) {
            continue;
        }
        const group = candidateGroups.get(taskId) ?? {
            categories: new Set<string>(),
            count: 0,
            newestMtimeMs: 0
        };
        group.categories.add(candidate.category);
        group.count += 1;
        if (contributesToRetentionAge(candidate.category)) {
            try {
                group.newestMtimeMs = Math.max(group.newestMtimeMs, newestArtifactMtime(candidate.path));
            } catch {
                group.newestMtimeMs = Number.MAX_SAFE_INTEGER;
            }
        }
        candidateGroups.set(taskId, group);
    }
    return candidateGroups;
}
