import { checkGroupedPublicationRegistry } from '../review/review-follow-up-lineage';
import { buildObligations, retainedItemMatches } from '../review/review-follow-up-obligations';
import { resolveEffectiveReviewLaneSetOrLegacy } from '../../policy/effective-review-lane-set';
import { countNextStepWork, countNextStepArrayCopy, measureNextStepPhase } from '../../core/next-step-measurement';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { hasAuthenticatedIntermediateGroupedReceiptSource } from '../review/review-grouped-receipt-source';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    buildReviewVerdictTokenSet,
    formatReviewVerdictTokenList
} from '../../gate-runtime/review-context';
import {
    readReviewArtifactFileSha256,
    readReviewArtifactTextFile,
    withReviewArtifactReadSnapshot
} from '../../gate-runtime/review-artifacts';
import {
    inspectTaskEventFile
} from '../../gate-runtime/timeline/task-events-integrity';
import {
    safeReadJson
} from '../task-audit/task-audit-summary-collectors';
import {
    isPathRealpathInsideRoot,
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import {
    buildReviewContextPreflightDiffExpectations,
    getReviewContextContractViolations,
    getScopedDiffMetadataContractViolations
} from '../review-context/review-context-contract';
import type { ReviewRemediationReviewContract } from '../review-remediation/review-remediation-review-contract';
import {
    resolvePersistedRemediationReviewExecutionAuthority
} from '../review-remediation/review-remediation-execution-authority';
import { readRestartReviewClassification } from '../review-remediation/review-remediation-classification-evidence';
import { validateReviewRemediationBaselineArtifact } from '../review-remediation/review-remediation-baseline';
import {
    getReviewContextFullSuiteValidationViolations
} from '../review-context/review-context-validation-evidence';
import {
    reviewContextLaneScopeMatchesCurrentPreflight
} from '../scope/domain-scope-fingerprints';
import {
    buildReviewTrustSummary,
    type ReviewTrustSummary
} from '../review/review-trust-summary';
import {
    reviewContextRequiresFindingsOnlyArtifact,
    resolveReviewFindingsArtifactVerdictToken
} from '../review/review-findings-artifact-verdict';
import {
    getReviewFindingsValidationArtifactPath,
    validateReviewFindingsValidationArtifact,
    validateReviewFindingsValidationArtifactForReceipt,
    type ReviewFindingsValidationArtifact
} from '../review/review-findings-validation-artifact';
import {
    evaluateReviewFindingsValidationArtifactDispositions,
    type ReviewFindingsDispositionEvaluation,
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDisposition,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence
} from '../review/review-finding-disposition';
import {
    validateReviewFindingsDispositionEvidence
} from '../review/review-findings-disposition-evidence';
import type { ReviewFindingsDispositionArtifact } from '../review/review-findings-disposition-artifact';
import {
    parseReviewEvidenceLocation,
    resolveReviewCoverageEvidenceSnapshotCommit,
    type ReviewCoverageContract
} from '../review/review-coverage-ledger';
import {
    normalizeReviewEvidenceSha256,
    normalizeReviewReceiptEvidenceFields,
    validateReviewReceiptEvidenceContract
} from '../review/review-evidence-contract';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    isNonTestReviewScope
} from '../review-reuse/review-reuse';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import {
    readTaskQueueEntries,
    type TaskQueueEntry
} from '../../core/task-queue-read';
import {
    detectMissingFocusedValidationEvidenceFailureReason,
    detectMissingValidationEvidenceFailureReason,
    detectReviewLaunchPackageFailureReason,
    detectStaleValidationEvidenceFailureReason
} from './next-step-review-artifact-failure-detection';
import { isPlainRecord } from '../../core/records';
import type { ReviewFollowUpMaterializationMode } from '../../policy/profile-resolver';
import { getReviewOutputCorrectionArtifactPath } from '../review/review-output-correction';
import {
    readImmutableTaskTimelineEventWindow,
    withNextStepReviewEvidenceSnapshot
} from './next-step-review-timeline-evidence';
import { fileExists } from './next-step-review-artifact-files';
import { reviewCorrectionWasSuperseded } from './next-step-review-correction-supersession';
import {
    resolveCurrentReviewFollowUpMaterializationBinding,
    resolveReviewFollowUpMaterializationMode,
    type CurrentReviewFollowUpMaterializationBinding
} from './next-step-review-materialization-binding';
import {
    NO_REVIEW_OUTPUT_CORRECTION,
    readRejectedReviewCorrection,
    type ReviewOutputCorrectionEvidence,
    type ReviewOutputCorrectionHandoffEvidence
} from './next-step-review-output-correction-evidence';
import {
    resolveAuthenticatedReviewReceiptSnapshot,
    type AuthenticatedReviewReceiptSnapshot
} from './next-step-review-receipt-snapshot';
import { resolveNextStepReviewVerdictAuthority, resolveVerifiedFindingsVerdict } from './next-step-review-verdict-authority';
import {
    buildTaskQueueFollowUpFingerprintIndex,
    extractGroupedReviewFollowUpCycleId,
    extractGroupedReviewFollowUpSnapshotHash,
    publishedFollowUpArtifactMatchesCurrentTaskQueue,
    normalizeSha256,
    readTaskQueueFollowUpFingerprintIndex,
    sha256JsonPayload,
    type TaskQueueFollowUpFingerprintIndex
} from '../review/review-follow-up-queue';
import { extractParentFollowUpArtifactPaths } from '../review/review-follow-up-artifact-identity';
import {
    authenticateFollowUpDisposition,
    latestSuccessfulCompileBefore,
    readHistoricalGroupedObligations,
    readHistoricalGroupedObligationsFromTimeline,
    readHistoricalReviewTimeline,
    readReviewArtifactJsonRecord,
    recordString,
    resolveFollowUpArtifactPath,
    resolveRetainedGroupedObligations,
    type HistoricalGroupedObligationsOptions,
    type RetainedReviewReference
} from '../review/review-follow-up-history';
export { buildTaskQueueFollowUpFingerprintIndex, followUpArtifactMatchesCurrentTaskQueue, publishedFollowUpArtifactMatchesCurrentTaskQueue } from '../review/review-follow-up-queue';
export type { TaskQueueFollowUpFingerprintIndex } from '../review/review-follow-up-queue';
export {
    extractParentFollowUpArtifactPaths,
    readHistoricalGroupedObligations,
    resolveAuthenticatedReviewReceiptSnapshot,
    resolveCurrentReviewFollowUpMaterializationBinding,
    resolveFollowUpArtifactPath,
    resolveRetainedGroupedObligations,
    retainedItemMatches
};
export type {
    CurrentReviewFollowUpMaterializationBinding,
    RetainedReviewReference,
    ReviewOutputCorrectionHandoffEvidence
};

const REVIEW_FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

export interface ReviewArtifactState extends Partial<ReviewOutputCorrectionEvidence> {
    reviewType: string;
    contextPath: string;
    artifactPath: string;
    receiptPath: string;
    contextExists: boolean;
    contextCurrent: boolean;
    artifactExists: boolean;
    receiptExists: boolean;
    /**
     * The report, receipt or findings validation is present, but its bytes are not the ones the recorded result
     * pins (an unreadable receipt, or a report or validation file that changed after recording). Such a file is
     * never trusted: recovery treats the recorded result as lost, exactly like a missing file.
     */
    recordedResultUnauthenticated?: boolean;
    receiptContractCurrent?: boolean;
    passToken: string;
    failToken: string;
    verdictToken: string | null;
    failed: boolean;
    failureKind:
        | 'launch-package'
        | 'missing-focused-validation-evidence'
        | 'missing-validation-evidence'
        | 'stale-validation-evidence'
        | 'review-validation-rejected'
        | 'review-correction-transport-selection-required'
        | 'review-correction-full-review-required'
        | null;
    failureReason: string | null;
    reviewFindingsValidationAccepted: boolean | null;
    frozenReviewFindingsValidationAccepted?: boolean | null;
    reviewFindingsValidationRejected: boolean;
    reviewFindingsValidationArtifactPath: string | null;
    reviewFindingsDisposition: ReviewFindingsDispositionEvaluation | null;
    frozenReviewFindingsDisposition?: ReviewFindingsDispositionEvaluation | null;
    reviewFindingsDispositionArtifactPath: string | null;
    reviewFindingsDispositionArtifactSha256: string | null;
    reviewFindingsFollowUpArtifactPath: string | null;
    reviewFindingsFollowUpSatisfied: boolean;
    retainedPendingFollowUpCount?: number;
    previouslyBoundGroupedLane?: boolean;
    reviewFollowUpMaterializationMode?: ReviewFollowUpMaterializationMode;
    domainScopeCurrent: boolean;
    ready: boolean;
    violations: string[];
    reviewerIdentity: string | null;
    contextReviewerIdentity: string | null;
    reusedExistingReview: boolean;
    reusedFromReceiptPath: string | null;
    reusedFromReceiptSha256: string | null;
    reusedFromReviewContextSha256: string | null;
    reusedFromReviewContextReuseSha256: string | null;
    reusedFromReviewTreeStateSha256: string | null;
    reusedFromReviewScopeSha256: string | null;
    reusedFromCodeScopeSha256: string | null;
    receiptReviewContextSha256: string | null;
    receiptReviewContextReuseSha256: string | null;
    receiptReviewScopeSha256: string | null;
    receiptCodeScopeSha256: string | null;
    contextReviewTreeStateSha256: string | null;
    receiptReviewTreeStateSha256: string | null;
    reviewerProvenance: {
        attestation_type: string;
        controller_event_type: string;
        task_sequence: number | null;
        prev_event_sha256: string | null;
        event_sha256: string | null;
        task_id?: string;
        review_type?: string;
        reviewer_execution_mode?: string;
        reviewer_identity?: string;
        review_context_sha256?: string;
        review_tree_state_sha256?: string | null;
        routing_event_sha256?: string;
        reviewer_launch_artifact_sha256?: string | null;
        launch_prepared_at_utc?: string | null;
        launched_at_utc?: string | null;
        launch_completed_at_utc?: string | null;
        invocation_attested_at_utc?: string | null;
    } | null;
    reviewResultRecordedAtUtc: string | null;
    recordedAtUtc: string | null;
    reviewOutputSourceMtimeUtc: string | null;
}

function getPreflightScopeSha256(preflightPayload: Record<string, unknown> | null): string | null {
    const metrics = preflightPayload?.metrics && typeof preflightPayload.metrics === 'object' && !Array.isArray(preflightPayload.metrics)
        ? preflightPayload.metrics as Record<string, unknown>
        : null;
    const candidate = String(metrics?.scope_sha256 || metrics?.changed_files_sha256 || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(candidate) ? candidate : null;
}

function getReceiptOutputContractString(receipt: Record<string, unknown>, key: string): string | null {
    const contract = receipt.review_output_contract;
    const value = contract && typeof contract === 'object' && !Array.isArray(contract)
        ? (contract as Record<string, unknown>)[key]
        : null;
    return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

export interface AuthenticatedReviewFollowUpScope {
    status: 'not_applicable' | 'valid' | 'invalid';
    files: string[];
    diagnostics: string[];
}

function evidenceLocationToScopeFile(repoRoot: string, location: unknown): string | null {
    const normalizedLocation = normalizePath(String(location || '').trim());
    const candidate = normalizedLocation.replace(/:\d+(?::\d+)?$/u, '');
    if (!candidate) {
        return null;
    }
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedPath = path.isAbsolute(candidate)
        ? path.resolve(candidate)
        : path.resolve(resolvedRoot, candidate);
    const relativePath = normalizePath(path.relative(resolvedRoot, resolvedPath));
    if (
        !relativePath
        || relativePath === '.'
        || path.isAbsolute(relativePath)
        || relativePath.split('/').includes('..')
        || !isPathRealpathInsideRoot(resolvedPath, resolvedRoot, { allowMissing: true })
    ) {
        return null;
    }
    return relativePath;
}

function collectValidatedFollowUpEvidenceLocations(
    validationArtifact: ReviewFindingsValidationArtifact,
    followUpItems: readonly Record<string, unknown>[]
): { locations: string[]; missingItemKeys: string[] } {
    const inventory = validationArtifact.validation_result.normalized_inventory;
    const evidenceByItem = new Map<string, readonly string[]>();
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        for (const finding of inventory.findings_by_severity[severity]) {
            evidenceByItem.set(`finding\u0000${finding.id}`, finding.evidence_locations);
        }
    }
    for (const residualRisk of inventory.residual_risks) {
        evidenceByItem.set(`residual_risk\u0000${residualRisk.id}`, residualRisk.evidence_locations);
    }
    const locations: string[] = [];
    const missingItemKeys: string[] = [];
    for (const item of followUpItems) {
        const kind = String(item.source_item_kind || '').trim();
        const id = String(item.source_item_id || '').trim();
        const key = `${kind}\u0000${id}`;
        const itemLocations = evidenceByItem.get(key);
        if (!itemLocations) {
            missingItemKeys.push(`${kind}:${id}`);
            continue;
        }
        locations.push(...itemLocations);
    }
    return {
        locations: [...new Set(locations)].sort(),
        missingItemKeys
    };
}

// A missing fresh lane is a first publication only if the verified prior
// compile window could not have published it. A truncated window fails closed.
function priorLaneWasUnpublished(repoRoot: string, events: readonly ReviewReuseTelemetryEventLike[], timestamp: string, reviewType: string): boolean {
    const start = events.findIndex(event => event.event_type === 'COMPILE_GATE_PASSED' && event.outcome === 'PASS'
        && (event as Record<string, unknown>).timestamp_utc === timestamp);
    if (start < 0) return false;
    for (const event of events.slice(start + 1)) {
        if (event.event_type === 'COMPILE_GATE_PASSED' && event.outcome === 'PASS') return true;
        if (event.event_type !== 'REVIEW_RECORDED' || event.outcome !== 'PASS'
            || !isPlainRecord(event.details) || event.details.review_type !== reviewType) continue;
        const snapshot = resolveFollowUpArtifactPath(repoRoot, event.details.receipt_snapshot_path);
        if (!snapshot || !normalizeSha256(event.details.receipt_sha256)
            || event.details.receipt_snapshot_sha256 !== event.details.receipt_sha256
            || readReviewArtifactFileSha256(snapshot) !== event.details.receipt_sha256) return false;
        const disposition = readReviewArtifactJsonRecord(snapshot)?.review_findings_disposition_artifact;
        if (!isPlainRecord(disposition) || (disposition.follow_up_pending_count !== 0
            && !(Number(disposition.fix_now_count) > 0))) return false;
    }
    return false;
}

export interface PriorGroupedPublication {
    cycleId: string;
    groupFingerprint: string;
    compileTimestamp: string;
    batchLanes: readonly string[];
    historicalLanes: Map<string, { reference: RetainedReviewReference; obligations: ReturnType<typeof buildObligations>['obligations'] }>;
}

export function discoverGroupedFollowUpArtifactPaths(options: {
    repoRoot: string;
    reviewsRoot: string;
    parentTaskId: string;
    childTaskId: string;
    snapshotHash: string;
    priorPublication?: PriorGroupedPublication;
    allowUnmaterializedReviewType?: string;
    allowUnmaterializedFreshLanes?: boolean;
    // Lanes an operator confirmed as never materialized. They are admitted only
    // while no entry with the lane's follow-up artifact name exists at all.
    allowConfirmedUnmaterializedReviewTypes?: readonly string[];
}): { paths: string[]; diagnostics: string[] } {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(options.reviewsRoot, { withFileTypes: true });
    } catch (error) {
        return {
            paths: [],
            diagnostics: [`Grouped follow-up artifact discovery failed: ${error instanceof Error ? error.message : String(error)}`]
        };
    }
    const paths: string[] = [];
    const diagnostics: string[] = [];
    const currentBinding = resolveCurrentReviewFollowUpMaterializationBinding(
        options.repoRoot, options.reviewsRoot, options.parentTaskId
    );
    const queueIndex = readTaskQueueFollowUpFingerprintIndex(options.repoRoot, options.parentTaskId);
    if (!currentBinding || currentBinding.mode !== 'grouped_by_parent'
        || currentBinding.snapshotHash !== options.snapshotHash || !queueIndex) {
        return { paths: [], diagnostics: ['Grouped artifact discovery has no current authenticated materialization binding.'] };
    }
    // A task ID can itself contain hyphens. Construct whole names from parent
    // lanes instead of interpreting a descendant's ID suffix as a lane.
    const prefix = `${options.parentTaskId}-`;
    const laneFile = (lane: string) => `${prefix}${lane}-findings-follow-ups.json`;
    let knownNames: Set<string>;
    try {
        const lanes = resolveEffectiveReviewLaneSetOrLegacy(currentBinding.authenticatedPreflight);
        knownNames = new Set(lanes.all_review_ids.map(laneFile));
    } catch {
        return { paths: [], diagnostics: ['Grouped artifact discovery cannot resolve the parent review lanes.'] };
    }
    const candidateNames = new Set<string>();
    const eventsRoot = joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events'));
    const integrity = inspectTaskEventFile(path.join(eventsRoot, `${options.parentTaskId}.jsonl`), options.parentTaskId);
    const window = readImmutableTaskTimelineEventWindow(eventsRoot, options.parentTaskId);
    const compile = latestSuccessfulCompileBefore(window.events, Number.MAX_SAFE_INTEGER);
    if (integrity.violations.length > 0 || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(integrity.status)
        || window.invalidJson || !compile || compile.timestamp !== currentBinding.compileTimestamp) {
        return { paths: [], diagnostics: ['Grouped lane discovery requires an intact current compile and review timeline.'] };
    }
    // Integrity-bound current receipt events establish expected lanes even when
    // mutable artifact files and both TASK.md registries have been erased.
    for (const event of window.events) {
        countNextStepWork('visit:next-step-review-artifact-readers:event:978');
        const details = isPlainRecord(event.details) ? event.details : null;
        const sequence = Number(isPlainRecord(event.integrity) ? event.integrity.task_sequence : null);
        const reviewType = String(details?.review_type ?? details?.reviewType ?? '').trim().toLowerCase();
        if (String(event.event_type || '').trim().toUpperCase() === 'REVIEW_RECORDED'
            && String((event as unknown as Record<string, unknown>).outcome || '').trim().toUpperCase() === 'PASS'
            && sequence > compile.taskSequence
            && String(details?.task_id ?? details?.taskId ?? '').trim() === options.parentTaskId
            && /^[a-z][a-z0-9_-]*$/u.test(reviewType)) {
            candidateNames.add(laneFile(reviewType));
        }
    }
    const nativeNames = new Set<string>();
    for (const entry of entries) {
        countNextStepWork('visit:next-step-review-artifact-readers:event:954');
        if (!knownNames.has(entry.name) && !candidateNames.has(entry.name)) continue;
        nativeNames.add(entry.name);
        candidateNames.add(entry.name);
    }
    if (candidateNames.size > 128) {
        return { paths: [], diagnostics: ['Grouped follow-up artifact discovery exceeded the bounded 128-candidate limit.'] };
    }
    for (const candidateName of [...candidateNames].sort()) {
        const reviewType = candidateName.slice(prefix.length, -'-findings-follow-ups.json'.length);
        const candidatePath = path.join(options.reviewsRoot, candidateName);
        const artifactPath = resolveFollowUpArtifactPath(options.repoRoot, candidatePath);
        const artifact = artifactPath ? readReviewArtifactJsonRecord(artifactPath) : null;
        const receiptPath = resolveFollowUpArtifactPath(
            options.repoRoot, path.join(options.reviewsRoot, `${options.parentTaskId}-${reviewType}-receipt.json`)
        );
        const receiptSha256 = receiptPath ? readReviewArtifactFileSha256(receiptPath) : null;
        const receiptResolution = receiptPath && receiptSha256 ? resolveAuthenticatedReviewReceiptSnapshot({
            repoRoot: options.repoRoot, taskId: options.parentTaskId, reviewType,
            followUpArtifact: { source_receipt: { receipt_path: receiptPath, receipt_sha256: receiptSha256 } },
            currentMaterializationBinding: currentBinding
        }) : null;
        const receiptEvidence = receiptResolution?.evidence;
        if (!/^[a-z][a-z0-9_-]*$/u.test(reviewType) || !receiptEvidence || !receiptPath) {
            diagnostics.push(`Native grouped ${reviewType} lane has no authenticated current or reused receipt source.`);
            diagnostics.push(...(receiptResolution?.diagnostics || []));
            continue;
        }
        // Reconstruct missing-file obligations from authenticated receipt sources,
        // never from mutable artifact summaries or an empty directory listing.
        const prior = options.priorPublication;
        const priorLane = prior && prior.batchLanes.includes(reviewType)
            && !normalizeReviewReceiptEvidenceFields(receiptEvidence.receipt).reusedExistingReview;
        let sources = resolveAuthenticatedReviewFollowUpSources({
            repoRoot: options.repoRoot, parentTaskId: options.parentTaskId, reviewType,
            followUpArtifact: (!priorLane && artifact) || {
                source_validation: {
                    ...(isPlainRecord(receiptEvidence.receipt.review_findings_validation)
                        ? receiptEvidence.receipt.review_findings_validation : {}),
                    status: 'accepted', accepted: true
                },
                source_disposition: receiptEvidence.receipt.review_findings_disposition_artifact
            },
            followUpArtifactPath: artifactPath || candidatePath, receiptEvidence,
            currentMaterializationBinding: currentBinding
        });
        if (!sources.dispositionArtifact || !sources.dispositionArtifactSha256) {
            diagnostics.push(`Native grouped ${reviewType} lane obligations cannot be reconstructed from its authenticated sources.`);
            diagnostics.push(...sources.diagnostics);
            continue;
        }
        let deferredCount = sources.dispositionArtifact.summary.follow_up_pending_count;
        if (!artifactPath || !artifact) {
            const freshPendingLane = (options.allowUnmaterializedReviewType === reviewType
                || options.allowUnmaterializedFreshLanes === true)
                && !normalizeReviewReceiptEvidenceFields(receiptEvidence.receipt).reusedExistingReview;
            const confirmedUnmaterializedLane = deferredCount > 0
                && (options.allowConfirmedUnmaterializedReviewTypes || []).includes(reviewType);
            const firstPublication = prior && priorLaneWasUnpublished(options.repoRoot, window.events, prior.compileTimestamp, reviewType);
            if (!nativeNames.has(candidateName) && (prior ? firstPublication && (deferredCount === 0 || prior.batchLanes.includes(reviewType))
                : deferredCount === 0 || freshPendingLane || confirmedUnmaterializedLane)) continue;
            diagnostics.push(`Native grouped ${reviewType} follow-up artifact is missing, unsafe, or unreadable despite authenticated lane obligations.`);
            continue;
        }
        const materializationPolicy = isPlainRecord(artifact.materialization_policy) ? artifact.materialization_policy : null;
        const sourceReceipt = isPlainRecord(artifact.source_receipt) ? artifact.source_receipt : null;
        const sourceReceiptPath = resolveFollowUpArtifactPath(options.repoRoot, sourceReceipt?.receipt_path);
        const sourceReceiptSha256 = normalizeSha256(sourceReceipt?.receipt_sha256);
        if (priorLane) {
            const historical = sourceReceiptSha256 && readHistoricalGroupedObligations({
                repoRoot: options.repoRoot, taskId: options.parentTaskId, reviewType, reviewsRoot: options.reviewsRoot,
                reference: { cycle_id: prior.cycleId, receipt_sha256: sourceReceiptSha256 },
                beforeCompileTimestamp: currentBinding.compileTimestamp, snapshotHash: currentBinding.snapshotHash
            });
            const validation = isPlainRecord(artifact.source_validation) ? artifact.source_validation : null;
            const disposition = isPlainRecord(artifact.source_disposition) ? artifact.source_disposition : null;
            const earlierValidation = historical && historical.receipt.review_findings_validation;
            const earlierDisposition = historical && historical.receipt.review_findings_disposition_artifact;
            const itemsByFingerprint = new Map((Array.isArray(artifact.items) ? artifact.items : [])
                .filter(isPlainRecord).map(item => [item.fingerprint, item]));
            if (artifact.schema_version !== 1 || artifact.artifact_type !== 'review_findings_follow_up_tasks'
                || !['MATERIALIZED', 'ALREADY_MATERIALIZED'].includes(String(artifact.status))
                || !Array.isArray(artifact.violations) || artifact.violations.length
                || !historical || !historical.dispositionArtifact || !isPlainRecord(earlierValidation)
                || !isPlainRecord(earlierDisposition) || !validation || !disposition
                || materializationPolicy?.group_fingerprint !== prior.groupFingerprint
                || materializationPolicy.cycle_id !== prior.cycleId
                || materializationPolicy.compile_gate_timestamp !== prior.compileTimestamp
                || validation.status !== 'accepted' || validation.accepted !== true
                || ['artifact_path', 'artifact_sha256', 'validation_result_sha256'].some(key => validation[key] !== earlierValidation[key])
                || ['artifact_path', 'artifact_sha256', 'disposition_result_sha256'].some(key => disposition[key] !== earlierDisposition[key])
                || !historical.obligations.every(obligation => retainedItemMatches(itemsByFingerprint.get(obligation.fingerprint) || {}, obligation))) {
                diagnostics.push(`Historical grouped ${reviewType} obligations are not authenticated for this child and cycle.`);
                continue;
            }
            prior.historicalLanes.set(reviewType, {
                reference: { cycle_id: prior.cycleId, receipt_sha256: sourceReceiptSha256 as string },
                obligations: historical.obligations
            });
            sources = historical;
            deferredCount = historical.dispositionArtifact.summary.follow_up_pending_count;
        }
        if (prior && !priorLane) {
            // Strict reuse proves the current and previous receipts refer to the same disposition.
            // Also verify the human-readable obligations before retaining the previous child.
            const built = sources.validationArtifact && sources.dispositionArtifact && sources.dispositionArtifactSha256
                ? buildObligations({ taskId: options.parentTaskId, reviewType, validation: sources.validationArtifact,
                    disposition: sources.dispositionArtifact, dispositionArtifactSha256: sources.dispositionArtifactSha256 }) : null;
            const items = new Map((Array.isArray(artifact.items) ? artifact.items : []).filter(isPlainRecord)
                .map(item => [item.fingerprint, item]));
            if (materializationPolicy?.group_fingerprint !== prior.groupFingerprint
                || materializationPolicy.cycle_id !== prior.cycleId || !built || built.violations.length
                || !built.obligations.every(item => retainedItemMatches(items.get(item.fingerprint) || {}, item))) {
                diagnostics.push('Reused grouped lane does not preserve its authenticated publication.');
                continue;
            }
        }
        if (artifact.task_id !== options.parentTaskId || artifact.review_type !== reviewType
            || materializationPolicy?.mode !== 'grouped_by_parent'
            || normalizeSha256(materializationPolicy.snapshot_hash) !== options.snapshotHash
            || !sourceReceiptPath || path.resolve(sourceReceiptPath) !== path.resolve(receiptPath)
            || (!priorLane && sourceReceiptSha256 !== receiptEvidence.receiptSha256
                && sourceReceiptSha256 !== normalizeReviewReceiptEvidenceFields(receiptEvidence.receipt).reusedFromReceiptSha256
                && !hasAuthenticatedIntermediateGroupedReceiptSource({
                    repoRoot: options.repoRoot, taskId: options.parentTaskId, reviewType,
                    receipt: receiptEvidence.receipt, receiptPath: receiptEvidence.canonicalReceiptPath,
                    receiptSha256: receiptEvidence.receiptSha256, sourceReceiptPath, sourceReceiptSha256
                }))) {
            diagnostics.push(`Native grouped ${reviewType} follow-up artifact has inconsistent ownership metadata or receipt binding.`);
            continue;
        }
        const items = Array.isArray(artifact.items) ? artifact.items : [];
        const childIds = new Set(items.filter((item) => isPlainRecord(item) && item.action === 'create_follow_up')
            .map((item) => String((item as Record<string, unknown>).task_id || '').trim()));
        const [boundChildId] = [...childIds];
        const queueGroup = queueIndex.groupedFingerprintByTask.get(boundChildId);
        const artifactGroup = normalizeSha256(materializationPolicy.group_fingerprint);
        if ((priorLane && boundChildId !== options.childTaskId)
            || (queueGroup && queueGroup !== artifactGroup && queueGroup !== currentBinding.groupFingerprint)
            || !publishedFollowUpArtifactMatchesCurrentTaskQueue({
                artifact, dispositionArtifact: sources.dispositionArtifact as unknown as Record<string, unknown>,
                dispositionArtifactSha256: sources.dispositionArtifactSha256 as string,
                repoRoot: options.repoRoot, taskId: options.parentTaskId, reviewType,
                expectedFollowUpCount: deferredCount, materializationMode: 'grouped_by_parent',
                followUpArtifactPath: artifactPath, taskQueueFollowUpFingerprintIndex: queueIndex,
                queueGroupFingerprint: queueGroup
            })) {
            diagnostics.push(`Native grouped ${reviewType} follow-up obligations do not match their authenticated sources and child ownership.`);
            continue;
        }
        if (childIds.has(options.childTaskId)) paths.push(path.resolve(artifactPath));
    }
    return { paths: [...new Set(paths)].sort(), diagnostics };
}

export function resolveAuthenticatedReviewFollowUpSources(options: {
    repoRoot: string;
    parentTaskId: string;
    reviewType: string;
    followUpArtifact: Record<string, unknown>;
    followUpArtifactPath: string;
    receiptEvidence: AuthenticatedReviewReceiptSnapshot;
    currentMaterializationBinding: CurrentReviewFollowUpMaterializationBinding;
}): {
    validationArtifact: ReviewFindingsValidationArtifact | null;
    dispositionArtifact: ReviewFindingsDispositionArtifact | null;
    dispositionArtifactSha256: string | null;
    diagnostics: string[];
} {
    const receiptEvidence = options.receiptEvidence;
    const fields = normalizeReviewReceiptEvidenceFields(receiptEvidence.receipt);
    const validation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: receiptEvidence.receipt,
        reviewArtifactPath: receiptEvidence.reviewArtifactPath,
        expectedTaskId: options.parentTaskId,
        expectedReviewType: options.reviewType,
        expectedReviewOutputSha256: recordString(receiptEvidence.receipt, 'review_output_sha256'),
        expectedReviewArtifactSha256: receiptEvidence.reviewArtifactSha256,
        expectedReviewContextPath: fields.reusedExistingReview ? null : receiptEvidence.reviewContextPath,
        expectedReviewContextSha256: fields.reusedExistingReview
            ? fields.reusedFromReviewContextSha256 : readReviewArtifactFileSha256(receiptEvidence.reviewContextPath),
        expectedPreflightPath: fields.reusedExistingReview ? null : options.currentMaterializationBinding.preflightPath,
        expectedPreflightSha256: fields.reusedExistingReview ? null : options.currentMaterializationBinding.preflightSha256,
        expectedReviewTreeStateSha256: fields.reusedExistingReview
            ? fields.reusedFromReviewTreeStateSha256 : fields.reviewTreeStateSha256,
        expectedReviewContext: receiptEvidence.reviewContext,
        requireAccepted: true,
        preferSnapshot: true
    });
    return authenticateFollowUpDisposition(options, receiptEvidence, validation);
}

type HistoricalObligation = NonNullable<ReturnType<typeof readHistoricalGroupedObligations>>['obligations'][number];

function followUpIdentity(item: HistoricalObligation): string {
    return sha256JsonPayload([item.disposition_item.kind, item.disposition_item.kind === 'finding' ? item.title : null,
        item.description, [...item.evidence_locations].sort()]);
}

type DeltaInspection = { ids: ReadonlySet<unknown>; targets: ReadonlySet<unknown> };

function readDeltaInspection(options: Pick<HistoricalGroupedObligationsOptions, 'taskId' | 'reviewType' | 'reviewsRoot'>,
    receipt: Record<string, unknown>, restart: Record<string, unknown> | undefined) {
    const report = isPlainRecord(receipt.review_findings_report) ? receipt.review_findings_report : null;
    const review = isPlainRecord(report?.review_execution) ? report.review_execution : null;
    if (receipt.review_execution_mode !== 'DELTA' || !Array.isArray(review?.inspected_prior_finding_ids)
        || !review.inspected_prior_finding_ids.length) return undefined;
    if (!restart || !Array.isArray(review.covered_delta_targets)) return null;
    let classification: unknown;
    try { classification = readRestartReviewClassification({ ...options, details: restart }); }
    catch { return null; }
    const parent = isPlainRecord(classification) && isPlainRecord(classification.delta) ? classification.delta : null;
    const carried = isPlainRecord(parent?.lane_deltas) ? parent.lane_deltas[options.reviewType] : null;
    const delta = isPlainRecord(carried) ? carried : parent;
    const base = isPlainRecord(delta?.baseline) ? delta.baseline : null;
    if (delta?.review_type !== options.reviewType || !base || !normalizeSha256(base.artifact_sha256)
        || typeof base.artifact_path !== 'string') return null;
    const trusted = validateReviewRemediationBaselineArtifact({ artifactPath: base.artifact_path,
        expectedArtifactSha256: String(base.artifact_sha256), expectedTaskId: options.taskId, expectedReviewType: options.reviewType });
    if (!trusted.valid || !trusted.artifact) return null;
    return { receipt: trusted.artifact.bindings.receipt.artifact_sha256, inspection: {
        ids: new Set(review.inspected_prior_finding_ids),
        targets: new Set(review.covered_delta_targets)
    } };
}

function wasInspectedInDelta(item: HistoricalObligation, inspections: readonly DeltaInspection[]): boolean {
    if (item.disposition_item.kind !== 'finding' || !item.evidence_locations.length) return false;
    const files = item.evidence_locations.map(location => parseReviewEvidenceLocation(location)?.filePath);
    return inspections.some(inspection => inspection.ids.has(item.disposition_item.id)
        && files.every(file => file !== undefined && inspection.targets.has(file)));
}

/** Reconstruct pending obligations within the lane's current run of DELTA reviews. */
export function readPendingDeltaFollowUps(options: {
    repoRoot: string; reviewsRoot: string; taskId: string; reviewType: string; receiptSha256: string;
    currentObligations: readonly HistoricalObligation[];
}) {
    const empty = { references: [] as RetainedReviewReference[], obligations: [] as HistoricalObligation[] };
    const { repoRoot, reviewsRoot, taskId, reviewType } = options;
    const timeline = readHistoricalReviewTimeline(repoRoot, taskId, reviewType);
    if (!timeline) return null;
    const { events, laneEvents, positions, restarts, latestLaneReviewByCompile } = timeline;
    const activeEvent = laneEvents.at(-1);
    if (!activeEvent) return empty;
    const active = activeEvent.details;
    if (!isPlainRecord(active) || active.review_execution_mode !== 'DELTA') return empty;
    const activePosition = positions.get(activeEvent);
    if (!activePosition || active.receipt_sha256 !== options.receiptSha256) return null;
    const binding = resolveCurrentReviewFollowUpMaterializationBinding(repoRoot, reviewsRoot, taskId);
    if (!binding) return null;
    if (binding.mode !== 'grouped_by_parent') return empty;

    const result = empty;
    const seen = new Set(options.currentObligations.map(followUpIdentity));
    const inspectedReceipts = new Set<string>();
    const currentReceiptPath = path.join(reviewsRoot, taskId + '-' + reviewType + '-receipt.json');
    const currentReceipt = readReviewArtifactFileSha256(currentReceiptPath) === options.receiptSha256
        ? readReviewArtifactJsonRecord(currentReceiptPath) : null;
    if (!currentReceipt) return null;
    const inspections = new Map<string, DeltaInspection[]>();
    const observe = (receipt: Record<string, unknown>) => {
        // Strict reuse copies the report without granting inspection authority in the new cycle.
        // The original, fresh receipt contributes any inspections when reached in history.
        if (receipt.reused_existing_review === true) return true;
        const inspection = readDeltaInspection(options, receipt, restarts.get(String(receipt.preflight_sha256)));
        if (inspection === null) return false;
        if (inspection) inspections.set(inspection.receipt, [...(inspections.get(inspection.receipt) ?? []), inspection.inspection]);
        return true;
    };
    if (!observe(currentReceipt)) return null;
    for (const prior of laneEvents.slice(0, -1).reverse()) {
        const position = positions.get(prior);
        if (position && (position.boundary.taskSequence === activePosition.boundary.taskSequence
            || latestLaneReviewByCompile.get(position.boundary.taskSequence) !== prior)) continue;
        const details = isPlainRecord(prior.details) ? prior.details : null;
        // A reuse event has no independent findings. Read the original fresh evidence instead.
        if (details?.reused_existing_review === true) continue;
        const disposition = isPlainRecord(details?.review_findings_disposition_artifact)
            ? details.review_findings_disposition_artifact : null;
        const candidate = normalizeSha256(details?.receipt_sha256);
        if (candidate && !inspectedReceipts.has(candidate) && candidate !== options.receiptSha256
            && (Number(disposition?.follow_up_pending_count) > 0 || details?.review_execution_mode === 'DELTA')) {
            if (!position || !normalizeSha256(details?.preflight_sha256)) return null;
            const reference: RetainedReviewReference = {
                receipt_sha256: candidate,
                cycle_id: sha256JsonPayload({ schema_version: 1, preflight_sha256: details!.preflight_sha256,
                    compile_gate_timestamp: position.boundary.timestamp })
            };
            const historical = readHistoricalGroupedObligationsFromTimeline({ ...options, reference,
                beforeCompileTimestamp: binding.compileTimestamp, snapshotHash: binding.snapshotHash }, events, position);
            if (!historical) return null;
            inspectedReceipts.add(candidate);
            const items = historical.obligations.filter(item => {
                const key = followUpIdentity(item);
                return !seen.has(key) && !wasInspectedInDelta(item, inspections.get(candidate) ?? []);
            });
            for (const item of historical.obligations) seen.add(followUpIdentity(item));
            if (!observe(historical.receipt)) return null;
            if (items.length) result.references.push({ ...reference,
                item_fingerprints: items.map(item => item.fingerprint).sort() });
            result.obligations.push(...items);
        }
        if (details?.review_execution_mode !== 'DELTA') break;
    }
    return result;
}

function resolveAuthenticatedReviewFollowUpArtifactScope(options: {
    repoRoot: string;
    taskQueueEntries: ReadonlyMap<string, TaskQueueEntry>;
    taskQueueIndex: TaskQueueFollowUpFingerprintIndex;
    parentTaskId: string;
    childTaskId: string;
    reviewType: string;
    followUpArtifactPath: string;
    expectedFollowUpCount: number;
    materializationMode: ReviewFollowUpMaterializationMode;
    currentMaterializationBinding: CurrentReviewFollowUpMaterializationBinding & { authenticatedPreflight: Record<string, unknown> };
}): { files: string[]; diagnostics: string[] } {
    const modeLabel = options.materializationMode === 'grouped_by_parent' ? 'Grouped' : 'Per-finding';
    const followUpArtifact = readReviewArtifactJsonRecord(options.followUpArtifactPath);
    if (!followUpArtifact) {
        return {
            files: [],
            diagnostics: [`${modeLabel} ${options.reviewType} follow-up provenance is incomplete or unreadable.`]
        };
    }
    const materializationPolicy = isPlainRecord(followUpArtifact.materialization_policy)
        ? followUpArtifact.materialization_policy
        : null;
    const artifactMode = materializationPolicy?.mode;
    const artifactSnapshotHash = normalizeSha256(materializationPolicy?.snapshot_hash);
    const artifactCycleId = normalizeSha256(materializationPolicy?.cycle_id);
    const artifactGroupFingerprint = normalizeSha256(materializationPolicy?.group_fingerprint);
    if (
        artifactMode !== options.materializationMode
        || artifactMode !== options.currentMaterializationBinding.mode
        || artifactSnapshotHash !== options.currentMaterializationBinding.snapshotHash
        || artifactCycleId !== options.currentMaterializationBinding.cycleId
        || artifactGroupFingerprint !== options.currentMaterializationBinding.groupFingerprint
    ) {
        return {
            files: [],
            diagnostics: [
                `${modeLabel} ${options.reviewType} follow-up materialization policy does not match the current parent snapshot and cycle.`
            ]
        };
    }
    const receiptResolution = resolveAuthenticatedReviewReceiptSnapshot({
        repoRoot: options.repoRoot,
        taskId: options.parentTaskId,
        reviewType: options.reviewType,
        followUpArtifact,
        currentMaterializationBinding: options.currentMaterializationBinding
    });
    if (!receiptResolution.evidence) {
        return { files: [], diagnostics: receiptResolution.diagnostics };
    }
    const sources = resolveAuthenticatedReviewFollowUpSources({
        repoRoot: options.repoRoot, parentTaskId: options.parentTaskId, reviewType: options.reviewType,
        followUpArtifact, followUpArtifactPath: options.followUpArtifactPath,
        receiptEvidence: receiptResolution.evidence,
        currentMaterializationBinding: options.currentMaterializationBinding
    });
    if (!sources.validationArtifact || !sources.dispositionArtifact || !sources.dispositionArtifactSha256) {
        return { files: [], diagnostics: sources.diagnostics };
    }
    const sourceValidation = followUpArtifact.source_validation as Record<string, unknown>;
    const dispositionEvidence = validateReviewFindingsDispositionEvidence({
        repoRoot: options.repoRoot, receipt: receiptResolution.evidence.receipt,
        receiptPath: receiptResolution.evidence.canonicalReceiptPath,
        reviewArtifactPath: receiptResolution.evidence.reviewArtifactPath,
        expectedTaskId: options.parentTaskId, expectedReviewType: options.reviewType,
        validationArtifact: sources.validationArtifact,
        validationArtifactPath: String(sourceValidation.artifact_path),
        validationArtifactSha256: String(sourceValidation.artifact_sha256),
        policyResolution: resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receiptResolution.evidence.receipt),
        expectedReceiptPath: receiptResolution.evidence.canonicalReceiptPath,
        expectedReceiptSha256: receiptResolution.evidence.receiptSha256,
        preferSnapshot: true,
        authenticatedPreflight: options.currentMaterializationBinding.authenticatedPreflight,
        taskQueueRows: countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:1249', [...options.taskQueueEntries.values()]).map((row) => (countNextStepWork('visit:next-step-review-artifact-readers:event:1249'), ({ taskId: row.taskId, notes: row.notes })))
    });
    if (!dispositionEvidence.valid || !dispositionEvidence.follow_up_artifact_path
        || path.resolve(dispositionEvidence.follow_up_artifact_path) !== path.resolve(options.followUpArtifactPath)) {
        return { files: [], diagnostics: dispositionEvidence.violations };
    }
    if (!publishedFollowUpArtifactMatchesCurrentTaskQueue({
        artifact: followUpArtifact,
        dispositionArtifact: sources.dispositionArtifact as unknown as Record<string, unknown>,
        dispositionArtifactSha256: sources.dispositionArtifactSha256,
        repoRoot: options.repoRoot,
        taskId: options.parentTaskId,
        reviewType: options.reviewType,
        expectedFollowUpCount: options.expectedFollowUpCount,
        materializationMode: options.materializationMode,
        followUpArtifactPath: options.followUpArtifactPath,
        expectedGroupedChildTaskId: options.materializationMode === 'grouped_by_parent' ? options.childTaskId : undefined,
        taskQueueFollowUpFingerprintIndex: options.taskQueueIndex
    })) {
        return {
            files: [],
            diagnostics: [`${modeLabel} ${options.reviewType} follow-up artifact does not match its current TASK.md binding.`]
        };
    }
    const followUpItems = Array.isArray(followUpArtifact.items)
        ? followUpArtifact.items.filter((item): item is Record<string, unknown> => (
            isPlainRecord(item)
            && item.action === 'create_follow_up'
            && item.task_id === options.childTaskId
        ))
        : [];
    if (followUpItems.length === 0) {
        return {
            files: [],
            diagnostics: [`${modeLabel} ${options.reviewType} follow-up artifact does not bind the current child task.`]
        };
    }
    const retained = resolveRetainedGroupedObligations({
        ...options, taskId: options.parentTaskId, artifact: followUpArtifact
    });
    if (!retained) return { files: [], diagnostics: ['Retained grouped review evidence is invalid.'] };
    const currentItems = followUpItems.filter(item => !retained.obligations.has(String(item.fingerprint)));
    const evidence = collectValidatedFollowUpEvidenceLocations(sources.validationArtifact, currentItems);
    for (const item of retained.obligations.values()) evidence.locations.push(...item.evidence_locations);
    if (evidence.missingItemKeys.length > 0) {
        return {
            files: [],
            diagnostics: [
                `${modeLabel} ${options.reviewType} follow-up items are absent from authenticated validation inventory: ` +
                evidence.missingItemKeys.join(', ')
            ]
        };
    }
    const diagnostics: string[] = [];
    const files: string[] = [];
    for (const location of evidence.locations) {
        const scopeFile = evidenceLocationToScopeFile(options.repoRoot, location);
        if (!scopeFile) {
            diagnostics.push(`${modeLabel} ${options.reviewType} follow-up evidence location is unsafe: ${location}`);
        } else {
            files.push(scopeFile);
        }
    }
    return { files: [...new Set(files)].sort(), diagnostics };
}

function hasNoNativeFollowUpPublicationArtifacts(repoRoot: string, parentTaskId: string): boolean {
    const reviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const prefix = `${parentTaskId}-`;
    try {
        return !fs.readdirSync(reviewsRoot).some(name => name.startsWith(prefix) && (
            /^[a-z][a-z0-9_-]*-findings-follow-ups\.json$/u.test(name.slice(prefix.length))
            || name === `${prefix}grouped-publication-journal.json`
            || name === `${prefix}grouped-publication.lock`
        ));
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
}

function resolveAuthenticatedGroupedReviewFollowUpScopeUnlocked(
    repoRoot: string,
    taskEntry: TaskQueueEntry | null
): AuthenticatedReviewFollowUpScope {
    const taskId = String(taskEntry?.taskId || '').trim();
    const parentTaskId = taskId.replace(/-F[1-9][0-9]*$/u, '');
    if (!taskId || parentTaskId === taskId) {
        return { status: 'not_applicable', files: [], diagnostics: [] };
    }
    const taskQueueEntries = readTaskQueueEntries(repoRoot);
    const taskQueueIndex = buildTaskQueueFollowUpFingerprintIndex(taskQueueEntries, parentTaskId);
    if (!taskQueueIndex) {
        return { status: 'invalid', files: [], diagnostics: ['TASK.md follow-up index is unavailable.'] };
    }
    const laneBindings = taskQueueIndex.groupedByTask.get(taskId);
    const groupedFingerprint = taskQueueIndex.groupedFingerprintByTask.get(taskId);
    const perFindingFingerprint = taskQueueIndex.perFindingByTask.get(taskId);
    const parentLinkedArtifactPaths = extractParentFollowUpArtifactPaths(
        taskQueueEntries.get(parentTaskId)?.notes || '',
        taskId
    );
    const childClaimsReviewFollowUp = [taskEntry?.notes, taskQueueEntries.get(taskId)?.notes]
        .some(notes => /(?:^|\s)review_follow_up_/iu.test(notes || ''));
    if (
        !perFindingFingerprint
        && !groupedFingerprint
        && (!laneBindings || laneBindings.size === 0)
        && !childClaimsReviewFollowUp
        && parentLinkedArtifactPaths.length === 0
    ) {
        if (!checkGroupedPublicationRegistry(repoRoot, parentTaskId, [...taskQueueEntries.values()])) {
            const parentTimeline = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${parentTaskId}.jsonl`));
            if (inspectTaskEventFile(parentTimeline, parentTaskId).status !== 'MISSING'
                || !hasNoNativeFollowUpPublicationArtifacts(repoRoot, parentTaskId)) {
                return { status: 'invalid', files: [], diagnostics: ['Grouped child registry is missing or inconsistent with its publication lineage.'] };
            }
        }
        return { status: 'not_applicable', files: [], diagnostics: [] };
    }
    if (perFindingFingerprint && (groupedFingerprint || (laneBindings && laneBindings.size > 0))) {
        return {
            status: 'invalid',
            files: [],
            diagnostics: [`Review follow-up task '${taskId}' has ambiguous grouped and per-finding provenance.`]
        };
    }

    if (perFindingFingerprint) {
        if (!checkGroupedPublicationRegistry(repoRoot, parentTaskId, [...taskQueueEntries.values()])) {
            return { status: 'invalid', files: [], diagnostics: ['Invalid grouped follow-up publication lineage.'] };
        }
        const artifactPaths = parentLinkedArtifactPaths;
        if (artifactPaths.length !== 1) {
            return {
                status: 'invalid',
                files: [],
                diagnostics: [
                    `Per-finding review follow-up task '${taskId}' must resolve exactly one parent-bound materialization artifact; ` +
                    `found ${artifactPaths.length}.`
                ]
            };
        }
        const followUpArtifactPath = resolveFollowUpArtifactPath(repoRoot, artifactPaths[0]);
        const followUpArtifact = followUpArtifactPath ? readReviewArtifactJsonRecord(followUpArtifactPath) : null;
        const materializationPolicy = isPlainRecord(followUpArtifact?.materialization_policy)
            ? followUpArtifact.materialization_policy
            : null;
        const summary = isPlainRecord(followUpArtifact?.summary) ? followUpArtifact.summary : null;
        const reviewType = recordString(followUpArtifact, 'review_type');
        const expectedFollowUpCount = typeof summary?.follow_up_obligation_count === 'number'
            && Number.isSafeInteger(summary.follow_up_obligation_count)
            && summary.follow_up_obligation_count > 0
            ? summary.follow_up_obligation_count
            : null;
        if (
            !followUpArtifactPath
            || !followUpArtifact
            || materializationPolicy?.mode !== 'per_finding'
            || !reviewType
            || expectedFollowUpCount === null
        ) {
            return {
                status: 'invalid',
                files: [],
                diagnostics: [`Per-finding review follow-up task '${taskId}' has incomplete materialization provenance.`]
            };
        }
        const currentMaterializationBinding = resolveCurrentReviewFollowUpMaterializationBinding(
            repoRoot,
            path.dirname(followUpArtifactPath),
            parentTaskId
        );
        if (!currentMaterializationBinding || currentMaterializationBinding.mode !== 'per_finding') {
            return {
                status: 'invalid',
                files: [],
                diagnostics: [
                    `Per-finding review follow-up task '${taskId}' does not match the current parent materialization mode and cycle.`
                ]
            };
        }
        const resolved = resolveAuthenticatedReviewFollowUpArtifactScope({
            repoRoot,
            taskQueueEntries,
            taskQueueIndex,
            parentTaskId,
            childTaskId: taskId,
            reviewType,
            followUpArtifactPath,
            expectedFollowUpCount,
            materializationMode: 'per_finding',
            currentMaterializationBinding
        });
        if (resolved.diagnostics.length > 0 || resolved.files.length === 0) {
            return {
                status: 'invalid',
                files: [],
                diagnostics: resolved.diagnostics.length > 0
                    ? resolved.diagnostics
                    : ['Authenticated per-finding follow-up artifact contains no usable evidence scope.']
            };
        }
        return { status: 'valid', files: resolved.files, diagnostics: [] };
    }

    if (!laneBindings || laneBindings.size === 0) {
        return {
            status: 'invalid',
            files: [],
            diagnostics: [
                `Review follow-up task '${taskId}' is missing authenticated grouped lane bindings in TASK.md.`
            ]
        };
    }

    const groupedSnapshotHash = extractGroupedReviewFollowUpSnapshotHash(taskEntry?.notes || '');
    const groupedCycleId = extractGroupedReviewFollowUpCycleId(taskEntry?.notes || '');
    const recomputedGroupFingerprint = groupedSnapshotHash && groupedCycleId
        ? sha256JsonPayload({
            schema_version: 1,
            parent_task_id: parentTaskId,
            snapshot_hash: groupedSnapshotHash,
            cycle_id: groupedCycleId,
            materialization_mode: 'grouped_by_parent'
        })
        : null;
    if (
        !groupedFingerprint
        || !groupedSnapshotHash
        || !groupedCycleId
        || groupedFingerprint !== recomputedGroupFingerprint
    ) {
        return {
            status: 'invalid',
            files: [],
            diagnostics: [`Grouped review follow-up task '${taskId}' has an invalid snapshot, cycle, or group fingerprint binding.`]
        };
    }
    const parentArtifactPaths = parentLinkedArtifactPaths;
    const resolvedParentArtifactPaths = parentArtifactPaths
        .map((artifactPath) => resolveFollowUpArtifactPath(repoRoot, artifactPath))
        .filter((artifactPath): artifactPath is string => Boolean(artifactPath))
        .map((artifactPath) => path.resolve(artifactPath))
        .sort();
    const resolvedLaneArtifactPaths = [...laneBindings.values()]
        .map((binding) => resolveFollowUpArtifactPath(repoRoot, binding.artifactPath))
        .filter((artifactPath): artifactPath is string => Boolean(artifactPath))
        .map((artifactPath) => path.resolve(artifactPath))
        .sort();
    const firstLaneArtifactPath = resolvedLaneArtifactPaths[0] || null;
    const currentGroupedMaterializationBinding = firstLaneArtifactPath
        ? resolveCurrentReviewFollowUpMaterializationBinding(
            repoRoot,
            path.dirname(firstLaneArtifactPath),
            parentTaskId
        )
        : null;
    if (
        !currentGroupedMaterializationBinding
        || currentGroupedMaterializationBinding.mode !== 'grouped_by_parent'
        || currentGroupedMaterializationBinding.snapshotHash !== groupedSnapshotHash
        || currentGroupedMaterializationBinding.cycleId !== groupedCycleId
        || currentGroupedMaterializationBinding.groupFingerprint !== groupedFingerprint
    ) {
        return {
            status: 'invalid',
            files: [],
            diagnostics: [
                `Grouped review follow-up task '${taskId}' does not match the current parent materialization snapshot and cycle.`
            ]
        };
    }
    const discoveredArtifacts = discoverGroupedFollowUpArtifactPaths({
        repoRoot,
        reviewsRoot: path.dirname(firstLaneArtifactPath as string),
        parentTaskId,
        childTaskId: taskId,
        snapshotHash: currentGroupedMaterializationBinding.snapshotHash
    });
    const expectedArtifactPaths = [...new Set([
        ...resolvedParentArtifactPaths,
        ...discoveredArtifacts.paths
    ])].sort();
    if (
        resolvedParentArtifactPaths.length !== parentArtifactPaths.length
        || resolvedLaneArtifactPaths.length !== laneBindings.size
        || discoveredArtifacts.diagnostics.length > 0
        || JSON.stringify(expectedArtifactPaths) !== JSON.stringify(resolvedLaneArtifactPaths)
    ) {
        return {
            status: 'invalid',
            files: [],
            diagnostics: [
                `Grouped review follow-up task '${taskId}' lane set does not match the complete child materialization registry.`,
                ...discoveredArtifacts.diagnostics
            ]
        };
    }

    const diagnostics: string[] = [];
    const scopeFiles: string[] = [];
    for (const [reviewType, binding] of countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:1519', [...laneBindings.entries()]).sort(([left], [right]) => (countNextStepWork('visit:next-step-review-artifact-readers:event:1519'), left.localeCompare(right)))) {
        countNextStepWork('visit:next-step-review-artifact-readers:event:1519');
        const followUpArtifactPath = resolveFollowUpArtifactPath(repoRoot, binding.artifactPath);
        if (!followUpArtifactPath) {
            diagnostics.push(`Grouped ${reviewType} follow-up artifact path is missing, unsafe, or unreadable.`);
            continue;
        }
        const currentMaterializationBinding = resolveCurrentReviewFollowUpMaterializationBinding(
            repoRoot,
            path.dirname(followUpArtifactPath),
            parentTaskId
        );
        if (
            !currentMaterializationBinding
            || currentMaterializationBinding.mode !== 'grouped_by_parent'
            || currentMaterializationBinding.snapshotHash !== groupedSnapshotHash
            || currentMaterializationBinding.cycleId !== groupedCycleId
            || currentMaterializationBinding.groupFingerprint !== groupedFingerprint
        ) {
            diagnostics.push(
                `Grouped ${reviewType} follow-up does not match the current parent materialization snapshot and cycle.`
            );
            continue;
        }
        const resolved = resolveAuthenticatedReviewFollowUpArtifactScope({
            repoRoot,
            taskQueueEntries,
            taskQueueIndex,
            parentTaskId,
            childTaskId: taskId,
            reviewType,
            followUpArtifactPath,
            expectedFollowUpCount: binding.itemCount,
            materializationMode: 'grouped_by_parent',
            currentMaterializationBinding
        });
        diagnostics.push(...resolved.diagnostics);
        scopeFiles.push(...resolved.files);
    }
    if (diagnostics.length > 0) {
        return { status: 'invalid', files: [], diagnostics };
    }
    const files = [...new Set(scopeFiles)].sort();
    if (files.length === 0) {
        return {
            status: 'invalid',
            files: [],
            diagnostics: ['Authenticated grouped follow-up artifacts contain no usable evidence scope.']
        };
    }
    return { status: 'valid', files, diagnostics: [] };
}

export function resolveAuthenticatedGroupedReviewFollowUpScope(
    repoRoot: string,
    taskEntry: TaskQueueEntry | null
): AuthenticatedReviewFollowUpScope {
    const taskId = String(taskEntry?.taskId || '').trim();
    const parentTaskId = taskId.replace(/-F[1-9][0-9]*$/u, '');
    const resolveWithinArtifactSnapshot = () => withReviewArtifactReadSnapshot(
        path.resolve(repoRoot),
        () => resolveAuthenticatedGroupedReviewFollowUpScopeUnlocked(repoRoot, taskEntry)
    );
    if (!taskId || parentTaskId === taskId) {
        return resolveWithinArtifactSnapshot();
    }
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    return withNextStepReviewEvidenceSnapshot(eventsRoot, parentTaskId, resolveWithinArtifactSnapshot);
}

export function readReviewArtifactState(
    reviewsRoot: string,
    taskId: string,
    reviewType: string,
    preflightPath: string,
    preflightSha256: string | null,
    preflightPayload: Record<string, unknown> | null,
    repoRoot?: string,
    taskQueueFollowUpFingerprintIndex?: TaskQueueFollowUpFingerprintIndex | null,
    inspection: ValidationEvidenceInspection = 'active'
): ReviewArtifactState {
    return measureNextStepPhase('review:' + taskId + ':' + reviewType, () => {
    const contextPath = path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`);
    const artifactPath = path.join(reviewsRoot, `${taskId}-${reviewType}.md`);
    const receiptPath = path.join(reviewsRoot, `${taskId}-${reviewType}-receipt.json`);
    const { passToken, failToken, violations } = resolveNextStepReviewVerdictAuthority(preflightPayload, reviewType);
    let contextPreflightBindingViolationIndex: number | null = null;
    const contextExists = fileExists(contextPath);
    let contextCurrent = false;
    const artifactExists = fileExists(artifactPath);
    const receiptExists = fileExists(receiptPath);
    let context: Record<string, unknown> | null = null;
    let receipt: Record<string, unknown> | null = null;
    let receiptCurrent = false;
    let receiptContractCurrent = false;
    let reviewerIdentity: string | null = null;
    let contextReviewerIdentity: string | null = null;
    let contextReviewTreeStateSha256: string | null = null;
    let receiptReviewTreeStateSha256: string | null = null;
    let reusedExistingReview = false;
    let reusedFromReceiptPath: string | null = null;
    let reusedFromReceiptSha256: string | null = null;
    let reusedFromReviewContextSha256: string | null = null;
    let reusedFromReviewContextReuseSha256: string | null = null;
    let reusedFromReviewTreeStateSha256: string | null = null;
    let reusedFromReviewScopeSha256: string | null = null;
    let reusedFromCodeScopeSha256: string | null = null;
    let receiptReviewContextSha256: string | null = null;
    let receiptReviewContextReuseSha256: string | null = null;
    let receiptReviewScopeSha256: string | null = null;
    let receiptCodeScopeSha256: string | null = null;
    let reviewerProvenance: ReviewArtifactState['reviewerProvenance'] = null;
    let verdictToken: string | null = null;
    let failed = false;
    let failureKind: ReviewArtifactState['failureKind'] = null;
    let failureReason: string | null = null;
    let reviewFindingsValidationAccepted: boolean | null = null;
    let frozenReviewFindingsValidationAccepted: boolean | null = null;
    let reviewFindingsValidationRejected = false;
    let reviewFindingsValidationArtifactPath: string | null = null;
    let reviewOutputCorrection: Readonly<ReviewOutputCorrectionEvidence> = NO_REVIEW_OUTPUT_CORRECTION;
    let reviewFindingsDisposition: ReviewFindingsDispositionEvaluation | null = null;
    let frozenReviewFindingsDisposition: ReviewFindingsDispositionEvaluation | null = null;
    let reviewFindingsDispositionArtifactPath: string | null = null;
    let reviewFindingsDispositionArtifactSha256: string | null = null;
    let reviewFindingsFollowUpArtifactPath: string | null = null;
    let reviewFindingsFollowUpSatisfied = false;
    let retainedPendingFollowUpCount = 0;
    let previouslyBoundGroupedLane = false;
    const reviewFollowUpMaterializationMode = resolveReviewFollowUpMaterializationMode(preflightPayload);
    let domainScopeCurrent = false;
    let reviewResultRecordedAtUtc: string | null = null;
    let recordedAtUtc: string | null = null;
    let reviewOutputSourceMtimeUtc: string | null = null;
    // A present report, receipt or findings validation whose bytes the recorded result does not authenticate.
    let recordedResultUnauthenticated = false;

    if (!contextExists) {
        violations.push('review context artifact is missing');
    } else {
        context = safeReadJson(contextPath);
        if (!context) {
            violations.push('review context artifact is invalid JSON');
        } else {
            const reviewerRouting = isPlainRecord(context.reviewer_routing)
                ? context.reviewer_routing
                : null;
            const contextTreeState = isPlainRecord(context.tree_state)
                ? context.tree_state
                : null;
            contextReviewTreeStateSha256 = typeof contextTreeState?.tree_state_sha256 === 'string'
                ? contextTreeState.tree_state_sha256.trim().toLowerCase() || null
                : null;
            if (!contextReviewTreeStateSha256) {
                violations.push('review context is missing tree_state.tree_state_sha256');
            }
            const contextReviewerSessionId = typeof reviewerRouting?.reviewer_session_id === 'string'
                ? reviewerRouting.reviewer_session_id.trim()
                : '';
            contextReviewerIdentity = contextReviewerSessionId || null;
            const contextPreflightPath = typeof context.preflight_path === 'string'
                ? normalizePath(context.preflight_path)
                : '';
            const contextPreflightHash = typeof context.preflight_sha256 === 'string'
                ? context.preflight_sha256.trim().toLowerCase()
                : '';
            const expectedPreflightPath = normalizePath(preflightPath);
            const expectedPreflightHash = String(preflightSha256 || '').trim().toLowerCase();
            if (
                contextPreflightPath
                && contextPreflightHash
                && contextPreflightPath.toLowerCase() === expectedPreflightPath.toLowerCase()
                && contextPreflightHash === expectedPreflightHash
            ) {
                const preflightDiffExpectations = buildReviewContextPreflightDiffExpectations(
                    preflightPayload,
                    reviewType
                );
                const reviewExecution = isPlainRecord(context.review_execution)
                    ? context.review_execution as unknown as ReviewRemediationReviewContract
                    : null;
                const reviewExecutionValidationAuthority = reviewExecution && repoRoot
                    ? resolvePersistedRemediationReviewExecutionAuthority({
                        reviewsRoot,
                        taskId,
                        reviewType,
                        preflightSha256: expectedPreflightHash,
                        preflightPath,
                        fullReviewScope: preflightDiffExpectations.expectedChangedFiles,
                        reviewExecution,
                        reviewContextPath: contextPath,
                        receiptPath
                    })
                    : null;
                const contractViolations = getReviewContextContractViolations({
                    contextPath,
                    inspection,
                    reviewContext: context,
                    expectedTaskId: taskId,
                    expectedReviewType: reviewType,
                    expectedPreflightPath: preflightPath,
                    expectedPreflightSha256: preflightSha256,
                    requireReviewType: true,
                    requireTaskId: true,
                    requirePreflightPath: true,
                    requirePreflightSha256: true,
                    expectedPreflightPayload: preflightPayload,
                    repoRoot: repoRoot || null,
                    expectedReviewExecutionValidationAuthority: reviewExecutionValidationAuthority ?? undefined,
                    ...preflightDiffExpectations
                });
                const fullSuiteBindingViolations = repoRoot
                    ? getReviewContextFullSuiteValidationViolations({
                        repoRoot,
                        taskId,
                        reviewType,
                        preflightPath,
                        preflightSha256,
                        reviewContext: context
                    })
                    : [];
                if (contractViolations.length === 0 && fullSuiteBindingViolations.length === 0) {
                    contextCurrent = true;
                } else {
                    violations.push(...contractViolations);
                    violations.push(...fullSuiteBindingViolations);
                }
            } else {
                contextPreflightBindingViolationIndex = violations.length;
                violations.push(
                    'review context preflight binding is stale or missing ' +
                    `(context preflight_path='${contextPreflightPath || 'missing'}', preflight_sha256=${contextPreflightHash || 'missing'}; ` +
                    `expected preflight_path='${expectedPreflightPath || 'missing'}', preflight_sha256=${expectedPreflightHash || 'missing'})`
                );
            }
        }
    }

    const requiresFindingsOnlyArtifact = reviewContextRequiresFindingsOnlyArtifact(context);
    if (!artifactExists) {
        violations.push('review artifact is missing');
    } else {
        const content = readReviewArtifactTextFile(artifactPath);
        const contextSha256 = contextExists ? readReviewArtifactFileSha256(contextPath) : null;
        const contentLooksLikeJson = String(content || '').trim().startsWith('{');
        const parsedVerdictToken = requiresFindingsOnlyArtifact || contentLooksLikeJson
            ? null
            : resolveReviewFindingsArtifactVerdictToken({
                content,
                passToken: passToken || null,
                failToken: failToken || null,
                reviewType,
                expectedTaskId: taskId,
                expectedReviewContextSha256: contextSha256 || undefined,
                expectedTreeStateSha256: contextReviewTreeStateSha256 || undefined,
                coverageContract: context?.coverage_contract as ReviewCoverageContract | null | undefined,
                repoRoot: repoRoot || undefined,
                evidenceSnapshotCommit: resolveReviewCoverageEvidenceSnapshotCommit(preflightPayload)
            });
        const acceptedTokens = buildReviewVerdictTokenSet(reviewType, passToken || null, failToken || null);
        if (requiresFindingsOnlyArtifact && !contentLooksLikeJson) {
            violations.push(
                `review artifact must be verdict-free findings JSON for current '${reviewType}' review context; ` +
                'legacy PASS/FAIL verdict-token artifacts are readable history only and cannot satisfy current review evidence'
            );
        } else if (requiresFindingsOnlyArtifact && contentLooksLikeJson) {
            // Verdict for current findings-only contexts is derived only from the persisted validation artifact below.
        } else if (failToken && parsedVerdictToken === failToken) {
            verdictToken = failToken;
            failed = true;
            failureReason = detectReviewLaunchPackageFailureReason(content);
            if (failureReason) {
                failureKind = 'launch-package';
                violations.push(
                    `review artifact contains fail token '${failToken}' for reviewer launch package failure (${failureReason}); preserve the failed artifact and restart the review cycle without implementation changes`
                );
            } else {
                failureReason = detectMissingFocusedValidationEvidenceFailureReason(content);
                if (failureReason) {
                    failureKind = 'missing-focused-validation-evidence';
                    violations.push(
                        `review artifact contains fail token '${failToken}' for missing focused validation evidence (${failureReason}); preserve the failed artifact and use current task-owned focused validation evidence without fake implementation changes`
                    );
                } else {
                    failureReason = detectMissingValidationEvidenceFailureReason(content);
                }
                if (failureReason && !failureKind) {
                    failureKind = 'missing-validation-evidence';
                    violations.push(
                        `review artifact contains fail token '${failToken}' for missing attached validation evidence (${failureReason}); preserve the failed artifact and refresh review evidence without fake implementation changes`
                    );
                } else if (!failureReason) {
                    failureReason = detectStaleValidationEvidenceFailureReason(content);
                    if (failureReason) {
                        failureKind = 'stale-validation-evidence';
                        violations.push(
                            `review artifact contains fail token '${failToken}' for stale validation evidence (${failureReason}); preserve the failed artifact and refresh compile/task test evidence without fake implementation changes`
                        );
                    }
                }
            }
            if (!failureKind) {
                violations.push(
                    `review artifact contains fail token '${failToken}'; fix implementation and rerun compile plus '${reviewType}' review before launching dependent reviews`
                );
            }
        } else if (passToken && parsedVerdictToken === passToken) {
            verdictToken = passToken;
        } else {
            violations.push(
                `review artifact does not contain an accepted pass token ` +
                `(${formatReviewVerdictTokenList(acceptedTokens.passTokens)})`
            );
        }
    }

    if (!receiptExists) {
        violations.push('review receipt is missing');
    } else {
        receipt = safeReadJson(receiptPath);
        if (!receipt) {
            violations.push('review receipt is invalid JSON');
            recordedResultUnauthenticated = true;
        }
    }

    if (context && receipt && artifactExists) {
        const artifactHash = readReviewArtifactFileSha256(artifactPath);
        const contextHash = readReviewArtifactFileSha256(contextPath);
        const reviewScopeFingerprint = computeReviewRelevantScopeFingerprint(preflightPayload || {}, repoRoot || '.');
        const codeScopeFingerprint = computeReviewReuseCodeScopeFingerprint(reviewType, preflightPayload || {}, repoRoot || '.');
        const reviewerRouting = isPlainRecord(context.reviewer_routing)
            ? context.reviewer_routing
            : null;
        const contextExecutionMode = typeof reviewerRouting?.actual_execution_mode === 'string'
            ? reviewerRouting.actual_execution_mode.trim()
            : '';
        const contextReviewerSessionId = typeof reviewerRouting?.reviewer_session_id === 'string'
            ? reviewerRouting.reviewer_session_id.trim()
            : '';
        const evidenceContract = validateReviewReceiptEvidenceContract({
            taskId,
            reviewType,
            receipt,
            artifactSha256: artifactHash || null,
            contextSha256: contextHash || null,
            contextReviewTreeStateSha256,
            contextExecutionMode: contextExecutionMode || null,
            contextReviewerIdentity: contextReviewerSessionId || null,
            reviewContext: context
        });
        const evidenceFields = evidenceContract.fields;
        violations.push(...evidenceContract.violations);
        // The receipt pins the recorded report bytes; a present report with other bytes is not that result.
        if (!artifactHash || evidenceFields.reviewArtifactSha256 !== artifactHash) {
            recordedResultUnauthenticated = true;
        }
        receiptContractCurrent = contextCurrent && evidenceContract.violations.length === 0;
        reviewerIdentity = evidenceFields.reviewerIdentity;
        reusedExistingReview = evidenceFields.reusedExistingReview;
        reusedFromReceiptPath = evidenceFields.reusedFromReceiptPath;
        reusedFromReceiptSha256 = evidenceFields.reusedFromReceiptSha256;
        reusedFromReviewContextSha256 = evidenceFields.reusedFromReviewContextSha256;
        reusedFromReviewContextReuseSha256 = evidenceFields.reusedFromReviewContextReuseSha256;
        reusedFromReviewTreeStateSha256 = evidenceFields.reusedFromReviewTreeStateSha256;
        reusedFromReviewScopeSha256 = evidenceFields.reusedFromReviewScopeSha256;
        reusedFromCodeScopeSha256 = evidenceFields.reusedFromCodeScopeSha256;
        receiptReviewContextSha256 = evidenceFields.reviewContextSha256;
        receiptReviewContextReuseSha256 = evidenceFields.reviewContextReuseSha256;
        receiptReviewScopeSha256 = evidenceFields.reviewScopeSha256;
        receiptCodeScopeSha256 = evidenceFields.codeScopeSha256;
        receiptReviewTreeStateSha256 = evidenceFields.reviewTreeStateSha256;
        domainScopeCurrent = reviewReceiptDomainScopeMatchesCurrentPreflight(receipt, context, preflightPayload);
        reviewResultRecordedAtUtc = evidenceFields.reviewResultRecordedAtUtc;
        recordedAtUtc = evidenceFields.recordedAtUtc;
        reviewOutputSourceMtimeUtc = evidenceFields.reviewOutputSourceMtimeUtc;
        if (requiresFindingsOnlyArtifact) {
            const dispositionArtifact = isPlainRecord(receipt.review_findings_disposition_artifact)
                ? receipt.review_findings_disposition_artifact
                : null;
            reviewFindingsDispositionArtifactPath = typeof dispositionArtifact?.artifact_path === 'string'
                ? dispositionArtifact.artifact_path.trim() || null
                : null;
            reviewFindingsDispositionArtifactSha256 = typeof dispositionArtifact?.artifact_sha256 === 'string'
                ? dispositionArtifact.artifact_sha256.trim().toLowerCase() || null
                : null;
            if (reviewFindingsDispositionArtifactPath) {
                reviewFindingsFollowUpArtifactPath = reviewFindingsDispositionArtifactPath.replace(
                    /-findings-disposition\.json$/u,
                    '-findings-follow-ups.json'
                );
            }
            const coverageContract = isPlainRecord(context.coverage_contract)
                ? context.coverage_contract as unknown as ReviewCoverageContract
                : null;
            const currentScopeSha256 = getPreflightScopeSha256(preflightPayload);
            const currentReviewScopeSha256 = preflightPayload
                ? String(reviewScopeFingerprint.review_scope_sha256 || '').trim().toLowerCase() || null
                : null;
            const currentCodeScopeSha256 = preflightPayload && isNonTestReviewScope(reviewType)
                ? String(codeScopeFingerprint.code_scope_sha256 || '').trim().toLowerCase() || null
                : null;
            const validationArtifact = validateReviewFindingsValidationArtifactForReceipt({
                receipt,
                reviewArtifactPath: artifactPath,
                expectedTaskId: taskId,
                expectedReviewType: reviewType,
                expectedReviewOutputSha256: typeof receipt.review_output_sha256 === 'string'
                    ? receipt.review_output_sha256
                    : null,
                expectedReviewArtifactSha256: artifactHash || null,
                expectedReviewContextPath: reusedExistingReview ? null : contextPath,
                expectedReviewContextSha256: reusedExistingReview
                    ? reusedFromReviewContextSha256
                    : contextHash || null,
                expectedPreflightPath: reusedExistingReview ? null : preflightPath,
                expectedPreflightSha256: reusedExistingReview ? null : preflightSha256,
                expectedScopeSha256: reusedExistingReview
                    ? null
                    : currentScopeSha256 || normalizeReviewEvidenceSha256(receipt.scope_sha256),
                expectedReviewScopeSha256: reusedExistingReview
                    ? reusedFromReviewScopeSha256
                    : currentReviewScopeSha256 || receiptReviewScopeSha256,
                expectedCodeScopeSha256: reusedExistingReview
                    ? reusedFromCodeScopeSha256
                    : currentCodeScopeSha256 || receiptCodeScopeSha256,
                expectedReviewTreeStateSha256: reusedExistingReview
                    ? reusedFromReviewTreeStateSha256
                    : contextReviewTreeStateSha256,
                expectedCoverageContractSha256: reusedExistingReview
                    ? getReceiptOutputContractString(receipt, 'coverage_contract_sha256')
                    : String(coverageContract?.contract_sha256 || '').trim().toLowerCase() || null,
                expectedReviewContext: context,
                requireAccepted: true
            });
            reviewFindingsValidationArtifactPath = validationArtifact.reference?.artifact_path || null;
            // The receipt pins the findings validation it accepted; a missing or changed file is not that validation.
            if (validationArtifact.reference
                && validationArtifact.artifact_sha256 !== validationArtifact.reference.artifact_sha256) {
                recordedResultUnauthenticated = true;
            }
            reviewFindingsValidationAccepted = validationArtifact.accepted;
            violations.push(...validationArtifact.violations);
            receiptCurrent = receiptContractCurrent
                && validationArtifact.valid
                && validationArtifact.accepted;
            if (!validationArtifact.valid) {
                const frozenValidationArtifact = validateReviewFindingsValidationArtifactForReceipt({
                    receipt,
                    reviewArtifactPath: artifactPath,
                    expectedTaskId: taskId,
                    expectedReviewType: reviewType,
                    expectedReviewOutputSha256: typeof receipt.review_output_sha256 === 'string'
                        ? receipt.review_output_sha256
                        : null,
                    expectedReviewArtifactSha256: artifactHash || null,
                    expectedReviewContextPath: reusedExistingReview ? null : contextPath,
                    expectedReviewContextSha256: reusedExistingReview
                        ? reusedFromReviewContextSha256
                        : contextHash || null,
                    expectedPreflightPath: reusedExistingReview ? null : preflightPath,
                    expectedPreflightSha256: reusedExistingReview ? null : preflightSha256,
                    expectedScopeSha256: reusedExistingReview
                        ? null
                        : normalizeReviewEvidenceSha256(receipt.scope_sha256),
                    expectedReviewScopeSha256: reusedExistingReview
                        ? reusedFromReviewScopeSha256
                        : receiptReviewScopeSha256,
                    expectedCodeScopeSha256: reusedExistingReview
                        ? reusedFromCodeScopeSha256
                        : receiptCodeScopeSha256,
                    expectedReviewTreeStateSha256: reusedExistingReview
                        ? reusedFromReviewTreeStateSha256
                        : contextReviewTreeStateSha256,
                    expectedCoverageContractSha256: reusedExistingReview
                        ? getReceiptOutputContractString(receipt, 'coverage_contract_sha256')
                        : String(coverageContract?.contract_sha256 || '').trim().toLowerCase() || null,
                    expectedReviewContext: context,
                    requireAccepted: true
                });
                frozenReviewFindingsValidationAccepted = frozenValidationArtifact.accepted;
                if (frozenValidationArtifact.valid && frozenValidationArtifact.accepted) {
                    frozenReviewFindingsDisposition = evaluateReviewFindingsValidationArtifactDispositions(
                        frozenValidationArtifact.artifact,
                        reusedExistingReview
                            ? resolveLockedReviewFindingPolicyFromReceiptDisposition(receipt)
                            : resolveLockedReviewFindingPolicyFromPreflight(preflightPayload)
                    );
                }
            }
            if (validationArtifact.valid) {
                const policyResolution = reusedExistingReview
                    ? resolveLockedReviewFindingPolicyFromReceiptDisposition(receipt)
                    : resolveLockedReviewFindingPolicyFromPreflight(preflightPayload);
                reviewFindingsDisposition = evaluateReviewFindingsValidationArtifactDispositions(
                    validationArtifact.artifact, policyResolution
                );
                const verdict = resolveVerifiedFindingsVerdict(
                    reviewType, reviewFindingsDisposition.blocking_count, passToken, failToken
                );
                verdictToken = verdict.token;
                if (verdict.violation) {
                    failed = true;
                    violations.push(verdict.violation);
                } else {
                    if (repoRoot && reviewFollowUpMaterializationMode === 'grouped_by_parent'
                        && reviewFindingsDisposition.counts_by_action.create_follow_up === 0) {
                        const index = taskQueueFollowUpFingerprintIndex ?? readTaskQueueFollowUpFingerprintIndex(repoRoot, taskId);
                        previouslyBoundGroupedLane = !!index && [...index.groupedByTask.values()].some(lanes => lanes.has(reviewType));
                    }
                    if (repoRoot && reviewFollowUpMaterializationMode === 'grouped_by_parent'
                        && receipt.review_execution_mode === 'DELTA' && validationArtifact.artifact
                        && validationArtifact.reference && validationArtifact.artifact_sha256) {
                        const disposition = validateReviewFindingsDispositionEvidence({
                            repoRoot, receipt, receiptPath, reviewArtifactPath: artifactPath,
                            expectedTaskId: taskId, expectedReviewType: reviewType,
                            validationArtifact: validationArtifact.artifact,
                            validationArtifactPath: validationArtifact.reference.artifact_path,
                            validationArtifactSha256: validationArtifact.artifact_sha256,
                            policyResolution: reusedExistingReview
                                ? resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receipt) : policyResolution,
                            authenticatedPreflight: preflightPayload || undefined,
                            preferSnapshot: reusedExistingReview, deferGroupedPublication: true
                        });
                        const built = disposition.valid && disposition.artifact && disposition.artifact_sha256
                            ? buildObligations({ taskId, reviewType, disposition: disposition.artifact,
                                dispositionArtifactSha256: disposition.artifact_sha256, validation: validationArtifact.artifact })
                            : null;
                        const receiptSha256 = readReviewArtifactFileSha256(receiptPath);
                        const retained = built && !built.violations.length && receiptSha256
                            ? readPendingDeltaFollowUps({ repoRoot, reviewsRoot, taskId, reviewType,
                                receiptSha256, currentObligations: built.obligations })
                            : null;
                        if (!retained) violations.push('Pending DELTA follow-up obligations cannot be authenticated.');
                        else retainedPendingFollowUpCount = retained.obligations.length;
                    }
                    if (
                        (reviewFindingsDisposition.counts_by_action.create_follow_up > 0 || retainedPendingFollowUpCount > 0 || previouslyBoundGroupedLane)
                        && reviewFindingsFollowUpArtifactPath
                        && reviewFindingsDispositionArtifactSha256
                        && fileExists(reviewFindingsFollowUpArtifactPath)
                    ) {
                        const followUpArtifact = safeReadJson(reviewFindingsFollowUpArtifactPath);
                        const sourceDisposition = isPlainRecord(followUpArtifact?.source_disposition)
                            ? followUpArtifact.source_disposition
                            : null;
                        const status = typeof followUpArtifact?.status === 'string'
                            ? followUpArtifact.status
                            : '';
                        const sourceDispositionSha256 = typeof sourceDisposition?.artifact_sha256 === 'string'
                            ? sourceDisposition.artifact_sha256.trim().toLowerCase()
                            : '';
                        const dispositionArtifactPayload = reviewFindingsDispositionArtifactPath
                            && reviewFindingsDispositionArtifactSha256
                            && fileExists(reviewFindingsDispositionArtifactPath)
                            && readReviewArtifactFileSha256(reviewFindingsDispositionArtifactPath) === reviewFindingsDispositionArtifactSha256
                            ? safeReadJson(reviewFindingsDispositionArtifactPath)
                            : null;
                        const groupedBinding = reviewFollowUpMaterializationMode === 'grouped_by_parent' && repoRoot
                            ? resolveCurrentReviewFollowUpMaterializationBinding(repoRoot, reviewsRoot, taskId)
                            : null;
                        const materializationPolicy = isPlainRecord(followUpArtifact?.materialization_policy)
                            ? followUpArtifact.materialization_policy : null;
                        const sourceReceipt = isPlainRecord(followUpArtifact?.source_receipt)
                            ? followUpArtifact.source_receipt : null;
                        const groupedCycleCurrent = reviewFollowUpMaterializationMode !== 'grouped_by_parent'
                            || Boolean(groupedBinding
                                && normalizeSha256(materializationPolicy?.group_fingerprint) === groupedBinding.groupFingerprint
                                && normalizeSha256(materializationPolicy?.snapshot_hash) === groupedBinding.snapshotHash
                                && normalizeSha256(materializationPolicy?.cycle_id) === groupedBinding.cycleId
                                && normalizeSha256(sourceReceipt?.receipt_sha256) === readReviewArtifactFileSha256(receiptPath));
                        reviewFindingsFollowUpSatisfied = (
                            ['MATERIALIZED', 'ALREADY_MATERIALIZED', 'NOT_REQUIRED'].includes(status)
                            && groupedCycleCurrent
                            && sourceDispositionSha256 === reviewFindingsDispositionArtifactSha256
                            && isPlainRecord(followUpArtifact)
                            && isPlainRecord(dispositionArtifactPayload)
                            && publishedFollowUpArtifactMatchesCurrentTaskQueue({
                                artifact: followUpArtifact,
                                dispositionArtifact: dispositionArtifactPayload,
                                dispositionArtifactSha256: reviewFindingsDispositionArtifactSha256,
                                repoRoot,
                                taskId,
                                reviewType,
                                expectedFollowUpCount: reviewFindingsDisposition.counts_by_action.create_follow_up,
                                materializationMode: reviewFollowUpMaterializationMode,
                                followUpArtifactPath: reviewFindingsFollowUpArtifactPath,
                                taskQueueFollowUpFingerprintIndex
                            })
                        );
                    }
                }
            }
        } else {
            receiptCurrent = receiptContractCurrent;
        }
        reviewerProvenance = evidenceFields.reviewerProvenance
            ? {
                attestation_type: evidenceFields.reviewerProvenance.attestation_type,
                controller_event_type: evidenceFields.reviewerProvenance.controller_event_type,
                task_sequence: evidenceFields.reviewerProvenance.task_sequence,
                prev_event_sha256: evidenceFields.reviewerProvenance.prev_event_sha256 == null
                    ? null
                    : String(evidenceFields.reviewerProvenance.prev_event_sha256 || '').trim().toLowerCase() || null,
                event_sha256: normalizeReviewEvidenceSha256(evidenceFields.reviewerProvenance.event_sha256),
                task_id: 'task_id' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.task_id : undefined,
                review_type: 'review_type' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.review_type : undefined,
                reviewer_execution_mode: 'reviewer_execution_mode' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.reviewer_execution_mode : undefined,
                reviewer_identity: 'reviewer_identity' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.reviewer_identity : undefined,
                review_context_sha256: 'review_context_sha256' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.review_context_sha256 : undefined,
                review_tree_state_sha256: 'review_tree_state_sha256' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.review_tree_state_sha256 : undefined,
                routing_event_sha256: 'routing_event_sha256' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.routing_event_sha256 : undefined,
                reviewer_launch_artifact_sha256: 'reviewer_launch_artifact_sha256' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.reviewer_launch_artifact_sha256 : undefined,
                launch_prepared_at_utc: 'launch_prepared_at_utc' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.launch_prepared_at_utc : undefined,
                launched_at_utc: 'launched_at_utc' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.launched_at_utc : undefined,
                launch_completed_at_utc: 'launch_completed_at_utc' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.launch_completed_at_utc : undefined,
                invocation_attested_at_utc: 'invocation_attested_at_utc' in evidenceFields.reviewerProvenance ? evidenceFields.reviewerProvenance.invocation_attested_at_utc : undefined
            }
            : null;
    }
    if (requiresFindingsOnlyArtifact && !receiptCurrent && fileExists(getReviewFindingsValidationArtifactPath(artifactPath))) {
        const contextHash = contextExists ? readReviewArtifactFileSha256(contextPath) : null;
        const rejectedValidationArtifact = validateReviewFindingsValidationArtifact({
            artifactPath: getReviewFindingsValidationArtifactPath(artifactPath),
            expectedTaskId: taskId,
            expectedReviewType: reviewType,
            expectedReviewArtifactPath: artifactPath,
            expectedReviewContextPath: contextPath,
            expectedReviewContextSha256: contextHash || null,
            expectedPreflightPath: preflightPath,
            expectedPreflightSha256: preflightSha256,
            expectedScopeSha256: getPreflightScopeSha256(preflightPayload),
            expectedReviewTreeStateSha256: contextReviewTreeStateSha256,
            expectedCoverageContractSha256: isPlainRecord(context?.coverage_contract)
                ? String((context.coverage_contract as Record<string, unknown>).contract_sha256 || '').trim().toLowerCase() || null
                : null,
            expectedReviewContext: context,
            requireAccepted: false
        });
        if (!rejectedValidationArtifact.valid) {
            violations.push(...rejectedValidationArtifact.violations);
        } else if (!rejectedValidationArtifact.accepted && !reviewCorrectionWasSuperseded(
            path.join(path.dirname(reviewsRoot), 'task-events'),
            taskId,
            reviewType,
            getReviewOutputCorrectionArtifactPath(artifactPath)
        )) {
            reviewFindingsValidationArtifactPath = getReviewFindingsValidationArtifactPath(artifactPath);
            reviewFindingsValidationAccepted = false;
            reviewFindingsValidationRejected = true;
            verdictToken = failToken || null;
            failed = true;
            const correction = readRejectedReviewCorrection({
                reviewsRoot, taskId, reviewType, artifactPath, repoRoot,
                reviewContextSha256: contextHash,
                coverageContract: context?.coverage_contract as ReviewCoverageContract | undefined,
                rejectedViolations: rejectedValidationArtifact.artifact?.validation_result.violations ?? []
            });
            failureKind = correction.failureKind;
            failureReason = correction.failureReason;
            reviewOutputCorrection = correction.evidence;
            violations.push(
                `review findings validation artifact is rejected: ` +
                failureReason
            );
        }
    }

    const effectiveViolations = domainScopeCurrent
        ? violations.filter((_, index) => index !== contextPreflightBindingViolationIndex)
        : violations;

    return {
        reviewType,
        contextPath,
        artifactPath,
        receiptPath,
        contextExists,
        contextCurrent,
        artifactExists,
        receiptExists,
        recordedResultUnauthenticated,
        receiptContractCurrent,
        passToken,
        failToken,
        verdictToken,
        failed,
        failureKind,
        failureReason,
        reviewFindingsValidationAccepted,
        frozenReviewFindingsValidationAccepted,
        reviewFindingsValidationRejected,
        reviewFindingsValidationArtifactPath,
        ...reviewOutputCorrection,
        reviewFindingsDisposition,
        frozenReviewFindingsDisposition,
        reviewFindingsDispositionArtifactPath,
        reviewFindingsDispositionArtifactSha256,
        reviewFindingsFollowUpArtifactPath,
        reviewFindingsFollowUpSatisfied,
        ...(retainedPendingFollowUpCount ? { retainedPendingFollowUpCount } : {}),
        previouslyBoundGroupedLane,
        reviewFollowUpMaterializationMode,
        domainScopeCurrent,
        ready: effectiveViolations.length === 0,
        violations: effectiveViolations,
        reviewerIdentity,
        contextReviewerIdentity,
        reusedExistingReview,
        reusedFromReceiptPath,
        reusedFromReceiptSha256,
        reusedFromReviewContextSha256,
        reusedFromReviewContextReuseSha256,
        reusedFromReviewTreeStateSha256,
        reusedFromReviewScopeSha256,
        reusedFromCodeScopeSha256,
        receiptReviewContextSha256,
        receiptReviewContextReuseSha256,
        receiptReviewScopeSha256,
        receiptCodeScopeSha256,
        contextReviewTreeStateSha256,
        receiptReviewTreeStateSha256,
        reviewerProvenance,
        reviewResultRecordedAtUtc,
        recordedAtUtc,
        reviewOutputSourceMtimeUtc
    };

    });
}

export function reviewReceiptDomainScopeMatchesCurrentPreflight(
    receipt: Record<string, unknown>,
    reviewContext: Record<string, unknown> | null,
    currentPreflight: Record<string, unknown> | null
): boolean {
    if (!reviewContext || !currentPreflight) {
        return false;
    }
    const reviewType = String(receipt.review_type || '').trim().toLowerCase();
    if (reviewType !== String(reviewContext.review_type || '').trim().toLowerCase()) {
        return false;
    }
    return reviewContextLaneScopeMatchesCurrentPreflight(reviewType, reviewContext, currentPreflight);
}

export function scopedDiffExpectedForReview(options: {
    preflight: Record<string, unknown> | null;
    reviewType: string;
}): boolean {
    return buildReviewContextPreflightDiffExpectations(options.preflight, options.reviewType).expectedScopedDiff;
}

export function getScopedDiffMetadataReadiness(options: {
    metadataPath: string;
    preflight: Record<string, unknown> | null;
    preflightPath: string;
    preflightSha256: string | null;
    reviewType: string;
}): { ready: boolean; reason: string } {
    const metadataPath = options.metadataPath;
    if (!fileExists(metadataPath)) {
        return {
            ready: false,
            reason: `Scoped diff metadata is missing: ${normalizePath(metadataPath)}.`
        };
    }
    const metadata = safeReadJson(metadataPath);
    if (!isPlainRecord(metadata)) {
        return {
            ready: false,
            reason: `Scoped diff metadata is invalid JSON: ${normalizePath(metadataPath)}.`
        };
    }
    if (typeof metadata.parse_error === 'string' && metadata.parse_error.trim()) {
        return {
            ready: false,
            reason: `Scoped diff metadata contains parse_error: ${metadata.parse_error.trim()}.`
        };
    }
    const outputDiffLineCount = typeof metadata.output_diff_line_count === 'number'
        ? metadata.output_diff_line_count
        : Number(metadata.output_diff_line_count);
    if (!Number.isFinite(outputDiffLineCount) || outputDiffLineCount <= 0) {
        return {
            ready: false,
            reason: `Scoped diff metadata has no output diff lines: ${normalizePath(metadataPath)}.`
        };
    }

    // Only the scoped-diff part of the contract applies to bare metadata. A full contract derivation here counted as
    // one more review context on every scoped-diff lane step (T-503: security/refactor work budget overruns).
    const contractViolations = getScopedDiffMetadataContractViolations({
        contextPath: metadataPath,
        reviewContext: {
            scoped_diff: {
                expected: true,
                metadata_path: normalizePath(metadataPath),
                metadata
            }
        },
        expectedReviewType: options.reviewType,
        expectedPreflightPath: options.preflightPath,
        expectedPreflightSha256: options.preflightSha256,
        ...buildReviewContextPreflightDiffExpectations(options.preflight, options.reviewType),
        expectedScopedDiff: true
    });
    if (contractViolations.length > 0) {
        return {
            ready: false,
            reason: `Scoped diff metadata is stale or mismatched: ${contractViolations.join(' ')}`
        };
    }
    return { ready: true, reason: 'Scoped diff metadata is ready.' };
}

export function readReviewTrust(
    reviewsRoot: string,
    taskId: string,
    requiredReviewTypes: string[],
    scopeCategory: string | null
): ReviewTrustSummary | null {
    const entries = requiredReviewTypes.flatMap((reviewType) => {
        const receipt = safeReadJson(path.join(reviewsRoot, `${taskId}-${reviewType}-receipt.json`));
        if (!receipt) {
            return [];
        }
        return [{
            review_type: reviewType,
            trust_level: typeof receipt.trust_level === 'string' ? receipt.trust_level : null,
            reviewer_execution_mode: typeof receipt.reviewer_execution_mode === 'string'
                ? receipt.reviewer_execution_mode
                : null,
            reviewer_identity: typeof receipt.reviewer_identity === 'string'
                ? receipt.reviewer_identity
                : null,
            reviewer_fallback_reason: typeof receipt.reviewer_fallback_reason === 'string'
                ? receipt.reviewer_fallback_reason
                : null,
            reviewer_provenance: receipt.reviewer_provenance ?? null,
            reused_existing_review: receipt.reused_existing_review === true
        }];
    });
    return buildReviewTrustSummary(entries, scopeCategory, requiredReviewTypes.length);
}
