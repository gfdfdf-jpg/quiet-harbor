import * as path from 'node:path';
import { pathExists, readTextFile } from '../../core/filesystem';
import { getWorkflowConfigPath, isConfiguredCompileGateCommand } from '../../core/workflow-config';
import { formatFullSuitePerformanceGuidance } from '../../gates/full-suite/full-suite-validation';
import {
    missingReviewRemediationModePolicyWarning,
    resolveReviewRemediationModePolicyFromProfile,
    summarizeReviewRemediationModePolicy
} from '../../policy/review-remediation-mode-policy';
import type { StatusSnapshot } from './status-types';

function readWorkflowConfigSection(bundlePath: string, sectionName: string): Record<string, unknown> | null {
    const workflowConfigPath = getWorkflowConfigPath(bundlePath);
    if (!pathExists(workflowConfigPath)) {
        return null;
    }

    try {
        const rawSection = (JSON.parse(readTextFile(workflowConfigPath)) as Record<string, unknown>)[sectionName];
        return rawSection && typeof rawSection === 'object' && !Array.isArray(rawSection)
            ? rawSection as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function readSectionCommand(section: Record<string, unknown> | null): string | null {
    return typeof section?.command === 'string' && section.command.trim() ? section.command.trim() : null;
}

export function readMandatoryFullSuiteConfig(bundlePath: string): {
    enabled: boolean | null;
    command: string | null;
    performance: string | null;
} {
    const section = readWorkflowConfigSection(bundlePath, 'full_suite_validation');
    const command = readSectionCommand(section);
    return {
        enabled: typeof section?.enabled === 'boolean' ? section.enabled : null,
        command,
        performance: command ? formatFullSuitePerformanceGuidance(command) : null
    };
}

export function readCompileGateCommandStatus(bundlePath: string): { configured: boolean; command: string | null } {
    const command = readSectionCommand(readWorkflowConfigSection(bundlePath, 'compile_gate'));
    return { configured: isConfiguredCompileGateCommand(command), command };
}

export function readActiveProfile(bundlePath: string, bundlePresent: boolean): string | null {
    if (!bundlePresent) {
        return null;
    }

    const profilesConfigPath = path.join(bundlePath, 'live', 'config', 'profiles.json');
    if (!pathExists(profilesConfigPath)) {
        return null;
    }

    try {
        const profilesRaw = JSON.parse(readTextFile(profilesConfigPath)) as Record<string, unknown>;
        if (typeof profilesRaw.active_profile === 'string' && profilesRaw.active_profile.trim()) {
            return profilesRaw.active_profile.trim();
        }
    } catch {
        return null;
    }

    return null;
}

export function readReviewRemediationModePolicyStatus(
    bundlePath: string,
    bundlePresent: boolean,
    activeProfile: string | null
): StatusSnapshot['reviewRemediationModePolicy'] {
    if (!bundlePresent || !activeProfile) return null;
    const profilesConfigPath = path.join(bundlePath, 'live', 'config', 'profiles.json');
    try {
        const profilesRaw = JSON.parse(readTextFile(profilesConfigPath)) as Record<string, unknown>;
        const builtIn = profilesRaw.built_in_profiles && typeof profilesRaw.built_in_profiles === 'object'
            && !Array.isArray(profilesRaw.built_in_profiles)
            ? profilesRaw.built_in_profiles as Record<string, unknown>
            : {};
        const user = profilesRaw.user_profiles && typeof profilesRaw.user_profiles === 'object'
            && !Array.isArray(profilesRaw.user_profiles)
            ? profilesRaw.user_profiles as Record<string, unknown>
            : {};
        const entry = (builtIn[activeProfile] ?? user[activeProfile]) as Record<string, unknown> | undefined;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
        const summary = summarizeReviewRemediationModePolicy(
            resolveReviewRemediationModePolicyFromProfile(entry.review_remediation_mode_policy, activeProfile)
        );
        return {
            configured: summary.configured,
            legacyFullOnly: summary.legacy_full_only,
            policyId: summary.policy_id,
            deltaEligibleReviewTypes: [...summary.delta_eligible_review_types],
            diagnostics: entry.review_remediation_mode_policy === undefined
                ? [missingReviewRemediationModePolicyWarning(activeProfile, Object.hasOwn(builtIn, activeProfile))]
                : [...summary.diagnostics]
        };
    } catch (error: unknown) {
        return {
            configured: false,
            legacyFullOnly: true,
            policyId: null,
            deltaEligibleReviewTypes: [],
            diagnostics: [
                `Active profile remediation mode policy is invalid; resolved status fail-closed to FULL-only: ` +
                `${error instanceof Error ? error.message : String(error)}`
            ]
        };
    }
}
