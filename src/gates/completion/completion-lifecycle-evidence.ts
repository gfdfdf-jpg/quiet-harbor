import { normalizePath } from '../shared/helpers';
import { detectCodeChanged, preflightRequiresAnyReview } from '../preflight';
import { withoutUnchangedReclassifications } from '../scope/unchanged-reclassification';
import type { NoOpEvidenceResult } from '../task-mode/no-op';
import { collectOrderedTimelineEvents, eventMatchesStage, type TimelineEventEntry } from './completion-evidence';
import { validateStageSequence, type StageSequenceEvidence } from './completion-verdict-stage-sequence';
import { validateZeroDiffCompletionEvidence, type ZeroDiffCompletionEvidence } from './completion-verdict-zero-diff';

export interface CompletionLifecycleEvidence {
    orderedEvents: TimelineEventEntry[];
    codeChanged: boolean;
    zeroDiffEvidence: ZeroDiffCompletionEvidence;
    stageSequence: StageSequenceEvidence;
    violations: string[];
}

function missingLifecycleEventViolations(
    orderedEvents: readonly TimelineEventEntry[],
    timelinePath: string,
    reviewRecordedRequired: boolean,
    compileGateRequired: boolean
): string[] {
    const requiredEvents: Array<[stage: string, required: boolean, guidance?: string]> = [
        ['TASK_MODE_ENTERED', true],
        ['RULE_PACK_LOADED', true],
        ['HANDSHAKE_DIAGNOSTICS_RECORDED', true, ' Run handshake-diagnostics before preflight.'],
        ['SHELL_SMOKE_PREFLIGHT_RECORDED', true, ' Run shell-smoke-preflight before preflight.'],
        ['COMPILE_GATE_PASSED', compileGateRequired],
        ['REVIEW_PHASE_STARTED', reviewRecordedRequired],
        ['REVIEW_GATE_PASSED', true]
    ];
    return requiredEvents
        .filter(([stage, required]) => required && !orderedEvents.some((entry) => eventMatchesStage(entry, stage)))
        .map(([stage, , guidance]) => `Task timeline '${normalizePath(timelinePath)}' is missing ${stage}.${guidance || ''}`);
}

/** Read the task timeline once and check that it proves one complete, ordered execution cycle. */
export function validateCompletionLifecycle(input: {
    repoRoot: string;
    taskId: string;
    timelinePath: string;
    preflight: Record<string, unknown> | null;
    taskSummary: string | null;
    noOpEvidence: NoOpEvidenceResult;
    compileGateRequired: boolean;
}): CompletionLifecycleEvidence {
    const { taskId, timelinePath, preflight, compileGateRequired } = input;
    const violations: string[] = [];
    const orderedEvents = collectOrderedTimelineEvents(timelinePath, violations);
    const codeChanged = detectCodeChanged(preflight, input.repoRoot);
    const reviewRecordedRequired = preflightRequiresAnyReview(preflight);
    violations.push(...missingLifecycleEventViolations(
        orderedEvents,
        timelinePath,
        reviewRecordedRequired,
        compileGateRequired
    ));

    const zeroDiffEvidence = validateZeroDiffCompletionEvidence(
        preflight,
        taskId,
        input.taskSummary,
        input.noOpEvidence
    );
    violations.push(...zeroDiffEvidence.violations);

    // A reclassification that only re-records the reviewed classification opens no execution cycle; the reviewed
    // classification stays the cycle's PREFLIGHT_CLASSIFIED stage. Any real change keeps the strict sequence.
    const stageSequence = validateStageSequence(
        withoutUnchangedReclassifications(orderedEvents, taskId),
        codeChanged,
        timelinePath,
        reviewRecordedRequired,
        compileGateRequired
    );
    violations.push(...stageSequence.violations);
    return { orderedEvents, codeChanged, zeroDiffEvidence, stageSequence, violations };
}
