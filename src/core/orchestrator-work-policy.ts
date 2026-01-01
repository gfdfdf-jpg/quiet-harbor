import { cloneJsonValue, isPlainObject } from './config-merge';

export const ORCHESTRATOR_WORK_POLICY_MODES = Object.freeze([
    'deny_agent_entry',
    'require_operator_confirmation'
] as const);
export type OrchestratorWorkPolicyMode = typeof ORCHESTRATOR_WORK_POLICY_MODES[number];

const GARDA_SELF_GUARD_POLICY_CHANGE_ARGUMENTS = [
    '--garda-self-guard off',
    '--operator-confirmed yes',
    '--operator-confirmed-at-utc "<ISO-8601 timestamp>"'
] as const;

export interface OrchestratorWorkPolicyConfig {
    mode: OrchestratorWorkPolicyMode;
    [key: string]: unknown;
}

export const DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG: OrchestratorWorkPolicyConfig = Object.freeze({
    mode: 'deny_agent_entry'
});

export function normalizeOrchestratorWorkPolicyConfig(input: unknown): OrchestratorWorkPolicyConfig {
    if (!isPlainObject(input)) {
        return cloneJsonValue(DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG);
    }
    const rawMode = typeof input.mode === 'string'
        ? input.mode.trim().toLowerCase()
        : DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG.mode;
    const mode = ORCHESTRATOR_WORK_POLICY_MODES.includes(rawMode as OrchestratorWorkPolicyMode)
        ? rawMode as OrchestratorWorkPolicyMode
        : DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG.mode;
    return {
        ...cloneJsonValue(input),
        mode
    };
}

export function buildGardaSelfGuardPolicyChangeCommand(cliPrefix: string, includeTargetRoot = true): string {
    return [
        `${cliPrefix} workflow set`,
        ...GARDA_SELF_GUARD_POLICY_CHANGE_ARGUMENTS,
        ...(includeTargetRoot ? ['--target-root "."'] : [])
    ].join(' ');
}

export function buildGardaSelfGuardPolicyChangeReference(): string {
    return [
        'workflow set',
        ...GARDA_SELF_GUARD_POLICY_CHANGE_ARGUMENTS
    ].join(' ');
}

export function formatGardaSelfGuardProtectedControlPlaneGuidance(options: {
    protectedFiles?: readonly string[];
    includeWorkflowConfigWork?: boolean;
    policyChangeReference?: string;
} = {}): string {
    const protectedFiles = options.protectedFiles || [];
    const protectedFileText = protectedFiles.length > 0
        ? ` Planned protected files: ${protectedFiles.join(', ')}.`
        : '';
    const protectedModes = options.includeWorkflowConfigWork
        ? '--orchestrator-work or --workflow-config-work'
        : '--orchestrator-work';
    const policyChangeReference = options.policyChangeReference || buildGardaSelfGuardPolicyChangeReference();

    return (
        `Garda self-guard is on for this application workspace: agents cannot enter ${protectedModes} for protected Garda control-plane edits.` +
        protectedFileText +
        ` Route this to an operator-owned update, repair, or maintenance flow, or have the operator deliberately relax the policy with ${policyChangeReference}.`
    );
}
