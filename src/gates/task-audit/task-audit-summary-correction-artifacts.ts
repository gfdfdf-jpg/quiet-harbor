import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import {
    buildReviewOutputCorrectionHandoff,
    getReviewOutputCorrectionArtifactPath,
    readReviewOutputCorrectionArtifact,
    resolveLegacyReviewOutputCorrectionTransport,
    resolveReviewOutputCorrectionTransport,
    type ReviewOutputCorrectionArtifact
} from '../review/review-output-correction';
import { normalizePath } from '../shared/helpers';
import {
    isCanonicalCorrectionReviewType,
    isDirectCorrectionResponse,
    isSha256,
    stringValue,
    type CorrectionTransportClaim,
    type CorrectionTransportWorkMetrics
} from './task-audit-summary-correction-events';

interface CorrectionArtifactCacheEntry {
    fileSha256?: string | null;
    artifactRead?: ReturnType<typeof readReviewOutputCorrectionArtifact>;
}

export interface CorrectionArtifactCache {
    entries: Map<string, CorrectionArtifactCacheEntry>;
    workMetrics: CorrectionTransportWorkMetrics;
}

/** Where the artifacts of one audited task live, with every read and hash remembered for the audit. */
export interface CorrectionArtifactSource {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    cache: CorrectionArtifactCache;
}

export interface CorrectionArtifactChain {
    artifact: ReviewOutputCorrectionArtifact | null;
    eventArtifactPath: string | null;
    violations: string[];
}

function readCachedCorrectionArtifact(
    artifactPath: string,
    cache: CorrectionArtifactCache
): ReturnType<typeof readReviewOutputCorrectionArtifact> {
    const cached = cache.entries.get(artifactPath) || {};
    if (!cached.artifactRead) {
        cache.workMetrics.artifact_reads += 1;
        cached.artifactRead = readReviewOutputCorrectionArtifact(artifactPath);
        cache.entries.set(artifactPath, cached);
    } else {
        cache.workMetrics.artifact_read_cache_hits += 1;
    }
    return cached.artifactRead;
}

function readCachedCorrectionArtifactSha256(
    artifactPath: string,
    cache: CorrectionArtifactCache
): string | null {
    const cached = cache.entries.get(artifactPath) || {};
    if (cached.fileSha256 === undefined) {
        cache.workMetrics.artifact_hash_reads += 1;
        cached.fileSha256 = readReviewArtifactFileSha256(artifactPath);
        cache.entries.set(artifactPath, cached);
    } else {
        cache.workMetrics.artifact_hash_cache_hits += 1;
    }
    return cached.fileSha256;
}

function canonicalCorrectionArtifactPath(source: CorrectionArtifactSource, reviewType: string): string {
    return getReviewOutputCorrectionArtifactPath(
        path.join(source.reviewsRoot, `${source.taskId}-${reviewType}.md`)
    );
}

function correctionSnapshotPath(source: CorrectionArtifactSource, claim: CorrectionTransportClaim): string {
    return path.join(
        source.reviewsRoot,
        `${source.taskId}-${claim.reviewType}-output-correction-attempt-${claim.correctionAttempt}`
            + `-${claim.packageSha256}.json`
    );
}

function referencesPath(repoRoot: string, recordedPath: string | null, expectedPath: string): boolean {
    return !!recordedPath
        && normalizePath(path.resolve(repoRoot, recordedPath)).toLowerCase()
            === normalizePath(path.resolve(expectedPath)).toLowerCase();
}

/** A rejection nobody answered must still match the correction artifact it left behind. */
export function validateTerminalCorrectionRejectionArtifact(
    source: CorrectionArtifactSource,
    rejection: CorrectionTransportClaim
): string[] {
    if (!isCanonicalCorrectionReviewType(rejection.reviewType)) {
        return [];
    }
    const violations: string[] = [];
    const expectedArtifactPath = canonicalCorrectionArtifactPath(source, rejection.reviewType);
    if (!referencesPath(source.repoRoot, stringValue(rejection.details.correction_artifact_path), expectedArtifactPath)) {
        return ['Correction validation rejection does not reference its canonical correction artifact.'];
    }
    const persistedRead = readCachedCorrectionArtifact(expectedArtifactPath, source.cache);
    if (persistedRead.violations.length > 0 || !persistedRead.artifact) {
        return ['Correction validation rejection lacks an intact task-owned correction artifact.'];
    }
    const persisted = persistedRead.artifact;
    const binding = persisted.transport_binding;
    if (
        persisted.task_id !== source.taskId
        || persisted.review_type !== rejection.reviewType
        || persisted.state !== 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
        || persisted.recovery.correction_attempt !== rejection.correctionAttempt
        || persisted.binding.reviewer_identity !== rejection.reviewerIdentity
        || persisted.binding.reviewer_attempt_id !== rejection.reviewerAttemptId
        || persisted.binding.reviewer_invocation_event_sha256
            !== rejection.reviewerInvocationEventSha256
        || !binding
        || binding.provider_id !== rejection.providerId
        || binding.provider_invocation_id !== rejection.providerInvocationId
        || binding.provider_capabilities_sha256 !== rejection.providerCapabilitiesSha256
        || binding.session_availability !== rejection.sessionAvailability
    ) {
        violations.push(
            'Task-owned correction artifact does not match validation-rejection provenance.'
        );
    }
    if (
        persisted.artifact_sha256 !== stringValue(rejection.details.correction_artifact_sha256)
    ) {
        violations.push(
            'Task-owned correction artifact content hash does not match validation-rejection telemetry.'
        );
    }
    if (
        readCachedCorrectionArtifactSha256(expectedArtifactPath, source.cache)
            !== rejection.packageSha256
    ) {
        violations.push(
            'Correction validation rejection package does not match its canonical task-owned correction artifact.'
        );
    }
    return violations;
}

function correctionArtifactDerivesFromPredecessorPackage(options: {
    artifact: ReviewOutputCorrectionArtifact;
    correctionArtifactPath: string;
    predecessorPackageSha256: string | null;
}): boolean {
    const artifact = options.artifact;
    const binding = artifact.transport_binding;
    if (
        !binding
        || (!artifact.binding.findings_semantic_fingerprint
            && !['live_reviewer_continuation', 'api_conversation_continuation'].includes(artifact.recovery.selected_transport))
        || !isSha256(options.predecessorPackageSha256)
    ) {
        return false;
    }
    const recoveryOptions = {
        diagnostics: artifact.diagnostics,
        capabilities: {
            gate_normalization: false,
            ...binding.provider_capabilities
        },
        correctionAttempt: artifact.recovery.correction_attempt,
        maxCorrectionAttempts: artifact.recovery.max_correction_attempts,
        findingsSemanticFingerprint: artifact.binding.findings_semantic_fingerprint,
        sessionAvailability: 'pending' as const
    };
    const {
        artifact_sha256: _artifactSha256,
        producer_response_attestation: _producerResponseAttestation,
        ...artifactWithoutDerivedFields
    } = artifact;
    // Packages persisted before provider-agnostic correction recorded the capability-gated choice and its
    // instruction text. Either derivation must still reproduce the exact predecessor bytes.
    const derivations = [
        { initialRecovery: resolveReviewOutputCorrectionTransport(recoveryOptions), legacyInstructions: false, previousInstructions: false },
        { initialRecovery: resolveReviewOutputCorrectionTransport(recoveryOptions), legacyInstructions: false, previousInstructions: true },
        { initialRecovery: resolveLegacyReviewOutputCorrectionTransport(recoveryOptions), legacyInstructions: true, previousInstructions: false }
    ].flatMap((derivation) => [options.correctionArtifactPath, null]
        .map((correctionArtifactPath) => ({ ...derivation, correctionArtifactPath })));
    return derivations.some(({ initialRecovery, legacyInstructions, previousInstructions, correctionArtifactPath }) => {
        const predecessorWithoutHash: Omit<ReviewOutputCorrectionArtifact, 'artifact_sha256'> = {
            ...artifactWithoutDerivedFields,
            state: initialRecovery.transport === 'full_reviewer_relaunch'
                ? 'FULL_REVIEW_REQUIRED'
                : 'REVIEW_OUTPUT_CORRECTION_REQUIRED',
            updated_at_utc: artifact.created_at_utc,
            transport_binding: {
                ...binding,
                session_availability: 'pending',
                availability_attestation: null
            },
            recovery: {
                correction_attempt: artifact.recovery.correction_attempt,
                max_correction_attempts: artifact.recovery.max_correction_attempts,
                selected_transport: initialRecovery.transport,
                available_transports: initialRecovery.available,
                reason: initialRecovery.reason,
                handoff: buildReviewOutputCorrectionHandoff({
                    transport: initialRecovery.transport,
                    reviewerIdentity: artifact.binding.reviewer_identity,
                    correctionArtifactPath,
                    correctionAttempt: artifact.recovery.correction_attempt,
                    legacyInstructions, previousInstructions
                })
            }
        };
        const predecessor = {
            ...predecessorWithoutHash,
            artifact_sha256: sha256RedactedJsonPayload(predecessorWithoutHash)
        };
        const predecessorFileSha256 = createHash('sha256')
            .update(`${JSON.stringify(predecessor, null, 2)}\n`)
            .digest('hex');
        return predecessorFileSha256 === options.predecessorPackageSha256;
    });
}

/** A frozen package snapshot counts only when it agrees with every field its selection event recorded. */
function snapshotMatchesSelection(
    snapshotRead: ReturnType<typeof readReviewOutputCorrectionArtifact>,
    taskId: string,
    claim: CorrectionTransportClaim
): boolean {
    const { details } = claim;
    const snapshot = snapshotRead.artifact;
    const binding = snapshot?.transport_binding;
    const attestation = binding?.availability_attestation;
    return snapshotRead.violations.length === 0
        && !!snapshot
        && snapshot.task_id === taskId
        && snapshot.review_type === claim.reviewType
        && snapshot.recovery.correction_attempt === claim.correctionAttempt
        && snapshot.recovery.selected_transport === claim.transport
        && snapshot.artifact_sha256 === stringValue(details.correction_artifact_sha256)
        && snapshot.binding.reviewer_identity === claim.reviewerIdentity
        && snapshot.binding.reviewer_attempt_id === claim.reviewerAttemptId
        && snapshot.binding.reviewer_invocation_event_sha256 === claim.reviewerInvocationEventSha256
        && binding?.provider_id === claim.providerId
        && binding?.provider_invocation_id === claim.providerInvocationId
        && binding?.provider_capabilities_sha256 === claim.providerCapabilitiesSha256
        && (isDirectCorrectionResponse(claim)
            ? snapshot.state === 'REVIEW_OUTPUT_CORRECTION_REQUIRED' && (claim.transport === 'live_reviewer_continuation'
                ? binding?.session_availability === 'pending' && !attestation
                : binding?.session_availability === 'stateless' && attestation?.evidence_type === 'fail_closed_no_provider_session_receipt')
            : binding?.session_availability === claim.sessionAvailability
        && (attestation?.attestation_source || null)
            === stringValue(details.availability_attestation_source)
        && (attestation?.evidence_type || null)
            === stringValue(details.availability_evidence_type)
        && (attestation?.provider_invocation_event_sha256 || null)
            === stringValue(details.availability_provider_invocation_event_sha256)
        && (attestation?.provider_response_sha256 || null)
            === stringValue(details.availability_provider_response_sha256));
}

function hasMatchingSelectionSnapshot(source: CorrectionArtifactSource, claim: CorrectionTransportClaim): boolean {
    if (
        !isCanonicalCorrectionReviewType(claim.reviewType)
        || !claim.correctionAttempt
        || !isSha256(claim.packageSha256)
    ) {
        return false;
    }
    const snapshotPath = correctionSnapshotPath(source, claim);
    return readCachedCorrectionArtifactSha256(snapshotPath, source.cache) === claim.packageSha256
        && snapshotMatchesSelection(readCachedCorrectionArtifact(snapshotPath, source.cache), source.taskId, claim);
}

/** Proves a selection that a later one superseded from its content-addressed snapshot. */
export function validateHistoricalCorrectionArtifactChain(
    source: CorrectionArtifactSource,
    claim: CorrectionTransportClaim,
    nativeSelection: boolean
): CorrectionArtifactChain {
    const { details } = claim;
    const eventArtifactPath = stringValue(details.correction_artifact_path);
    const reject = (violation: string): CorrectionArtifactChain => ({ artifact: null, eventArtifactPath, violations: [violation] });
    if (!isCanonicalCorrectionReviewType(claim.reviewType)) {
        return reject('Historical correction transport lacks a canonical review type.');
    }
    const expectedArtifactPath = canonicalCorrectionArtifactPath(source, claim.reviewType);
    if (!referencesPath(source.repoRoot, eventArtifactPath, expectedArtifactPath)) {
        return reject('Historical correction transport selection does not reference its canonical artifact path.');
    }
    if (!isSha256(claim.packageSha256)) {
        return reject('Historical correction transport lacks a canonical content-addressed package hash.');
    }
    const expectedSnapshotPath = correctionSnapshotPath(source, claim);
    const snapshotPath = nativeSelection
        && !Object.prototype.hasOwnProperty.call(details, 'correction_artifact_snapshot_path')
        ? expectedSnapshotPath : stringValue(details.correction_artifact_snapshot_path);
    const snapshotSha256 = nativeSelection
        && !Object.prototype.hasOwnProperty.call(details, 'correction_artifact_snapshot_sha256')
        ? claim.packageSha256 : stringValue(details.correction_artifact_snapshot_sha256);
    if (
        !referencesPath(source.repoRoot, snapshotPath, expectedSnapshotPath)
        || snapshotSha256 !== claim.packageSha256
        || readCachedCorrectionArtifactSha256(expectedSnapshotPath, source.cache) !== snapshotSha256
    ) {
        return reject('Historical correction transport lacks its content-addressed artifact snapshot.');
    }
    const snapshotRead = readCachedCorrectionArtifact(expectedSnapshotPath, source.cache);
    const snapshot = snapshotRead.artifact;
    if (!snapshot || !snapshotMatchesSelection(snapshotRead, source.taskId, claim)) {
        return reject('Historical correction artifact snapshot does not match transport telemetry.');
    }
    if (
        claim.transport !== 'full_reviewer_relaunch'
        && !correctionArtifactDerivesFromPredecessorPackage({
            artifact: snapshot,
            correctionArtifactPath: expectedArtifactPath,
            predecessorPackageSha256: claim.rejectionPackageSha256 ?? claim.previousPackageSha256
        })
    ) {
        return reject('Historical correction artifact is not derived from its validation-rejection predecessor package.');
    }
    return { artifact: snapshot, eventArtifactPath, violations: [] };
}

function persistedArtifactMatchesProvenance(persisted: ReviewOutputCorrectionArtifact, claim: CorrectionTransportClaim): boolean {
    const { details } = claim;
    const binding = persisted.transport_binding;
    const attestation = binding?.availability_attestation;
    const acceptedApiContinuation = persisted.state === 'CORRECTION_ACCEPTED'
        && claim.transport === 'api_conversation_continuation';
    return !!binding
        && binding.provider_id === claim.providerId
        && binding.provider_invocation_id === claim.providerInvocationId
        && binding.provider_capabilities_sha256 === claim.providerCapabilitiesSha256
        && binding.session_availability === claim.sessionAvailability
        && persisted.binding.reviewer_identity === claim.reviewerIdentity
        && persisted.binding.reviewer_attempt_id === claim.reviewerAttemptId
        && persisted.binding.reviewer_invocation_event_sha256 === claim.reviewerInvocationEventSha256
        && (acceptedApiContinuation || (
            (attestation?.attestation_source || null)
                === stringValue(details.availability_attestation_source)
            && (attestation?.evidence_type || null)
                === stringValue(details.availability_evidence_type)
            && (attestation?.provider_invocation_event_sha256 || null)
                === stringValue(details.availability_provider_invocation_event_sha256)
            && (attestation?.provider_response_sha256 || null)
                === stringValue(details.availability_provider_response_sha256)
        ));
}

/** Proves the latest selection from the correction artifact the task still owns. */
export function validateCurrentCorrectionArtifactChain(
    source: CorrectionArtifactSource,
    claim: CorrectionTransportClaim
): CorrectionArtifactChain {
    const { details } = claim;
    const eventArtifactPath = stringValue(details.correction_artifact_path);
    const reject = (violation: string): CorrectionArtifactChain => ({ artifact: null, eventArtifactPath, violations: [violation] });
    if (!isCanonicalCorrectionReviewType(claim.reviewType)) {
        return reject('Correction transport selection lacks a canonical review type.');
    }
    const expectedArtifactPath = canonicalCorrectionArtifactPath(source, claim.reviewType);
    if (!referencesPath(source.repoRoot, eventArtifactPath, expectedArtifactPath)) {
        return reject('Correction transport selection does not reference its canonical correction artifact.');
    }
    const persistedRead = readCachedCorrectionArtifact(expectedArtifactPath, source.cache);
    if (persistedRead.violations.length > 0 || !persistedRead.artifact) {
        return reject('Correction transport selection lacks an intact persisted correction artifact.');
    }
    const persisted = persistedRead.artifact;
    const violations: string[] = [];
    if (
        persisted.task_id !== source.taskId
        || persisted.review_type !== claim.reviewType
    ) {
        violations.push('Persisted correction transport artifact has mismatched task or review bindings.');
    }
    if (persisted.recovery.correction_attempt !== claim.correctionAttempt) {
        violations.push('Persisted correction artifact does not match transport event correction attempt.');
    }
    if (persisted.recovery.selected_transport !== claim.transport) {
        violations.push('Persisted correction artifact does not contain the selected transport.');
    }
    if (
        claim.transport !== 'full_reviewer_relaunch'
        && !correctionArtifactDerivesFromPredecessorPackage({
            artifact: persisted,
            correctionArtifactPath: expectedArtifactPath,
            predecessorPackageSha256: claim.rejectionPackageSha256 ?? claim.previousPackageSha256
        })
    ) {
        violations.push(
            'Persisted correction artifact is not derived from its validation-rejection predecessor package.'
        );
    }
    if (!persistedArtifactMatchesProvenance(persisted, claim)) {
        violations.push('Persisted correction artifact does not match transport event provenance.');
    }
    if (persisted.state !== 'CORRECTION_ACCEPTED') {
        if (readCachedCorrectionArtifactSha256(expectedArtifactPath, source.cache) !== claim.packageSha256) {
            violations.push('Persisted correction artifact file hash does not match transport telemetry.');
        }
        if (persisted.artifact_sha256 !== stringValue(details.correction_artifact_sha256)) {
            violations.push('Persisted correction artifact content hash does not match transport telemetry.');
        }
    } else if (!hasMatchingSelectionSnapshot(source, claim)) {
        violations.push('Persisted accepted correction artifact is not bound to its selected package snapshot.');
    }
    return { artifact: persisted, eventArtifactPath, violations };
}
