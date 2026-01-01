import type {
    FullSuiteValidationInterruptedRunSummary,
    FullSuiteValidationRunMarkerInspection
} from '../../../../gates/full-suite/full-suite-validation-run-marker';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';

export type RunMarkerCleanupStatus = 'CLEARED_DEAD_MARKER' | 'CLEARED_STALE_MARKER';

export type RunMarkerRecoveryStatus =
    | 'MISSING'
    | 'LIVE_GATE'
    | 'STALE_DESCENDANTS'
    | 'STALE_MARKER'
    | 'DEAD_MARKER'
    | 'ANCESTRY_CONFIRMATION_REQUIRED'
    | RunMarkerCleanupStatus
    | 'UNKNOWN_STATE'
    | 'UNVERIFIABLE_PROCESS_STATE'
    | 'REFUSED_LIVE_CLEAR';

export interface RunMarkerRecoveryDecision {
    status: RunMarkerRecoveryStatus;
    action: string;
    exitCode: number;
}

interface ClearRequest {
    requested: boolean;
    operatorConfirmed: boolean;
}

export function hasLiveOrUnknownChildTree(summary: FullSuiteValidationInterruptedRunSummary): boolean {
    return summary.childPid == null
        || summary.childProcessAlive !== false
        || summary.descendantProcessCandidates.length > 0
        || !!summary.processScanWarning
        || !!summary.processCheckWarning;
}

function decideForExitedGate(
    stale: boolean,
    summary: FullSuiteValidationInterruptedRunSummary,
    clear: ClearRequest
): RunMarkerRecoveryDecision {
    if (hasLiveOrUnknownChildTree(summary)) {
        return clear.requested ? {
            status: 'REFUSED_LIVE_CLEAR',
            action: 'Refused to clear the marker while child/descendant process state is live or unknown.',
            exitCode: EXIT_GATE_FAILURE
        } : {
            status: 'STALE_DESCENDANTS',
            action: 'Child or descendant process evidence is live or unknown. Terminate only task-owned processes confirmed by marker, command line, or working-directory evidence before clearing the marker.',
            exitCode: 0
        };
    }
    if (summary.windowsAncestryUnverified && !(clear.requested && clear.operatorConfirmed)) {
        return {
            status: 'ANCESTRY_CONFIRMATION_REQUIRED',
            action: 'Windows parent PIDs cannot prove that all descendants exited. Preserve the marker until the operator verifies that no task-owned process survives and confirms cleanup.',
            exitCode: clear.requested ? EXIT_GATE_FAILURE : 0
        };
    }
    if (!clear.requested) {
        return {
            status: stale ? 'STALE_MARKER' : 'DEAD_MARKER',
            action: stale
                ? 'Stale marker has no live owner, child, or descendant process evidence. Run the printed cleanup command to clear it after preserving this recovery evidence.'
                : 'Dead marker has no live child or descendant process evidence. Run the printed cleanup command to clear it after preserving this recovery evidence.',
            exitCode: 0
        };
    }
    if (!clear.operatorConfirmed) {
        return {
            status: stale ? 'STALE_MARKER' : 'DEAD_MARKER',
            action: `${stale ? 'Stale' : 'Dead'} marker can be cleared, but --operator-confirmed yes is required.`,
            exitCode: EXIT_GATE_FAILURE
        };
    }
    return {
        status: stale ? 'CLEARED_STALE_MARKER' : 'CLEARED_DEAD_MARKER',
        action: stale
            ? 'Stale task-test run marker was cleared after writing recovery evidence; no current-cycle terminal evidence was synthesized.'
            : summary.windowsAncestryUnverified
                ? 'The interrupted task-test run marker was cleared with operator verification of Windows process ownership.'
                : 'Dead task-test run marker was cleared after writing recovery evidence.',
        exitCode: 0
    };
}

export function decideRunMarkerRecovery(
    { state, summary }: Pick<FullSuiteValidationRunMarkerInspection, 'state' | 'summary'>,
    markerStateReason: string,
    preservedCleanupStatus: RunMarkerCleanupStatus | null,
    clear: ClearRequest
): RunMarkerRecoveryDecision {
    if (state === 'MISSING') {
        return {
            status: 'MISSING',
            action: preservedCleanupStatus
                ? `No task-test run marker exists for this task; prior ${preservedCleanupStatus} audit evidence remains preserved. Rerun next-step to continue normal routing.`
                : 'No task-test run marker exists for this task. Rerun next-step to continue normal routing.',
            exitCode: 0
        };
    }
    if (state === 'INVALID' || !summary) {
        return {
            status: 'UNKNOWN_STATE',
            action:
                `The marker cannot be cleared safely because its owner process state is not verifiable: ${markerStateReason} ` +
                'Preserve the recovery artifact and repair or quarantine the marker through operator maintenance.',
            exitCode: EXIT_GATE_FAILURE
        };
    }
    if (summary.gateProcessAlive === null) {
        return {
            status: 'UNVERIFIABLE_PROCESS_STATE',
            action: 'Refused to clear the marker because the recorded gate process state could not be verified safely.',
            exitCode: EXIT_GATE_FAILURE
        };
    }
    if (summary.gateProcessAlive !== false) {
        return clear.requested ? {
            status: 'REFUSED_LIVE_CLEAR',
            action: 'Refused to clear the marker because the recorded gate process is still alive.',
            exitCode: EXIT_GATE_FAILURE
        } : {
            status: 'LIVE_GATE',
            action: 'The gate process is still alive. Wait for terminal task-test evidence or inspect task-owned processes only.',
            exitCode: 0
        };
    }
    return decideForExitedGate(state === 'STALE', summary, clear);
}
