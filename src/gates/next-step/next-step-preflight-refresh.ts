import { attachNextStepCommandExecution, type NextStepCommandOperation } from './next-step-command-execution';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { FullSuiteSettings } from './next-step-full-suite-readiness';
import type { readPendingPreflightRefresh } from './next-step-preflight-recovery';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ValidationPreflightRefresh } from './next-step-validation-routes';

export type PendingPreflightRefresh = NonNullable<ReturnType<typeof readPendingPreflightRefresh>>;

/** The commands that rebuild the diagnostic prefix a refreshed classification needs, by gate. */
export interface DiagnosticPrefixCommands {
    'load-rule-pack': string;
    'handshake-diagnostics': string;
    'shell-smoke-preflight': string;
    /** Typed arguments of the handshake and shell smoke commands. */
    diagnosticArguments: { task_id: string; task_mode_path?: string };
}

/** The command of a pending refresh step, typed when Garda derives every argument of it. */
export function buildPreflightRefreshStep(
    gate: PendingPreflightRefresh['nextGate'],
    prefix: DiagnosticPrefixCommands,
    refreshPreflight: ValidationPreflightRefresh,
    buildCoherentRestart: () => string
): { command: string; operation: NextStepCommandOperation | null } {
    if (gate === 'restart-coherent-cycle') {
        return { command: buildCoherentRestart(), operation: null };
    }
    if (gate === 'classify-change') {
        const refresh = refreshPreflight();
        return {
            command: refresh.command,
            operation: refresh.arguments ? { operation_id: 'classify-change', arguments: refresh.arguments } : null
        };
    }
    return {
        command: prefix[gate],
        operation: gate === 'load-rule-pack' ? null : { operation_id: gate, arguments: prefix.diagnosticArguments }
    };
}

/** Reclassifies the task so its declared test roles take effect; a changed workspace first repeats the pending diagnostic prefix. */
export function buildDeclaredTestRoleRefreshRoute(
    reason: string,
    pendingRefresh: PendingPreflightRefresh | null,
    prefix: DiagnosticPrefixCommands,
    refreshPreflight: ValidationPreflightRefresh,
    buildCoherentRestart: () => string
): NextStepDecisionRoutePayload {
    const gate = pendingRefresh?.nextGate ?? 'classify-change';
    const { command, operation } = buildPreflightRefreshStep(gate, prefix, refreshPreflight, buildCoherentRestart);
    const action = buildCommand(pendingRefresh ? 'Refresh the declared task test roles with the ordered diagnostic prefix'
        : 'Classify the unchanged files with their declared test roles', command);
    return {
        status: 'BLOCKED',
        nextGate: gate,
        title: 'Bind declared task test roles to the preflight.',
        reason,
        // The same typed steps as the ordinary workspace refresh, so advance runs them instead of stopping unclassified.
        commands: [operation ? attachNextStepCommandExecution(action, 'mechanical', operation) : action]
    };
}

/** The targets and fixtures of the selection that failed on this preflight; their edits may join the refreshed scope. */
export function readSelectedRepairPaths(
    { preflightSha256, readinessArtifacts: { fullSuiteValidation } }: NextStepResolutionContext,
    selection: FullSuiteSettings['selection']
): string[] | undefined {
    const failed = selection.status === 'stale' ? selection.reviewedPreflight : undefined;
    return failed && failed.sha256 === preflightSha256
        && fullSuiteValidation?.status === 'FAILED'
        && fullSuiteValidation.command === failed.command
        ? [...failed.targets, ...failed.plan.support.filter(item => item.role === 'fixture').map(item => item.path)]
        : undefined;
}
