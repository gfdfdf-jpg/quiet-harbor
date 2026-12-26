import * as fs from 'node:fs';
import * as path from 'node:path';

import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { isPlainRecord } from '../../core/records';
import {
    formatOptionalQualityChecksRuleSetDiagnostics,
    getWorkflowConfigPath,
    normalizeOptionalQualityChecksConfig,
    resolveOptionalQualityChecksReviewFailureCadenceInterval,
    type OptionalQualityCheckRule
} from '../../core/workflow-config';
import {
    fileSha256,
    joinOrchestratorPath,
    normalizePath,
    resolvePathInsideRepo,
    stringSha256
} from '../shared/helpers';
import { normalizeRuleId } from './quality-checklist-template-contract';

export interface QualityChecklistChangedFileEvidence {
    changed_files: string[];
    changed_files_count: number;
    changed_files_sha256: string;
    scope_sha256: string | null;
    scope_content_sha256: string | null;
    scope_category: string | null;
}

/** Ids that occur more than once, each named once in the order of their first occurrence. */
export function findRepeatedRuleIds(ruleIds: readonly string[]): string[] {
    return [...new Set(ruleIds)].filter((ruleId) => ruleIds.indexOf(ruleId) !== ruleIds.lastIndexOf(ruleId));
}

function findConfiguredDuplicateRuleIds(optionalQualityChecksInput: unknown): string[] {
    if (!isPlainRecord(optionalQualityChecksInput) || !Array.isArray(optionalQualityChecksInput.rules)) {
        return [];
    }
    return findRepeatedRuleIds(optionalQualityChecksInput.rules
        .filter(isPlainRecord)
        .map((rule) => normalizeRuleId(rule.id))
        .filter(Boolean));
}

export function resolvePreflightPath(repoRoot: string, taskId: string, preflightPath: unknown): string {
    const explicit = String(preflightPath || '').trim();
    if (explicit) {
        const resolved = resolvePathInsideRepo(explicit, repoRoot, { allowMissing: true, enforceInside: true });
        if (!resolved) {
            throw new Error('PreflightPath must not be empty.');
        }
        return resolved;
    }
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-preflight.json`));
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
    try {
        const parsed = JSON.parse(readInvocationTextFile(filePath));
        return isPlainRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function readPreflightEvidence(preflightPath: string, expectedTaskId: string): {
    sha256: string | null;
    evidence: QualityChecklistChangedFileEvidence;
    violation: string | null;
    preflight: Record<string, unknown> | null;
} {
    const emptyChangedFilesSha256 = stringSha256('') || '';
    const emptyEvidence = {
        changed_files: [],
        changed_files_count: 0,
        changed_files_sha256: emptyChangedFilesSha256,
        scope_sha256: null,
        scope_content_sha256: null,
        scope_category: null
    };
    if (!fs.existsSync(preflightPath) || !fs.statSync(preflightPath).isFile()) {
        return {
            sha256: null,
            evidence: emptyEvidence,
            violation: `Preflight artifact not found: ${normalizePath(preflightPath)}.`,
            preflight: null
        };
    }
    const preflight = readJsonRecord(preflightPath);
    if (!preflight) {
        return {
            sha256: fileSha256(preflightPath),
            evidence: emptyEvidence,
            violation: `Preflight artifact is not valid JSON object: ${normalizePath(preflightPath)}.`,
            preflight: null
        };
    }
    const preflightTaskId = typeof preflight.task_id === 'string' ? preflight.task_id.trim() : '';
    if (preflightTaskId && preflightTaskId !== expectedTaskId) {
        return {
            sha256: fileSha256(preflightPath),
            evidence: emptyEvidence,
            violation: `Preflight artifact task_id '${preflightTaskId}' does not match quality-checklist task_id '${expectedTaskId}'.`,
            preflight
        };
    }
    const changedFiles = Array.isArray(preflight.changed_files)
        ? [...new Set(preflight.changed_files.map(normalizePath).filter(Boolean))].sort()
        : [];
    const metrics = isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    return {
        sha256: fileSha256(preflightPath),
        evidence: {
            changed_files: changedFiles,
            changed_files_count: changedFiles.length,
            changed_files_sha256: stringSha256(changedFiles.join('\n')) || '',
            scope_sha256: typeof metrics.scope_sha256 === 'string' ? metrics.scope_sha256.trim().toLowerCase() : null,
            scope_content_sha256: typeof metrics.scope_content_sha256 === 'string' ? metrics.scope_content_sha256.trim().toLowerCase() : null,
            scope_category: String(preflight.scope_category || '').trim().toLowerCase() || null
        },
        violation: null,
        preflight
    };
}

export function readChecklistRules(repoRoot: string): {
    workflowConfigPath: string;
    workflowConfigSha256: string | null;
    rules: OptionalQualityCheckRule[];
    enabled: boolean;
    violation: string | null;
    ruleSetDiagnostic: string | null;
} {
    const workflowConfigPath = getWorkflowConfigPath(joinOrchestratorPath(repoRoot, ''));
    if (!fs.existsSync(workflowConfigPath) || !fs.statSync(workflowConfigPath).isFile()) {
        return {
            workflowConfigPath,
            workflowConfigSha256: null,
            rules: [],
            enabled: false,
            violation: `Workflow config not found: ${normalizePath(workflowConfigPath)}.`,
            ruleSetDiagnostic: null
        };
    }
    const workflowConfig = readJsonRecord(workflowConfigPath);
    if (!workflowConfig) {
        return {
            workflowConfigPath,
            workflowConfigSha256: fileSha256(workflowConfigPath),
            rules: [],
            enabled: false,
            violation: `Workflow config is not valid JSON object: ${normalizePath(workflowConfigPath)}.`,
            ruleSetDiagnostic: null
        };
    }
    const configuredDuplicateRuleIds = findConfiguredDuplicateRuleIds(workflowConfig.optional_quality_checks);
    const optionalQualityChecks = normalizeOptionalQualityChecksConfig(workflowConfig.optional_quality_checks);
    const cadenceInterval = resolveOptionalQualityChecksReviewFailureCadenceInterval(workflowConfig.optional_quality_checks);
    const duplicateRuleIds = [...new Set([
        ...configuredDuplicateRuleIds,
        ...findRepeatedRuleIds(optionalQualityChecks.rules.map((rule) => normalizeRuleId(rule.id)))
    ])].sort();
    const configViolations = [
        duplicateRuleIds.length > 0
            ? `Workflow config has duplicate quality-check rule id(s): ${duplicateRuleIds.map((id) => `'${id}'`).join(', ')}.`
            : null,
        cadenceInterval.violation
    ].filter((entry): entry is string => !!entry);
    return {
        workflowConfigPath,
        workflowConfigSha256: fileSha256(workflowConfigPath),
        rules: optionalQualityChecks.rules,
        enabled: optionalQualityChecks.enabled,
        violation: configViolations.join(' ') || null,
        ruleSetDiagnostic: formatOptionalQualityChecksRuleSetDiagnostics(workflowConfig.optional_quality_checks)
    };
}
