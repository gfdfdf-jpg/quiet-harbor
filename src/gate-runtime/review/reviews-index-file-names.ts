import { BUILT_IN_REVIEW_TYPE_IDS } from '../../core/review-catalog';
import {
    buildKnownReviewArtifactSuffixes,
    isCanonicalTaskId,
    KNOWN_REVIEW_ARTIFACT_SUFFIXES,
    TASK_ID_MAX_LENGTH
} from '../../core/task-ids';

const REVIEW_PATTERN_CACHE_LIMIT = 64;
const immutableReviewSnapshotPatternCache = new Map<string, RegExp | null>();
const immutableReviewArtifactTypePatternCache = new Map<string, RegExp | null>();

export const KNOWN_SUFFIXES = KNOWN_REVIEW_ARTIFACT_SUFFIXES;
/** The kept bytes of a task entry belong to the same task as its `-task-mode.json`. */
const TASK_MODE_COPY_PATTERN = /^(T-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)-(task-mode-[0-9a-f]{64}\.json(?:\.gz)?)$/u;

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function buildReviewTypePatternAlternatives(reviewTypeIds: readonly string[]): string[] {
    return [...new Set(reviewTypeIds)]
        .filter((reviewType) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(reviewType))
        .sort((left, right) => right.length - left.length || left.localeCompare(right))
        .map(escapeRegex);
}

function setBoundedPatternCache(
    cache: Map<string, RegExp | null>,
    key: string,
    value: RegExp | null
): RegExp | null {
    if (cache.size >= REVIEW_PATTERN_CACHE_LIMIT) {
        const oldestKey = cache.keys().next().value;
        if (typeof oldestKey === 'string') {
            cache.delete(oldestKey);
        }
    }
    cache.set(key, value);
    return value;
}

function buildImmutableReviewSnapshotPattern(reviewTypeIds: readonly string[]): RegExp | null {
    const alternatives = buildReviewTypePatternAlternatives(reviewTypeIds);
    const cacheKey = alternatives.join('\u0000');
    if (immutableReviewSnapshotPatternCache.has(cacheKey)) {
        return immutableReviewSnapshotPatternCache.get(cacheKey) || null;
    }
    if (alternatives.length === 0) {
        return setBoundedPatternCache(immutableReviewSnapshotPatternCache, cacheKey, null);
    }
    return setBoundedPatternCache(immutableReviewSnapshotPatternCache, cacheKey, new RegExp(
        `^(T-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)-(${alternatives.join('|')})-`
        + '(artifact|receipt|findings-validation|findings-disposition|remediation-baseline)-([0-9a-f]{64})\\.(json|md)(\\.gz)?$',
        'u'
    ));
}

function buildImmutableReviewArtifactTypePattern(reviewTypeIds: readonly string[]): RegExp | null {
    const alternatives = buildReviewTypePatternAlternatives(reviewTypeIds);
    const cacheKey = alternatives.join('\u0000');
    if (immutableReviewArtifactTypePatternCache.has(cacheKey)) {
        return immutableReviewArtifactTypePatternCache.get(cacheKey) || null;
    }
    if (alternatives.length === 0) {
        return setBoundedPatternCache(immutableReviewArtifactTypePatternCache, cacheKey, null);
    }
    return setBoundedPatternCache(immutableReviewArtifactTypePatternCache, cacheKey, new RegExp(
        `^(${alternatives.join('|')})-`
        + '(artifact|receipt|findings-validation|findings-disposition|remediation-baseline)-([0-9a-f]{64})\\.(json|md)(\\.gz)?$',
        'u'
    ));
}

function parseReviewArtifactForKnownTask(
    fileName: string,
    taskId: string,
    reviewTypeIds: readonly string[]
): { taskId: string; artifactType: string } | null {
    const prefix = `${taskId}-`;
    if (!fileName.startsWith(prefix)) {
        return null;
    }
    const artifactType = fileName.slice(prefix.length);
    const immutableSnapshotMatch = buildImmutableReviewArtifactTypePattern(reviewTypeIds)
        ?.exec(artifactType) || null;
    if (immutableSnapshotMatch) {
        const [, , snapshotType, , extension] = immutableSnapshotMatch;
        const expectedExtension = snapshotType === 'artifact' ? 'md' : 'json';
        if (extension === expectedExtension) {
            return { taskId, artifactType };
        }
    }
    for (const suffix of buildKnownReviewArtifactSuffixes(reviewTypeIds)) {
        const expectedArtifactType = suffix.slice(1);
        if (artifactType === expectedArtifactType || artifactType === `${expectedArtifactType}.gz`) {
            return { taskId, artifactType };
        }
    }
    return null;
}

export function parseSnapshotAuthorizedReviewArtifactFileName(
    fileName: string,
    reviewTypeIdsByTask: ReadonlyMap<string, readonly string[]>,
    declaredTaskId: string | null = null
): { taskId: string; artifactType: string } | null {
    return parseSnapshotAuthorizedReviewArtifactFileNameDetails(
        fileName,
        reviewTypeIdsByTask,
        declaredTaskId
    ).parsed;
}

function collectMatchingTaskIds(
    fileName: string,
    reviewTypeIdsByTask: ReadonlyMap<string, readonly string[]>
): string[] {
    if (!fileName.startsWith('T-')) {
        return [];
    }
    const matchingTaskIds: string[] = [];
    let separatorIndex = fileName.indexOf('-', 2);
    while (separatorIndex > 0 && separatorIndex <= TASK_ID_MAX_LENGTH) {
        const candidateTaskId = fileName.slice(0, separatorIndex);
        if (reviewTypeIdsByTask.has(candidateTaskId)) {
            matchingTaskIds.push(candidateTaskId);
        }
        separatorIndex = fileName.indexOf('-', separatorIndex + 1);
    }
    return matchingTaskIds.reverse();
}

export function parseSnapshotAuthorizedReviewArtifactFileNameDetails(
    fileName: string,
    reviewTypeIdsByTask: ReadonlyMap<string, readonly string[]>,
    declaredTaskId: string | null = null
): {
    parsed: { taskId: string; artifactType: string } | null;
    requiresTaskBinding: boolean;
} {
    const matchingTaskIds = collectMatchingTaskIds(fileName, reviewTypeIdsByTask);
    const interpretations = new Map<string, { taskId: string; artifactType: string }>();
    for (const taskId of matchingTaskIds) {
        const parsed = parseReviewArtifactForKnownTask(
            fileName,
            taskId,
            reviewTypeIdsByTask.get(taskId) || BUILT_IN_REVIEW_TYPE_IDS
        );
        if (parsed) {
            interpretations.set(`${parsed.taskId}\u0000${parsed.artifactType}`, parsed);
        }
    }

    const legacyParsed = parseReviewArtifactFileNameFromKnownSuffixes(
        fileName,
        BUILT_IN_REVIEW_TYPE_IDS
    );
    if (legacyParsed) {
        interpretations.set(`${legacyParsed.taskId}\u0000${legacyParsed.artifactType}`, legacyParsed);
    }
    if (matchingTaskIds.length === 0) {
        return { parsed: legacyParsed, requiresTaskBinding: false };
    }
    const candidates = [...interpretations.values()];
    if (declaredTaskId) {
        const declaredCandidates = candidates.filter((candidate) => candidate.taskId === declaredTaskId);
        if (declaredCandidates.length === 1) {
            return { parsed: declaredCandidates[0], requiresTaskBinding: false };
        }
    }
    const interpretedTaskIds = new Set(candidates.map((candidate) => candidate.taskId));
    if (candidates.length > 0 && interpretedTaskIds.size === 1) {
        return { parsed: candidates[0], requiresTaskBinding: false };
    }
    // A filename that is valid for multiple tasks is not ownership evidence.
    // Current custom artifacts are resolved through their own task_id or a
    // task-bound companion artifact. Leave an unbound collision unindexed so
    // cleanup and retention cannot act on it under the wrong task lifecycle.
    return {
        parsed: null,
        requiresTaskBinding: candidates.length > 0
    };
}

function parseReviewArtifactFileNameFromKnownSuffixes(
    fileName: string,
    reviewTypeIds: readonly string[]
): { taskId: string; artifactType: string } | null {
    if (!fileName.startsWith('T-')) return null;

    const immutableSnapshotMatch = buildImmutableReviewSnapshotPattern(reviewTypeIds)?.exec(fileName) || null;
    if (immutableSnapshotMatch) {
        const [, taskId, , snapshotType, , extension] = immutableSnapshotMatch;
        const expectedExtension = snapshotType === 'artifact' ? 'md' : 'json';
        if (extension === expectedExtension && isCanonicalTaskId(taskId)) {
            return {
                taskId,
                artifactType: fileName.slice(taskId.length + 1)
            };
        }
    }

    const taskModeCopy = TASK_MODE_COPY_PATTERN.exec(fileName);
    if (taskModeCopy && isCanonicalTaskId(taskModeCopy[1])) {
        return { taskId: taskModeCopy[1], artifactType: taskModeCopy[2] };
    }

    // Try known suffixes first for deterministic parsing
    for (const suffix of buildKnownReviewArtifactSuffixes(reviewTypeIds)) {
        if (fileName.endsWith(suffix)) {
            const taskId = fileName.slice(0, fileName.length - suffix.length);
            if (taskId.length > 2) {
                return { taskId, artifactType: suffix.slice(1) };
            }
        }
        // Also match compressed variants of the same artifact suffix.
        const gzSuffix = `${suffix}.gz`;
        if (fileName.endsWith(gzSuffix)) {
            const taskId = fileName.slice(0, fileName.length - gzSuffix.length);
            if (taskId.length > 2) {
                return { taskId, artifactType: gzSuffix.slice(1) };
            }
        }
    }

    return null;
}

export function parseReviewArtifactFileName(
    fileName: string,
    reviewTypeIds: readonly string[] = BUILT_IN_REVIEW_TYPE_IDS
): { taskId: string; artifactType: string } | null {
    const knownSuffixMatch = parseReviewArtifactFileNameFromKnownSuffixes(fileName, reviewTypeIds);
    if (knownSuffixMatch) {
        return knownSuffixMatch;
    }

    // Fallback for simple task IDs (T-NNN-artifactType): split at
    // second `-` after the `T-` prefix. Only reliable for `T-\d+-`
    // formatted IDs; multi-segment IDs need a known suffix above.
    const match = /^(T-\d+)-(.+)$/.exec(fileName);
    if (match) {
        return { taskId: match[1], artifactType: match[2] };
    }

    return null;
}

export function buildArtifactTaskBindingCandidates(fileName: string): readonly string[] {
    const normalizedFileName = fileName.endsWith('.gz') ? fileName.slice(0, -3) : fileName;
    const prefersGzip = fileName.endsWith('.gz');
    const candidateBaseNames = new Set<string>([normalizedFileName]);
    const scopedMetadataFileName = normalizedFileName.endsWith('-scoped.diff')
        ? normalizedFileName.replace(/-scoped\.diff$/u, '-scoped.json')
        : null;
    if (scopedMetadataFileName) {
        candidateBaseNames.add(scopedMetadataFileName);
    }
    if (normalizedFileName.endsWith('-review-context.md')) {
        candidateBaseNames.add(normalizedFileName.replace(/-review-context\.md$/u, '-review-context.json'));
    }
    if (/-(?:role-prompt|prompt-template|output-template)\.md$/u.test(normalizedFileName)) {
        candidateBaseNames.add(normalizedFileName.replace(
            /-(?:role-prompt|prompt-template|output-template)\.md$/u,
            '-review-context.json'
        ));
        candidateBaseNames.add(normalizedFileName.replace(
            /-(?:role-prompt|prompt-template|output-template)\.md$/u,
            '-evidence-manifest.json'
        ));
    }
    if (normalizedFileName.endsWith('-review-output.md')) {
        candidateBaseNames.add(normalizedFileName.replace(/-review-output\.md$/u, '-receipt.json'));
    }
    const hashedArtifactMatch = /^(.*)-artifact-([0-9a-f]{64})\.md$/u.exec(normalizedFileName);
    if (hashedArtifactMatch) {
        candidateBaseNames.add(`${hashedArtifactMatch[1]}-receipt-${hashedArtifactMatch[2]}.json`);
    }
    if (normalizedFileName.endsWith('.md')) {
        candidateBaseNames.add(`${normalizedFileName.slice(0, -3)}-receipt.json`);
    }

    const candidateFileNames: string[] = [];
    for (const candidateBaseName of candidateBaseNames) {
        const variants = prefersGzip
            ? [`${candidateBaseName}.gz`, candidateBaseName]
            : [candidateBaseName, `${candidateBaseName}.gz`];
        for (const variant of variants) {
            if (!candidateFileNames.includes(variant)) {
                candidateFileNames.push(variant);
            }
        }
    }
    return candidateFileNames;
}

export function taskIdsShareHierarchy(leftTaskId: string, rightTaskId: string): boolean {
    return leftTaskId === rightTaskId
        || leftTaskId.startsWith(`${rightTaskId}-`)
        || rightTaskId.startsWith(`${leftTaskId}-`);
}
