import * as fs from 'node:fs';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import {
    validateTaskPlan,
    computeTaskPlanDigest,
    isApprovedPlan,
    detectPlanDrift,
    type PlanDriftResult,
    type TaskPlan
} from '../../../../schemas/task-plan';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { coversApprovedPlanDrift } from '../task-mode/task-mode-coherent-scope-timeline';
import { getErrorMessage } from './gate-flow-helpers';

type TaskModeEvidence = ReturnType<typeof getTaskModeEvidence>;

function loadApprovedPlan(
    repoRoot: string,
    taskId: string,
    attachment: NonNullable<TaskModeEvidence['plan']>
): { plan: TaskPlan; error: null } | { plan: null; error: string } {
    const rejected = (error: string) => ({ plan: null, error });
    try {
        const planFilePath = gateHelpers.resolvePathInsideRepo(attachment.plan_path, repoRoot, { allowMissing: false });
        if (!planFilePath || !fs.existsSync(planFilePath) || !fs.statSync(planFilePath).isFile()) {
            return rejected(`Plan artifact not found at '${attachment.plan_path}'. Replan the task or remove plan metadata.`);
        }
        const plan = validateTaskPlan(JSON.parse(fs.readFileSync(planFilePath, 'utf8')));
        if (plan.task_id !== taskId) {
            return rejected(`Plan task_id '${plan.task_id}' does not match task '${taskId}'.`);
        }
        if (!isApprovedPlan(plan)) {
            return rejected(`Plan status is '${plan.status}'; only approved plans enforce drift detection.`);
        }
        const digest = computeTaskPlanDigest(plan);
        if (attachment.plan_sha256 && digest !== attachment.plan_sha256) {
            return rejected(`Plan integrity mismatch: task-mode sha256='${attachment.plan_sha256}' vs current='${digest}'. Plan may have been edited after approval.`);
        }
        return { plan, error: null };
    } catch (planError: unknown) {
        return rejected(`Plan load/parse failed: ${getErrorMessage(planError)}. Replan the task or remove plan metadata.`);
    }
}

/**
 * Compares the changed files with the plan attached to the task and returns the reason to stop, if any.
 * The first comparison is recorded before the timeline lookup, which can throw.
 */
export function evaluateCompilePlanDrift(facts: { planDrift: PlanDriftResult | null }, input: {
    repoRoot: string;
    taskId: string;
    taskModeEvidence: TaskModeEvidence;
    changedFiles: string[];
    allowPlanDrift: unknown;
    allowPlanDriftReason: string | undefined;
}): string | null {
    const { repoRoot, taskId, taskModeEvidence, changedFiles } = input;
    if (!taskModeEvidence.plan || !taskModeEvidence.plan.plan_path) return null;
    const { plan, error } = loadApprovedPlan(repoRoot, taskId, taskModeEvidence.plan);
    if (error !== null) return error;
    facts.planDrift = detectPlanDrift({
        plan,
        actualFiles: changedFiles,
        allowPlanDrift: parseBooleanOption(input.allowPlanDrift, false),
        allowPlanDriftReason: String(input.allowPlanDriftReason || '').trim() || undefined
    });
    if (facts.planDrift.status === 'REPLAN_REQUIRED' && !input.allowPlanDrift
        && coversApprovedPlanDrift(repoRoot, taskId, taskModeEvidence, facts.planDrift.extra_files)) {
        facts.planDrift = detectPlanDrift({ plan, actualFiles: changedFiles, allowPlanDrift: true,
            allowPlanDriftReason: 'Exact additional files admitted by the current task-mode scope expansion.' });
    }
    return facts.planDrift.status === 'REPLAN_REQUIRED' ? facts.planDrift.violations.join(' ') : null;
}
