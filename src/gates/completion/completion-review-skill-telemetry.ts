import type { EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import {
    isDownstreamReviewPhaseOrderValid,
    type CompiledReviewDependencyGraph
} from '../../core/review-dependency-graph';
import { getReviewSkillCandidates } from '../../core/review-capabilities';
import { isMatchingVerifiedTaskTimeline } from '../../gate-runtime/timeline/task-timeline-integrity-match';
import { normalizePath } from '../shared/helpers';
import { rememberReviewTimelineSource, resolveReviewCompileFloorSequence } from '../review/review-artifact-recovery';
import { getRequiredUpstreamReviewsFromRecord, normalizeRequiredReviewRecord } from '../review/review-dependencies';
import {
    collectOrderedTimelineEvents,
    normalizeTimelineDetailString,
    getTimelineSkillId,
    getTimelineReferencePath,
    eventMatchesReviewSkill,
    eventMatchesStage,
    findLatestTimelineEvent,
    type TimelineEventEntry
} from './completion-evidence';
import type { ReviewSkillEvidenceResult } from './completion-review-skill-contracts';

/** The execution cycle that review evidence must belong to: where it was compiled, reviewed and accepted. */
export interface ReviewCycleTimeline {
    path: string;
    normalizedPath: string;
    events: TimelineEventEntry[];
    compilePassSequence: number | null;
    /** Where the compile cycle began: an authenticated repeat of the same compile, after its record was lost, starts no new one. */
    compileFloorSequence: number | null;
    reviewPhaseSequence: number | null;
    reviewGatePassSequence: number | null;
}

export interface RequiredReviewLane {
    key: string;
    /** Null when the timeline names review phases by type and none of them is this review. */
    phaseSequence: number | null;
    recordEvent: TimelineEventEntry | null;
    routingEvent: TimelineEventEntry | null;
}

export function readReviewCycleTimeline(events: TimelineEventEntry[], timelinePath: string): ReviewCycleTimeline {
    const latestSequence = (stage: string) => findLatestTimelineEvent(
        events, (entry) => eventMatchesStage(entry, stage)
    )?.sequence ?? null;
    const compilePassSequence = latestSequence('COMPILE_GATE_PASSED');
    rememberReviewTimelineSource(events, timelinePath);
    return {
        path: timelinePath,
        normalizedPath: normalizePath(timelinePath),
        events,
        compilePassSequence,
        compileFloorSequence: resolveReviewCompileFloorSequence(events, compilePassSequence),
        reviewPhaseSequence: latestSequence('REVIEW_PHASE_STARTED'),
        reviewGatePassSequence: latestSequence('REVIEW_GATE_PASSED')
    };
}

export function eventNamesReview(entry: TimelineEventEntry, key: string): boolean {
    return String(entry.details?.review_type || entry.details?.reviewType || '').toLowerCase() === key.toLowerCase();
}

function findReviewPhaseSequence(timeline: ReviewCycleTimeline, key: string): number | null {
    const phaseReviewType = (entry: TimelineEventEntry) => entry.event_type === 'REVIEW_PHASE_STARTED'
        ? normalizeTimelineDetailString(entry.details?.review_type ?? entry.details?.reviewType)
        : null;
    const matchingTypedPhase = findLatestTimelineEvent(
        timeline.events, (entry) => phaseReviewType(entry) === key.toLowerCase()
    );
    if (matchingTypedPhase) {
        return matchingTypedPhase.sequence;
    }
    return timeline.events.some((entry) => phaseReviewType(entry) !== null) ? null : timeline.reviewPhaseSequence;
}

export function findRequiredReviewLane(timeline: ReviewCycleTimeline, key: string): RequiredReviewLane {
    const findLatest = (eventType: string) => findLatestTimelineEvent(
        timeline.events, (entry) => entry.event_type === eventType && eventNamesReview(entry, key)
    );
    return {
        key,
        phaseSequence: findReviewPhaseSequence(timeline, key),
        recordEvent: findLatest('REVIEW_RECORDED'),
        routingEvent: findLatest('REVIEWER_DELEGATION_ROUTED')
    };
}

function validateSkillSelection(
    lane: RequiredReviewLane,
    candidateSkillIds: string[],
    timeline: ReviewCycleTimeline,
    result: ReviewSkillEvidenceResult
): void {
    const selectionEvent = findLatestTimelineEvent(timeline.events, (entry) => (
        entry.event_type === 'SKILL_SELECTED' && eventMatchesReviewSkill(entry, candidateSkillIds)
    ));
    if (!selectionEvent) {
        result.violations.push(
            `Code-changing task is missing SKILL_SELECTED telemetry for required review '${lane.key}'. ` +
            `Expected one of: ${candidateSkillIds.join(', ')}.`
        );
        return;
    }
    const selectedSkillId = getTimelineSkillId(selectionEvent) || candidateSkillIds[0];
    if (!result.skill_ids.includes(selectedSkillId)) {
        result.skill_ids.push(selectedSkillId);
    }
    if (timeline.compileFloorSequence != null && selectionEvent.sequence < timeline.compileFloorSequence
        && selectionEvent.sequence < (resolveReviewCompileFloorSequence(timeline.events, timeline.compilePassSequence, lane.key)
            ?? timeline.compileFloorSequence)) {
        result.violations.push(
            `Review skill '${selectedSkillId}' was selected before COMPILE_GATE_PASSED in '${timeline.normalizedPath}'.`
        );
    }
    if (lane.phaseSequence != null && selectionEvent.sequence < lane.phaseSequence) {
        result.violations.push(
            `Review skill '${selectedSkillId}' was selected before REVIEW_PHASE_STARTED in '${timeline.normalizedPath}'.`
        );
    }
    if (timeline.reviewGatePassSequence != null && selectionEvent.sequence > timeline.reviewGatePassSequence) {
        result.violations.push(
            `Review skill '${selectedSkillId}' was selected after REVIEW_GATE_PASSED in '${timeline.normalizedPath}'.`
        );
    }
}

function validateSkillReference(
    lane: RequiredReviewLane,
    candidateSkillIds: string[],
    timeline: ReviewCycleTimeline,
    result: ReviewSkillEvidenceResult
): void {
    const referenceEvent = findLatestTimelineEvent(timeline.events, (entry) => (
        entry.event_type === 'SKILL_REFERENCE_LOADED' && eventMatchesReviewSkill(entry, candidateSkillIds)
    ));
    if (!referenceEvent) {
        result.violations.push(
            `Code-changing task is missing SKILL_REFERENCE_LOADED telemetry for required review '${lane.key}'. ` +
            `Expected one of: ${candidateSkillIds.join(', ')}.`
        );
        return;
    }
    const referencePath = getTimelineReferencePath(referenceEvent);
    if (referencePath && !result.reference_paths.includes(referencePath)) {
        result.reference_paths.push(referencePath);
    }
    if (lane.phaseSequence != null && referenceEvent.sequence < lane.phaseSequence) {
        result.violations.push(
            `Review skill reference for '${lane.key}' was loaded before REVIEW_PHASE_STARTED in '${timeline.normalizedPath}'.`
        );
    }
    if (timeline.reviewGatePassSequence != null && referenceEvent.sequence > timeline.reviewGatePassSequence) {
        result.violations.push(
            `Review skill reference for '${lane.key}' was loaded after REVIEW_GATE_PASSED in '${timeline.normalizedPath}'.`
        );
    }
}

function validateReviewRecord(
    { key, recordEvent }: RequiredReviewLane,
    timeline: ReviewCycleTimeline,
    result: ReviewSkillEvidenceResult
): void {
    if (!recordEvent) {
        result.violations.push(
            `Code-changing task is missing REVIEW_RECORDED telemetry for required review '${key}'. ` +
            "Review evidence was not officially recorded via 'gate record-review-receipt'."
        );
        return;
    }
    if (timeline.compilePassSequence != null && recordEvent.sequence < timeline.compilePassSequence) {
        result.violations.push(
            `Required review '${key}' was recorded before the latest COMPILE_GATE_PASSED in '${timeline.normalizedPath}'. ` +
            `Do not backfill '${key}' review evidence from an older execution cycle.`
        );
    }
    if (recordEvent.details?.reused_existing_review !== true) return;
    const integrity = recordEvent.integrity && typeof recordEvent.integrity === 'object' && !Array.isArray(recordEvent.integrity)
        ? recordEvent.integrity as unknown as Record<string, unknown>
        : null;
    const taskSequence = typeof integrity?.task_sequence === 'number'
        ? integrity.task_sequence
        : Number(integrity?.task_sequence);
    const eventSha256 = normalizeTimelineDetailString(integrity?.event_sha256);
    if (!integrity || !Number.isInteger(taskSequence) || !eventSha256 || !/^[0-9a-f]{64}$/.test(eventSha256)) {
        result.violations.push(
            `Required review '${key}' REVIEW_RECORDED reuse telemetry is missing integrity.`
        );
    }
}

function validateReviewerRouting(
    { key, phaseSequence, recordEvent, routingEvent }: RequiredReviewLane,
    timeline: ReviewCycleTimeline,
    result: ReviewSkillEvidenceResult
): void {
    if (recordEvent?.details?.reused_existing_review === true) return;
    if (!routingEvent) {
        result.violations.push(
            `Code-changing task is missing REVIEWER_DELEGATION_ROUTED telemetry for required review '${key}'. ` +
            'Required reviews must record whether delegated fresh-context execution or fallback mode was used.'
        );
        return;
    }
    const executionMode = normalizeTimelineDetailString(
        routingEvent.details?.reviewer_execution_mode ?? routingEvent.details?.reviewerExecutionMode
    );
    if (executionMode && !result.reviewer_execution_modes.includes(executionMode)) {
        result.reviewer_execution_modes.push(executionMode);
    }
    if (executionMode === 'delegated_subagent' && !routingEvent.integrity) {
        result.violations.push(
            `Reviewer routing telemetry for '${key}' is missing integrity in '${timeline.normalizedPath}'. ` +
            'Delegated review provenance must bind to controller-attested routing telemetry.'
        );
    }
    if (phaseSequence != null && routingEvent.sequence < phaseSequence) {
        result.violations.push(
            `Reviewer routing telemetry for '${key}' was emitted before REVIEW_PHASE_STARTED in '${timeline.normalizedPath}'.`
        );
    }
    if (recordEvent && routingEvent.sequence > recordEvent.sequence) {
        result.violations.push(
            `Reviewer routing telemetry for '${key}' was emitted after REVIEW_RECORDED in '${timeline.normalizedPath}'.`
        );
    }
}

/** Selection, reference, record and routing telemetry of one required review, inside the current cycle. */
export function validateReviewLaneTelemetry(
    lane: RequiredReviewLane,
    snapshotCandidates: readonly string[],
    timeline: ReviewCycleTimeline,
    result: ReviewSkillEvidenceResult
): void {
    const candidateSkillIds = snapshotCandidates.length > 0
        ? [...new Set(snapshotCandidates.map((candidate) => String(candidate).trim().toLowerCase()).filter(Boolean))]
        : getReviewSkillCandidates(lane.key);
    if (timeline.reviewPhaseSequence != null && lane.phaseSequence == null) {
        result.violations.push(
            `Task timeline '${timeline.normalizedPath}' is missing REVIEW_PHASE_STARTED for required review '${lane.key}'. ` +
            'Required review skills must be prepared before review gate completion.'
        );
    }
    validateSkillSelection(lane, candidateSkillIds, timeline, result);
    validateSkillReference(lane, candidateSkillIds, timeline, result);
    validateReviewRecord(lane, timeline, result);
    validateReviewerRouting(lane, timeline, result);
}

/** Every review must have started only after the reviews it depends on were recorded in this cycle. */
export function validateUpstreamReviewOrder(
    lanes: readonly RequiredReviewLane[],
    timeline: ReviewCycleTimeline,
    taskId: string,
    requiredReviews: Record<string, unknown>,
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode,
    dependencyGraph: CompiledReviewDependencyGraph | null
): string[] {
    const violations: string[] = [];
    const { events, normalizedPath } = timeline;
    const requiredReviewRecord = normalizeRequiredReviewRecord(requiredReviews);
    let verifiedPreservationTimeline: boolean | undefined;
    const isVerifiedTimeline = () => verifiedPreservationTimeline ??= isMatchingVerifiedTaskTimeline({
        timelinePath: timeline.path, taskId, expectedEvents: events,
        readEvents: () => collectOrderedTimelineEvents(timeline.path, [])
    });
    for (const { key, phaseSequence } of lanes) {
        const upstreamKeys = getRequiredUpstreamReviewsFromRecord(
            key, requiredReviewRecord, reviewExecutionPolicyMode, dependencyGraph
        );
        if (phaseSequence == null) {
            continue;
        }
        for (const upstreamKey of upstreamKeys) {
            const upstreamRecordEvent = lanes.find((lane) => lane.key === upstreamKey)?.recordEvent;
            if (!upstreamRecordEvent) {
                violations.push(
                    `Required review '${key}' cannot start before upstream review '${upstreamKey}' is recorded in '${normalizedPath}'. ` +
                    `Run and record '${upstreamKey}' for the current cycle before launching '${key}'.`
                );
                continue;
            }
            if (timeline.compilePassSequence != null && upstreamRecordEvent.sequence < timeline.compilePassSequence) {
                violations.push(
                    `Required review '${key}' depends on upstream review '${upstreamKey}', but the latest '${upstreamKey}' evidence predates ` +
                    `COMPILE_GATE_PASSED in '${normalizedPath}'. Re-run or reuse '${upstreamKey}' for the current cycle before '${key}'.`
                );
                continue;
            }
            // The same rule required-reviews-check applies (core/review-dependency-graph.ts).
            if (!isDownstreamReviewPhaseOrderValid({
                events, downstreamReviewId: key, upstreamReviewId: upstreamKey, downstreamPhaseSequence: phaseSequence,
                dependencyGraph,
                isVerifiedTimeline,
                compileFloorSequence: resolveReviewCompileFloorSequence(events, timeline.compilePassSequence, key)
            })) {
                violations.push(
                    `Required review '${key}' started before upstream review '${upstreamKey}' completed in '${normalizedPath}'. ` +
                    `Downstream '${key}' review must wait for current-cycle '${upstreamKey}' evidence.`
                );
            }
        }
    }
    return violations;
}
