import { appendMandatoryTaskEvent } from '../../../../gate-runtime/task-events';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import {
    readLostPreflightSnapshot,
    restoredPreflightText,
    type LostPreflightSnapshot
} from '../../../../gates/preflight/preflight-restoration';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizeOptionalPath, writeTextArtifact } from '../../../gate-cli/gates-artifacts';
import { resolveClassifyChangeOutputPath } from './compile-flow-shared-evidence';

export function findLostPreflight(repoRoot: string, taskId: string | null, explicitOutputPath: string | undefined): LostPreflightSnapshot | null {
    try {
        const candidateOutputPath = resolveClassifyChangeOutputPath(repoRoot, taskId || null, explicitOutputPath);
        return taskId && candidateOutputPath
            ? readLostPreflightSnapshot(repoRoot, taskId, candidateOutputPath)
            : null;
    } catch {
        // The ordinary classification path later records and reports invalid destinations or evidence.
        return null;
    }
}

/**
 * Preserve the original classified cycle only after a fresh classification proves the
 * same complete result, and after rechecking the authenticated snapshot and timeline.
 */
export function restoreLostPreflight(
    repoRoot: string,
    orchestratorRoot: string,
    taskId: string,
    outputPath: string,
    lostPreflight: LostPreflightSnapshot,
    result: ClassifyChangeResult
): string | null {
    const checkedSnapshot = readLostPreflightSnapshot(repoRoot, taskId, outputPath, true);
    const restoredText = restoredPreflightText(lostPreflight, result);
    if (checkedSnapshot?.sha256 !== lostPreflight.sha256
        || !restoredText || restoredPreflightText(checkedSnapshot, result) !== restoredText) {
        return null;
    }
    publishRestoredPreflight(orchestratorRoot, taskId, outputPath, lostPreflight.sha256, restoredText,
        'Restored equivalent preflight evidence for the existing task cycle.');
    return restoredText;
}

/**
 * A change after a recorded review is measured from that review, and after the review gate it needs the
 * user's approval. A new classification would skip both, so the lost file returns and next-step reports
 * the change against it.
 */
export function restoreReviewedPreflight(
    repoRoot: string,
    orchestratorRoot: string,
    taskId: string,
    outputPath: string,
    lostPreflight: LostPreflightSnapshot
): string | null {
    if (!lostPreflight.text || !lostPreflight.reviewed
        || readLostPreflightSnapshot(repoRoot, taskId, outputPath, true)?.sha256 !== lostPreflight.sha256) {
        return null;
    }
    publishRestoredPreflight(orchestratorRoot, taskId, outputPath, lostPreflight.sha256, lostPreflight.text,
        'Restored the preflight of the recorded reviews; the workspace changed after them.');
    return lostPreflight.text;
}

function publishRestoredPreflight(orchestratorRoot: string, taskId: string, outputPath: string, sha256: string,
    restoredText: string, message: string): void {
    writeTextArtifact(outputPath, restoredText);
    if (gateHelpers.fileSha256(outputPath) !== sha256) {
        throw new Error('Restored preflight does not match its authenticated snapshot.');
    }
    appendMandatoryTaskEvent(orchestratorRoot, taskId, 'PREFLIGHT_EVIDENCE_RESTORED', 'PASS', message, {
        output_path: normalizeOptionalPath(outputPath), output_sha256: sha256
    });
}
