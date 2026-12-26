import * as fs from 'node:fs';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { computeTaskPlanDigest, isApprovedPlan, validateTaskPlan } from '../../../../schemas/task-plan';

export function normalizePortablePathList(paths: readonly string[] | null | undefined): string[] {
    return [...new Set((Array.isArray(paths) ? paths : [])
        .map((entry) => String(entry || '').replace(/\\/g, '/').trim())
        .filter(Boolean))]
        .sort();
}

export function pathScopeContainsAll(scopePaths: readonly string[], changedPaths: readonly string[]): boolean {
    if (changedPaths.length === 0) {
        return true;
    }
    const scope = new Set(normalizePortablePathList(scopePaths));
    return normalizePortablePathList(changedPaths).every((entry) => scope.has(entry));
}

/** The task-mode-bound plan when it is approved, for this task and unchanged since entry; otherwise null. */
export function readApprovedTaskPlan(
    repoRoot: string,
    taskId: string,
    taskModeEvidence: ReturnType<typeof getTaskModeEvidence>
): ReturnType<typeof validateTaskPlan> | null {
    const planMetadata = taskModeEvidence.plan;
    if (!planMetadata?.plan_path || !planMetadata.plan_sha256) {
        return null;
    }
    try {
        const planFilePath = gateHelpers.resolvePathInsideRepo(planMetadata.plan_path, repoRoot, { allowMissing: false });
        if (!planFilePath || !fs.existsSync(planFilePath) || !fs.statSync(planFilePath).isFile()) {
            return null;
        }
        const validatedPlan = validateTaskPlan(JSON.parse(fs.readFileSync(planFilePath, 'utf8')));
        if (validatedPlan.task_id !== taskId || !isApprovedPlan(validatedPlan)) {
            return null;
        }
        return computeTaskPlanDigest(validatedPlan) === planMetadata.plan_sha256 ? validatedPlan : null;
    } catch {
        return null;
    }
}
