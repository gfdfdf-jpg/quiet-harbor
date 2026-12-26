import { isFullSuiteNotRequiredForZeroDiffNoReviewableScope } from '../../../../gates/full-suite/full-suite-validation';
import { validateZeroDiffForReviewGate } from '../../../../gates/required-reviews/required-reviews-check';
import { getProtectedDirtyWorkspaceScopeFromPreflight } from '../../../../gates/workspace/dirty-worktree-protection';
import { describeNewForeignChanges } from '../../../../gates/workspace/foreign-file-changes';
import { detectTaskBaselineDrift } from '../../../../gates/workspace/task-baseline-drift';
import { checkCompileGate } from './review-flow-compile-evidence';
import type { ReviewFlowPreflightPipelineOutput } from './review-flow-preflight-pipeline';

/** Compares the workspace with what the preflight classified, the compile gate accepted and the task entry protects. */
export function checkReviewWorkspaceScope(
    repoRoot: string,
    { preflight, validatedPreflight }: Pick<ReviewFlowPreflightPipelineOutput, 'preflight' | 'validatedPreflight'>,
    evidencePaths: { noOpArtifactPath?: string; compileEvidencePath?: string }
) {
    const taskId = validatedPreflight.resolved_task_id;
    const zeroDiffGuard = validateZeroDiffForReviewGate(
        preflight,
        String(taskId || ''),
        repoRoot,
        evidencePaths.noOpArtifactPath || '',
        validatedPreflight.preflight_path
    );
    const compileGate = checkCompileGate({
        repoRoot,
        taskId,
        preflightPath: validatedPreflight.preflight_path,
        preflightHash: validatedPreflight.preflight_hash,
        compileEvidencePath: evidencePaths.compileEvidencePath || '',
        required: !(
            isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight)
            && zeroDiffGuard.status === 'SATISFIED_BY_AUDITED_NO_OP'
        )
    });
    const dirtyWorkspaceProtection = detectTaskBaselineDrift(
        repoRoot,
        taskId || '',
        getProtectedDirtyWorkspaceScopeFromPreflight(preflight)
    );
    const foreignChanges = describeNewForeignChanges(repoRoot, taskId, dirtyWorkspaceProtection);
    return { zeroDiffGuard, compileGate, dirtyWorkspaceProtection, foreignChanges };
}
