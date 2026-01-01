import * as path from 'node:path';

import { detectSourceCheckoutRuntimeStaleness } from '../../validators/workspace-layout';
import { resolveReviewsRoot } from '../task-audit/task-audit-summary-collectors';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type {
    NextStepArtifactState,
    NextStepOptionalSkillSelectionSummary,
    NextStepResult,
    NextStepReviewSummary
} from './next-step';
import { buildNavigatorCommand, quoteCommandValue, toRepoDisplayPath } from './next-step-command-formatters';
import { createNextStepEffectPlanner, type NextStepEffectController } from './next-step-effects';
import { fileHandoffNotices } from './next-step-file-handoff';
import { readNavigatedCycle, type NavigatedCycle } from './next-step-navigated-cycle';
import { readNavigatedTask, type NavigatedTask } from './next-step-navigated-task';
import { isGatePassed, readNavigationAudit, type NavigationAudit } from './next-step-navigation-audit';
import { buildOptionalSkillSelectionSummary } from './next-step-optional-skill-selection';
import { buildNextStepQualityChecklistSummary } from './next-step-quality-checklist-readiness';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    buildUnavailableReadinessResult,
    filterNotRequiredCoreMissingArtifacts,
    readCoreArtifactStates
} from './next-step-result-builder';
import { scheduleReviewContextRecovery, type ReviewContextRecovery } from './next-step-review-context-recovery';
import { buildNextStepReviewSummary, summarizeReviewFindingPolicy } from './next-step-review-summary';
import { createRouteResultBuilder, type RouteResultBuilder } from './next-step-route-results';
import { createGroupedEntryBlockReader } from './next-step-task-admission';
import { scheduleTaskModeRestore } from './next-step-task-mode-entry-recovery';
import { buildNextStepTaskStartGuidance } from './next-step-task-start-guidance';

/** Everything this invocation reads before its first decision, and the answer it prints around the decided step. */
export interface NavigationState {
    navigatorCommand: string;
    task: NavigatedTask;
    audit: NavigationAudit;
    cycle: NavigatedCycle;
    contextRecovery: ReviewContextRecovery;
    /** The entry artifact is put back first; until then every reading of the entry is unreliable. */
    taskModeRestoreScheduled: boolean;
    readGroupedEntryBlock: ReturnType<typeof createGroupedEntryBlockReader>;
    optionalSkillSelection: NextStepOptionalSkillSelectionSummary | null;
    reviewSummary: NextStepReviewSummary;
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    results: RouteResultBuilder;
    /** Printed with the answer; a phase adds the advice it found before its route is answered. */
    warnings: string[];
}

export function readNavigationState(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    workspaceRequest: WorkspaceSnapshotRequest | undefined,
    onCloseoutCandidate: (() => void) | undefined
): NavigationState | { unavailable: NextStepResult } {
    const { repoRoot, taskId, cliPrefix, reviewsRoot, preflight } = context;
    const navigatorCommand = buildNavigatorCommand(cliPrefix, taskId)
        + (path.relative(resolveReviewsRoot(repoRoot), reviewsRoot)
            ? ` --reviews-root ${quoteCommandValue(toRepoDisplayPath(repoRoot, reviewsRoot))}` : '');
    const task = readNavigatedTask(context);
    const { taskEntry } = task;
    const findingPolicy = summarizeReviewFindingPolicy(context);
    const optionalSkillSelection = buildOptionalSkillSelectionSummary(
        repoRoot, cliPrefix, taskId, preflight, taskEntry?.title || null
    );
    const presentation = {
        taskId, navigatorCommand, profile: task.profile, markdownWorkingPlan: task.markdownWorkingPlan, optionalSkillSelection
    };
    const audit = readNavigationAudit(context, effects, task, workspaceRequest);
    if ('unavailable' in audit) {
        return { unavailable: buildUnavailableReadinessResult(context, presentation, findingPolicy, audit.unavailable) };
    }
    const { summary } = audit;
    const completionGatePassed = isGatePassed(summary, 'completion-gate');
    if (completionGatePassed) {
        // Presentation may prefetch read-only advisory data while navigation continues.
        // Only the final authenticated decision can authorize displaying that data.
        try { onCloseoutCandidate?.(); } catch { /* Advisory failures cannot change task routing. */ }
    }
    // Effects planned without the pinned policy would act on a wrong state: only the restore runs, then navigation repeats.
    const taskModeRestoreScheduled = !completionGatePassed && scheduleTaskModeRestore(context, effects);
    const cycleEffects = taskModeRestoreScheduled ? createNextStepEffectPlanner() : effects;
    const cycle = readNavigatedCycle(context, cycleEffects, task, audit);
    const { reviews, projectMemory, taskTests: { settings, exemption } } = cycle;
    const reviewSummary = buildNextStepReviewSummary(context, reviews, {
        source: cycle.reviewPolicySource, findings: findingPolicy, scopeCategory: summary.scope_category
    });
    const { present: presentArtifacts, missing } = readCoreArtifactStates(context, projectMemory.requiredArtifactPath);
    const missingArtifacts = filterNotRequiredCoreMissingArtifacts(missing, {
        fullSuiteRequired: settings.config.enabled && !exemption.applies,
        compileGateRequired: summary.gates.some((gate) => gate.gate === 'compile-gate'),
        completionGatePassed
    });
    const sourceRuntimeStaleness = detectSourceCheckoutRuntimeStaleness(repoRoot);
    const contextRecovery = scheduleReviewContextRecovery(
        context, cycleEffects, isGatePassed(summary, 'review-phase') ? reviews.lanes.reviewStates : []
    );
    contextRecovery.scheduled ||= taskModeRestoreScheduled;
    const warnings = fileHandoffNotices(context, task.taskEntries);
    const readGroupedEntryBlock = createGroupedEntryBlockReader(context, task);
    const results = createRouteResultBuilder(context, {
        ...presentation,
        missingArtifacts,
        presentArtifacts,
        fullSuite: cycle.taskTestSummary,
        review: reviewSummary,
        taskStartGuidance: buildNextStepTaskStartGuidance({ optionalSkillSelection, preflight }),
        qualityChecklist: cycle.checklist ? buildNextStepQualityChecklistSummary(cycle.checklist) : null,
        warnings,
        sourceRuntimeStaleness
    }, { task, summary, projectMemory, readGroupedEntryBlock });
    return {
        navigatorCommand, task, audit, cycle, contextRecovery, taskModeRestoreScheduled, readGroupedEntryBlock, optionalSkillSelection, reviewSummary,
        missingArtifacts, presentArtifacts, results, warnings
    };
}
