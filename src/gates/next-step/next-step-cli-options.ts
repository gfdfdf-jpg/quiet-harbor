import * as path from 'node:path';

import { normalizePath, resolvePathInsideRepo } from '../shared/helpers';
import type { NextStepOptions } from './next-step-resolution-context';

export interface NextStepCliOptions {
    taskId?: unknown;
    repoRoot?: unknown;
    eventsRoot?: unknown;
    reviewsRoot?: unknown;
    preflightPath?: unknown;
    positionals?: unknown;
    inspectionRetry?: unknown;
}

function parseTaskIdFromPreflightPath(preflightPath: string): string | null {
    const basename = path.basename(preflightPath).trim();
    const suffix = '-preflight.json';
    if (!basename.endsWith(suffix)) {
        return null;
    }
    return basename.slice(0, -suffix.length) || null;
}

function pickConsistentTaskId(candidates: Array<{ source: string; value: string | null }>): string {
    const normalized = candidates
        .map((candidate) => ({
            source: candidate.source,
            value: String(candidate.value || '').trim()
        }))
        .filter((candidate) => candidate.value);
    const uniqueValues = [...new Set(normalized.map((candidate) => candidate.value))];
    if (uniqueValues.length > 1) {
        throw new Error(`Conflicting task identifiers for next-step: ${normalized.map((candidate) => `${candidate.source}=${candidate.value}`).join(', ')}.`);
    }
    return uniqueValues[0] || '';
}

/** One task id and the runtime roots, however the command line names them; every root must stay inside the repository. */
export function parseNextStepCliOptions(options: NextStepCliOptions): NextStepOptions {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const positionals = Array.isArray(options.positionals)
        ? options.positionals.map((value) => String(value || '').trim()).filter(Boolean)
        : [];
    const preflightPathText = String(options.preflightPath || '').trim();
    let resolvedPreflightPath: string | null = null;
    if (preflightPathText) {
        const rejectedPreflightPath = normalizePath(path.resolve(repoRoot, preflightPathText));
        try {
            resolvedPreflightPath = resolvePathInsideRepo(preflightPathText, repoRoot, { allowMissing: true });
        } catch {
            throw new Error(
                `PreflightPath must resolve inside repo root without symlink or junction escape: ${rejectedPreflightPath}. ` +
                'The derived ReviewsRoot must resolve inside repo root without symlink or junction escape.'
            );
        }
    }
    const taskId = pickConsistentTaskId([
        { source: '--task-id', value: String(options.taskId || '').trim() || null },
        { source: 'positional', value: positionals[0] || null },
        { source: '--preflight-path', value: resolvedPreflightPath ? parseTaskIdFromPreflightPath(resolvedPreflightPath) : null }
    ]);
    let reviewsRoot: string | null = resolvedPreflightPath ? path.dirname(resolvedPreflightPath) : null;
    if (options.reviewsRoot) {
        const requestedReviewsRoot = String(options.reviewsRoot).trim();
        const rejectedReviewsRoot = normalizePath(path.resolve(repoRoot, requestedReviewsRoot));
        try {
            reviewsRoot = resolvePathInsideRepo(requestedReviewsRoot, repoRoot, { allowMissing: true });
        } catch {
            throw new Error(
                `ReviewsRoot must resolve inside repo root without symlink or junction escape: ${rejectedReviewsRoot}`
            );
        }
    }
    const eventsRoot = options.eventsRoot
        ? resolvePathInsideRepo(String(options.eventsRoot), repoRoot, { allowMissing: true })
        : null;
    return {
        taskId,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        inspectionRetry: String(options.inspectionRetry || '').trim() || null
    };
}
