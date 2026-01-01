import { emitMandatoryPreflightFailedEvent } from '../../../../gate-runtime/lifecycle-events';
import {
    computePreflightCauseWitness,
    hasProtectedPreflightRecoverySignal,
    PREFLIGHT_CAUSE_WITNESS_FIELD
} from '../../../../gates/preflight/preflight-cause-witness';
import { getErrorMessage } from './gate-flow-helpers';

interface PreflightFailureDiagnostics {
    reason_code: string;
    pre_task_modified_files?: string[];
    dirty_workspace_baseline_changed_files?: string[];
    current_workspace_changed_files?: string[];
    authorized_scope_changed_files?: string[];
    changed_protected_files?: string[];
    detection_source?: string;
    explicit_changed_files_provided?: boolean;
    use_staged?: boolean;
    include_untracked?: boolean;
}

/** What refuses this classification. The diagnostics reach PREFLIGHT_FAILED even when a later check throws. */
export interface PreflightFailures {
    messages: string[];
    diagnostics: PreflightFailureDiagnostics | null;
}

export function emitPreflightFailure(
    repoRoot: string,
    orchestratorRoot: string,
    taskId: string,
    taskIntent: unknown,
    error: unknown,
    diagnostics: PreflightFailures['diagnostics']
): void {
    const failureMessage = getErrorMessage(error);
    emitMandatoryPreflightFailedEvent(orchestratorRoot, taskId, {
        error: failureMessage,
        task_intent: String(taskIntent || ''),
        // next-step re-offers a protected failure only after this content changed (null fails closed).
        ...(hasProtectedPreflightRecoverySignal(failureMessage)
            ? { [PREFLIGHT_CAUSE_WITNESS_FIELD]: computePreflightCauseWitness(repoRoot) }
            : {}),
        ...(diagnostics
            ? {
                preflight_failure_reason_code: diagnostics.reason_code,
                pre_task_modified_files: diagnostics.pre_task_modified_files,
                dirty_workspace_baseline_changed_files: diagnostics.dirty_workspace_baseline_changed_files,
                current_workspace_changed_files: diagnostics.current_workspace_changed_files,
                authorized_scope_changed_files: diagnostics.authorized_scope_changed_files,
                changed_protected_files: diagnostics.changed_protected_files,
                detection_source: diagnostics.detection_source,
                explicit_changed_files_provided: diagnostics.explicit_changed_files_provided,
                use_staged: diagnostics.use_staged,
                include_untracked: diagnostics.include_untracked
            }
            : {})
    });
}
