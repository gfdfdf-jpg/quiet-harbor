import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { assessTrustBoundaryAnalysisApplicability, TRUST_BOUNDARY_ANALYSIS_RULE_ID } from '../../core/trust-boundary-analysis';
import {
    formatOptionalQualityChecksRuleSetDiagnostics,
    isOptionalQualityCheckRuleActiveForScope,
    normalizeOptionalQualityChecksConfig,
    resolveOptionalQualityChecksReviewFailureCadenceInterval,
    type OptionalQualityCheckRule
} from '../../core/workflow-config';
import { isOrchestratorSourceCheckout } from '../protected-control-plane/protected-control-plane';

/** The optional quality checks of the workflow configuration. */
export interface QualityChecklistPolicy {
    /** The workflow configuration names optional quality checks at all. */
    configured: boolean;
    enabled: boolean;
    rules: readonly OptionalQualityCheckRule[];
    ruleSetDiagnostic: string | null;
    cadenceInterval: { value: number; violation: string | null };
}

/** Which checklist rules the preflight brings into this cycle. */
export interface QualityChecklistScope {
    enabled: boolean;
    required: boolean;
    trustBoundaryRequired: boolean;
    changedFiles: string[];
    changedFilesCount: number | null;
    scopeCategory: string | null;
    activeRules: OptionalQualityCheckRule[];
    enabledRuleCount: number;
    activeRuleCount: number;
    skippedByScopeRuleCount: number;
}

export function parseOptionalNumberField(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function preflightHasChangedFiles(preflight: Record<string, unknown> | null): boolean {
    if (!preflight) {
        return false;
    }
    if (Array.isArray(preflight.changed_files) && preflight.changed_files.length > 0) {
        return true;
    }
    const metrics = isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    const changedFilesCount = parseOptionalNumberField(metrics.changed_files_count);
    return changedFilesCount !== null && changedFilesCount > 0;
}

function preflightChangedFilesCount(preflight: Record<string, unknown> | null): number | null {
    if (!preflight) {
        return null;
    }
    if (Array.isArray(preflight.changed_files)) {
        return preflight.changed_files.length;
    }
    const metrics = isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    return parseOptionalNumberField(metrics.changed_files_count);
}

function preflightChangedFiles(preflight: Record<string, unknown> | null): string[] {
    if (!preflight || !Array.isArray(preflight.changed_files)) {
        return [];
    }
    return preflight.changed_files
        .map((entry) => (countNextStepWork('visit:next-step-quality-checklist-readiness:290'), String(entry || '').replace(/\\/g, '/').trim()))
        .filter(Boolean);
}

function preflightScopeCategory(preflight: Record<string, unknown> | null): string | null {
    const normalized = String(preflight?.scope_category || '').trim().toLowerCase();
    return normalized || null;
}

export function readQualityChecklistPolicy(optionalQualityChecks: unknown): QualityChecklistPolicy {
    const ruleSetDiagnostic = formatOptionalQualityChecksRuleSetDiagnostics(optionalQualityChecks);
    const { enabled, rules } = normalizeOptionalQualityChecksConfig(optionalQualityChecks);
    return {
        configured: optionalQualityChecks !== undefined,
        enabled,
        rules,
        ruleSetDiagnostic,
        cadenceInterval: resolveOptionalQualityChecksReviewFailureCadenceInterval(optionalQualityChecks)
    };
}

function isFreeScope(preflight: Record<string, unknown> | null): boolean {
    const profile = preflight?.profile_selection;
    const reviews = preflight?.required_reviews;
    return isPlainRecord(profile) && profile.effective_profile_source === 'built_in'
        && profile.effective_profile === 'free' && isPlainRecord(reviews) && !Object.values(reviews).some(Boolean);
}

export function resolveQualityChecklistScope(
    repoRoot: string,
    preflight: Record<string, unknown> | null,
    policy: QualityChecklistPolicy,
    declaredRequired: boolean
): QualityChecklistScope {
    const changedFilesCount = preflightChangedFilesCount(preflight);
    const changedFiles = preflightChangedFiles(preflight);
    const scopeCategory = preflightScopeCategory(preflight);
    const trustBoundaryRequired = assessTrustBoundaryAnalysisApplicability(preflight).required;
    const required = preflightHasChangedFiles(preflight) || trustBoundaryRequired || declaredRequired;
    const sourceCheckoutDefaultEnabled = !policy.configured && isOrchestratorSourceCheckout(repoRoot);
    const freeScope = isFreeScope(preflight) && !declaredRequired && !trustBoundaryRequired;
    const ordinaryChecksEnabled = !freeScope && (policy.configured || sourceCheckoutDefaultEnabled) && policy.enabled;
    const isMandatoryRule = (rule: OptionalQualityCheckRule): boolean =>
        trustBoundaryRequired && rule.id === TRUST_BOUNDARY_ANALYSIS_RULE_ID;
    const enabledRules = policy.rules.filter((rule) => isMandatoryRule(rule) || (ordinaryChecksEnabled && rule.enabled));
    const activeRules = enabledRules.filter((rule) => isMandatoryRule(rule)
        || isOptionalQualityCheckRuleActiveForScope(rule, scopeCategory, changedFiles));
    return {
        enabled: enabledRules.length > 0 || declaredRequired,
        required,
        trustBoundaryRequired,
        changedFiles,
        changedFilesCount,
        scopeCategory,
        activeRules,
        enabledRuleCount: enabledRules.length,
        activeRuleCount: activeRules.length,
        skippedByScopeRuleCount: enabledRules.length - activeRules.length
    };
}
