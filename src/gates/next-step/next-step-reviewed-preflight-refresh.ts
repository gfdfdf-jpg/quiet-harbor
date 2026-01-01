import { isPlainRecord } from '../../core/records';
import { collectOrderedTimelineEvents, type TimelineEventEntry } from '../completion/completion-evidence';
import { buildCompileEvidenceDocsOnlyExtensionReadiness } from '../scope/docs-only-delta-readiness';
import {
    describeReclassificationBoundStop,
    readUnchangedReclassificationReadiness
} from '../scope/unchanged-reclassification';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import {
    buildCycleRestartCommand,
    needsOperatorConfirmation,
    resolveCompileConfigPaths,
    type CoherentCycleArtifacts,
    type CoherentCycleReadiness
} from './next-step-coherent-cycle-restart';

const REVIEWED_CYCLE_BOUNDARIES = [
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'COMPLETION_GATE_FAILED'
];

/**
 * A preflight refreshed after the reviews passed keeps them when it only adds docs or repeats the reviewed
 * classification. Null when it does neither.
 */
export function readReviewedPreflightRefreshReadiness(
    cycle: CoherentCycleArtifacts,
    timelinePath: string,
    events: readonly TimelineEventEntry[],
    latestPreflight: TimelineEventEntry,
    latestBoundaryType: string
): CoherentCycleReadiness | null {
    const { repoRoot, reviewsRoot, taskId, preflightPath } = cycle;
    const preflightPayload = safeReadJson(preflightPath);
    if (!isPlainRecord(preflightPayload) || !REVIEWED_CYCLE_BOUNDARIES.includes(latestBoundaryType)) {
        return null;
    }
    const docsOnlyExtensionReadiness = buildCompileEvidenceDocsOnlyExtensionReadiness(
        repoRoot,
        reviewsRoot,
        taskId,
        preflightPayload
    );
    if (docsOnlyExtensionReadiness) {
        return {
            ready: true,
            reason:
                `Latest preflight was refreshed after ${latestBoundaryType}, but the refreshed scope only adds ordinary docs/closeout files ` +
                'while implementation/test/config domains remain bound to the latest compile evidence. ' +
                docsOnlyExtensionReadiness.reason,
            command: null
        };
    }
    const unchangedReclassification = readUnchangedReclassificationReadiness(preflightPath, events, latestPreflight, taskId);
    if (!unchangedReclassification) {
        return null;
    }
    // Route witnesses keep only the latest boundaries; the rerun bound needs the whole signed history. An unreadable
    // history cannot prove the bound holds, so it stops like a tripped bound (fail closed).
    const fullHistoryErrors: string[] = [];
    const fullHistory = collectOrderedTimelineEvents(timelinePath, fullHistoryErrors);
    const boundDetail = describeReclassificationBoundStop(fullHistory, fullHistoryErrors, taskId);
    if (boundDetail) {
        const requiresOperatorConfirmation = needsOperatorConfirmation(cycle.taskModePath);
        // Another round on the unchanged tree would loop, and a silent restart would drop passed reviews: stop
        // with the cause named and leave the new review cycle to the user.
        return {
            ready: false,
            reason: `Latest PREFLIGHT_CLASSIFIED (seq ${latestPreflight.sequence}) re-records the reviewed classification again, but `
                + `${boundDetail} Rerunning the unchanged cycle does not change that verdict. Fix the violations completion-gate `
                + 'names; the passed reviews stay valid while the tree is unchanged. Restart the cycle with new reviews only after '
                + 'the user approves it.',
            command: buildCycleRestartCommand(cycle, resolveCompileConfigPaths(repoRoot, null), {
                requiresOperatorConfirmation,
                requiresReviewRestartApproval: true
            }),
            reclassificationBoundReached: true
        };
    }
    return {
        ready: true,
        reason: `Latest preflight was refreshed after ${latestBoundaryType}. ${unchangedReclassification.reason}`,
        command: null
    };
}
