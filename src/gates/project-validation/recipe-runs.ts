import { freezeValidationRecipe } from './authority';
import { latestValidationRecipeAttempt, readValidationEvents } from './attempt-evidence';
import { findRunningValidationCheck, isValidationLockOwnerGone, type RunningValidationCheck } from './execution-lock';
import { countValidationRecipeRuns } from './execution';
import { isValidationAttemptEvaluable } from './result-evaluation';

/** What the next run of a recipe can still do. It decides navigation only and accepts no evidence. */
export interface ValidationRecipeRuns {
    /** Nothing executes the unfinished attempt any more. False when that is not certain. */
    ownerGone: boolean;
    /** The owner ended, but the check it started still runs. */
    runningCheck?: RunningValidationCheck;
    /** Recipes whose approved attempts are used up: another run is refused. */
    exhausted: Array<{ recipeId: string; used: number; limit: number }>;
}

/**
 * The finished current run whose owner ended before recording the result: it is evaluated instead of repeated.
 * Retained evidence that cannot be evaluated is not offered, so the recipe runs again.
 */
export function findUnevaluatedRecipeRun(options: {
    repoRoot: string; taskId: string; recipeId: string; expectedFailure: boolean; events?: ReturnType<typeof readValidationEvents>;
}): string | null {
    const { repoRoot, taskId, recipeId } = options;
    const latest = latestValidationRecipeAttempt(options.events ?? readValidationEvents(repoRoot, taskId), recipeId);
    if (latest?.event_type !== 'PROJECT_VALIDATION_COMPLETED') return null;
    const attemptId = String(latest.details?.attempt_id);
    return isValidationAttemptEvaluable({ repoRoot, taskId, attemptId, expectedFailure: options.expectedFailure }) ? attemptId : null;
}

export function readValidationRecipeRuns(options: {
    repoRoot: string; taskId: string; recipeIds: readonly string[]; expectedFailure?: boolean;
}): ValidationRecipeRuns | undefined {
    const { repoRoot, taskId, recipeIds, expectedFailure = false } = options;
    if (!recipeIds.length) return undefined;
    try {
        // An owner holds the lock from before its start event until after its completion event, so the lock is read first.
        const lockOwnerGone = isValidationLockOwnerGone(repoRoot, taskId);
        const events = readValidationEvents(repoRoot, taskId);
        const runningCheck = lockOwnerGone ? findRunningValidationCheck(repoRoot, taskId, events) : null;
        const ownerGone = lockOwnerGone && !runningCheck;
        const exhausted = recipeIds.flatMap(recipeId => {
            const used = countValidationRecipeRuns(events, recipeId);
            const limit = freezeValidationRecipe(repoRoot, taskId, recipeId).recipe.max_attempts;
            // The last approved run may still succeed while it runs, and a finished one only waits for its evaluation.
            const open = () => !ownerGone && latestValidationRecipeAttempt(events, recipeId)?.event_type === 'PROJECT_VALIDATION_STARTED'
                || findUnevaluatedRecipeRun({ repoRoot, taskId, recipeId, expectedFailure, events }) !== null;
            return used >= limit && !open() ? [{ recipeId, used, limit }] : [];
        });
        return { ownerGone, ...(runningCheck ? { runningCheck } : {}), exhausted };
    } catch { return undefined; } // Unreadable facts never report a gone owner or a used-up budget.
}
