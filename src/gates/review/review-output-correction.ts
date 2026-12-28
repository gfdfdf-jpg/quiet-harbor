import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../../core/filesystem';
import { fileSha256 } from '../../gate-runtime/hash';
import { normalizePath } from '../shared/helpers';
import { readReviewOutputCorrectionArtifact } from './review-output-correction-artifact-reader';
import { computeRawReviewOutputSha256, computeReviewFindingsSemanticFingerprint, isRecord, normalizeSha256 } from './review-output-correction-content';
import { REVIEW_OUTPUT_CORRECTION_REQUIRED, type ReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionSessionAvailability, type ReviewOutputCorrectionState } from './review-output-correction-contract';
import { buildReviewOutputCorrectionStateTransition, buildReviewOutputCorrectionTransportSelection, UNTRUSTED_FINDINGS_REASON,
    withArtifactSha256 } from './review-output-correction-packages';
import { buildReviewOutputCorrectionHandoff } from './review-output-correction-transport';

export { readReviewOutputCorrectionArtifact } from './review-output-correction-artifact-reader';
export { classifyReviewOutputCorrectionDiagnostics, computeRawReviewOutputSha256,
    computeReviewFindingsSemanticFingerprint } from './review-output-correction-content';
export * from './review-output-correction-contract';
export { buildReviewOutputCorrectionApiContinuationAcceptance, buildReviewOutputCorrectionArtifact,
    buildReviewOutputCorrectionLiveContinuationAcceptance,
    buildReviewOutputCorrectionStateTransition, buildReviewOutputCorrectionTransportSelection } from './review-output-correction-packages';
export { buildReviewOutputCorrectionHandoff, computeReviewOutputCorrectionProviderCapabilitiesSha256,
    isProviderOwnedReviewOutputCorrectionSessionAttestationSource, requiresReviewOutputCorrectionFailClosedAvailabilityEvidence,
    resolveLegacyReviewOutputCorrectionTransport, resolveReviewOutputCorrectionTransport } from './review-output-correction-transport';
export { verifyCorrectedReviewOutput } from './review-output-correction-verification';

const REVIEW_OUTPUT_CORRECTION_TRANSPORT_EVENT_TYPES = new Set([
    'REVIEW_OUTPUT_CORRECTION_LIVE_CONTINUATION',
    'REVIEW_OUTPUT_CORRECTION_API_CONTINUATION',
    'REVIEW_OUTPUT_CORRECTION_ONLY_INVOCATION',
    'REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED'
]);

export function hasCommittedReviewOutputCorrectionTransportEvent(options: {
    timelineEvents: readonly unknown[];
    reviewType: string;
    correctionArtifactSha256: string;
    correctionPackageSha256: string;
}): boolean {
    const reviewType = String(options.reviewType || '').trim().toLowerCase();
    const correctionArtifactSha256 = normalizeSha256(options.correctionArtifactSha256);
    const correctionPackageSha256 = normalizeSha256(options.correctionPackageSha256);
    if (!reviewType || !correctionArtifactSha256 || !correctionPackageSha256) {
        return false;
    }
    return options.timelineEvents.some((value) => {
        if (!isRecord(value) || !REVIEW_OUTPUT_CORRECTION_TRANSPORT_EVENT_TYPES.has(
            String(value.event_type || '')
        )) {
            return false;
        }
        const details = isRecord(value.details) ? value.details : {};
        const integrity = isRecord(value.integrity) ? value.integrity : {};
        return normalizeSha256(integrity.event_sha256) !== null
            && String(details.review_type || details.reviewType || '').trim().toLowerCase() === reviewType
            && normalizeSha256(details.correction_artifact_sha256) === correctionArtifactSha256
            && normalizeSha256(details.correction_package_sha256) === correctionPackageSha256;
    });
}

export function getReviewOutputCorrectionArtifactPath(reviewArtifactPath: string): string {
    return String(reviewArtifactPath || '').replace(/\.md$/u, '-output-correction.json');
}

export function getReviewOutputCorrectionLaunchArtifactPath(reviewArtifactPath: string): string {
    return String(reviewArtifactPath || '').replace(/\.md$/u, '-output-correction-launch.json');
}

export function getRejectedReviewOutputArtifactPath(reviewArtifactPath: string, outputSha256: string): string {
    return String(reviewArtifactPath || '').replace(/\.md$/u, `-rejected-output-${outputSha256}.md`);
}

function assertPathInsideRepo(repoRoot: string, targetPath: string, label: string): string {
    const root = path.resolve(repoRoot);
    const target = path.resolve(targetPath);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`${label} must resolve to a file inside repo root.`);
    }
    const realRoot = fs.realpathSync.native(root);
    let existingAncestor = target;
    while (!fs.existsSync(existingAncestor)) {
        const parent = path.dirname(existingAncestor);
        if (parent === existingAncestor) {
            throw new Error(`${label} has no existing ancestor inside repo root.`);
        }
        existingAncestor = parent;
    }
    const realAncestor = fs.realpathSync.native(existingAncestor);
    const realTarget = path.resolve(realAncestor, path.relative(existingAncestor, target));
    const realRelative = path.relative(realRoot, realTarget);
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
        throw new Error(`${label} must not traverse a symlink or junction outside repo root.`);
    }
    return target;
}

function persistVersionedCorrectionPackage(
    artifactPath: string,
    artifact: ReviewOutputCorrectionArtifact
): void {
    if (!Number.isSafeInteger(artifact.recovery.correction_attempt) || artifact.recovery.correction_attempt < 1) {
        throw new Error('Correction package attempt must be a positive safe integer.');
    }
    const contents = `${JSON.stringify(artifact, null, 2)}\n`;
    const packageSha256 = computeRawReviewOutputSha256(contents);
    const snapshotPath = path.join(
        path.dirname(artifactPath),
        `${path.basename(artifactPath, '.json')}-attempt-${artifact.recovery.correction_attempt}-${packageSha256}.json`
    );
    try {
        fs.writeFileSync(snapshotPath, contents, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (fileSha256(snapshotPath) !== packageSha256) {
            throw new Error('Retained correction package snapshot does not match its content-addressed identity.');
        }
    }
    writeFileAtomically(artifactPath, contents, { encoding: 'utf8' });
}

/** The pending package this attempt continues: same task, review context, tree and reviewer attempt, one attempt earlier. */
function readContinuedCorrection(artifactPath: string, next: ReviewOutputCorrectionArtifact): ReviewOutputCorrectionArtifact | null {
    const { artifact: previous, violations } = fs.existsSync(artifactPath)
        ? readReviewOutputCorrectionArtifact(artifactPath)
        : { artifact: null, violations: [] };
    return next.recovery.correction_attempt > 1
        && violations.length === 0
        && previous?.state === REVIEW_OUTPUT_CORRECTION_REQUIRED
        && previous.task_id === next.task_id
        && previous.review_type === next.review_type
        && previous.binding.review_context_sha256 === next.binding.review_context_sha256
        && previous.binding.review_tree_state_sha256 === next.binding.review_tree_state_sha256
        && previous.binding.reviewer_identity === next.binding.reviewer_identity
        && previous.binding.reviewer_attempt_id === next.binding.reviewer_attempt_id
        && previous.recovery.correction_attempt + 1 === next.recovery.correction_attempt
        ? previous : null;
}

export function persistReviewOutputCorrection(options: {
    repoRoot: string;
    reviewArtifactPath: string;
    rawOutput: string;
    findingsUntrusted?: boolean;
    artifact: Omit<ReviewOutputCorrectionArtifact, 'artifact_sha256'> | ReviewOutputCorrectionArtifact;
}): {
    artifactPath: string;
    rejectedOutputPath: string;
    artifact: ReviewOutputCorrectionArtifact;
} {
    const rawOutputSha256 = computeRawReviewOutputSha256(options.rawOutput);
    const rejectedOutputPath = assertPathInsideRepo(
        options.repoRoot,
        getRejectedReviewOutputArtifactPath(options.reviewArtifactPath, rawOutputSha256),
        'Rejected review output path'
    );
    const artifactPath = assertPathInsideRepo(
        options.repoRoot,
        getReviewOutputCorrectionArtifactPath(options.reviewArtifactPath),
        'Review output correction artifact path'
    );
    const artifactWithoutHash = { ...options.artifact } as ReviewOutputCorrectionArtifact;
    delete artifactWithoutHash.artifact_sha256;
    const previous = readContinuedCorrection(artifactPath, artifactWithoutHash);
    if (artifactWithoutHash.recovery.correction_attempt > 1 && !previous) {
        throw new Error(
            'Repeated review output correction cannot preserve the authenticated original rejected-output binding.'
        );
    }
    const originalOutputPath = previous
        ? assertPathInsideRepo(
            options.repoRoot,
            previous.binding.original_output_path,
            'Original rejected review output path'
        )
        : rejectedOutputPath;
    const retainedFingerprint = previous?.binding.findings_semantic_fingerprint;
    const findingsSemanticFingerprint = options.findingsUntrusted ? null
        : retainedFingerprint ?? computeReviewFindingsSemanticFingerprint(options.rawOutput);
    writeFileAtomically(rejectedOutputPath, options.rawOutput, { encoding: 'utf8' });
    artifactWithoutHash.binding = {
        ...artifactWithoutHash.binding,
        original_output_path: normalizePath(originalOutputPath),
        original_output_sha256: previous ? previous.binding.original_output_sha256 : rawOutputSha256,
        correction_input_path: normalizePath(rejectedOutputPath),
        correction_input_sha256: rawOutputSha256,
        findings_semantic_fingerprint: findingsSemanticFingerprint,
        findings_fingerprint_version: findingsSemanticFingerprint
            ? (retainedFingerprint ? previous?.binding.findings_fingerprint_version : 2)
            : null
    };
    if (options.findingsUntrusted) {
        artifactWithoutHash.state = 'FULL_REVIEW_REQUIRED';
        artifactWithoutHash.recovery = { ...artifactWithoutHash.recovery,
            selected_transport: 'full_reviewer_relaunch', reason: UNTRUSTED_FINDINGS_REASON };
    }
    artifactWithoutHash.recovery = {
        ...artifactWithoutHash.recovery,
        handoff: buildReviewOutputCorrectionHandoff({
            transport: artifactWithoutHash.recovery.selected_transport,
            reviewerIdentity: artifactWithoutHash.binding.reviewer_identity,
            correctionArtifactPath: artifactPath,
            correctionAttempt: artifactWithoutHash.recovery.correction_attempt
        })
    };
    const artifact = withArtifactSha256(artifactWithoutHash);
    persistVersionedCorrectionPackage(artifactPath, artifact);
    return { artifactPath, rejectedOutputPath, artifact };
}

export function persistReviewOutputCorrectionTransportSelection(options: {
    repoRoot: string;
    artifactPath: string;
    artifact: ReviewOutputCorrectionArtifact;
    sessionAvailability: Extract<ReviewOutputCorrectionSessionAvailability, 'closed' | 'stateless'>;
    reviewerIdentity: string;
    providerInvocationId: string;
    attestationSource: string;
    now?: string;
}): {
    artifact: ReviewOutputCorrectionArtifact;
    artifactPath: string;
    previousArtifactFileSha256: string;
    artifactFileSha256: string;
} {
    const artifactPath = assertPathInsideRepo(
        options.repoRoot,
        options.artifactPath,
        'Review output correction artifact path'
    );
    const artifactFileSha256 = fileSha256(artifactPath) || '';
    const current = readReviewOutputCorrectionArtifact(artifactPath);
    if (
        current.violations.length > 0
        || !current.artifact
        || current.artifact.artifact_sha256 !== options.artifact.artifact_sha256
        || !/^[0-9a-f]{64}$/u.test(artifactFileSha256)
    ) {
        throw new Error('Correction transport selection requires the current intact correction package.');
    }
    const updated = buildReviewOutputCorrectionTransportSelection({
        artifactPath,
        artifact: current.artifact,
        sessionAvailability: options.sessionAvailability,
        reviewerIdentity: options.reviewerIdentity,
        providerInvocationId: options.providerInvocationId,
        attestationSource: options.attestationSource,
        now: options.now
    });
    persistVersionedCorrectionPackage(artifactPath, updated);
    const updatedFileSha256 = fileSha256(artifactPath) || '';
    if (!/^[0-9a-f]{64}$/u.test(updatedFileSha256)) {
        throw new Error('Correction transport selection could not hash the updated correction package.');
    }
    return {
        artifact: updated,
        artifactPath,
        previousArtifactFileSha256: artifactFileSha256,
        artifactFileSha256: updatedFileSha256
    };
}

export function updateReviewOutputCorrectionState(options: {
    artifactPath: string;
    artifact: ReviewOutputCorrectionArtifact;
    state: ReviewOutputCorrectionState;
    reason: string;
    now?: string;
}): ReviewOutputCorrectionArtifact {
    const updated = buildReviewOutputCorrectionStateTransition(options);
    writeFileAtomically(options.artifactPath, `${JSON.stringify(updated, null, 2)}\n`, { encoding: 'utf8' });
    return updated;
}
