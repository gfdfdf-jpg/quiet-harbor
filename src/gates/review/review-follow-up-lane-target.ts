import * as path from 'node:path';

import { assertCanonicalTaskId, isCanonicalTaskId } from '../../core/task-ids';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import { getReviewFindingsFollowUpTasksArtifactPath } from './review-follow-up-artifact-identity';
import { normalizeText, resolveInputPathInsideRepo } from './review-follow-up-input-files';

const REVIEW_TYPE_TOKEN_PATTERN = /^[a-z][a-z0-9_-]*$/u;
const REVIEW_TYPE_MAX_LENGTH = 64;

export interface MaterializeReviewFindingsFollowUpTasksOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    dispositionArtifactPath?: string | null;
    receiptPath?: string | null;
    artifactPath?: string | null;
    reviewsRoot?: string | null;
}

export interface FollowUpLaneTarget {
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    artifactPath: string;
    dispositionArtifactPath: string;
}

export function assertReviewTypeToken(value: unknown): string {
    const reviewType = normalizeText(value).toLowerCase();
    if (!reviewType) {
        throw new Error('ReviewType must not be empty.');
    }
    if (reviewType.length > REVIEW_TYPE_MAX_LENGTH) {
        throw new Error(`ReviewType must be ${REVIEW_TYPE_MAX_LENGTH} characters or fewer.`);
    }
    if (!REVIEW_TYPE_TOKEN_PATTERN.test(reviewType)) {
        throw new Error('ReviewType must be a file-safe token matching <letter>[a-z0-9_-]*.');
    }
    return reviewType;
}

export function isReviewTypeToken(value: unknown): boolean {
    try {
        assertReviewTypeToken(value);
        return true;
    } catch {
        return false;
    }
}

function resolveFollowUpArtifactPath(repoRoot: string, reviewsRoot: string, inputPath: string): string {
    const resolved = resolveInputPathInsideRepo(repoRoot, inputPath, 'ArtifactPath');
    const root = path.resolve(reviewsRoot);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
        throw new Error(`ArtifactPath must stay inside reviews root: ${inputPath}`);
    }
    if (!path.basename(resolved).endsWith('-follow-ups.json')) {
        throw new Error('ArtifactPath must be a follow-up JSON artifact path ending in -follow-ups.json.');
    }
    return resolved;
}

export function getFallbackArtifactPath(repoRoot: string, taskId: string, reviewType: string): string {
    const safeTaskId = isCanonicalTaskId(taskId) ? normalizeText(taskId) : 'UNKNOWN-TASK';
    const safeReviewType = isReviewTypeToken(reviewType) ? assertReviewTypeToken(reviewType) : 'unknown-review';
    return joinOrchestratorPath(
        repoRoot,
        path.join('runtime', 'reviews', `${safeTaskId}-${safeReviewType}-findings-follow-ups.json`)
    );
}

/** Resolves one lane's task, review type and files. Rejected input still yields a safe target for the blocked diagnostic. */
export function resolveFollowUpLaneTarget(
    repoRoot: string, options: MaterializeReviewFindingsFollowUpTasksOptions
): { target: FollowUpLaneTarget; violation: string | null } {
    let taskId = normalizeText(options.taskId);
    let reviewType = normalizeText(options.reviewType).toLowerCase();
    let reviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    let dispositionArtifactPath = '';
    let artifactPath = getFallbackArtifactPath(repoRoot, taskId, reviewType);
    try {
        taskId = assertCanonicalTaskId(taskId);
        reviewType = assertReviewTypeToken(reviewType);
        artifactPath = getFallbackArtifactPath(repoRoot, taskId, reviewType);
        reviewsRoot = options.reviewsRoot
            ? resolveInputPathInsideRepo(repoRoot, options.reviewsRoot, 'ReviewsRoot')
            : reviewsRoot;
        dispositionArtifactPath = options.dispositionArtifactPath
            ? resolveInputPathInsideRepo(repoRoot, options.dispositionArtifactPath, 'DispositionArtifactPath')
            : path.join(reviewsRoot, `${taskId}-${reviewType}-findings-disposition.json`);
        artifactPath = resolveFollowUpArtifactPath(
            repoRoot,
            reviewsRoot,
            options.artifactPath || getReviewFindingsFollowUpTasksArtifactPath(dispositionArtifactPath)
        );
        return { target: { reviewsRoot, taskId, reviewType, artifactPath, dispositionArtifactPath }, violation: null };
    } catch (error: unknown) {
        return {
            target: {
                reviewsRoot,
                taskId: isCanonicalTaskId(taskId) ? taskId : 'UNKNOWN-TASK',
                reviewType: isReviewTypeToken(reviewType) ? assertReviewTypeToken(reviewType) : 'unknown-review',
                artifactPath,
                dispositionArtifactPath: dispositionArtifactPath
                    || normalizePath(path.resolve(repoRoot, String(options.dispositionArtifactPath || '')))
            },
            violation: error instanceof Error ? error.message : String(error)
        };
    }
}
