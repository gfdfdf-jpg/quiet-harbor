import * as fs from 'node:fs';
import * as path from 'node:path';

import { sha256Hex } from '../../core/project-memory';
import type { CatalogArtifact, CatalogRowProvenance } from './sqlite-catalog-contracts';
import {
    CanonicalCatalogInputError,
    portableRelativePath,
    readContainedRegularFile
} from './sqlite-catalog-source-files';
import { shaOrNull } from './sqlite-catalog-source-records';

const MAX_REVIEW_ARTIFACT_CANDIDATES = 4096;
const MAX_REVIEW_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_REVIEW_ARTIFACT_TOTAL_BYTES = 128 * 1024 * 1024;

export interface ArtifactCandidate {
    readonly taskId: string;
    readonly reviewAttemptId: string | null;
    readonly kind: string;
    readonly fullPath: string;
    readonly expectedContentSha256: string;
    readonly provenance: CatalogRowProvenance;
}

export function storeArtifactCandidate(
    candidates: Map<string, ArtifactCandidate>,
    artifactPath: string,
    candidate: ArtifactCandidate
): void {
    const existing = candidates.get(artifactPath);
    if (existing) {
        const exactDuplicate = existing.taskId === candidate.taskId
            && existing.reviewAttemptId === candidate.reviewAttemptId
            && existing.kind === candidate.kind
            && existing.fullPath === candidate.fullPath
            && existing.expectedContentSha256 === candidate.expectedContentSha256;
        if (exactDuplicate) return;
        throw new CanonicalCatalogInputError(
            candidate.provenance.sourcePath,
            `artifact '${artifactPath}' has conflicting canonical ownership or integrity declarations.`
        );
    }
    if (candidates.size >= MAX_REVIEW_ARTIFACT_CANDIDATES) {
        throw new CanonicalCatalogInputError(
            candidate.provenance.sourcePath,
            `review artifact candidate count exceeds the limit of ${MAX_REVIEW_ARTIFACT_CANDIDATES}.`
        );
    }
    candidates.set(artifactPath, candidate);
}

export function addArtifactCandidates(
    candidates: Map<string, ArtifactCandidate>,
    repoRoot: string,
    reviewsRoot: string,
    taskId: string,
    attemptId: string | null,
    details: Record<string, unknown>,
    provenance: CatalogRowProvenance
): void {
    for (const [key, value] of Object.entries(details)) {
        if (!key.endsWith('_path') || typeof value !== 'string' || !value.trim()) continue;
        const kind = key.slice(0, -'_path'.length);
        const expectedContentSha256 = shaOrNull(details[`${kind}_sha256`]);
        if (!expectedContentSha256) continue;
        const fullPath = path.isAbsolute(value) ? path.resolve(value) : path.resolve(repoRoot, value);
        const relativeToReviews = path.relative(reviewsRoot, fullPath);
        if (
            relativeToReviews === '..'
            || relativeToReviews.startsWith(`..${path.sep}`)
            || path.isAbsolute(relativeToReviews)
        ) {
            continue;
        }
        try {
            const stat = fs.lstatSync(fullPath);
            if (stat.isSymbolicLink() || !stat.isFile()) continue;
        } catch {
            continue;
        }
        const artifactPath = portableRelativePath(repoRoot, fullPath);
        storeArtifactCandidate(candidates, artifactPath, {
            taskId,
            reviewAttemptId: attemptId,
            kind,
            fullPath,
            expectedContentSha256,
            provenance
        });
    }
}

export function materializeArtifacts(
    repoRoot: string,
    workspaceRealPath: string,
    candidates: Map<string, ArtifactCandidate>
): CatalogArtifact[] {
    let remainingBytes = MAX_REVIEW_ARTIFACT_TOTAL_BYTES;
    return [...candidates.entries()].map(([artifactPath, candidate]) => {
        const snapshot = readContainedRegularFile(
            repoRoot,
            workspaceRealPath,
            candidate.fullPath,
            Math.min(MAX_REVIEW_ARTIFACT_BYTES, remainingBytes)
        );
        remainingBytes -= snapshot.stat.size;
        const contentSha256 = sha256Hex(snapshot.content);
        if (contentSha256 !== candidate.expectedContentSha256) {
            throw new CanonicalCatalogInputError(
                candidate.provenance.sourcePath,
                `artifact '${snapshot.relativePath}' does not match event-declared SHA-256.`
            );
        }
        return {
            artifactId: sha256Hex(`${artifactPath}\0${contentSha256}`),
            taskId: candidate.taskId,
            reviewAttemptId: candidate.reviewAttemptId,
            kind: candidate.kind,
            path: snapshot.relativePath,
            contentSha256,
            sizeBytes: snapshot.stat.size,
            modifiedAtUtc: snapshot.stat.mtime.toISOString(),
            provenance: {
                sourceKind: 'review_artifact',
                sourcePath: snapshot.relativePath,
                sourceContentSha256: contentSha256,
                sourceObservedAtUtc: candidate.provenance.sourceObservedAtUtc,
                sourceSequence: null,
                sourceOffset: null,
                sourceTimestampUtc: null,
                recordContentSha256: contentSha256
            }
        };
    });
}
