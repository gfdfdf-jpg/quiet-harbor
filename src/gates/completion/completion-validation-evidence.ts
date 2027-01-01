import { baselineCheckCompletionViolations } from '../full-suite/baseline-checks';
import { recordedOutOfScopeFollowUpViolations } from '../full-suite/recorded-out-of-scope-follow-ups';
import { getProjectMemoryImpactLifecycleEvidence } from '../project-memory-impact';
import type { TaskModeEvidenceResult } from '../task-mode';
import { findLatestTimelineEvent, type TimelineEventEntry } from './completion-evidence';
import { validateCompletionTaskTests } from './completion-full-suite-evidence';
import type { resolveCompletionTaskTestPolicy } from './completion-policy';
import { validateProjectMemoryImpactForCompletion } from './completion-project-memory';
import type { validatePreflightForCompletion } from './completion-verdict-preflight';

/** What must be recorded after the compile pass: declared checks, the task test and the project-memory assessment. */
export function validateCompletionValidationEvidence(input: {
    repoRoot: string;
    validatedPreflight: ReturnType<typeof validatePreflightForCompletion>;
    reviewsRoot: string;
    timelinePath: string;
    orderedEvents: readonly TimelineEventEntry[];
    compileGateRequired: boolean;
    taskTestPolicy: ReturnType<typeof resolveCompletionTaskTestPolicy>;
    taskPlan: TaskModeEvidenceResult['plan'];
    docImpactEvidence: Record<string, unknown> | null;
}) {
    const { repoRoot, validatedPreflight, reviewsRoot, timelinePath, orderedEvents, taskTestPolicy } = input;
    const taskId = validatedPreflight.resolved_task_id || '';
    const preflightPath = validatedPreflight.preflight_path;
    const violations: string[] = [];
    violations.push(...recordedOutOfScopeFollowUpViolations(repoRoot, taskId));
    // An audited zero-diff no-op task has no compile pass, so its declared checks are never evaluated.
    if (input.compileGateRequired) violations.push(...baselineCheckCompletionViolations(repoRoot, taskId));

    const fullSuiteValidation = validateCompletionTaskTests({
        enabled: taskTestPolicy.enabled,
        required: taskTestPolicy.required,
        reviewsRoot,
        taskId: taskId.trim(),
        repoRoot,
        timelinePath,
        orderedEvents,
        expectedPreflightPath: preflightPath,
        expectedPreflightSha256: validatedPreflight.preflight_hash || '',
        expectedCompileGateTimestamp: findLatestTimelineEvent(
            orderedEvents, (entry) => entry.event_type === 'COMPILE_GATE_PASSED'
        )?.timestamp_utc ?? null,
        expectedCommand: taskTestPolicy.command,
        fullSuiteNotRequiredForDocsOnly: taskTestPolicy.notRequiredForDocsOnly,
        errors: violations
    }, taskTestPolicy.selection, {
        taskPlan: input.taskPlan, preflightPath, preflightSha256: validatedPreflight.preflight_hash
    });

    const projectMemoryImpact = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId, preflightPath });
    violations.push(...validateProjectMemoryImpactForCompletion({
        evidence: projectMemoryImpact,
        orderedEvents,
        fullSuiteValidationEnabled: taskTestPolicy.required,
        timelinePath,
        docImpactEvidence: input.docImpactEvidence
    }));
    return { fullSuiteValidation, projectMemoryImpact, violations };
}
