import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { canonicalFilePathSync } from '../../core/file-stat';
import { observedInvocationValue, readInvocationFileContent, readInvocationPathObservation } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { readNativeRealpath } from '../../core/paths';
import { isCanonicalTaskId, parseKnownReviewArtifactTaskId } from '../../core/task-ids';
import { resolveEffectiveReviewLaneSetOrLegacy } from '../../policy/effective-review-lane-set';
import { buildArtifactTaskBindingCandidates, parseSnapshotAuthorizedReviewArtifactFileNameDetails } from './reviews-index-file-names';

const MAX_COMPRESSED_ARTIFACT_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_REVIEW_ARTIFACT_INPUT_BYTES = 64 * 1024 * 1024;

export function resolveContainedRegularReviewArtifact(
    reviewsDir: string,
    fileName: string,
    reviewsRootRealPath: string | null = null,
    observeReads = false
): { artifactPath: string; stat: fs.Stats } | null {
    const artifactPath = path.join(reviewsDir, fileName);
    try {
        let observed = null;
        if (observeReads) {
            readInvocationPathObservation(reviewsDir);
            observed = readInvocationPathObservation(artifactPath);
        }
        const stat = observed ? observedInvocationValue(observed.stat) : fs.lstatSync(artifactPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
            return null;
        }
        const reviewsRoot = reviewsRootRealPath || resolveReviewsRootRealPath(reviewsDir, observeReads);
        if (!reviewsRoot) return null;
        const artifactRealPath = observed ? observedInvocationValue(observed.realPath) : canonicalFilePathSync(artifactPath);
        // Native directory membership uses the stored filename, including its spelling.
        // Do not accept a case-insensitive alias as an exact catalog entry.
        if (observeReads && path.basename(readNativeRealpath(artifactPath)) !== fileName) return null;
        const relativePath = path.relative(reviewsRoot, artifactRealPath);
        if (
            relativePath === '..'
            || relativePath.startsWith(`..${path.sep}`)
            || path.isAbsolute(relativePath)
        ) {
            return null;
        }
        return { artifactPath: artifactRealPath, stat };
    } catch {
        return null;
    }
}

export function resolveReviewsRootRealPath(reviewsDir: string, observeReads = false): string | null {
    try {
        const observed = observeReads ? readInvocationPathObservation(reviewsDir) : null;
        return observed ? observedInvocationValue(observed.realPath) : fs.realpathSync(reviewsDir);
    } catch {
        return null;
    }
}

function readReviewArtifactText(
    reviewsDir: string,
    fileName: string,
    reviewsRootRealPath: string | null = null,
    observeReads = false
): string {
    const artifact = resolveContainedRegularReviewArtifact(reviewsDir, fileName, reviewsRootRealPath, observeReads);
    if (!artifact) {
        throw new Error(`Review artifact must be a regular file inside the reviews root: ${fileName}`);
    }
    if (artifact.stat.size > MAX_REVIEW_ARTIFACT_INPUT_BYTES) {
        throw new Error(`Review artifact exceeds the bounded input size: ${fileName}`);
    }
    if (observeReads) {
        const observed = readInvocationFileContent(artifact.artifactPath, MAX_REVIEW_ARTIFACT_INPUT_BYTES);
        if (observed) {
            const bytes = observed.copyBytes();
            return (fileName.endsWith('.gz')
                ? zlib.gunzipSync(bytes, { maxOutputLength: MAX_COMPRESSED_ARTIFACT_OUTPUT_BYTES }) : bytes).toString('utf8');
        }
    }
    if (!fileName.endsWith('.gz')) {
        return fs.readFileSync(artifact.artifactPath, 'utf8');
    }
    return zlib.gunzipSync(fs.readFileSync(artifact.artifactPath), {
        maxOutputLength: MAX_COMPRESSED_ARTIFACT_OUTPUT_BYTES
    }).toString('utf8');
}

export function collectSnapshotBackedReviewTypeIdsFromFileNames(
    reviewsDir: string,
    fileNames: readonly string[],
    reviewsRootRealPath: string | null = null,
    observeReads = false,
    artifactFileName?: string
): ReadonlyMap<string, readonly string[]> {
    const reviewTypeIdsByTask = new Map<string, readonly string[]>();
    for (const fileName of fileNames) {
        countNextStepWork('visit:review_index_file');
        const taskId = parseKnownReviewArtifactTaskId(fileName, ['-preflight.json']);
        // A single upsert only needs the task prefixes collectMatchingTaskIds can consult.
        // Keep every possible parent/child interpretation, including compressed preflights.
        if (!taskId || (artifactFileName !== undefined && !artifactFileName.startsWith(`${taskId}-`))) {
            continue;
        }
        try {
            const preflight = JSON.parse(
                readReviewArtifactText(reviewsDir, fileName, reviewsRootRealPath, observeReads)
            ) as Record<string, unknown>;
            if (String(preflight.task_id || '').trim() !== taskId) {
                continue;
            }
            reviewTypeIdsByTask.set(
                taskId,
                Object.freeze([...resolveEffectiveReviewLaneSetOrLegacy(preflight).all_review_ids])
            );
        } catch {
            // Invalid snapshots are not authority for custom artifact parsing.
        }
    }
    return reviewTypeIdsByTask;
}

export function collectSnapshotBackedReviewTypeIdsByTask(
    reviewsDir: string,
    artifactFileName?: string
): ReadonlyMap<string, readonly string[]> {
    let fileNames: string[];
    try {
        fileNames = fs.readdirSync(reviewsDir);
    } catch {
        return new Map<string, readonly string[]>();
    }
    return collectSnapshotBackedReviewTypeIdsFromFileNames(
        reviewsDir,
        fileNames,
        resolveReviewsRootRealPath(reviewsDir),
        false,
        artifactFileName
    );
}

function readDeclaredArtifactTaskId(
    reviewsDir: string,
    fileName: string,
    reviewsRootRealPath: string | null = null,
    observeReads = false
): string | null {
    const candidateFileNames = buildArtifactTaskBindingCandidates(fileName);
    for (const candidateFileName of candidateFileNames) {
        const candidateNameWithoutGzip = candidateFileName.endsWith('.gz')
            ? candidateFileName.slice(0, -3)
            : candidateFileName;
        if (!candidateNameWithoutGzip.endsWith('.json') && !candidateNameWithoutGzip.endsWith('.md')) {
            continue;
        }
        try {
            const payload = JSON.parse(
                readReviewArtifactText(reviewsDir, candidateFileName, reviewsRootRealPath, observeReads)
            ) as Record<string, unknown>;
            const taskId = String(payload.task_id || '').trim();
            if (isCanonicalTaskId(taskId)) {
                return taskId;
            }
        } catch {
            // Legacy markdown and missing scoped metadata do not carry task binding.
        }
    }
    return null;
}

export function parseSnapshotAuthorizedReviewArtifactFromDisk(
    fileName: string,
    reviewTypeIdsByTask: ReadonlyMap<string, readonly string[]>,
    reviewsDir: string,
    reviewsRootRealPath: string | null = null,
    observeReads = false
): { taskId: string; artifactType: string } | null {
    const unbound = parseSnapshotAuthorizedReviewArtifactFileNameDetails(
        fileName,
        reviewTypeIdsByTask
    );
    if (unbound.parsed || !unbound.requiresTaskBinding) {
        return unbound.parsed;
    }
    const declaredTaskId = readDeclaredArtifactTaskId(
        reviewsDir,
        fileName,
        reviewsRootRealPath,
        observeReads
    );
    if (!declaredTaskId) {
        return null;
    }
    return parseSnapshotAuthorizedReviewArtifactFileNameDetails(
        fileName,
        reviewTypeIdsByTask,
        declaredTaskId
    ).parsed;
}
