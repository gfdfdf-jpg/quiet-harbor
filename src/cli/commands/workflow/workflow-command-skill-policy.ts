import * as fs from 'node:fs';
import { validateManagedConfigByName } from '../../../schemas/config-artifacts';
import {
    DEFAULT_POLICY_CONFIG,
    type CanonicalOptionalSkillSelectionPolicyMode
} from '../../../runtime/optional-skill-selection';
import { parseOptionalSkillSelectionPolicyMode } from './workflow-command-parsing';
import type { ParsedOptionsRecord } from './workflow-command-types';

export interface OptionalSkillPolicyUpdate {
    currentSerialized: string | null;
    nextSerialized: string;
    changed: boolean;
}

function serializeManagedConfig(config: Record<string, unknown>): string {
    return JSON.stringify(config, null, 2) + '\n';
}

function readOptionalSkillSelectionPolicyForSet(policyPath: string): Record<string, unknown> | null {
    if (!fs.existsSync(policyPath) || !fs.statSync(policyPath).isFile()) {
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    } catch (error: unknown) {
        throw new Error(
            `Optional skill selection policy at '${policyPath}' is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
        );
    }
    try {
        return validateManagedConfigByName('optional-skill-selection-policy', parsed) as Record<string, unknown>;
    } catch (error: unknown) {
        throw new Error(
            `Optional skill selection policy at '${policyPath}' is invalid: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

function buildNextOptionalSkillSelectionPolicyConfig(
    currentConfig: Record<string, unknown> | null,
    mode: CanonicalOptionalSkillSelectionPolicyMode
): Record<string, unknown> {
    const baseConfig = currentConfig
        ? JSON.parse(JSON.stringify(currentConfig)) as Record<string, unknown>
        : { ...DEFAULT_POLICY_CONFIG };
    if (!Number.isInteger(Number(baseConfig.version))) {
        baseConfig.version = DEFAULT_POLICY_CONFIG.version;
    }
    baseConfig.mode = mode;
    return validateManagedConfigByName('optional-skill-selection-policy', baseConfig) as Record<string, unknown>;
}

export function resolveOptionalSkillPolicyUpdate(
    requestedMode: ParsedOptionsRecord[string],
    policyPath: string
): OptionalSkillPolicyUpdate | null {
    if (typeof requestedMode !== 'string') return null;
    const mode = parseOptionalSkillSelectionPolicyMode(requestedMode);
    const current = readOptionalSkillSelectionPolicyForSet(policyPath);
    const currentSerialized = current ? serializeManagedConfig(current) : null;
    const nextSerialized = serializeManagedConfig(buildNextOptionalSkillSelectionPolicyConfig(current, mode));
    return { currentSerialized, nextSerialized, changed: nextSerialized !== currentSerialized };
}
