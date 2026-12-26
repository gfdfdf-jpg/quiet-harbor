import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { validateReviewRemediationBaselineArtifact } from '../review-remediation/review-remediation-baseline';
import { readRestartReviewClassification } from '../review-remediation/review-remediation-classification-evidence';
import { parseReviewEvidenceLocation } from '../review/review-coverage-ledger';
import {
    readHistoricalGroupedObligationsFromTimeline,
    readHistoricalReviewTimeline,
    readReviewArtifactJsonRecord,
    type HistoricalGroupedObligationsOptions,
    type readHistoricalGroupedObligations,
    type RetainedReviewReference
} from '../review/review-follow-up-history';
import { normalizeSha256, sha256JsonPayload } from '../review/review-follow-up-obligations';
import { resolveCurrentReviewFollowUpMaterializationBinding } from './next-step-review-materialization-binding';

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
