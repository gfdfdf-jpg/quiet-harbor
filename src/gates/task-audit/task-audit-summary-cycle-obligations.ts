import * as fs from 'node:fs';
import * as path from 'node:path';
import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { inspectTaskEventFile, signedTaskHistoryEvents } from '../../gate-runtime/task-events';
import { navigationEventSequence, navigationLatestEvent, navigationQueryForEvents } from '../../gate-runtime/timeline/task-navigation-query';
import { createProjectMemoryImpactLifecycleReader, PROJECT_MEMORY_IMPACT_ASSESSED_EVENT } from '../project-memory-impact';
import { getReviewHistoryIntegrityViolations } from '../review-attempts/review-history-integrity';
import type { BlockerEntry } from './task-audit-summary-collectors';
import { hasCompletionPassEvent, type AuditedCycle } from './task-audit-summary-cycle';
import { buildLifecycleGateOutcomes, getLifecycleGates, hasCurrentCycleProjectMemoryImpactEvent,
    type TaskAuditEvent } from './task-audit-summary-lifecycle';
import { buildOrchestratorDefectCaptureSummary } from './task-audit-summary-orchestrator-defects';

/** Project memory is due until completion passes, and afterwards only for a cycle that recorded its own assessment. */
export function resolveProjectMemoryObligation(repoRoot: string, reviewsRoot: string, taskId: string, cycle: AuditedCycle) {
    const artifact = createProjectMemoryImpactLifecycleReader({
        repoRoot, taskId, preflightPath: path.join(reviewsRoot, `${taskId}-preflight.json`)
    });
    const assessedInCycle = hasCurrentCycleProjectMemoryImpactEvent(cycle.lifecycleEvents, cycle.currentCycle, repoRoot);
    const completionPassRecorded = hasCompletionPassEvent(cycle.lifecycleEvents);
    return { artifact, completionPassRecorded,
        requiredForCycle: artifact.required && (!completionPassRecorded || assessedInCycle) };
}

export type ProjectMemoryObligation = ReturnType<typeof resolveProjectMemoryObligation>;

const REOPENING_EVENTS = ['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'];

/** The project-memory assessment behind the latest completion; null once the task was entered or reset again. */
export function findFinishedMemoryAssessment(events: readonly TaskAuditEvent[]): unknown {
    const query = navigationQueryForEvents(events);
    const completion = query?.ordered ? navigationLatestEvent(query, 'COMPLETION_GATE_PASSED', true) : null;
    const assessment = query?.ordered ? navigationLatestEvent(query, PROJECT_MEMORY_IMPACT_ASSESSED_EVENT, true) : null;
    if (query && completion && assessment && navigationEventSequence(assessment) < navigationEventSequence(completion)) {
        const reopened = REOPENING_EVENTS.map(type => navigationLatestEvent(query, type, true))
            .some(event => event && navigationEventSequence(event) > navigationEventSequence(assessment));
        return reopened ? null : assessment.details;
    }
    let finished = false;
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:task-audit-summary:finished-memory-assessment');
        const { event_type: type, details } = events[index];
        if (finished && type === PROJECT_MEMORY_IMPACT_ASSESSED_EVENT) return details;
        if (type === 'COMPLETION_GATE_PASSED') finished = true;
        else if (REOPENING_EVENTS.includes(String(type))) return null;
    }
    return null;
}

function readTimelineIntegrityStatus(taskEventFile: string, taskId: string): string {
    if (!fs.existsSync(taskEventFile) || !fs.statSync(taskEventFile).isFile()) return 'MISSING';
    try {
        return inspectTaskEventFile(taskEventFile, taskId).status;
    } catch {
        return 'ERROR';
    }
}

/** Blockers the timeline alone proves, together with the defect records read from it. */
function inspectTimelineObligations(options: {
    repoRoot: string; reviewsRoot: string; taskId: string; events: TaskAuditEvent[]; noOp: AuditedCycle['noOp'];
    integrityStatus: string; inspectReviewHistory: boolean;
}) {
    const { repoRoot, reviewsRoot, taskId, events, noOp, integrityStatus } = options;
    const blockers: BlockerEntry[] = [], lostSupersededReviews: string[] = [];
    if (options.inspectReviewHistory && ['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(integrityStatus)) {
        blockers.push(...getReviewHistoryIntegrityViolations({ repoRoot, reviewsRoot, taskId, timelineEvents: events, includeSuperseded: true,
            onSupersededLoss: loss => lostSupersededReviews.push(loss) })
            .map(reason => ({ gate: 'review-history-integrity', reason })));
    }
    if (noOp && !noOp.eventSha256) {
        blockers.push({
            gate: 'record-no-op',
            reason: 'Current audited no-op evidence has no matching NO_OP_RECORDED event in the active completed task cycle.'
        });
    }
    // An unsigned legacy prefix authenticates nothing: its defect records neither block nor bind follow-ups.
    const legacyPrefixed = integrityStatus === 'PASS_WITH_LEGACY_PREFIX';
    const orchestratorDefectCapture = buildOrchestratorDefectCaptureSummary({
        repoRoot,
        taskId,
        events: legacyPrefixed ? signedTaskHistoryEvents(events) : events
    });
    if (orchestratorDefectCapture.status === 'INVALID') {
        blockers.push({
            gate: 'orchestrator-defect-capture',
            reason:
                'An acknowledged orchestrator defect lacks durable TASK.md capture: '
                + orchestratorDefectCapture.violations.join(' | ')
        });
    }
    return { blockers, orchestratorDefectCapture, lostSupersededReviews };
}

/** Gate outcomes of the audited cycle and the blockers its timeline proves. */
export function evaluateLifecycle(options: {
    repoRoot: string; reviewsRoot: string; taskId: string; taskEventFile: string; events: TaskAuditEvent[]; cycle: AuditedCycle;
    fullSuiteRequired: boolean; projectMemoryRequired: boolean; inspectReviewHistory: boolean;
}) {
    const { repoRoot, reviewsRoot, taskId, events } = options;
    const { currentCycle, lifecycleEvents, noOp } = options.cycle;
    const integrityStatus = readTimelineIntegrityStatus(options.taskEventFile, taskId);
    const outcomes = buildLifecycleGateOutcomes(
        getLifecycleGates(options.fullSuiteRequired, options.projectMemoryRequired, !noOp),
        lifecycleEvents,
        currentCycle,
        repoRoot
    );
    const gates = countNextStepArrayCopy('visit:task-audit-summary:copy:516', [...outcomes.gates]);
    const blockers = countNextStepArrayCopy('visit:task-audit-summary:copy:517', [...outcomes.blockers]);
    const obligations = inspectTimelineObligations({ repoRoot, reviewsRoot, taskId, events, noOp, integrityStatus,
        inspectReviewHistory: options.inspectReviewHistory });
    blockers.push(...obligations.blockers);
    return {
        integrityStatus,
        gates,
        blockers,
        orchestratorDefectCapture: obligations.orchestratorDefectCapture,
        lostSupersededReviews: obligations.lostSupersededReviews,
        completionPassed: gates.some((g) => (countNextStepWork('visit:task-audit-summary:575'), g.gate === 'completion-gate' && g.status === 'PASS'))
    };
}
