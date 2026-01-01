import * as path from 'node:path';
import { getIntermediatePreflightSemanticSha256 } from '../../../../core/intermediate-execution-preflight-identity';
import { readValidationFile } from '../../../../core/project-validation-identity';
import { preflightSnapshotPath } from '../../../../gates/preflight/preflight-restoration';
import { writeTextArtifact } from '../../../gate-cli/gates-artifacts';

/**
 * Reads the written preflight back, keeps its recovery snapshot and binds the exact retained bytes.
 * Throws when a written output cannot be read back; the caller then discards the classification.
 */
export function retainClassifiedPreflight(
    repoRoot: string,
    taskId: string,
    outputPath: string | null,
    outputText: string
) {
    let outputSha256: string | null = null;
    let retainedPreflight: ReturnType<typeof readValidationFile> | null = null;
    let retainedText: string | undefined;
    if (outputPath && path.basename(outputPath) === `${taskId}-preflight.json`) {
        try {
            const current = readValidationFile(repoRoot,
                path.relative(repoRoot, outputPath).replace(/\\/gu, '/'), 1024 * 1024);
            retainedPreflight = current;
            const snapshotPath = preflightSnapshotPath(outputPath);
            retainedText = current.bytes.toString('utf8');
            writeTextArtifact(snapshotPath, retainedText);
            const snapshot = readValidationFile(repoRoot,
                path.relative(repoRoot, snapshotPath).replace(/\\/gu, '/'), 1024 * 1024);
            if (snapshot.identity.sha256 === current.identity.sha256) outputSha256 = current.identity.sha256;
        } catch {
            // Older or unretainable preflights keep their existing recovery behavior.
        }
    }
    if (outputPath && outputSha256 === null) {
        try {
            // Carry needs the actual classified bytes even for a custom output path or a
            // preflight too large for the optional recovery snapshot. Never hash replacement bytes.
            const current = readValidationFile(repoRoot,
                path.relative(repoRoot, outputPath).replace(/\\/gu, '/'), 8 * 1024 * 1024);
            retainedPreflight = current;
            retainedText = current.bytes.toString('utf8');
            if (retainedText === outputText) outputSha256 = current.identity.sha256;
        } catch { /* Unreadable or replaced output grants no historical carry authority. */ }
    }
    // The execution identity binds the exact retained bytes; an unreadable output still fails closed.
    retainedPreflight ??= outputPath ? readValidationFile(repoRoot,
        path.relative(repoRoot, outputPath).replace(/\\/gu, '/'), 8 * 1024 * 1024) : null;
    retainedText ??= retainedPreflight?.bytes.toString('utf8');
    const executionPreflight = retainedPreflight && retainedText !== undefined ? {
        schema_version: 1,
        preflight_sha256: retainedPreflight.identity.sha256,
        semantic_sha256: getIntermediatePreflightSemanticSha256(JSON.parse(retainedText))
    } : null;
    return { outputSha256, retainedText, executionPreflight };
}
