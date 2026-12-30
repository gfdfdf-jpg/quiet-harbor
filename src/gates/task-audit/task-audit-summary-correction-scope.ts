import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import { normalizePath } from '../shared/helpers';
import { normalizeTaskCycleScopeBinding, type TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary-cycle-binding';
import {
    correctionAuditEventBinding,
    isSha256,
    stringValue,
    type ReviewOutputCorrectionTransportAudit
} from './task-audit-summary-correction-events';
import { isPlainRecord, isSafeCanonicalArtifactPath, safeReadJson } from './task-audit-summary-review-common';
import type { FinalCloseoutReviewIntegrityAttestation } from './task-audit-summary-review-integrity';

interface CorrectionScopeOptions {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    transports: ReviewOutputCorrectionTransportAudit[];
    timelineEvents: readonly ReviewReuseTelemetryEventLike[];
    currentCycle?: TaskCycleBindingSnapshot | null;
    reviewIntegrityAttestation?: FinalCloseoutReviewIntegrityAttestation | null;
    timelineIntegrityStatus?: string;
    currentPreflightSha256?: string | null;
    requiredReviewTypes: readonly string[];
}

/** A signed event that starts a new correction cycle. */
interface CycleBoundary {
    sequence: number;
    sha256: string;
}

const RESTART_FIELDS_REPEATED_BY_EVENT = [
    'status', 'detection_source', 'restart_reason', 'preflight_sha256',
    'compile_evidence_sha256', 'affected_files_count', 'detected_changed_files_count',
    'invalidated_review_types'
];

function countEventHashes(events: readonly ReviewReuseTelemetryEventLike[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const event of events) {
        countNextStepWork('visit:findings_event');
        const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
        const hash = stringValue(integrity.event_sha256);
        if (hash) counts.set(hash, (counts.get(hash) || 0) + 1);
    }
    return counts;
}

/** The one signed compile event behind reviews that are attested for the current preflight. */
function findBoundCompile(options: CorrectionScopeOptions, eventHashCounts: ReadonlyMap<string, number>): CycleBoundary | null {
    const attestation = options.reviewIntegrityAttestation;
    const trustedCurrentReviews = attestation?.status === 'INDEPENDENT_REVIEW_ATTESTED'
        && attestation.completion_review_attested && attestation.completion_allowed
        && attestation.observed_issues.length === 0
        // Only a signed compile event binds below, so a legacy-prefixed history is a genuine PASS here.
        && isAuthenticatedTaskHistoryStatus(options.timelineIntegrityStatus || '')
        && isSha256(options.currentPreflightSha256 || null)
        && options.currentCycle?.preflight_sha256 === options.currentPreflightSha256;
    const compileEvents = trustedCurrentReviews && options.currentCycle?.compile_gate_timestamp
        ? options.timelineEvents.filter((event) => (countNextStepWork('visit:task-audit-summary-review-findings:event:157'), isPlainRecord(event)
            && event.event_type === 'COMPILE_GATE_PASSED'
            && event.timestamp_utc === options.currentCycle?.compile_gate_timestamp
            && (event.task_id === options.taskId
                || (isPlainRecord(event.details) && event.details.task_id === options.taskId))))
        : [];
    const compile = compileEvents.length === 1 ? compileEvents[0] : null;
    const integrity = isPlainRecord(compile?.integrity) ? compile.integrity : {};
    const sequence = integrity.task_sequence;
    const sha256 = stringValue(integrity.event_sha256);
    return typeof sequence === 'number' && Number.isInteger(sequence) && sequence > 0
        && isSha256(sha256) && eventHashCounts.get(sha256) === 1 ? { sequence, sha256 } : null;
}

/** Reads an evidence-only restart, provided it is bound to the current preflight and compile evidence. */
function readEvidenceOnlyRestart(options: CorrectionScopeOptions, restartPath: string): { restart: Record<string, unknown>; sha256: string } | null {
    const compilePath = path.join(options.reviewsRoot, `${options.taskId}-compile-gate.json`);
    if (!isSafeCanonicalArtifactPath(restartPath, options.reviewsRoot)
        || !isSafeCanonicalArtifactPath(compilePath, options.reviewsRoot)) return null;
    const restart = safeReadJson(restartPath);
    const compileArtifact = safeReadJson(compilePath);
    const restartHash = readReviewArtifactFileSha256(restartPath);
    const compileHash = readReviewArtifactFileSha256(compilePath);
    return isPlainRecord(restart) && isPlainRecord(compileArtifact) && isSha256(restartHash)
        && isSha256(compileHash) && restart.task_id === options.taskId
        && restart.status === 'PASSED' && restart.restart_event_schema_version === 1
        && restart.detection_source === 'review_evidence_only'
        && restart.restart_reason === 'failed_delegated_reviewer_evidence_only'
        && restart.affected_files_count === 0 && restart.detected_changed_files_count === 0
        && restart.preflight_sha256 === options.currentPreflightSha256
        && restart.compile_evidence_sha256 === compileHash
        && compileArtifact.status === 'PASSED'
        && JSON.stringify(normalizeTaskCycleScopeBinding(compileArtifact))
            === JSON.stringify(options.currentCycle?.scope_binding ?? null)
        && compileArtifact.preflight_hash_sha256 === options.currentPreflightSha256
        && normalizePath(path.resolve(options.repoRoot, String(restart.compile_evidence_path || '')))
            === normalizePath(path.resolve(compilePath))
        ? { restart, sha256: restartHash } : null;
}

/** Lanes whose current receipt was attested after a restart that followed the bound compile. */
function collectRestartedLanes(
    options: CorrectionScopeOptions,
    compile: CycleBoundary,
    eventHashCounts: ReadonlyMap<string, number>
): Map<string, CycleBoundary> {
    const restartedLanes = new Map<string, CycleBoundary>();
    const restartPath = path.join(options.reviewsRoot, `${options.taskId}-review-cycle-restart.json`);
    const recorded = readEvidenceOnlyRestart(options, restartPath);
    if (!recorded) return restartedLanes;
    const { restart } = recorded;
    for (const event of options.timelineEvents) {
        countNextStepWork('visit:findings_event');
        const binding = correctionAuditEventBinding(event);
        const details = isPlainRecord(event.details) ? event.details : {};
        if (!isPlainRecord(event) || event.event_type !== 'REVIEW_CYCLE_RESTARTED' || event.task_id !== options.taskId
            || binding.task_id !== options.taskId || typeof binding.task_sequence !== 'number'
            || binding.task_sequence <= compile.sequence || !isSha256(binding.event_sha256)
            || eventHashCounts.get(binding.event_sha256) !== 1
            || details.restart_artifact_sha256 !== recorded.sha256
            || normalizePath(path.resolve(options.repoRoot, String(details.restart_artifact_path || '')))
                !== normalizePath(path.resolve(restartPath))
            || RESTART_FIELDS_REPEATED_BY_EVENT.some(key => JSON.stringify(details[key]) !== JSON.stringify(restart[key]))) continue;
        for (const lane of options.requiredReviewTypes) {
            if (!Array.isArray(restart.invalidated_review_types) || !restart.invalidated_review_types.includes(lane)) continue;
            const receiptPath = path.join(options.reviewsRoot, `${options.taskId}-${lane}-receipt.json`);
            const receipt = isSafeCanonicalArtifactPath(receiptPath, options.reviewsRoot) ? safeReadJson(receiptPath) : null;
            const provenance = isPlainRecord(receipt?.reviewer_provenance) ? receipt.reviewer_provenance : {};
            if (typeof provenance.task_sequence === 'number' && provenance.task_sequence > binding.task_sequence) {
                restartedLanes.set(lane, { sequence: binding.task_sequence, sha256: binding.event_sha256 });
            }
        }
    }
    return restartedLanes;
}

export function scopeCorrectionTransports(options: CorrectionScopeOptions): ReviewOutputCorrectionTransportAudit[] {
    const eventHashCounts = countEventHashes(options.timelineEvents);
    const compile = findBoundCompile(options, eventHashCounts);
    const restartedLanes = compile ? collectRestartedLanes(options, compile, eventHashCounts) : null;
    return options.transports.map((entry) => {
        countNextStepWork('visit:task-audit-summary-review-findings:event:226');
        const restart = restartedLanes?.get(entry.review_type);
        const superseded = compile !== null
            && entry.task_id === options.taskId && typeof entry.task_sequence === 'number'
            && entry.task_sequence < (restart?.sequence ?? compile.sequence)
            && isSha256(entry.event_sha256 || null) && eventHashCounts.get(entry.event_sha256 || '') === 1
            && options.reviewIntegrityAttestation?.required_review_types.includes(entry.review_type)
            && options.requiredReviewTypes.includes(entry.review_type);
        return {
            ...entry,
            audit_scope: superseded ? 'SUPERSEDED_CYCLE' : 'CURRENT',
            superseded_by_compile_event_sha256: superseded ? compile.sha256 : null,
            superseded_by_restart_event_sha256: superseded && restart ? restart.sha256 : null
        };
    });
}
