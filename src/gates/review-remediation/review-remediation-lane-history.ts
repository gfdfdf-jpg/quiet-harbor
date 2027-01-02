import * as path from 'node:path';
import { isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactJsonFile, readReviewArtifactJsonSnapshot, withReviewArtifactReadSnapshot } from '../../gate-runtime/review-artifacts';
import { ConcurrentReviewPublicationError, retrySnapshotRead, snapshotFailure } from '../../gate-runtime/review/concurrent-review-publication-error';
import { findReviewArtifactReadSnapshot } from '../../gate-runtime/review/review-artifact-read-snapshot';
import { isTaskTimelineReadSnapshotActive, withTaskTimelineReadSnapshot } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import { normalizeReviewReceiptReviewerProvenance } from '../../gate-runtime/review-context';
import { validateReviewFindingsValidationArtifactForReceipt } from '../review/review-findings-validation-artifact';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import { resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence, reviewFindingsValidationArtifactHasBlockingFindings } from '../review/review-finding-disposition';
import { evaluateHiddenReviewTimingTrust, stripReviewTimingProvenanceTimestamps, type ReviewTimingTrustEventLike } from '../review/review-timing-trust';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { isAuthenticatedReviewRestartEvent } from '../../gate-runtime/review/review-restart-boundary';
import { validateHistoricalReviewRecordedReceiptSnapshot } from '../review-reuse/review-reuse-telemetry';
import { resolveReviewRemediationModePolicyFromSnapshot } from '../../policy/review-remediation-mode-policy';
import type { ReviewRemediationDeltaClassification } from './review-remediation-delta';

interface RemediationLaneEvidenceOptions {
    repoRoot: string; taskId: string; reviewType: string; details: Record<string, unknown>;
    timingEvents: readonly ReviewTimingTrustEventLike[]; trustedReceipts: ReadonlySet<string>;
    historicalDeltaBase?: boolean;
}

function assertStableTimeline(inspection: ReturnType<typeof inspectTaskEventFile>): void {
    if (inspection.violations.includes('Task timeline snapshot changed or became unavailable during this invocation.')) {
        throw new Error('Task timeline snapshot is unavailable: ' + inspection.source_path);
    }
}

/**
 * The follow-up policy of the receipt's own cycle: the task-mode profile policy snapshot carried by the signed
 * COMPILE_GATE_PASSED event of this task that was the latest compile before the receipt was first recorded
 * (REVIEW_RECORDED of this review type and receipt sha256), and whose preflight hash equals the receipt's preflight
 * binding. Local compile or preflight JSON is never consulted; a compile signed after the record, or a newer compile
 * of another preflight before it, never lends its policy. Returns undefined (per-finding, fail closed) otherwise.
 */
export function readReceiptCycleFollowUpPolicyPreflight(repoRoot: string, taskId: string, receipt: {
    preflightSha256: unknown; reviewType: string; receiptSha256: unknown;
}): Record<string, unknown> | undefined {
    const preflightSha256 = String(receipt.preflightSha256 || '').trim().toLowerCase();
    const receiptSha256 = String(receipt.receiptSha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(preflightSha256) || !/^[0-9a-f]{64}$/u.test(receiptSha256)) return undefined;
    type CompilePolicy = { preflightSha256: string; snapshot: Record<string, unknown> | undefined } | null;
    let latestCompile: CompilePolicy = null as CompilePolicy;
    let recordedUnder: CompilePolicy | undefined = undefined as CompilePolicy | undefined;
    try {
        const inspection = inspectTaskEventFile(
            joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`)), taskId, {
                onIntegrityEvent: (event) => {
                    if (recordedUnder !== undefined || event.actor !== 'gate' || event.task_id !== taskId) return;
                    const details = isPlainRecord(event.details) ? event.details : null;
                    if (event.event_type === 'COMPILE_GATE_PASSED') {
                        const taskMode = isPlainRecord(details?.task_mode) ? details!.task_mode : null;
                        latestCompile = event.outcome === 'PASS' && details?.task_id === taskId ? {
                            preflightSha256: String(details.preflight_hash_sha256 || '').toLowerCase(),
                            snapshot: taskMode?.profile_policy_snapshot_status === 'PASS' && isPlainRecord(taskMode.profile_policy_snapshot)
                                ? taskMode.profile_policy_snapshot : undefined
                        } : null;
                    } else if (event.event_type === 'REVIEW_RECORDED' && details?.review_type === receipt.reviewType
                        && String(details.receipt_sha256 || '').toLowerCase() === receiptSha256) {
                        recordedUnder = latestCompile;
                    }
                }
            });
        assertStableTimeline(inspection);
        if (!isAuthenticatedTaskHistoryStatus(inspection.status)) return undefined;
    } catch (error) {
        const conflict = snapshotFailure(error);
        if (conflict) throw conflict;
        return undefined;
    }
    const cycle = recordedUnder as CompilePolicy | undefined;
    return cycle && cycle.preflightSha256 === preflightSha256 && cycle.snapshot
        ? { profile_policy_snapshot: cycle.snapshot } : undefined;
}

function hasMatchingRemediationInvocation(options: RemediationLaneEvidenceOptions,
    provenance: ReturnType<typeof normalizeReviewReceiptReviewerProvenance>): boolean {
    if (provenance?.attestation_type !== 'reviewer_invocation_attestation') return false;
    return options.timingEvents.some((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
        && isPlainRecord(event.integrity) && isPlainRecord(event.details)
        && event.integrity.event_sha256 === provenance.event_sha256
        && event.integrity.task_sequence === provenance.task_sequence
        && event.integrity.prev_event_sha256 === provenance.prev_event_sha256
        && event.details.task_id === provenance.task_id && event.details.review_type === provenance.review_type
        && event.details.reviewer_identity === provenance.reviewer_identity
        && event.details.review_context_sha256 === provenance.review_context_sha256
        && event.details.review_tree_state_sha256 === provenance.review_tree_state_sha256
        && event.details.reviewer_launch_artifact_sha256 === provenance.reviewer_launch_artifact_sha256);
}

/** A reused review keeps the trust of the receipt it reused; any other review is judged by its own recorded times. */
function isLaneReviewTimingTrusted(options: RemediationLaneEvidenceOptions, record: Record<string, unknown>,
    provenance: ReturnType<typeof normalizeReviewReceiptReviewerProvenance>): boolean {
    const stringValue = (name: string): string | null => typeof record[name] === 'string' ? record[name] as string : null;
    return record.reused_existing_review === true
        ? options.trustedReceipts.has(options.reviewType + ':' + String(record.reused_from_receipt_sha256 || ''))
        : evaluateHiddenReviewTimingTrust({
            reviewType: options.reviewType, reusedExistingReview: false,
            reviewerProvenance: stripReviewTimingProvenanceTimestamps(provenance),
            reviewResultRecordedAtUtc: stringValue('review_result_recorded_at_utc'), recordedAtUtc: stringValue('recorded_at_utc'),
            reviewOutputSourceMtimeUtc: stringValue('review_output_source_mtime_utc'), timelineEvents: options.timingEvents
        }).trusted;
}

// Call only for integrity-verified native REVIEW_RECORDED events. Closed archive bytes cannot rewrite their chain facts.
export function readRemediationLaneEventTiming(options: RemediationLaneEvidenceOptions): {
    authenticated: boolean; reused: boolean; attemptSha256: string | null;
} {
    const details = options.details;
    const provenance = normalizeReviewReceiptReviewerProvenance(details.reviewer_provenance);
    const reused = details.reused_existing_review === true;
    const timingTrusted = isLaneReviewTimingTrusted(options, details, provenance);
    return { reused, attemptSha256: provenance?.event_sha256 ?? null,
        authenticated: timingTrusted && hasMatchingRemediationInvocation(options, provenance)
            && /^[a-f0-9]{64}$/u.test(String(details.receipt_sha256 || ''))
            && ['FULL', 'DELTA'].includes(String(details.review_execution_mode))
            && details.task_id === options.taskId && details.review_type === options.reviewType
            && provenance?.attestation_type === 'reviewer_invocation_attestation'
            && provenance.task_id === options.taskId && provenance.review_type === options.reviewType
            && provenance.review_tree_state_sha256 === details[reused ? 'reused_from_review_tree_state_sha256' : 'review_tree_state_sha256'] };
}

export function readAuthenticatedRemediationLaneReceipt(options: RemediationLaneEvidenceOptions): {
    authenticated: boolean; passed: boolean; reused: boolean; attemptSha256: string | null;
} {
    try {
        const snapshot = validateHistoricalReviewRecordedReceiptSnapshot(options.details, options.repoRoot, {
            taskId: options.taskId, reviewType: options.reviewType
        });
        if (!snapshot.valid || !snapshot.resolvedPath) return { authenticated: false, passed: false, reused: false, attemptSha256: null };
        // A replaced file loses its snapshot digest between hash validation and parsing. Bad JSON retains it.
        const json = readReviewArtifactJsonSnapshot(snapshot.resolvedPath);
        if (json.active && json.sha256 !== snapshot.actualSha256) throw new ConcurrentReviewPublicationError();
        const receipt = json.active ? json.value : readReviewArtifactJsonFile(snapshot.resolvedPath);
        if (!isPlainRecord(receipt)) return { authenticated: false, passed: false, reused: false, attemptSha256: null };
        const reused = receipt.reused_existing_review === true;
        const stringValue = (name: string): string | null => typeof receipt[name] === 'string' ? receipt[name] as string : null;
        const validation = validateReviewFindingsValidationArtifactForReceipt({
            receipt, reviewArtifactPath: String(options.details.review_artifact_path || ''),
            expectedTaskId: options.taskId, expectedReviewType: options.reviewType,
            expectedReviewArtifactSha256: stringValue('review_artifact_sha256'),
            expectedReviewContextSha256: stringValue(reused ? 'reused_from_review_context_sha256' : 'review_context_sha256'),
            expectedReviewTreeStateSha256: stringValue(reused ? 'reused_from_review_tree_state_sha256' : 'review_tree_state_sha256'),
            preferSnapshot: true, requireAccepted: true
        });
        const provenance = normalizeReviewReceiptReviewerProvenance(receipt.reviewer_provenance);
        const timingTrusted = isLaneReviewTimingTrusted(options, receipt, provenance);
        const policyResolution = resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receipt);
        const disposition = validation.artifact && validation.reference && validation.artifact_sha256
            ? validateReviewFindingsDispositionEvidence({
                repoRoot: options.repoRoot, receipt, receiptPath: String(options.details.receipt_path || snapshot.resolvedPath),
                recordedReceiptSha256: snapshot.actualSha256,
                reviewArtifactPath: String(options.details.review_artifact_path || ''),
                expectedTaskId: options.taskId, expectedReviewType: options.reviewType,
                validationArtifact: validation.artifact, validationArtifactPath: validation.reference.artifact_path,
                validationArtifactSha256: validation.artifact_sha256, policyResolution,
                expectedReceiptPath: reused ? stringValue('reused_from_receipt_path') || snapshot.resolvedPath
                    : String(options.details.receipt_path || snapshot.resolvedPath),
                expectedReceiptSha256: reused ? stringValue('reused_from_receipt_sha256') || snapshot.actualSha256!
                    : snapshot.actualSha256!, preferSnapshot: true, allowPendingGroupedFollowUp: true,
                // The published child binds the final receipt, never the superseded one being checked here.
                deferGroupedPublication: options.historicalDeltaBase === true,
                // A grouped follow-up is only published at completion. Without the policy the pending
                // follow-up of a passed review reads as a missing per-finding artifact, so the PASS
                // counts as failed and its retained semantic validation evidence is dropped.
                authenticatedPreflight: readReceiptCycleFollowUpPolicyPreflight(options.repoRoot, options.taskId, {
                    preflightSha256: receipt.preflight_sha256, reviewType: options.reviewType,
                    receiptSha256: options.details.receipt_sha256 })
            }) : null;
        const authenticated = validation.valid && timingTrusted && provenance?.attestation_type === 'reviewer_invocation_attestation'
            && snapshot.actualSha256 === options.details.receipt_sha256
            && receipt.review_execution_mode === options.details.review_execution_mode
            && reused === (options.details.reused_existing_review === true)
            && receipt.review_context_sha256 === options.details.review_context_sha256
            && receipt.review_artifact_sha256 === options.details.review_artifact_sha256
            && provenance.task_id === options.taskId && provenance.review_type === options.reviewType
            && provenance.reviewer_identity === receipt.reviewer_identity && receipt.reviewer_execution_mode === 'delegated_subagent'
            && provenance.review_context_sha256 === receipt[reused ? 'reused_from_review_context_sha256' : 'review_context_sha256']
            && provenance.review_tree_state_sha256 === receipt[reused ? 'reused_from_review_tree_state_sha256' : 'review_tree_state_sha256']
            && hasMatchingRemediationInvocation(options, provenance)
            && receipt.task_id === options.taskId
            && receipt.review_type === options.reviewType && receipt.review_tree_state_sha256 === options.details.review_tree_state_sha256;
        const passed = authenticated && disposition?.valid === true
            && !reviewFindingsValidationArtifactHasBlockingFindings(validation.artifact, policyResolution);
        return { authenticated, passed, reused, attemptSha256: provenance?.event_sha256 ?? null };
    } catch (error) {
        const conflict = snapshotFailure(error);
        if (conflict) throw conflict;
        return { authenticated: false, passed: false, reused: false, attemptSha256: null };
    }
}

/** Events that open a new task, preflight or review cycle; a review recorded before one belongs to an older cycle. */
const REMEDIATION_CYCLE_BOUNDARY_EVENT_TYPES: ReadonlySet<string> = new Set([
    'TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_STARTED', 'PREFLIGHT_CLASSIFIED',
    'REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED'
]);

type TimelineEvent = Readonly<Record<string, unknown>>;

/** The preflight the timeline classified last, and its hash once a passed compile of exactly that preflight confirmed it. */
interface RemediationPreflightBinding {
    classified: { path: string; hash: string; criteria: unknown; failedCompile?: boolean } | null;
    authenticatedSha256: string | null;
}

function advancePreflightBinding(
    current: RemediationPreflightBinding, event: TimelineEvent, taskId: string, pathKey: (value: unknown) => string
): RemediationPreflightBinding {
    if (['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_STARTED', 'PREFLIGHT_FAILED'].includes(String(event.event_type))) {
        return { classified: null, authenticatedSha256: null };
    }
    if (event.event_type === 'PREFLIGHT_CLASSIFIED') {
        return { authenticatedSha256: null, classified: event.actor === 'gate' && ['INFO', 'PASS'].includes(String(event.outcome))
            && isPlainRecord(event.details) && typeof event.details.output_path === 'string' && event.details.output_path
            ? { path: pathKey(event.details.output_path), hash: String(event.details.output_sha256 || '').toLowerCase(),
                criteria: event.details.task_criteria_sha256 } : null };
    }
    const failed = event.event_type === 'COMPILE_GATE_FAILED';
    if (!failed && event.event_type !== 'COMPILE_GATE_PASSED' && event.event_type !== 'COMPILE_GATE_REFUSED') return current;
    const classified = current.classified && { ...current.classified, failedCompile: false };
    if (event.event_type === 'COMPILE_GATE_REFUSED' || !classified || event.actor !== 'gate'
        || event.outcome !== (failed ? 'FAIL' : 'PASS') || !isPlainRecord(event.details)) return { classified, authenticatedSha256: null };
    const hash = String(event.details.preflight_hash_sha256 || '').toLowerCase();
    const matched = event.details.task_id === taskId
        && typeof event.details.preflight_path === 'string' && pathKey(event.details.preflight_path) === classified.path
        && /^[a-f0-9]{64}$/u.test(hash) && (!classified.hash || classified.hash === hash);
    return failed ? { classified: { ...classified, failedCompile: matched && classified.hash === hash }, authenticatedSha256: null }
        : { classified, authenticatedSha256: matched ? hash : null };
}

/** The unbroken FULL plus DELTA reviews of one lane, also kept per receipt so that a reused review restores its chain. */
interface RemediationLaneCoverage {
    chain: readonly Record<string, unknown>[];
    byReceipt: Map<string, readonly Record<string, unknown>[]>;
    suspended: { chain: RemediationLaneCoverage['chain']; byReceipt: RemediationLaneCoverage['byReceipt']; modePath: string } | null;
}

function trackCoverageBoundary(
    coverage: RemediationLaneCoverage, event: TimelineEvent, preflight: RemediationPreflightBinding,
    taskId: string, pathKey: (value: unknown) => string
): void {
    const { suspended } = coverage;
    const criteria = preflight.classified?.criteria;
    const sameCriteria = () => criteria && suspended?.chain.every(record => record.task_criteria_binding_sha256 === criteria);
    if (['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type))) {
        // A failed compile interrupts coherent recovery before it can publish its restart event.
        const modePath = event.event_type === 'TASK_MODE_ENTERED' && event.task_id === taskId
            && event.actor === 'gate' && event.outcome === 'PASS' && isPlainRecord(event.details)
            && typeof event.details.artifact_path === 'string' && event.details.artifact_path
            ? pathKey(event.details.artifact_path) : null;
        const retry = preflight.classified?.failedCompile && suspended?.modePath === modePath && sameCriteria();
        if (!retry) coverage.suspended = modePath && coverage.chain.length
            ? { chain: coverage.chain, byReceipt: coverage.byReceipt, modePath } : null;
        coverage.byReceipt = new Map();
        coverage.chain = [];
    } else if (suspended && event.event_type === 'COHERENT_CYCLE_RESTARTED') {
        // Entry clears the compile binding, so only a new classification and compile can restore it.
        if (preflight.authenticatedSha256 && isPlainRecord(event.details)
            && isAuthenticatedReviewRestartEvent(event, taskId)
            && event.details.preflight_sha256 === preflight.authenticatedSha256
            && pathKey(event.details.task_mode_path) === suspended.modePath && sameCriteria()) {
            ({ chain: coverage.chain, byReceipt: coverage.byReceipt } = suspended);
        }
        coverage.suspended = null;
    } else if (event.event_type === 'REVIEW_RECORDED' || event.event_type === 'REVIEW_CYCLE_RESTARTED') {
        coverage.suspended = null;
    }
}

function recordCoverage(
    coverage: RemediationLaneCoverage, details: Record<string, unknown>, authenticated: boolean, reused: boolean
): void {
    if (!authenticated) coverage.chain = [];
    else if (reused) coverage.chain = coverage.byReceipt.get(String(details.reused_from_receipt_sha256)) ?? [];
    else if (details.review_execution_mode === 'FULL') coverage.chain = [details];
    else if (coverage.chain.length) coverage.chain = [...coverage.chain, details];
    coverage.byReceipt.set(String(details.receipt_sha256), coverage.chain);
}

function eventSequence(event: TimelineEvent): number {
    return Number(isPlainRecord(event.integrity) ? event.integrity.task_sequence : 0) || 0;
}

export function collectRemediationLaneHistory(options: {
    repoRoot: string;
    taskId: string;
    untilClassificationSha256?: string;
    coverageReviewType?: string;
}) {
    const timelinePath = joinOrchestratorPath(options.repoRoot, 'runtime/task-events/' + options.taskId + '.jsonl');
    const seen = new Set<string>();
    const seenAttempts = new Set<string>();
    const lanes = new Map<string, RemediationLaneRecord>();
    const recordsByReceipt = new Map<string, RemediationLaneRecord>();
    const coverage: RemediationLaneCoverage = { chain: [], byReceipt: new Map(), suspended: null };
    const timingEvents: ReviewTimingTrustEventLike[] = [];
    const trustedReceipts = new Set<string>();
    let boundaryReached = false;
    let preflight: RemediationPreflightBinding = { classified: null, authenticatedSha256: null };
    let latestCycleBoundarySequence = 0;
    const pathKey = (value: unknown): string => {
        const resolved = path.resolve(options.repoRoot, String(value || ''));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const integrity = inspectTaskEventFile(timelinePath, options.taskId, {
        onIntegrityEvent: (event) => {
            if (!boundaryReached && options.coverageReviewType) trackCoverageBoundary(coverage, event, preflight, options.taskId, pathKey);
            if (REMEDIATION_CYCLE_BOUNDARY_EVENT_TYPES.has(String(event.event_type))) latestCycleBoundarySequence = eventSequence(event);
            preflight = advancePreflightBinding(preflight, event, options.taskId, pathKey);
            if (!boundaryReached && event.event_type === 'REVIEWER_INVOCATION_ATTESTED') timingEvents.push(event);
            if (event.event_type === 'REVIEW_CYCLE_RESTARTED' && isPlainRecord(event.details)
                && isPlainRecord(event.details.authoritative_review_decision)
                && event.details.authoritative_review_decision.classification_sha256 === options.untilClassificationSha256) boundaryReached = true;
            if (boundaryReached || event.event_type !== 'REVIEW_RECORDED' || event.outcome !== 'PASS' || !isPlainRecord(event.details)) return;
            const details = event.details;
            const lane = String(details.review_type || '');
            const previous = lanes.get(lane);
            const key = lane + ':' + String(details.receipt_sha256 || details.remediation_baseline_snapshot_sha256 || '');
            const receipt = readRemediationLaneEventTiming({ repoRoot: options.repoRoot,
                taskId: options.taskId, reviewType: lane, details, timingEvents, trustedReceipts });
            const attemptKey = lane + ':' + String(receipt.attemptSha256 || '');
            const repeated = seen.has(key) || (receipt.attemptSha256 !== null && seenAttempts.has(attemptKey));
            seen.add(key);
            if (receipt.attemptSha256) seenAttempts.add(attemptKey);
            if (receipt.authenticated) trustedReceipts.add(key);
            if (lane === options.coverageReviewType) {
                recordCoverage(coverage, details, receipt.authenticated && event.actor === 'gate', receipt.reused);
            }
            // A kept (REUSE) review carries no baseline of its own: it stands for the review it reused, so it keeps
            // that review's baseline and reviewed tree and can still anchor a later fix in its scope.
            const reusedFrom = details.reused_existing_review === true
                ? recordsByReceipt.get(lane + ':' + String(details.reused_from_receipt_sha256 || '')) : undefined;
            const inheritsBaseline = !details.remediation_baseline_snapshot_sha256
                && Boolean(reusedFrom?.details.remediation_baseline_snapshot_sha256);
            const tree = String(details.review_tree_state_sha256 || '');
            const record: RemediationLaneRecord = {
                depth: repeated || receipt.reused ? previous?.depth ?? 0
                    : details.review_execution_mode === 'DELTA' ? Math.min(Number.MAX_SAFE_INTEGER, (previous?.depth ?? 0) + 1)
                    : details.review_execution_mode === 'FULL' ? 0 : Number.MAX_SAFE_INTEGER,
                tree,
                reviewedTree: reusedFrom?.reviewedTree ?? tree,
                sequence: eventSequence(event),
                details: inheritsBaseline ? { ...details,
                    remediation_baseline_snapshot_path: reusedFrom!.details.remediation_baseline_snapshot_path,
                    remediation_baseline_snapshot_sha256: reusedFrom!.details.remediation_baseline_snapshot_sha256 } : details
            };
            lanes.set(lane, record);
            if (details.receipt_sha256) recordsByReceipt.set(lane + ':' + String(details.receipt_sha256), record);
        }
    });
    return { integrity, lanes, timingEvents, trustedReceipts, authenticatedPreflightSha256: preflight.authenticatedSha256,
        latestCycleBoundarySequence, coverageChain: boundaryReached ? coverage.chain : [] };
}

/** The latest recorded review of a lane in the task timeline. */
export interface RemediationLaneRecord {
    depth: number;
    /** The tree the record was made on. */
    tree: string;
    /** The tree the reviewer reviewed: for a kept (REUSE) review, the tree of the review it reused. */
    reviewedTree: string;
    sequence: number;
    details: Record<string, unknown>;
}

/** A recorded review covers a baseline tree when it was recorded on it or reviewed it. */
export function laneRecordCoversTree(record: Pick<RemediationLaneRecord, 'tree' | 'reviewedTree'>, tree: string): boolean {
    return Boolean(tree) && (record.tree === tree || record.reviewedTree === tree);
}

interface DeltaHistoryOptions {
    repoRoot: string;
    delta: ReviewRemediationDeltaClassification;
    reviewType: string;
    profilePolicySnapshot: unknown;
    timelineBoundaryClassificationSha256?: string;
}

export function getReviewRemediationDeltaHistoryViolations(options: DeltaHistoryOptions): string[] {
    if (!options.delta.mode_policy_assessment) return [];
    const { repoRoot, delta } = options;
    const events = joinOrchestratorPath(repoRoot, 'runtime/task-events');
    const reviews = joinOrchestratorPath(repoRoot, 'runtime/reviews');
    // An enclosing reader owns its snapshot and must restart the whole observation on conflict.
    if (isInvocationReadObservationActive() || isTaskTimelineReadSnapshotActive(path.join(events, delta.task_id + '.jsonl'))
        || findReviewArtifactReadSnapshot(reviews)) {
        return inspectDeltaHistory(options);
    }
    return retrySnapshotRead(() => withTaskTimelineReadSnapshot(events, delta.task_id, () =>
        withReviewArtifactReadSnapshot(reviews, () => inspectDeltaHistory(options))));
}

function inspectDeltaHistory(options: DeltaHistoryOptions): string[] {
    const { integrity, lanes, timingEvents, trustedReceipts } = collectRemediationLaneHistory({
        repoRoot: options.repoRoot, taskId: options.delta.task_id,
        untilClassificationSha256: options.timelineBoundaryClassificationSha256 ?? options.delta.classification_sha256
    });
    assertStableTimeline(integrity);
    if (integrity.status === 'MISSING' || integrity.violations.some(reason => /Task timeline read failed/iu.test(reason))) {
        return ['DELTA history is unavailable. Have the launcher retry the unchanged report with access to task history before correcting coverage.'];
    }
    const originLane = lanes.get(options.delta.review_type);
    const originReached = originLane?.details.remediation_baseline_snapshot_sha256 === options.delta.baseline.artifact_sha256
        && laneRecordCoversTree(originLane, options.delta.baseline.review_tree_state_sha256);
    const lane = lanes.get(options.reviewType);
    const receipt = lane ? readAuthenticatedRemediationLaneReceipt({ ...options, taskId: options.delta.task_id,
        details: lane.details, timingEvents, trustedReceipts, historicalDeltaBase: true }) : null;
    const policy = resolveReviewRemediationModePolicyFromSnapshot(options.profilePolicySnapshot).policy;
    const origin = options.reviewType === options.delta.review_type;
    return isAuthenticatedTaskHistoryStatus(integrity.status) && originReached && receipt?.authenticated && lane
        && (origin ? lane.depth === options.delta.mode_policy_assessment?.delta_chain_depth : receipt.passed)
        && laneRecordCoversTree(lane, options.delta.baseline.review_tree_state_sha256) && lane.depth < policy.max_consecutive_delta_reviews ? []
        : ['DELTA lane has no authenticated prior review on the failed review tree within its per-lane DELTA bound.'];
}
