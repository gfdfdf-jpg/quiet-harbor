import { resolveTaskResetAvailability } from '../../core/task-reset-availability';
import { trackedInstalledBundleWarnings } from '../../gates/protected-control-plane/installed-bundle-guard';
import { collectRuleRefreshWarnings } from '../../materialization/rule-refresh-files';

type TaskResetState = 'enabled' | 'disabled' | 'unknown';

/** Advisory only: the state of task reset never changes the doctor verdict. */
export interface TaskResetEvidence {
    configured: TaskResetState;
    effective: TaskResetState;
    reason: string | null;
    warning: string | null;
}

function checkTaskReset(targetRoot: string): TaskResetEvidence {
    try {
        const availability = resolveTaskResetAvailability(targetRoot);
        const grantMissing = availability.configuredEnabled && !availability.enabled;
        return {
            configured: availability.configInvalid ? 'unknown' : availability.configuredEnabled ? 'enabled' : 'disabled',
            effective: availability.enabled ? 'enabled' : 'disabled',
            reason: availability.disabledReason,
            warning: grantMissing
                ? `Task reset is configured but not effective: ${availability.disabledReason}. ` +
                    `An operator can renew the grant with: ${availability.remediationCommand}`
                : null
        };
    } catch (error: unknown) {
        return { configured: 'unknown', effective: 'unknown', reason: getErrorMessage(error), warning: null };
    }
}

export interface DoctorAdvisories {
    trackedBundleWarnings: string[];
    ruleRefreshWarnings: string[];
    taskResetEvidence: TaskResetEvidence;
}

/** Facts about the installation that the operator should see and that never change the doctor verdict. */
export function collectDoctorAdvisories(targetRoot: string, bundlePath: string): DoctorAdvisories {
    return {
        trackedBundleWarnings: trackedInstalledBundleWarnings(targetRoot),
        ruleRefreshWarnings: collectRuleRefreshWarnings(bundlePath),
        taskResetEvidence: checkTaskReset(targetRoot)
    };
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
