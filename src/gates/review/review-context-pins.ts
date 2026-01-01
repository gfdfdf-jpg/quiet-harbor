import * as path from 'node:path';
import { normalizePath } from '../../core/orchestrator-paths';
import { isPlainRecord } from '../../core/records';
import { isAuthenticatedReviewRestartBoundary, isAuthenticatedReviewRestartEvent } from '../../gate-runtime/review/review-restart-boundary';
import { readRestartReviewClassification } from '../review-remediation/review-remediation-classification-evidence';

const SHA256 = /^[a-f0-9]{64}$/u;
const TASK_BOUNDARY_EVENTS = new Set(['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED']);
const HANDOFF_EVENTS = new Set([
    'REVIEWER_DELEGATION_STARTED', 'REVIEWER_LAUNCH_COMPLETED', 'REVIEWER_INVOCATION_ATTESTED', 'REVIEW_RECORDED'
]);
const NEW_ATTEMPT_EVENTS = new Set(['REVIEWER_LAUNCH_PREPARED', 'REVIEWER_LAUNCH_INPUT_PINNED', 'REVIEWER_LAUNCH_FAILED']);
const CONTEXT_EVENTS = new Set([
    'REVIEWER_LAUNCH_PREPARED', 'REVIEWER_LAUNCH_INPUT_PINNED', 'REVIEWER_DELEGATION_STARTED',
    'REVIEWER_LAUNCH_COMPLETED', 'REVIEWER_INVOCATION_ATTESTED'
]);

export interface ReviewContextRecoveryState { reviewType: string; contextPath: string; }

/** What the signed events of one review lane still prove about its review context. */
export interface ReviewContextPin {
    prepared: boolean;
    /** Digest of the context the current attempt is bound to. */
    expectedSha256: string | null;
    routingSha256: string | null;
    launchPrepared: boolean;
    handedOff: boolean;
    /** Digest a gate-signed result proved the reviewer had read. */
    postRunSha256: string | null;
    /** A restart retired the lane's result and no fresh one replaced it yet. */
    invalidated: boolean;
}

export function createReviewContextPin(invalidated = false): ReviewContextPin {
    return { prepared: false, expectedSha256: null, routingSha256: null, launchPrepared: false, handedOff: false,
        postRunSha256: null, invalidated };
}

/** Compare event paths using the filesystem's path case rules. */
export function sameReviewContextPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
    const first = normalizePath(path.resolve(left));
    const second = normalizePath(path.resolve(right));
    return platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second;
}

function sha256Of(value: unknown): string | null {
    const digest = String(value || '').trim().toLowerCase();
    return SHA256.test(digest) ? digest : null;
}

function hasLegacyUnclassifiedScope(reviewsRoot: string, taskId: string, details: Record<string, unknown>): boolean {
    try {
        const record = readRestartReviewClassification({ reviewsRoot, taskId, details });
        const delta = isPlainRecord(record) && isPlainRecord(record.delta) ? record.delta : null;
        const assessment = delta?.mode_policy_assessment;
        return isPlainRecord(record) && record.source === 'delta' && isPlainRecord(assessment)
            && assessment.scope_review_types === undefined && assessment.full_review_types === undefined;
    } catch {
        // An unreadable classification does not establish a new pin or weaken the normal validation.
        return false;
    }
}

/** Move one lane's pin along its own events; `isLaneContext` tells whether an event path names the lane's context. */
function applyLaneEvent(pin: ReviewContextPin, event: Readonly<Record<string, unknown>>, details: Record<string, unknown>,
    taskId: string, isLaneContext: (eventPath: unknown) => boolean): void {
    const type = String(event.event_type || '');
    const digest = sha256Of(details.review_context_sha256 || details.reviewContextSha256);
    const matchesPin = !pin.expectedSha256 || pin.expectedSha256 === digest;
    if (pin.prepared && (!digest || matchesPin) && HANDOFF_EVENTS.has(type)) {
        // Even malformed later telemetry is not evidence that the reviewer never received the context.
        pin.handedOff = true;
        pin.postRunSha256 = null;
    } else if (pin.prepared && NEW_ATTEMPT_EVENTS.has(type)) {
        pin.postRunSha256 = null;
    }
    if (type === 'REVIEW_PHASE_STARTED' && event.actor === 'gate' && event.outcome === 'INFO') {
        pin.prepared = isLaneContext(details.output_path || details.outputPath);
        pin.expectedSha256 = pin.prepared ? digest : null;
        pin.routingSha256 = null;
        pin.launchPrepared = false;
        pin.postRunSha256 = null;
    } else if (pin.prepared && type === 'REVIEWER_DELEGATION_ROUTED') {
        // A later route supersedes an earlier receipt or launch pin, even when that route cannot itself
        // authenticate a replacement. Otherwise recovery could restore a previous reviewer's context
        // over the context of a newer attempt.
        const authenticated = event.actor === 'orchestrator' && event.outcome === 'INFO';
        pin.expectedSha256 = authenticated ? digest : null;
        pin.routingSha256 = authenticated && isPlainRecord(event.integrity) ? sha256Of(event.integrity.event_sha256) : null;
        pin.launchPrepared = false;
        pin.postRunSha256 = null;
    } else if (pin.prepared && CONTEXT_EVENTS.has(type)
        && event.actor === 'orchestrator' && event.outcome === 'INFO' && digest
        && String(details.task_id || '') === taskId && pin.routingSha256
        && String(details.routing_event_sha256 || '').trim().toLowerCase() === pin.routingSha256) {
        pin.expectedSha256 = digest;
        if (type === 'REVIEWER_LAUNCH_PREPARED') pin.launchPrepared = true;
    } else if (pin.prepared && type === 'REVIEW_RECORDED' && event.actor === 'gate'
        && event.outcome === 'PASS' && digest && String(details.task_id || '') === taskId
        && matchesPin && isLaneContext(details.review_context_path)) {
        pin.expectedSha256 = digest;
        const proof = details.reviewer_input_proof;
        if (isPlainRecord(proof) && proof.review_context_sha256 === digest && Array.isArray(proof.inputs)) pin.postRunSha256 = digest;
        if (details.reused_existing_review !== true) pin.invalidated = false;
    }
}

/** Fold one signed task event into the pins, keyed by review type, of the lanes whose contexts are inspected. */
export function applyReviewContextEvent(
    pins: Map<string, ReviewContextPin>,
    event: Readonly<Record<string, unknown>>,
    subject: { repoRoot: string; taskId: string; states: readonly ReviewContextRecoveryState[] }
): void {
    const { repoRoot, taskId, states } = subject;
    const type = String(event.event_type || '');
    const details = isPlainRecord(event.details) ? event.details : {};
    if (TASK_BOUNDARY_EVENTS.has(type)) {
        for (const lane of pins.keys()) pins.set(lane, createReviewContextPin());
        return;
    }
    if (type === 'COHERENT_CYCLE_RESTARTED' || type === 'REVIEW_CYCLE_RESTARTED') {
        // Legacy unclassified scopes repeat every lane in FULL, even if their old invalidated list was narrower.
        // This only discards older pins; the fresh context and its restart authority are still validated normally.
        const repeatsEveryLane = type === 'REVIEW_CYCLE_RESTARTED' && isAuthenticatedReviewRestartEvent(event, taskId)
            && hasLegacyUnclassifiedScope(path.dirname(states[0].contextPath), taskId, details);
        for (const lane of pins.keys()) {
            if (repeatsEveryLane || isAuthenticatedReviewRestartBoundary(event, taskId, lane)) pins.set(lane, createReviewContextPin(true));
        }
        return;
    }
    const lane = String(details.review_type || details.reviewType || '').trim().toLowerCase();
    const pin = pins.get(lane);
    if (!pin) return;
    const { contextPath } = states.find(entry => entry.reviewType === lane)!;
    applyLaneEvent(pin, event, details, taskId,
        eventPath => sameReviewContextPath(path.resolve(repoRoot, String(eventPath || '')), contextPath));
}
