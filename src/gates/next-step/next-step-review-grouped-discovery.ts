import * as fs from 'node:fs';
import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { inspectTaskEventFile } from '../../gate-runtime/timeline/task-events-integrity';
import { resolveEffectiveReviewLaneSetOrLegacy } from '../../policy/effective-review-lane-set';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import { normalizeReviewReceiptEvidenceFields } from '../review/review-evidence-contract';
import type { ReviewFindingsDispositionArtifact } from '../review/review-findings-disposition-artifact';
import {
    latestSuccessfulCompileBefore,
    readHistoricalGroupedObligations,
    readReviewArtifactJsonRecord,
    resolveFollowUpArtifactPath,
    type RetainedReviewReference
} from '../review/review-follow-up-history';
import { buildObligations, normalizeSha256, retainedItemMatches } from '../review/review-follow-up-obligations';
import { pendingFollowUps } from '../review/review-related-findings';
import {
    publishedFollowUpArtifactMatchesCurrentTaskQueue,
    readTaskQueueFollowUpFingerprintIndex,
    type TaskQueueFollowUpFingerprintIndex
} from '../review/review-follow-up-queue';
import { hasAuthenticatedIntermediateGroupedReceiptSource } from '../review/review-grouped-receipt-source';
import { joinOrchestratorPath } from '../shared/helpers';
import { resolveAuthenticatedReviewFollowUpSources } from './next-step-review-follow-up-sources';
import {
    resolveCurrentReviewFollowUpMaterializationBinding,
    type CurrentReviewFollowUpMaterializationBinding
} from './next-step-review-materialization-binding';
import {
    resolveAuthenticatedReviewReceiptSnapshot,
    type AuthenticatedReviewReceiptSnapshot
} from './next-step-review-receipt-snapshot';
import { readImmutableTaskTimelineEventWindow } from './next-step-review-timeline-evidence';

const FOLLOW_UP_FILE_SUFFIX = '-findings-follow-ups.json';

type Obligations = ReturnType<typeof buildObligations>['obligations'];

export interface PriorGroupedPublication {
    cycleId: string;
    groupFingerprint: string;
    compileTimestamp: string;
    batchLanes: readonly string[];
    historicalLanes: Map<string, { reference: RetainedReviewReference; obligations: Obligations }>;
}

interface GroupedDiscoveryOptions {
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
}

/** The current parent evidence every grouped lane is checked against. */
interface GroupedParentEvidence {
    binding: CurrentReviewFollowUpMaterializationBinding;
    queueIndex: TaskQueueFollowUpFingerprintIndex;
    events: readonly ReviewReuseTelemetryEventLike[];
}

interface GroupedLaneCandidate {
    reviewType: string;
    path: string;
    hasDirectoryEntry: boolean;
}

/** A readable lane artifact together with the authenticated receipt of its lane. */
interface GroupedLaneArtifact {
    reviewType: string;
    path: string;
    artifact: Record<string, unknown>;
    policy: Record<string, unknown> | null;
    receiptPath: string;
    receiptEvidence: AuthenticatedReviewReceiptSnapshot;
    sourceReceiptPath: string | null;
    sourceReceiptSha256: string | null;
}

interface LaneDisposition {
    artifact: ReviewFindingsDispositionArtifact;
    sha256: string;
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

export function discoverGroupedFollowUpArtifactPaths(
    options: GroupedDiscoveryOptions
): { paths: string[]; diagnostics: string[] } {
    const refused = (diagnostic: string) => ({ paths: [], diagnostics: [diagnostic] });
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(options.reviewsRoot, { withFileTypes: true });
    } catch (error) {
        return refused(`Grouped follow-up artifact discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const binding = resolveCurrentReviewFollowUpMaterializationBinding(
        options.repoRoot, options.reviewsRoot, options.parentTaskId
    );
    const queueIndex = readTaskQueueFollowUpFingerprintIndex(options.repoRoot, options.parentTaskId);
    if (!binding || binding.mode !== 'grouped_by_parent'
        || binding.snapshotHash !== options.snapshotHash || !queueIndex) {
        return refused('Grouped artifact discovery has no current authenticated materialization binding.');
    }
    // A task ID can itself contain hyphens. Construct whole names from parent
    // lanes instead of interpreting a descendant's ID suffix as a lane.
    const prefix = `${options.parentTaskId}-`;
    const laneFile = (lane: string) => `${prefix}${lane}${FOLLOW_UP_FILE_SUFFIX}`;
    let knownNames: Set<string>;
    try {
        const lanes = resolveEffectiveReviewLaneSetOrLegacy(binding.authenticatedPreflight);
        knownNames = new Set(lanes.all_review_ids.map(laneFile));
    } catch {
        return refused('Grouped artifact discovery cannot resolve the parent review lanes.');
    }
    const eventsRoot = joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events'));
    const integrity = inspectTaskEventFile(path.join(eventsRoot, `${options.parentTaskId}.jsonl`), options.parentTaskId);
    const window = readImmutableTaskTimelineEventWindow(eventsRoot, options.parentTaskId);
    const compile = latestSuccessfulCompileBefore(window.events, Number.MAX_SAFE_INTEGER);
    if (integrity.violations.length > 0 || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(integrity.status)
        || window.invalidJson || !compile || compile.timestamp !== binding.compileTimestamp) {
        return refused('Grouped lane discovery requires an intact current compile and review timeline.');
    }
    const candidateNames = new Set(
        recordedReviewTypes(window.events, compile.taskSequence, options.parentTaskId).map(laneFile)
    );
    const nativeNames = new Set<string>();
    for (const entry of entries) {
        countNextStepWork('visit:next-step-review-artifact-readers:event:954');
        if (!knownNames.has(entry.name) && !candidateNames.has(entry.name)) continue;
        nativeNames.add(entry.name);
        candidateNames.add(entry.name);
    }
    if (candidateNames.size > 128) {
        return refused('Grouped follow-up artifact discovery exceeded the bounded 128-candidate limit.');
    }
    const paths: string[] = [];
    const diagnostics: string[] = [];
    for (const candidateName of [...candidateNames].sort()) {
        const lane = inspectGroupedLane(options, { binding, queueIndex, events: window.events }, {
            reviewType: candidateName.slice(prefix.length, -FOLLOW_UP_FILE_SUFFIX.length),
            path: path.join(options.reviewsRoot, candidateName),
            hasDirectoryEntry: nativeNames.has(candidateName)
        });
        diagnostics.push(...lane.diagnostics);
        if (lane.childArtifactPath) paths.push(lane.childArtifactPath);
    }
    return { paths: [...new Set(paths)].sort(), diagnostics };
}

/**
 * Integrity-bound current receipt events establish expected lanes even when
 * mutable artifact files and both TASK.md registries have been erased.
 */
function recordedReviewTypes(
    events: readonly ReviewReuseTelemetryEventLike[],
    compileTaskSequence: number,
    parentTaskId: string
): string[] {
    const reviewTypes: string[] = [];
    for (const event of events) {
        countNextStepWork('visit:next-step-review-artifact-readers:event:978');
        const details = isPlainRecord(event.details) ? event.details : null;
        const sequence = Number(isPlainRecord(event.integrity) ? event.integrity.task_sequence : null);
        const reviewType = String(details?.review_type ?? details?.reviewType ?? '').trim().toLowerCase();
        if (String(event.event_type || '').trim().toUpperCase() === 'REVIEW_RECORDED'
            && String((event as unknown as Record<string, unknown>).outcome || '').trim().toUpperCase() === 'PASS'
            && sequence > compileTaskSequence
            && String(details?.task_id ?? details?.taskId ?? '').trim() === parentTaskId
            && /^[a-z][a-z0-9_-]*$/u.test(reviewType)) {
            reviewTypes.push(reviewType);
        }
    }
    return reviewTypes;
}

/** Authenticate one lane. The path is set only when the lane binds the requested child. */
function inspectGroupedLane(
    options: GroupedDiscoveryOptions,
    parent: GroupedParentEvidence,
    candidate: GroupedLaneCandidate
): { childArtifactPath: string | null; diagnostics: string[] } {
    const { repoRoot, parentTaskId, priorPublication: prior } = options;
    const { reviewType } = candidate;
    const rejected = (diagnostics: string[]) => ({ childArtifactPath: null, diagnostics });
    const artifactPath = resolveFollowUpArtifactPath(repoRoot, candidate.path);
    const artifact = artifactPath ? readReviewArtifactJsonRecord(artifactPath) : null;
    const { receiptPath, receiptEvidence, receiptDiagnostics } = readLaneReceipt(options, parent.binding, reviewType);
    if (!/^[a-z][a-z0-9_-]*$/u.test(reviewType) || !receiptEvidence || !receiptPath) {
        return rejected([
            `Native grouped ${reviewType} lane has no authenticated current or reused receipt source.`,
            ...receiptDiagnostics
        ]);
    }
    // Reconstruct missing-file obligations from authenticated receipt sources,
    // never from mutable artifact summaries or an empty directory listing.
    const reused = normalizeReviewReceiptEvidenceFields(receiptEvidence.receipt).reusedExistingReview;
    // A freshly reviewed batch lane still has the artifact of the prior publication on disk.
    const historicalPrior = prior && prior.batchLanes.includes(reviewType) && !reused ? prior : null;
    const sources = resolveAuthenticatedReviewFollowUpSources({
        repoRoot, parentTaskId, reviewType,
        followUpArtifact: (!historicalPrior && artifact) || {
            source_validation: {
                ...(isPlainRecord(receiptEvidence.receipt.review_findings_validation)
                    ? receiptEvidence.receipt.review_findings_validation : {}),
                status: 'accepted', accepted: true
            },
            source_disposition: receiptEvidence.receipt.review_findings_disposition_artifact
        },
        followUpArtifactPath: artifactPath || candidate.path, receiptEvidence,
        currentMaterializationBinding: parent.binding
    });
    if (!sources.dispositionArtifact || !sources.dispositionArtifactSha256) {
        return rejected([
            `Native grouped ${reviewType} lane obligations cannot be reconstructed from its authenticated sources.`,
            ...sources.diagnostics
        ]);
    }
    if (!artifactPath || !artifact) {
        const pendingCount = (reused ? pendingFollowUps(repoRoot, options.reviewsRoot,
            sources.dispositionArtifact, sources.dispositionArtifactSha256) : sources.dispositionArtifact).summary.follow_up_pending_count;
        return missingLaneArtifactIsExpected(options, parent.events, candidate, reused, pendingCount)
            ? { childArtifactPath: null, diagnostics: [] }
            : rejected([`Native grouped ${reviewType} follow-up artifact is missing, unsafe, or unreadable despite authenticated lane obligations.`]);
    }
    const sourceReceipt = isPlainRecord(artifact.source_receipt) ? artifact.source_receipt : null;
    const lane: GroupedLaneArtifact = {
        reviewType, path: artifactPath, artifact, receiptPath, receiptEvidence,
        policy: isPlainRecord(artifact.materialization_policy) ? artifact.materialization_policy : null,
        sourceReceiptPath: resolveFollowUpArtifactPath(repoRoot, sourceReceipt?.receipt_path),
        sourceReceiptSha256: normalizeSha256(sourceReceipt?.receipt_sha256)
    };
    let disposition: LaneDisposition = { artifact: sources.dispositionArtifact, sha256: sources.dispositionArtifactSha256 };
    if (historicalPrior) {
        const historical = readHistoricalLanePublication(options, parent.binding, lane, historicalPrior);
        if (!historical) {
            return rejected([`Historical grouped ${reviewType} obligations are not authenticated for this child and cycle.`]);
        }
        historicalPrior.historicalLanes.set(reviewType, {
            reference: { cycle_id: historicalPrior.cycleId, receipt_sha256: lane.sourceReceiptSha256 as string },
            obligations: historical.obligations
        });
        disposition = historical.disposition;
    } else if (prior && !reusedLaneKeepsPublication(parentTaskId, lane, prior, sources)) {
        return rejected(['Reused grouped lane does not preserve its authenticated publication.']);
    }
    if (!laneArtifactBindsReceipt(options, lane, historicalPrior !== null)) {
        return rejected([`Native grouped ${reviewType} follow-up artifact has inconsistent ownership metadata or receipt binding.`]);
    }
    const childIds = matchedChildTaskIds(options, parent, lane, disposition, historicalPrior !== null);
    if (!childIds) {
        return rejected([`Native grouped ${reviewType} follow-up obligations do not match their authenticated sources and child ownership.`]);
    }
    return { childArtifactPath: childIds.has(options.childTaskId) ? path.resolve(artifactPath) : null, diagnostics: [] };
}

function readLaneReceipt(
    options: GroupedDiscoveryOptions,
    binding: CurrentReviewFollowUpMaterializationBinding,
    reviewType: string
) {
    const { repoRoot, parentTaskId: taskId } = options;
    const receiptPath = resolveFollowUpArtifactPath(
        repoRoot, path.join(options.reviewsRoot, `${taskId}-${reviewType}-receipt.json`)
    );
    const receiptSha256 = receiptPath ? readReviewArtifactFileSha256(receiptPath) : null;
    const resolution = receiptPath && receiptSha256 ? resolveAuthenticatedReviewReceiptSnapshot({
        repoRoot, taskId, reviewType,
        followUpArtifact: { source_receipt: { receipt_path: receiptPath, receipt_sha256: receiptSha256 } },
        currentMaterializationBinding: binding
    }) : null;
    return {
        receiptPath,
        receiptEvidence: resolution?.evidence ?? null,
        receiptDiagnostics: resolution?.diagnostics ?? []
    };
}

function missingLaneArtifactIsExpected(
    options: GroupedDiscoveryOptions,
    events: readonly ReviewReuseTelemetryEventLike[],
    candidate: GroupedLaneCandidate,
    reused: boolean,
    pendingCount: number
): boolean {
    const { reviewType } = candidate;
    const prior = options.priorPublication;
    const firstPublication = prior && priorLaneWasUnpublished(options.repoRoot, events, prior.compileTimestamp, reviewType);
    if (candidate.hasDirectoryEntry) return false;
    if (prior) return firstPublication === true && (pendingCount === 0 || prior.batchLanes.includes(reviewType));
    const freshPendingLane = (options.allowUnmaterializedReviewType === reviewType
        || options.allowUnmaterializedFreshLanes === true) && !reused;
    return pendingCount === 0 || freshPendingLane
        || (options.allowConfirmedUnmaterializedReviewTypes || []).includes(reviewType);
}

function artifactKeepsObligations(artifact: Record<string, unknown>, obligations: Obligations): boolean {
    const itemsByFingerprint = new Map((Array.isArray(artifact.items) ? artifact.items : [])
        .filter(isPlainRecord).map(item => [item.fingerprint, item]));
    return obligations.every(obligation => retainedItemMatches(itemsByFingerprint.get(obligation.fingerprint) || {}, obligation));
}

/** What the prior publication recorded for this lane, or null when the artifact on disk is not that publication. */
function readHistoricalLanePublication(
    options: GroupedDiscoveryOptions,
    binding: CurrentReviewFollowUpMaterializationBinding,
    lane: GroupedLaneArtifact,
    prior: PriorGroupedPublication
) {
    const { artifact, policy } = lane;
    const historical = lane.sourceReceiptSha256 && readHistoricalGroupedObligations({
        repoRoot: options.repoRoot, taskId: options.parentTaskId, reviewType: lane.reviewType, reviewsRoot: options.reviewsRoot,
        reference: { cycle_id: prior.cycleId, receipt_sha256: lane.sourceReceiptSha256 },
        beforeCompileTimestamp: binding.compileTimestamp, snapshotHash: binding.snapshotHash
    });
    if (!historical || !historical.dispositionArtifact) return null;
    const validation = isPlainRecord(artifact.source_validation) ? artifact.source_validation : null;
    const disposition = isPlainRecord(artifact.source_disposition) ? artifact.source_disposition : null;
    const earlierValidation = historical.receipt.review_findings_validation;
    const earlierDisposition = historical.receipt.review_findings_disposition_artifact;
    if (artifact.schema_version !== 1 || artifact.artifact_type !== 'review_findings_follow_up_tasks'
        || !['MATERIALIZED', 'ALREADY_MATERIALIZED'].includes(String(artifact.status))
        || !Array.isArray(artifact.violations) || artifact.violations.length
        || !isPlainRecord(earlierValidation) || !isPlainRecord(earlierDisposition) || !validation || !disposition
        || policy?.group_fingerprint !== prior.groupFingerprint
        || policy.cycle_id !== prior.cycleId
        || policy.compile_gate_timestamp !== prior.compileTimestamp
        || validation.status !== 'accepted' || validation.accepted !== true
        || ['artifact_path', 'artifact_sha256', 'validation_result_sha256'].some(key => validation[key] !== earlierValidation[key])
        || ['artifact_path', 'artifact_sha256', 'disposition_result_sha256'].some(key => disposition[key] !== earlierDisposition[key])
        || !artifactKeepsObligations(artifact, historical.obligations)) return null;
    return {
        obligations: historical.obligations,
        disposition: { artifact: historical.dispositionArtifact, sha256: historical.dispositionArtifactSha256 as string }
    };
}

function reusedLaneKeepsPublication(
    parentTaskId: string,
    lane: GroupedLaneArtifact,
    prior: PriorGroupedPublication,
    sources: ReturnType<typeof resolveAuthenticatedReviewFollowUpSources>
): boolean {
    // Strict reuse proves the current and previous receipts refer to the same disposition.
    // Also verify the human-readable obligations before retaining the previous child.
    const built = sources.validationArtifact && sources.dispositionArtifact && sources.dispositionArtifactSha256
        ? buildObligations({ taskId: parentTaskId, reviewType: lane.reviewType, validation: sources.validationArtifact,
            disposition: sources.dispositionArtifact, dispositionArtifactSha256: sources.dispositionArtifactSha256 }) : null;
    return lane.policy?.group_fingerprint === prior.groupFingerprint && lane.policy.cycle_id === prior.cycleId
        && built !== null && !built.violations.length && artifactKeepsObligations(lane.artifact, built.obligations);
}

function laneArtifactBindsReceipt(
    options: GroupedDiscoveryOptions,
    lane: GroupedLaneArtifact,
    artifactIsHistorical: boolean
): boolean {
    const { receiptEvidence, sourceReceiptPath, sourceReceiptSha256 } = lane;
    return lane.artifact.task_id === options.parentTaskId && lane.artifact.review_type === lane.reviewType
        && lane.policy?.mode === 'grouped_by_parent'
        && normalizeSha256(lane.policy.snapshot_hash) === options.snapshotHash
        && sourceReceiptPath !== null && path.resolve(sourceReceiptPath) === path.resolve(lane.receiptPath)
        && (artifactIsHistorical || sourceReceiptSha256 === receiptEvidence.receiptSha256
            || sourceReceiptSha256 === normalizeReviewReceiptEvidenceFields(receiptEvidence.receipt).reusedFromReceiptSha256
            || hasAuthenticatedIntermediateGroupedReceiptSource({
                repoRoot: options.repoRoot, taskId: options.parentTaskId, reviewType: lane.reviewType,
                receipt: receiptEvidence.receipt, receiptPath: receiptEvidence.canonicalReceiptPath,
                receiptSha256: receiptEvidence.receiptSha256, sourceReceiptPath, sourceReceiptSha256
            }));
}

/** The children the lane creates work for, or null when TASK.md does not bind them to the authenticated sources. */
function matchedChildTaskIds(
    options: GroupedDiscoveryOptions,
    parent: GroupedParentEvidence,
    lane: GroupedLaneArtifact,
    disposition: LaneDisposition,
    artifactIsHistorical: boolean
): ReadonlySet<string> | null {
    const items = Array.isArray(lane.artifact.items) ? lane.artifact.items : [];
    const childIds = new Set(items.filter((item) => isPlainRecord(item) && item.action === 'create_follow_up')
        .map((item) => String((item as Record<string, unknown>).task_id || '').trim()));
    const [boundChildId] = [...childIds];
    const queueGroup = parent.queueIndex.groupedFingerprintByTask.get(boundChildId);
    const artifactGroup = normalizeSha256(lane.policy?.group_fingerprint);
    if ((artifactIsHistorical && boundChildId !== options.childTaskId)
        || (queueGroup && queueGroup !== artifactGroup && queueGroup !== parent.binding.groupFingerprint)
        || !publishedFollowUpArtifactMatchesCurrentTaskQueue({
            artifact: lane.artifact, dispositionArtifact: disposition.artifact as unknown as Record<string, unknown>,
            dispositionArtifactSha256: disposition.sha256,
            repoRoot: options.repoRoot, taskId: options.parentTaskId, reviewType: lane.reviewType,
            expectedFollowUpCount: disposition.artifact.summary.follow_up_pending_count, materializationMode: 'grouped_by_parent',
            followUpArtifactPath: lane.path, taskQueueFollowUpFingerprintIndex: parent.queueIndex,
            queueGroupFingerprint: queueGroup
        })) return null;
    return childIds;
}
