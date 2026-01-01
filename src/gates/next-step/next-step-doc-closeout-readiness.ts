import type { TimelineEventEntry } from '../completion/completion-evidence';
import { isValidatedCompletionFinalizationFailure } from '../completion/completion-finalization-retry';
import {
    docImpactClaimsProjectMemoryEvidence,
    findLatestFullSuiteResult,
    getDocImpactProjectMemoryClaimConflicts
} from '../completion/completion-project-memory';
import { getLatestPrePreflightCycleAnchor, isTaskEntryRulePackLoadedEvent } from '../preflight/pre-preflight-cycle-anchor';
import { PROJECT_MEMORY_IMPACT_ASSESSED_EVENT } from '../project-memory-impact/project-memory-impact';
import {
    collectCloseoutTimelineEvents,
    readPassedDocImpactArtifact,
    type NextStepCloseoutTimelineSnapshot
} from './next-step-doc-closeout-readiness-evidence';
import { findLatestTimelineEvent } from './next-step-timeline-readers';

export {
    readNextStepCloseoutTimelineSnapshot,
    type NextStepCloseoutTimelineSnapshot
} from './next-step-doc-closeout-readiness-evidence';
export {
    buildDocImpactCommandPlan,
    buildDocImpactCompatibilityHint,
    getPreflightChangedFiles,
    type DocImpactCommandPlan
} from './next-step-doc-impact-command';
export { buildProjectMemoryNextStepSummary, type NextStepProjectMemorySummary } from './next-step-project-memory-summary';
export { buildStaleCompletionFailureDocCloseoutAllowance } from './next-step-doc-closeout-readiness-stale-completion';

export interface PreflightCycleReadiness {
    ready: boolean;
    reason: string;
}

export interface PreflightCycleReadinessOptions {
    allowStaleCompletionFailureForDocCloseout?: boolean;
    staleCompletionFailureDocCloseoutReason?: string;
    timelineSnapshot?: NextStepCloseoutTimelineSnapshot;
}

/**
 * Project-memory claims of the passed doc-impact record that the current project-memory-impact status contradicts.
 * Completion rejects the same conflicts, so next-step routes them back to doc-impact-gate instead of completion.
 */
export function readDocImpactProjectMemoryClaimConflicts(
    docImpactPath: string | null | undefined,
    recordedProjectMemoryStatus: string | null
): string[] {
    const docImpact = readPassedDocImpactArtifact(docImpactPath);
    return docImpact && recordedProjectMemoryStatus
        ? getDocImpactProjectMemoryClaimConflicts(docImpact, recordedProjectMemoryStatus)
        : [];
}

export function isProjectMemoryEvidenceCurrentForCloseout(input: {
    eventsRoot: string;
    taskId: string;
    docImpactPath: string;
    evidenceCurrent: boolean;
    fullSuiteValidationEnabled?: boolean;
    timelineSnapshot?: NextStepCloseoutTimelineSnapshot;
}): boolean {
    if (!input.evidenceCurrent) {
        return false;
    }
    const docImpact = readPassedDocImpactArtifact(input.docImpactPath);
    const requiresDocOrder = Boolean(docImpact && !docImpactClaimsProjectMemoryEvidence(docImpact));
    const events = collectCloseoutTimelineEvents(
        input.eventsRoot,
        input.taskId,
        input.timelineSnapshot
    );
    // Completion refuses a memory assessment older than the latest task test result, for example after an evidence-only
    // restart reran compile and the tests behind a passed review gate.
    const latestProjectMemoryImpact = findLatestTimelineEvent(events, PROJECT_MEMORY_IMPACT_ASSESSED_EVENT);
    if (!latestProjectMemoryImpact) return false;
    if (input.fullSuiteValidationEnabled) {
        const latestFullSuite = findLatestFullSuiteResult(events);
        const outdated = latestFullSuite
            ? latestProjectMemoryImpact.sequence <= latestFullSuite.sequence
            : findLatestTimelineEvent(events, 'REVIEW_CYCLE_RESTARTED')?.details?.detection_source === 'review_evidence_only';
        if (outdated) return false;
    }
    if (!requiresDocOrder) return true;
    const latestDocImpact = findLatestTimelineEvent(
        events,
        'DOC_IMPACT_ASSESSED'
    );
    return !latestDocImpact
        || latestProjectMemoryImpact.sequence > latestDocImpact.sequence;
}

/**
 * The project-memory answer a passed doc-impact record leaves out although the current project-memory record already
 * gives it. Only that omission makes the record too old for closeout, so repeating project-memory-impact is not needed.
 */
export function readMissingDocImpactProjectMemoryAnswer(
    input: Parameters<typeof isProjectMemoryEvidenceCurrentForCloseout>[0],
    recordedStatus: string | null
): string | null {
    const answer = recordedStatus === 'NO_UPDATE_NEEDED' ? '--project-memory-update-not-needed true'
        : recordedStatus === 'UPDATED' ? '--project-memory-updated true' : null;
    return answer && !isProjectMemoryEvidenceCurrentForCloseout(input)
        && isProjectMemoryEvidenceCurrentForCloseout({ ...input, docImpactPath: '' }) ? answer : null;
}

/**
 * A rule reload after the reviewed classification can require fresh runtime diagnostics. Completion still
 * checks those fresh files and the ordered sequence through review, as well as the current preflight binding.
 * A compile after them starts a new cycle, which completion accepts only with a classification of its own.
 */
function areDiagnosticsRefreshedAfterReview(
    events: readonly TimelineEventEntry[],
    latestPreflight: TimelineEventEntry,
    latestShellSmoke: TimelineEventEntry
): boolean {
    const reviewPass = findLatestTimelineEvent(events, entry =>
        entry.event_type === 'REVIEW_GATE_PASSED' || entry.event_type === 'REVIEW_GATE_PASSED_WITH_OVERRIDE');
    const anchor = getLatestPrePreflightCycleAnchor(events);
    const handshake = findLatestTimelineEvent(events, 'HANDSHAKE_DIAGNOSTICS_RECORDED');
    return Boolean(reviewPass?.integrity && reviewPass.sequence > latestPreflight.sequence
        && anchor?.integrity && isTaskEntryRulePackLoadedEvent(anchor) && anchor.sequence > reviewPass.sequence
        && handshake?.integrity && handshake.outcome === 'PASS' && handshake.sequence > anchor.sequence
        && latestShellSmoke.integrity && latestShellSmoke.outcome === 'PASS' && latestShellSmoke.sequence > handshake.sequence
        && !events.some(entry => entry.event_type === 'COMPILE_GATE_PASSED' && entry.sequence > latestShellSmoke.sequence));
}

export function readPreflightCycleReadiness(
    eventsRoot: string,
    taskId: string,
    options: PreflightCycleReadinessOptions = {}
): PreflightCycleReadiness {
    const events = collectCloseoutTimelineEvents(eventsRoot, taskId, options.timelineSnapshot);
    if (events.length === 0) {
        return {
            ready: true,
            reason: 'Timeline ordering could not be checked by next-step; downstream gates will report timeline integrity.'
        };
    }

    const latestPreflight = findLatestTimelineEvent(
        events,
        'PREFLIGHT_CLASSIFIED'
    );
    if (!latestPreflight) {
        return {
            ready: true,
            reason: 'No PREFLIGHT_CLASSIFIED event exists yet.'
        };
    }

    const latestTaskMode = findLatestTimelineEvent(
        events,
        'TASK_MODE_ENTERED'
    );
    if (latestTaskMode && latestPreflight.sequence < latestTaskMode.sequence) {
        return {
            ready: false,
            reason: `Preflight evidence is older than the latest TASK_MODE_ENTERED event (preflight seq ${latestPreflight.sequence}, task-mode seq ${latestTaskMode.sequence}). Refresh classify-change for the current task-mode cycle.`
        };
    }

    const latestShellSmoke = findLatestTimelineEvent(
        events,
        'SHELL_SMOKE_PREFLIGHT_RECORDED'
    );
    if (latestShellSmoke && latestPreflight.sequence < latestShellSmoke.sequence
        && !areDiagnosticsRefreshedAfterReview(events, latestPreflight, latestShellSmoke)) {
        return {
            ready: false,
            reason: `Preflight evidence is older than the latest SHELL_SMOKE_PREFLIGHT_RECORDED event (preflight seq ${latestPreflight.sequence}, shell-smoke seq ${latestShellSmoke.sequence}). Refresh classify-change before compile/review/completion.`
        };
    }

    const latestCompletionFailure = findLatestTimelineEvent(
        events,
        'COMPLETION_GATE_FAILED'
    );
    if (
        latestCompletionFailure
        && latestPreflight.sequence < latestCompletionFailure.sequence
        && !isValidatedCompletionFinalizationFailure(latestCompletionFailure)
    ) {
        if (options.allowStaleCompletionFailureForDocCloseout) {
            return {
                ready: true,
                reason:
                    `Preflight evidence predates latest COMPLETION_GATE_FAILED (preflight seq ${latestPreflight.sequence}, completion failure seq ${latestCompletionFailure.sequence}), ` +
                    `but the closeout lane remains current because ${options.staleCompletionFailureDocCloseoutReason || 'only ordinary documentation closeout evidence changed'}.`
            };
        }
        return {
            ready: false,
            reason: `Preflight evidence is older than the latest COMPLETION_GATE_FAILED event (preflight seq ${latestPreflight.sequence}, completion failure seq ${latestCompletionFailure.sequence}). Refresh classify-change for the resumed cycle.`
        };
    }

    return {
        ready: true,
        reason: 'Preflight evidence is current for the latest startup cycle.'
    };
}
