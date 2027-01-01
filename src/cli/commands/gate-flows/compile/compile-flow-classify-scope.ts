import { acquireFilesystemLock } from '../../../../gate-runtime/task-events-locking';
import type { ClassifyChangeCommandOptions } from './compile-flow-classify';
import type { ClassifyAttempt } from './compile-flow-classify-attempt';
import { recordControlPlaneState } from './compile-flow-classify-control-plane';
import type { PreflightFailures } from './compile-flow-classify-failure';
import { admitTaskClassification, recordTaskDepthAndBudget, type TaskClassification } from './compile-flow-classify-task-reviews';
import { classifyChangeWorkspace } from './compile-flow-classify-workspace';
import { resolvePrePreflightSequenceLockPath } from './compile-flow-shared-evidence';

/** The task's right to the classified scope and its review policy. */
export type TaskScopeAdmission = { task: TaskClassification } & ReturnType<typeof admitTaskClassification>;

/** Classifies the workspace and, for a task, admits the scope and records depth and budget. Throws when the scope is refused. */
export function classifyScope(attempt: ClassifyAttempt, options: ClassifyChangeCommandOptions, failures: PreflightFailures) {
    const { repoRoot, orchestratorRoot, taskId, taskModePath } = attempt;
    const classification = classifyChangeWorkspace(repoRoot, taskId, taskModePath, options);
    const { result } = classification;
    const { manifestEvidence, manifestAssessment, isolationViolationMessage } = recordControlPlaneState(repoRoot, result);
    let admission: TaskScopeAdmission | null = null;
    if (taskId) {
        attempt.sequenceLock = acquireFilesystemLock(resolvePrePreflightSequenceLockPath(repoRoot, taskId), {}).handle;
        result.task_id = taskId;
        const task = { repoRoot, orchestratorRoot, taskId, taskModePath, options, classification };
        admission = { task, ...admitTaskClassification(task, manifestEvidence, failures) };
    }
    if (isolationViolationMessage) {
        throw new Error(`Control-plane isolation (STRICT) blocked preflight: ${isolationViolationMessage}`);
    }
    const finalAssessment = admission ? admission.manifestAssessment : manifestAssessment;
    result.triggers.protected_control_plane_manifest_assessment = finalAssessment?.code || null;
    if (admission) recordTaskDepthAndBudget(admission.task, admission.reviewPolicy);
    return { classification, admission };
}
