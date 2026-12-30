import * as fs from 'node:fs';
import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { readReviewArtifactFileSha256, readReviewArtifactJsonFile } from '../../gate-runtime/review-artifacts';
import { inspectTaskEventFile } from '../../gate-runtime/timeline/task-events-integrity';
import { withTaskTimelineReadSnapshot } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import {
    type ReviewReuseTelemetryEventLike,
    validateHistoricalReviewRecordedTelemetryEventMatch,
    validateStrictReusedReviewEvidence
} from '../review-reuse/review-reuse-telemetry';
import {
    isPathRealpathInsideRoot,
    joinOrchestratorPath,
    normalizePath,
    resolvePathInsideRepo
} from '../shared/helpers';
import { normalizeReviewReceiptEvidenceFields } from './review-evidence-contract';
import { resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence } from './review-finding-disposition';
import {
    buildReviewFindingsDispositionArtifact,
    getReviewFindingsDispositionArtifactPath,
    getReviewFindingsDispositionArtifactSnapshotPath
} from './review-findings-disposition-artifact';
import {
    getReviewFindingsValidationArtifactPath,
    getReviewFindingsValidationArtifactSnapshotPath,
    validateReviewFindingsValidationArtifactForReceipt
} from './review-findings-validation-artifact';
import { latestPublishedLanes, readGroupedPublications } from './review-follow-up-lineage';
import { buildObligations, normalizeSha256, sha256JsonPayload } from './review-follow-up-obligations';

function fileExists(filePath: string): boolean {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

export function resolveFollowUpArtifactPath(repoRoot: string, rawPath: unknown): string | null {
    const candidate = String(rawPath || '').trim();
    if (!candidate) {
        return null;
    }
    try {
        const resolved = resolvePathInsideRepo(candidate, repoRoot, {
            allowMissing: false,
            enforceInside: true
        });
        return resolved && isPathRealpathInsideRoot(resolved, repoRoot) && fileExists(resolved)
            ? resolved
            : null;
    } catch {
        return null;
    }
}

export function readReviewArtifactJsonRecord(filePath: string): Record<string, unknown> | null {
    try {
        const value = readReviewArtifactJsonFile(filePath);
        return isPlainRecord(value) ? value : null;
    } catch {
        return null;
    }
}

export function recordString(record: Record<string, unknown> | null, key: string): string | null {
    const value = record?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

interface SuccessfulCompileBoundary {
    timestamp: string;
    taskSequence: number;
    eventSequence: number | null;
}

export function latestSuccessfulCompileBefore(
    events: readonly ReviewReuseTelemetryEventLike[],
    beforeTaskSequence: number
): SuccessfulCompileBoundary | null {
    const event = countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:479', countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:479', [...events]).reverse()).find((candidate) => {
        countNextStepWork('visit:next-step-review-artifact-readers:event:479');
        const candidateSequence = Number(
            isPlainRecord(candidate.integrity) ? candidate.integrity.task_sequence : null
        );
        return (
            Number.isInteger(beforeTaskSequence)
            && Number.isInteger(candidateSequence)
            && candidateSequence < beforeTaskSequence
            && String(candidate.event_type || '').trim().toUpperCase() === 'COMPILE_GATE_PASSED'
            && String(
                (candidate as unknown as Record<string, unknown>).outcome || ''
            ).trim().toUpperCase() === 'PASS'
        );
    });
    const eventRecord = event as unknown as Record<string, unknown> | undefined;
    const integrity = isPlainRecord(event?.integrity) ? event.integrity : null;
    const timestamp = String(eventRecord?.timestamp_utc || '').trim();
    const taskSequence = Number(integrity?.task_sequence);
    const eventSequence = Number(event?.sequence);
    return event && timestamp && Number.isInteger(taskSequence)
        ? {
            timestamp,
            taskSequence,
            eventSequence: Number.isInteger(eventSequence) ? eventSequence : null
        }
        : null;
}

export function reviewInvocationMatchesReceiptProvenance(options: {
    events: readonly ReviewReuseTelemetryEventLike[];
    taskId: string;
    reviewType: string;
    reviewRecordedTaskSequence: number | null;
    fields: ReturnType<typeof normalizeReviewReceiptEvidenceFields>;
}): boolean {
    const provenance = options.fields.reviewerProvenance;
    if (!provenance || provenance.attestation_type !== 'reviewer_invocation_attestation') {
        return false;
    }
    const invocationTreeStateSha256 = options.fields.reusedExistingReview
        ? options.fields.reusedFromReviewTreeStateSha256 : options.fields.reviewTreeStateSha256;
    if (options.fields.reusedExistingReview && !invocationTreeStateSha256) {
        return false;
    }
    return options.events.some((event) => {
        countNextStepWork('visit:next-step-review-artifact-readers:event:523');
        if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEWER_INVOCATION_ATTESTED') {
            return false;
        }
        const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
        const details = isPlainRecord(event.details) ? event.details : null;
        const taskSequence = Number(integrity?.task_sequence);
        const reviewTreeStateSha256 = normalizeSha256(
            details?.review_tree_state_sha256 ?? details?.reviewTreeStateSha256
        );
        return (
            Number.isInteger(taskSequence)
            && taskSequence === provenance.task_sequence
            && (options.reviewRecordedTaskSequence == null || taskSequence < options.reviewRecordedTaskSequence)
            && normalizeSha256(integrity?.event_sha256) === provenance.event_sha256
            && (integrity?.prev_event_sha256 == null
                ? null
                : normalizeSha256(integrity.prev_event_sha256)) === provenance.prev_event_sha256
            && String(details?.task_id ?? details?.taskId ?? '').trim() === options.taskId
            && String(details?.review_type ?? details?.reviewType ?? '').trim().toLowerCase() === options.reviewType
            && String(details?.reviewer_execution_mode ?? details?.reviewerExecutionMode ?? '').trim()
                === options.fields.reviewerExecutionMode
            && String(
                details?.reviewer_identity
                    ?? details?.reviewerIdentity
                    ?? details?.reviewer_session_id
                    ?? details?.reviewerSessionId
                    ?? ''
            ).trim() === options.fields.reviewerIdentity
            && normalizeSha256(details?.review_context_sha256 ?? details?.reviewContextSha256)
                === provenance.review_context_sha256
            && (!invocationTreeStateSha256 || reviewTreeStateSha256 === invocationTreeStateSha256)
            && normalizeSha256(details?.routing_event_sha256 ?? details?.routingEventSha256)
                === provenance.routing_event_sha256
        );
    });
}

export function validateGroupedReceiptReuse(options: {
    repoRoot: string; taskId: string; reviewType: string; events: readonly ReviewReuseTelemetryEventLike[];
    receiptPath: string; receiptSha256: string; reviewArtifactSha256: string;
    fields: ReturnType<typeof normalizeReviewReceiptEvidenceFields>; boundary: SuccessfulCompileBoundary | null;
}) {
    return validateStrictReusedReviewEvidence({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        events: options.events,
        receiptPath: options.receiptPath,
        receiptSha256: options.receiptSha256,
        reviewContextSha256: options.fields.reviewContextSha256,
        reviewContextReuseSha256: options.fields.reviewContextReuseSha256,
        reviewTreeStateSha256: options.fields.reviewTreeStateSha256,
        reviewScopeSha256: options.fields.reviewScopeSha256,
        codeScopeSha256: options.fields.codeScopeSha256,
        reviewArtifactSha256: options.reviewArtifactSha256,
        reusedFromReceiptPath: options.fields.reusedFromReceiptPath,
        reusedFromReceiptSha256: options.fields.reusedFromReceiptSha256,
        reusedFromReviewContextSha256: options.fields.reusedFromReviewContextSha256,
        reusedFromReviewContextReuseSha256:
            options.fields.reusedFromReviewContextReuseSha256,
        reusedFromReviewTreeStateSha256: options.fields.reusedFromReviewTreeStateSha256,
        reusedFromReviewScopeSha256: options.fields.reusedFromReviewScopeSha256,
        reusedFromCodeScopeSha256: options.fields.reusedFromCodeScopeSha256,
        reviewerExecutionMode: options.fields.reviewerExecutionMode,
        reviewerIdentity: options.fields.reviewerIdentity,
        reviewerProvenance: options.fields.reviewerProvenance as unknown as Record<string, unknown> | null,
        latestCompileTaskSequence: options.boundary?.taskSequence ?? null,
        latestCompileEventSequence: options.boundary?.eventSequence ?? null
    });
}

export function authenticateFollowUpDisposition(
    options: { repoRoot: string; parentTaskId: string; reviewType: string; followUpArtifact: Record<string, unknown> },
    receiptEvidence: { receipt: Record<string, unknown>; reviewArtifactPath: string },
    validation: ReturnType<typeof validateReviewFindingsValidationArtifactForReceipt>,
    allowHistoricalBlockers = false
) {
    const rejected = (diagnostics: string[]) => ({
        validationArtifact: null, dispositionArtifact: null, dispositionArtifactSha256: null, diagnostics
    });
    if (!validation.valid || !validation.artifact || !validation.reference || !validation.artifact_sha256) {
        return rejected(validation.violations);
    }
    const sourceValidation = isPlainRecord(options.followUpArtifact.source_validation)
        ? options.followUpArtifact.source_validation : null;
    if (
        normalizePath(sourceValidation?.artifact_path) !== normalizePath(validation.reference.artifact_path)
        || normalizeSha256(sourceValidation?.artifact_sha256) !== validation.reference.artifact_sha256
        || normalizeSha256(sourceValidation?.validation_result_sha256) !== validation.reference.validation_result_sha256
        || sourceValidation?.status !== 'accepted' || sourceValidation?.accepted !== true
    ) {
        return rejected([`${options.reviewType} follow-up validation source binding is stale or inconsistent.`]);
    }
    const policyResolution = resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receiptEvidence.receipt);
    if (policyResolution.source === 'fallback_strict') {
        return rejected([`${options.reviewType} follow-up disposition has no locked receipt policy.`]);
    }
    const disposition = buildReviewFindingsDispositionArtifact({
        taskId: options.parentTaskId, reviewType: options.reviewType,
        validationArtifact: validation.artifact,
        validationArtifactPath: validation.reference.artifact_path,
        validationArtifactSha256: validation.artifact_sha256,
        policyResolution
    });
    const dispositionSha256 = sha256RedactedJsonPayload(disposition);
    const sourceDisposition = isPlainRecord(options.followUpArtifact.source_disposition)
        ? options.followUpArtifact.source_disposition : null;
    const receiptDisposition = isPlainRecord(receiptEvidence.receipt.review_findings_disposition_artifact)
        ? receiptEvidence.receipt.review_findings_disposition_artifact : null;
    const expectedDispositionPath = getReviewFindingsDispositionArtifactPath(receiptEvidence.reviewArtifactPath);
    const expectedSnapshotPath = getReviewFindingsDispositionArtifactSnapshotPath(expectedDispositionPath, dispositionSha256);
    const snapshotPath = resolveFollowUpArtifactPath(options.repoRoot, receiptDisposition?.snapshot_path);
    const outputContract = isPlainRecord(receiptEvidence.receipt.review_output_contract)
        ? receiptEvidence.receipt.review_output_contract : null;
    if (normalizePath(receiptDisposition?.artifact_path) !== normalizePath(expectedDispositionPath)
        || normalizeSha256(receiptDisposition?.artifact_sha256) !== dispositionSha256
        || normalizePath(snapshotPath) !== normalizePath(expectedSnapshotPath)
        || normalizeSha256(receiptDisposition?.snapshot_sha256) !== dispositionSha256
        || !snapshotPath || readReviewArtifactFileSha256(snapshotPath) !== dispositionSha256
        || normalizeSha256(receiptDisposition?.disposition_result_sha256) !== disposition.disposition_result_sha256
        || normalizeSha256(outputContract?.disposition_artifact_sha256) !== dispositionSha256
        || normalizeSha256(outputContract?.disposition_result_sha256) !== disposition.disposition_result_sha256
        || sha256RedactedJsonPayload(receiptEvidence.receipt.review_findings_disposition) !== disposition.disposition_result_sha256
        || normalizePath(sourceDisposition?.artifact_path) !== normalizePath(expectedDispositionPath)
        || normalizeSha256(sourceDisposition?.artifact_sha256) !== dispositionSha256
        || normalizeSha256(sourceDisposition?.disposition_result_sha256) !== disposition.disposition_result_sha256
        || (!allowHistoricalBlockers && (disposition.summary.fix_now_count > 0 || disposition.summary.blocking_count > 0))) {
        return rejected([`${options.reviewType} follow-up disposition source binding is stale or inconsistent.`]);
    }
    return {
        validationArtifact: validation.artifact, dispositionArtifact: disposition,
        dispositionArtifactSha256: dispositionSha256, diagnostics: []
    };
}

export interface RetainedReviewReference {
    receipt_sha256: string;
    cycle_id: string;
    item_fingerprints?: string[];
}

// This proof recovers obligations only. Current review authority always comes
// from resolveAuthenticatedReviewReceiptSnapshot against the latest compile.
export interface HistoricalGroupedObligationsOptions {
    repoRoot: string; taskId: string; reviewType: string; reviewsRoot: string;
    reference: RetainedReviewReference; beforeCompileTimestamp: string; snapshotHash: string;
}

export function readHistoricalGroupedObligations(options: HistoricalGroupedObligationsOptions) {
    const { repoRoot, taskId } = options;
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
        const events: Readonly<Record<string, unknown>>[] = [];
        const inspection = inspectTaskEventFile(path.join(eventsRoot, `${taskId}.jsonl`), taskId, {
            onIntegrityEvent: event => events.push(event)
        });
        if (inspection.violations.length || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspection.status)) return null;
        return readHistoricalGroupedObligationsFromTimeline(options, events);
    });
}

type VerifiedReviewEvent = Readonly<Record<string, unknown>>;
interface HistoricalReviewPosition {
    sequence: number;
    recorded: VerifiedReviewEvent;
    boundary: SuccessfulCompileBoundary;
    compile: VerifiedReviewEvent;
    compileBySequence: ReadonlyMap<number, SuccessfulCompileBoundary>;
    invocationBySequence: ReadonlyMap<number, VerifiedReviewEvent>;
}

export function readHistoricalGroupedObligationsFromTimeline(options: HistoricalGroupedObligationsOptions,
    events: readonly VerifiedReviewEvent[], position?: HistoricalReviewPosition) {
        const { repoRoot, taskId, reviewType, reference } = options;
        const receiptPath = path.join(options.reviewsRoot, `${taskId}-${reviewType}-receipt.json`);
        const cutoff = position ? -1 : events.findIndex(event => event.event_type === 'COMPILE_GATE_PASSED'
            && event.outcome === 'PASS' && event.timestamp_utc === options.beforeCompileTimestamp);
        const recorded = position?.recorded ?? events.slice(0, Math.max(0, cutoff)).reverse().find(event => event.event_type === 'REVIEW_RECORDED'
            && event.actor === 'gate' && event.outcome === 'PASS' && isPlainRecord(event.details)
            && event.details.receipt_sha256 === reference.receipt_sha256 && event.details.review_type === reviewType);
        const details = isPlainRecord(recorded?.details) ? recorded.details : null;
        if (!details || !recorded || recorded.actor !== 'gate' || recorded.outcome !== 'PASS'
            || details.receipt_sha256 !== reference.receipt_sha256 || details.review_type !== reviewType
            || !isPlainRecord(recorded.integrity)) return null;
        // A different receipt recorded before the next compile superseded this one.
        for (const later of position ? [] : events.slice(events.indexOf(recorded) + 1, cutoff)) {
            if (later.event_type === 'COMPILE_GATE_PASSED' && later.outcome === 'PASS') break;
            if (later.event_type === 'REVIEW_RECORDED' && isPlainRecord(later.details)
                && later.details.review_type === reviewType && later.details.receipt_sha256 !== reference.receipt_sha256) return null;
        }
        const snapshot = resolveFollowUpArtifactPath(repoRoot, details.receipt_snapshot_path);
        const receipt = snapshot ? readReviewArtifactJsonRecord(snapshot) : null;
        const boundary = position?.boundary ?? latestSuccessfulCompileBefore(events, Number(recorded.integrity.task_sequence));
        if (!receipt || receipt.task_id !== taskId || receipt.review_type !== reviewType || !boundary
            || !normalizeSha256(receipt.preflight_sha256)
            || sha256JsonPayload({ schema_version: 1, preflight_sha256: receipt.preflight_sha256,
                compile_gate_timestamp: boundary.timestamp }) !== reference.cycle_id) return null;
        const compile = position?.compile ?? events.find(event => isPlainRecord(event.integrity) && event.integrity.task_sequence === boundary.taskSequence);
        const detailsAtCompile = isPlainRecord(compile?.details) ? compile.details : null;
        const mode = isPlainRecord(detailsAtCompile?.task_mode) ? detailsAtCompile.task_mode : null;
        if (detailsAtCompile?.preflight_hash_sha256 !== receipt.preflight_sha256
            || mode?.profile_policy_snapshot_hash !== options.snapshotHash) return null;
        const fields = normalizeReviewReceiptEvidenceFields(receipt);
        const match = validateHistoricalReviewRecordedTelemetryEventMatch({
            event: recorded, repoRoot, taskId, reviewType, receiptPath, receiptSha256: reference.receipt_sha256,
            reviewArtifactSha256: fields.reviewArtifactSha256, reviewContextSha256: fields.reviewContextSha256,
            reviewerExecutionMode: fields.reviewerExecutionMode, reviewerIdentity: fields.reviewerIdentity,
            reviewerProvenance: fields.reviewerProvenance as unknown as Record<string, unknown> | null,
            verifyReceiptSnapshot: true
        });
        if (!fields.reviewerProvenance || !fields.reviewArtifactSha256 || !match.matched) return null;
        if (fields.reusedExistingReview) {
            if (!validateGroupedReceiptReuse({
                ...options, events: events.slice(0, events.indexOf(recorded) + 1),
                receiptPath, receiptSha256: reference.receipt_sha256, reviewArtifactSha256: fields.reviewArtifactSha256,
                fields, boundary
            }).valid) return null;
        } else if ((position
            ? position.compileBySequence.get(fields.reviewerProvenance.task_sequence)
            : latestSuccessfulCompileBefore(events, fields.reviewerProvenance.task_sequence))?.taskSequence !== boundary.taskSequence) {
            return null;
        }
        const invocation = position?.invocationBySequence.get(fields.reviewerProvenance.task_sequence);
        if (!reviewInvocationMatchesReceiptProvenance({
            events: position ? (invocation ? [invocation] : []) : events,
            taskId, reviewType, reviewRecordedTaskSequence: match.taskSequence, fields
        })) return null;
        const reviewArtifactPath = path.join(options.reviewsRoot, `${taskId}-${reviewType}.md`);
        const val = isPlainRecord(receipt.review_findings_validation) ? receipt.review_findings_validation : null;
        const validationHash = normalizeSha256(val?.artifact_sha256);
        const validationPath = getReviewFindingsValidationArtifactPath(reviewArtifactPath);
        const validationSnapshot = resolveFollowUpArtifactPath(repoRoot, val?.snapshot_path);
        if (!val || !validationHash || !validationSnapshot || val.snapshot_sha256 !== validationHash
            || normalizePath(validationSnapshot) !== normalizePath(getReviewFindingsValidationArtifactSnapshotPath(
                validationPath, validationHash
            ))) return null;
        const validation = validateReviewFindingsValidationArtifactForReceipt({
            receipt, reviewArtifactPath, expectedTaskId: taskId, expectedReviewType: reviewType,
            expectedReviewArtifactSha256: fields.reviewArtifactSha256,
            expectedReviewOutputSha256: recordString(receipt, 'review_output_sha256'),
            expectedReviewContextSha256: fields.reusedExistingReview ? fields.reusedFromReviewContextSha256 : fields.reviewContextSha256,
            expectedPreflightSha256: fields.reusedExistingReview ? null : String(receipt.preflight_sha256),
            expectedReviewTreeStateSha256: fields.reusedExistingReview ? fields.reusedFromReviewTreeStateSha256 : fields.reviewTreeStateSha256,
            preferSnapshot: true, requireAccepted: true
        });
        const sources = authenticateFollowUpDisposition({
            repoRoot, parentTaskId: taskId, reviewType, followUpArtifact: {
                source_validation: val, source_disposition: receipt.review_findings_disposition_artifact
            }
        }, { receipt, reviewArtifactPath }, validation, position !== undefined);
        if (!sources.dispositionArtifact || !sources.dispositionArtifactSha256 || !sources.validationArtifact) return null;
        const built = buildObligations({
            taskId, reviewType, disposition: sources.dispositionArtifact,
            dispositionArtifactSha256: sources.dispositionArtifactSha256, validation: sources.validationArtifact
        });
        return built.violations.length ? null : { ...sources, obligations: built.obligations, receipt };
}

type HistoricalFollowUp = NonNullable<ReturnType<typeof readHistoricalGroupedObligations>>;

export function readHistoricalReviewTimeline(repoRoot: string, taskId: string, reviewType: string) {
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const timelinePath = path.join(eventsRoot, taskId + '.jsonl');
    const events: VerifiedReviewEvent[] = [];
    const status = inspectTaskEventFile(timelinePath, taskId, { onIntegrityEvent: event => events.push(event) });
    if (status.violations.length || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(status.status)) return null;
    const compileBySequence = new Map<number, SuccessfulCompileBoundary>();
    const invocationBySequence = new Map<number, VerifiedReviewEvent>();
    const positions = new Map<VerifiedReviewEvent, HistoricalReviewPosition>();
    const receipts = new Map<string, HistoricalReviewPosition>();
    const latestLaneReviewByCompile = new Map<number, VerifiedReviewEvent>();
    const restarts = new Map<string, Record<string, unknown>>();
    let boundary: SuccessfulCompileBoundary | null = null;
    let compile: VerifiedReviewEvent | null = null;
    const laneEvents: VerifiedReviewEvent[] = [];
    for (const event of events) {
        const sequence = Number(isPlainRecord(event.integrity) ? event.integrity.task_sequence : null);
        const details = isPlainRecord(event.details) ? event.details : null;
        if (boundary) compileBySequence.set(sequence, boundary);
        if (event.event_type === 'COMPILE_GATE_PASSED' && event.outcome === 'PASS') {
            compile = event;
            boundary = { taskSequence: sequence, timestamp: String(event.timestamp_utc), eventSequence: null };
        } else if (event.event_type === 'REVIEW_CYCLE_RESTARTED' && event.actor === 'orchestrator'
            && event.outcome === 'PASS' && details?.status === 'PASSED') {
            // An evidence-only restart measures no fix: it never replaces the restart that scoped this preflight's reviews.
            const preflight = String(details.preflight_sha256);
            if (details.remediation_category !== 'review_evidence_only' || !restarts.has(preflight)) restarts.set(preflight, details);
        } else if (event.event_type === 'REVIEWER_INVOCATION_ATTESTED') {
            invocationBySequence.set(sequence, event);
        } else if (event.event_type === 'REVIEW_RECORDED' && details?.review_type === reviewType) {
            laneEvents.push(event);
            if (boundary && compile) {
                latestLaneReviewByCompile.set(boundary.taskSequence, event);
                const position = { sequence, recorded: event, boundary, compile, compileBySequence, invocationBySequence };
                positions.set(event, position);
                const receipt = normalizeSha256(details.receipt_sha256);
                if (receipt && event.actor === 'gate' && event.outcome === 'PASS' && !receipts.has(receipt)) receipts.set(receipt, position);
            }
        }
    }
    return { events, laneEvents, positions, restarts, receipts, latestLaneReviewByCompile };
}

export function resolveRetainedGroupedObligations(options: {
    repoRoot: string; taskId: string; reviewType: string; followUpArtifactPath: string; artifact: Record<string, unknown>;
}) {
    const refs = options.artifact.retained_reviews;
    const obligations = new Map<string, ReturnType<typeof buildObligations>['obligations'][number]>();
    const references: RetainedReviewReference[] = [];
    const policy = isPlainRecord(options.artifact.materialization_policy) ? options.artifact.materialization_policy : null;
    if (policy?.mode === 'grouped_by_parent') {
        const publications = readGroupedPublications(options.repoRoot, options.taskId);
        if (!publications) return null;
        const artifactPath = normalizePath(path.relative(options.repoRoot, options.followUpArtifactPath));
        const lane = latestPublishedLanes(publications).get(artifactPath);
        if (lane && lane.review_type !== options.reviewType) return null;
        if (JSON.stringify(refs ?? []) !== JSON.stringify(lane?.retained_reviews || [])) return null;
    }
    if (refs === undefined) return { references, obligations };
    if (!Array.isArray(refs) || !refs.length || policy?.mode !== 'grouped_by_parent'
        || typeof policy.compile_gate_timestamp !== 'string' || !normalizeSha256(policy.snapshot_hash)) return null;
    const timeline = refs.some(ref => isPlainRecord(ref) && ref.item_fingerprints !== undefined)
        ? readHistoricalReviewTimeline(options.repoRoot, options.taskId, options.reviewType) : null;
    for (const ref of refs) {
        if (!isPlainRecord(ref) || !normalizeSha256(ref.cycle_id) || !normalizeSha256(ref.receipt_sha256)) return null;
        const selection = ref.item_fingerprints;
        if (selection !== undefined && (!Array.isArray(selection) || !selection.length
            || selection.some(item => !normalizeSha256(item)))) return null;
        const selectedFingerprints = selection === undefined ? null : new Set(selection);
        if (Array.isArray(selection) && selectedFingerprints?.size !== selection.length) return null;
        const reference: RetainedReviewReference = { cycle_id: String(ref.cycle_id), receipt_sha256: String(ref.receipt_sha256),
            ...(Array.isArray(selection) ? { item_fingerprints: selection as string[] } : {}) };
        if (references.some(previous => previous.receipt_sha256 === reference.receipt_sha256)) return null;
        const current = isPlainRecord(options.artifact.source_receipt) ? options.artifact.source_receipt : null;
        const beforeReceiptSha256 = selection ? normalizeSha256(current?.receipt_sha256) : null;
        if (selection && !beforeReceiptSha256) return null;
        const historyOptions = {
            ...options, reviewsRoot: path.dirname(options.followUpArtifactPath),
            reference, beforeCompileTimestamp: policy.compile_gate_timestamp, snapshotHash: String(policy.snapshot_hash)
        };
        let historical: HistoricalFollowUp | null;
        if (beforeReceiptSha256) {
            const position = timeline?.receipts.get(reference.receipt_sha256);
            const cutoff = timeline?.receipts.get(beforeReceiptSha256);
            if (!timeline || !position || !cutoff || position.boundary.taskSequence >= cutoff.boundary.taskSequence) return null;
            const latest = timeline.latestLaneReviewByCompile.get(position.boundary.taskSequence)?.details;
            if (!isPlainRecord(latest) || latest.receipt_sha256 !== reference.receipt_sha256) return null;
            historical = readHistoricalGroupedObligationsFromTimeline(historyOptions, timeline.events, position);
        } else {
            historical = readHistoricalGroupedObligations(historyOptions);
        }
        if (!historical) return null;
        references.push(reference);
        const selected = selectedFingerprints
            ? historical.obligations.filter(item => selectedFingerprints.has(item.fingerprint)) : historical.obligations;
        if (reference.item_fingerprints && selected.length !== reference.item_fingerprints.length) return null;
        for (const item of selected) obligations.set(item.fingerprint, item);
    }
    return { references, obligations };
}
