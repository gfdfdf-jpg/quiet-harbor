import { resolveFullSuiteTimeoutBlockerEvidence } from './full-suite-repeated-blocker';
import { buildFullSuiteTimeoutRepairTaskProposal } from './full-suite-validation-results';
import type {
    FullSuiteTimeoutAttemptEvidence,
    FullSuiteTimeoutPolicyEvidence,
    FullSuiteValidationConfig,
    FullSuiteValidationCycleBinding
} from './full-suite-validation-types';

function resolveTimeoutRetryCount(config: FullSuiteValidationConfig): number {
    return Number.isSafeInteger(config.timeout_retry_count) && (config.timeout_retry_count ?? 0) >= 0
        ? config.timeout_retry_count ?? 0
        : 1;
}

export function resolveFullSuiteMaxAttempts(config: FullSuiteValidationConfig): number {
    return Math.max(1, 1 + resolveTimeoutRetryCount(config));
}

/** Only an exhausted blocking timeout identifies its blocker and proposes a repair task. */
export function buildFullSuiteTimeoutPolicyEvidence(options: {
    repoRoot: string;
    taskId: string;
    cycleBinding: FullSuiteValidationCycleBinding;
    config: FullSuiteValidationConfig;
    timedOut: boolean;
    attempts: FullSuiteTimeoutAttemptEvidence[];
}): FullSuiteTimeoutPolicyEvidence {
    const { repoRoot, taskId, cycleBinding, config, timedOut, attempts } = options;
    const maxAttempts = resolveFullSuiteMaxAttempts(config);
    const attemptsExhausted = timedOut && attempts.length >= maxAttempts;
    const blocked = attemptsExhausted && config.timeout_blocker !== false;
    const blockerEvidence = blocked
        ? resolveFullSuiteTimeoutBlockerEvidence({ repoRoot, taskId, cycleBinding })
        : null;
    return {
        timeout_blocker: config.timeout_blocker !== false,
        timeout_retry_count: resolveTimeoutRetryCount(config),
        max_attempts: maxAttempts,
        attempts,
        attempts_exhausted: attemptsExhausted,
        warning_only_continuation: timedOut && config.timeout_blocker === false,
        repair_task_proposal: blocked ? buildFullSuiteTimeoutRepairTaskProposal(taskId, repoRoot) : null,
        blocker_identity: blockerEvidence?.blocker_identity || null,
        repeated_blocker_analysis: blockerEvidence?.repeated_blocker_analysis || null
    };
}
