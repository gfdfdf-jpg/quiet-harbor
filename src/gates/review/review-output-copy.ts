import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createContainedFile } from '../../core/contained-filesystem';
import { writeFileAtomically } from '../../core/filesystem';
import { normalizePath } from '../../core/orchestrator-paths';
import { readValidationFile } from '../../core/project-validation-identity';
import { resolvePathInsideRepo } from '../shared/helpers';
import { resolveReviewScratchRoot } from './review-scratch-paths';

function comparable(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function hasNoLinks(file: string): boolean {
    let existing = file;
    while (true) {
        try {
            if (fs.lstatSync(existing).isSymbolicLink()) return false;
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
        const parent = path.dirname(existing);
        if (parent === existing) return false;
        existing = parent;
    }
    return comparable(fs.realpathSync(existing)) === comparable(existing);
}

function paths(repoRoot: string, taskId: string, reviewType: string, outputPath: string, sha256: string) {
    if (!/^[a-f0-9]{64}$/u.test(sha256) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(taskId)
        || taskId.length > 128) return null;
    const directory = path.resolve(resolveReviewScratchRoot(repoRoot), taskId, reviewType);
    const output = resolvePathInsideRepo(outputPath, repoRoot, { allowMissing: true, enforceInside: true });
    if (!output || comparable(path.dirname(output)) !== comparable(directory)
        || !/^review-output(?:-[a-f0-9]{16})?\.md$/u.test(path.basename(output))) return null;
    // Do not write through a symlink or junction, including one that stays in the repo.
    if (!fs.existsSync(directory) || !hasNoLinks(output)) return null;
    const cacheRoot = path.join(resolveReviewScratchRoot(repoRoot), '..', '.reviewer-output-cache');
    const cache = resolvePathInsideRepo(path.join(cacheRoot, taskId, sha256),
        repoRoot, { allowMissing: true, enforceInside: true });
    const legacy = resolvePathInsideRepo(path.join(cacheRoot, sha256), repoRoot, { allowMissing: true, enforceInside: true });
    return cache && legacy && hasNoLinks(cache) && hasNoLinks(legacy) ? { output, cache, legacy } : null;
}

/** Only publish to the missing handoff file. A reviewer draft, even an invalid one, belongs to its author. */
export function deliverReviewerOutput(repoRoot: string, taskId: string, reviewType: string, outputPath: string, bytes: Buffer): string {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const entry = paths(repoRoot, taskId, reviewType, outputPath, sha256);
    if (entry && fs.lstatSync(entry.output, { throwIfNoEntry: false })?.isFile() && bytesMatching(entry.output, sha256)) return sha256;
    if (!entry || fs.existsSync(entry.output)) throw new Error('Delivery requires a missing task-owned output. Check the existing draft with the same reviewer.');
    createContainedFile(repoRoot, entry.output, bytes);
    return sha256;
}

function bytesMatching(file: string, sha256: string): Buffer | null {
    try {
        const bytes = fs.readFileSync(file);
        return createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : null;
    } catch { return null; }
}

/** Read-only routing hint; the result gate authenticates the launch again before restoring. */
export function hasReviewerOutputCopy(options: {
    repoRoot: string; taskId: string; reviewType: string; outputPath: string; sha256: string;
}): boolean {
    const entry = paths(options.repoRoot, options.taskId, options.reviewType, options.outputPath, options.sha256);
    return !!entry && !!(bytesMatching(entry.cache, options.sha256) || bytesMatching(entry.legacy, options.sha256));
}

export function originalReviewerOutputMatches(repoRoot: string, outputPath: string, sha256: string): boolean {
    if (!/^[a-f0-9]{64}$/u.test(sha256)) return false;
    try {
        const relativePath = path.relative(repoRoot, path.resolve(repoRoot, outputPath));
        return readValidationFile(repoRoot, normalizePath(relativePath)).identity.sha256 === sha256;
    } catch {
        return false;
    }
}

/** A draft alone is never a direct submission. Only the exact bytes delivered for this handoff qualify. */
export function markSubmittedOutput(repoRoot: string, outputPath: string, sha256: string): void {
    const marker = path.resolve(repoRoot, outputPath) + '.submitted';
    if (!fs.existsSync(marker)) createContainedFile(repoRoot, marker, Buffer.from(sha256));
    if (submittedOutputDigest(repoRoot, outputPath) !== sha256) throw new Error('Submitted review output changed.');
}

export function submittedOutputDigest(repoRoot: string, outputPath: string): string | null {
    const file = path.resolve(repoRoot, outputPath);
    if (!fs.existsSync(file + '.submitted')) return null;
    const digest = readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, file + '.submitted')), 64).bytes.toString();
    if (!originalReviewerOutputMatches(repoRoot, file, digest)) throw new Error('Submitted review output changed.');
    return digest;
}

/**
 * The report digest a completed launch artifact binds, or '' when it holds none. Only the key Garda writes counts:
 * an alias would let recovery proceed on an artifact whose binding the result gate does not read.
 */
export function boundReviewOutputSha256(artifact: Record<string, unknown>): string {
    const value = artifact.review_output_sha256;
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return /^[a-f0-9]{64}$/u.test(normalized) ? normalized : '';
}

/**
 * The one predicate for "the report bound to a persisted completion is still available and was written after this
 * launch attempt was prepared" (`workStartedMs`: the attempt's launch_prepared_at_utc, delegation start only for older
 * records). The navigator and the completion gate both call it, so a hand-edited digest (case, key spelling) is judged
 * identically and a recovery the navigator offers is never refused by the gate.
 */
export function persistedCompletionReportAvailable(options: {
    repoRoot: string; taskId: string; reviewType: string; outputPath: string;
    artifact: Record<string, unknown>; workStartedMs: number;
}): boolean {
    const sha256 = boundReviewOutputSha256(options.artifact);
    const sourceMtimeMs = options.artifact.review_output_source_mtime_ms;
    return typeof sourceMtimeMs === 'number' && Number.isFinite(sourceMtimeMs)
        && sourceMtimeMs >= options.workStartedMs
        && (originalReviewerOutputMatches(options.repoRoot, options.outputPath, sha256)
            || hasReviewerOutputCopy({ repoRoot: options.repoRoot, taskId: options.taskId, reviewType: options.reviewType,
                outputPath: options.outputPath, sha256 }));
}

/** Capture exact bytes at launch completion; the completed launch binds their digest. */
export function preserveReviewerOutput(options: {
    repoRoot: string; taskId: string; reviewType: string; outputPath: string;
    minimumSourceMtimeMs?: number;
}): { sha256: string; sourceMtimeUtc: string; sourceMtimeMs: number } | null {
    const output = resolvePathInsideRepo(options.outputPath, options.repoRoot, { allowMissing: true, enforceInside: true });
    if (!output || !fs.existsSync(output)) return null;
    const before = fs.statSync(output);
    if (!before.isFile()
        || (options.minimumSourceMtimeMs !== undefined && before.mtimeMs < options.minimumSourceMtimeMs)) return null;
    const bytes = fs.readFileSync(output);
    const after = fs.statSync(output);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
        || before.ino !== after.ino || before.dev !== after.dev) throw new Error('Reviewer output changed while it was being preserved.');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const entry = paths(options.repoRoot, options.taskId, options.reviewType, output, sha256);
    if (!entry || comparable(fs.realpathSync(output)) !== comparable(output)) return null;
    if (!bytesMatching(entry.cache, sha256)) writeFileAtomically(entry.cache, bytes);
    return { sha256, sourceMtimeUtc: after.mtime.toISOString(), sourceMtimeMs: after.mtimeMs };
}

/** The exact text the completed launch bound, from its own file or the verified copy; null when both are lost or changed. */
export function readBoundReviewerOutput(options: {
    repoRoot: string; taskId: string; reviewType: string; outputPath: string; sha256: string;
}): string | null {
    const entry = paths(options.repoRoot, options.taskId, options.reviewType, options.outputPath, options.sha256);
    const files = entry ? [entry.output, entry.cache, entry.legacy] : [options.outputPath];
    for (const file of files) {
        const bytes = bytesMatching(file, options.sha256);
        if (bytes) return bytes.toString('utf8');
    }
    return null;
}

/** Only the canonical path may be restored; callers must first authenticate the completed launch. */
export function restoreReviewerOutput(options: {
    repoRoot: string; taskId: string; reviewType: string; outputPath: string; sha256: string;
}): 'intact' | 'restored' | 'lost' {
    const entry = paths(options.repoRoot, options.taskId, options.reviewType, options.outputPath, options.sha256);
    if (!entry) return 'lost';
    if (bytesMatching(entry.output, options.sha256)) return 'intact';
    const bytes = bytesMatching(entry.cache, options.sha256) || bytesMatching(entry.legacy, options.sha256);
    if (!bytes) return 'lost';
    writeFileAtomically(entry.output, bytes);
    return 'restored';
}
