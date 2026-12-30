import { readTaskWorkspaceSnapshot } from '../../gates/workspace/task-workspace-scope';
import * as path from 'node:path';
import { resolveBundleRootForTarget } from '../../core/constants';
import { isPathInsideRoot } from '../../core/paths';
import { isPlainRecord } from '../../core/records';
import {
    formatOptionalQualityChecksRuleSetDiagnostics,
    normalizeOptionalQualityChecksConfig
} from '../../core/workflow-config';
import { fileSha256 } from '../../gate-runtime/hash';
import {
    assessQualityChecklistPolicyCompatibility,
    QUALITY_CHECKLIST_ID
} from '../../gates/quality-checklist';
import { toPosix } from '../../gates/shared/helpers';
import type { WorkspaceSnapshotRequest } from '../../gates/workspace/workspace-snapshot-cache';
import {
    normalizeKnownQualityChecklistStatus,
    safeReadJsonRecord,
    toFiniteNumber
} from './task-quality-checklist-fields';
import type { ReportQualityGateEvidenceStatus } from './types';

const HASH_PATTERN = /^[a-f0-9]{64}$/u;

interface RepoPathReference {
    filePath: string | null;
    staleReason: string | null;
}

interface ScopeBinding {
    changedFilesSha256: string | null;
    scopeSha256: string | null;
    scopeContentSha256: string | null;
}

function normalizeHash(value: unknown): string | null {
    const text = String(value || '').trim().toLowerCase();
    return HASH_PATTERN.test(text) ? text : null;
}

function resolveRepoPath(repoRoot: string, value: unknown, label: string): RepoPathReference {
    const text = String(value || '').trim();
    if (!text) {
        return { filePath: null, staleReason: null };
    }
    const nativePath = text.replace(/\//gu, path.sep);
    const resolved = path.isAbsolute(nativePath)
        ? nativePath
        : path.resolve(repoRoot, nativePath);
    if (!isPathInsideRoot(repoRoot, resolved)) {
        return {
            filePath: null,
            staleReason: `${label} points outside the repository: ${text}.`
        };
    }
    return { filePath: resolved, staleReason: null };
}

function addHashFreshnessReason(
    reasons: string[],
    label: string,
    reference: RepoPathReference,
    expectedHash: string | null
): void {
    if (reference.staleReason) {
        reasons.push(reference.staleReason);
    }
    if (!reference.filePath || !expectedHash) {
        return;
    }
    const actualHash = fileSha256(reference.filePath);
    if (!actualHash) {
        reasons.push(`${label} is missing: ${toPosix(reference.filePath)}.`);
        return;
    }
    if (actualHash !== expectedHash) {
        reasons.push(`${label} hash changed after the quality checklist was recorded.`);
    }
}

function addWorkflowConfigFreshnessReasons(
    reasons: string[],
    repoRoot: string,
    payload: Record<string, unknown>
): void {
    const workflowConfigReference = String(payload.workflow_config_path || '').trim()
        ? resolveRepoPath(repoRoot, payload.workflow_config_path, 'Workflow config path')
        : {
            filePath: path.join(resolveBundleRootForTarget(repoRoot), 'live', 'config', 'workflow-config.json'),
            staleReason: null
        };
    if (workflowConfigReference.staleReason) {
        reasons.push(workflowConfigReference.staleReason);
    }
    const expectedHash = normalizeHash(payload.workflow_config_sha256);
    if (!workflowConfigReference.filePath || !expectedHash) {
        return;
    }
    const actualHash = fileSha256(workflowConfigReference.filePath);
    if (!actualHash) {
        reasons.push(`Workflow config is missing: ${toPosix(workflowConfigReference.filePath)}.`);
        return;
    }
    if (actualHash === expectedHash) {
        return;
    }
    const workflowConfig = safeReadJsonRecord(workflowConfigReference.filePath);
    const optionalQualityChecks = normalizeOptionalQualityChecksConfig(workflowConfig?.optional_quality_checks);
    const ruleSetDiagnostic = formatOptionalQualityChecksRuleSetDiagnostics(workflowConfig?.optional_quality_checks);
    const evidence = isPlainRecord(payload.changed_file_evidence) ? payload.changed_file_evidence : {};
    const scopeCategory = String(payload.scope_category || evidence.scope_category || '').trim() || null;
    const changedFiles = Array.isArray(evidence.changed_files) ? evidence.changed_files : [];
    const compatibility = assessQualityChecklistPolicyCompatibility({
        currentRules: optionalQualityChecks.rules,
        artifactRules: payload.rules,
        artifactAnswers: payload.answers,
        scopeCategory,
        changedFiles,
        currentRuleSetDiagnostic: ruleSetDiagnostic
    });
    if (!compatibility.compatible) {
        reasons.push(
            `Workflow config effective quality policy changed after the quality checklist was recorded: ${compatibility.reasons[0] || 'policy snapshot is incompatible'}.`
        );
    }
}

function validateTaskQualityChecklistPayload(
    payload: Record<string, unknown> | null,
    taskId: string
): string[] {
    if (!payload) {
        return ['Quality checklist artifact is not a valid JSON object.'];
    }
    const reasons: string[] = [];
    if (!normalizeKnownQualityChecklistStatus(payload.status)) {
        reasons.push(`Unsupported quality checklist status: ${String(payload.status || '').trim() || '<missing>'}.`);
    }
    if (String(payload.checklist_id || '').trim() !== QUALITY_CHECKLIST_ID) {
        reasons.push(`Quality checklist id must be '${QUALITY_CHECKLIST_ID}'.`);
    }
    if (String(payload.task_id || '').trim() !== taskId) {
        reasons.push(`Quality checklist task_id must be '${taskId}'.`);
    }
    if (!String(payload.preflight_path || '').trim()) {
        reasons.push('Quality checklist preflight_path is missing.');
    }
    if (!normalizeHash(payload.preflight_sha256)) {
        reasons.push('Quality checklist preflight_sha256 is missing or invalid.');
    }
    if (!normalizeHash(payload.workflow_config_sha256)) {
        reasons.push('Quality checklist workflow_config_sha256 is missing or invalid.');
    }
    const evidence = isPlainRecord(payload.changed_file_evidence) ? payload.changed_file_evidence : null;
    if (!evidence) {
        reasons.push('Quality checklist changed_file_evidence is missing.');
        return reasons;
    }
    if (!Array.isArray(evidence.changed_files)) {
        reasons.push('Quality checklist changed_file_evidence.changed_files is missing.');
    }
    if (toFiniteNumber(evidence.changed_files_count) === null) {
        reasons.push('Quality checklist changed_file_evidence.changed_files_count is missing.');
    }
    if (!normalizeHash(evidence.changed_files_sha256)) {
        reasons.push('Quality checklist changed_file_evidence.changed_files_sha256 is missing or invalid.');
    }
    if (!normalizeHash(evidence.scope_sha256)) {
        reasons.push('Quality checklist changed_file_evidence.scope_sha256 is missing or invalid.');
    }
    if (!normalizeHash(evidence.scope_content_sha256)) {
        reasons.push('Quality checklist changed_file_evidence.scope_content_sha256 is missing or invalid.');
    }
    return reasons;
}

function artifactScopeBinding(payload: Record<string, unknown> | null): ScopeBinding | null {
    const evidence = payload && isPlainRecord(payload.changed_file_evidence)
        ? payload.changed_file_evidence
        : null;
    if (!evidence) {
        return null;
    }
    return {
        changedFilesSha256: normalizeHash(evidence.changed_files_sha256),
        scopeSha256: normalizeHash(evidence.scope_sha256),
        scopeContentSha256: normalizeHash(evidence.scope_content_sha256)
    };
}

function readPreflightScopeBinding(preflightPath: string | null): ScopeBinding | null {
    if (!preflightPath) {
        return null;
    }
    const preflight = safeReadJsonRecord(preflightPath);
    const metrics = preflight && isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    return {
        changedFilesSha256: normalizeHash(metrics.changed_files_sha256),
        scopeSha256: normalizeHash(metrics.scope_sha256),
        scopeContentSha256: normalizeHash(metrics.scope_content_sha256)
    };
}

function addScopeMismatchReasons(
    reasons: string[],
    artifactBinding: ScopeBinding | null,
    currentBinding: ScopeBinding | null,
    sourceLabel: string
): void {
    if (!artifactBinding || !currentBinding) {
        return;
    }
    if (
        artifactBinding.changedFilesSha256
        && currentBinding.changedFilesSha256
        && artifactBinding.changedFilesSha256 !== currentBinding.changedFilesSha256
    ) {
        reasons.push(`Changed-file list no longer matches ${sourceLabel}.`);
    }
    if (
        artifactBinding.scopeSha256
        && currentBinding.scopeSha256
        && artifactBinding.scopeSha256 !== currentBinding.scopeSha256
    ) {
        reasons.push(`Scope binding no longer matches ${sourceLabel}.`);
    }
    if (
        artifactBinding.scopeContentSha256
        && currentBinding.scopeContentSha256
        && artifactBinding.scopeContentSha256 !== currentBinding.scopeContentSha256
    ) {
        reasons.push(`Scope content no longer matches ${sourceLabel}.`);
    }
}

function readCurrentGitScopeBinding(
    workspaceSnapshotRequest: WorkspaceSnapshotRequest,
    currentPreflightPath: string
): { binding: ScopeBinding | null; sourceLabel: string } {
    const preflight = safeReadJsonRecord(currentPreflightPath);
    const preflightDetectionSource = String(preflight?.detection_source || '').trim().toLowerCase();
    const usesStagedScope = preflightDetectionSource === 'git_staged_only'
        || preflightDetectionSource === 'git_staged_plus_untracked';
    const currentDetectionSource = usesStagedScope
        ? preflightDetectionSource
        : 'git_auto';
    const sourceLabel = usesStagedScope ? 'the current staged git scope' : 'the current git worktree';
    let currentSnapshot: ReturnType<WorkspaceSnapshotRequest['read']>;
    try {
        currentSnapshot = readTaskWorkspaceSnapshot(
            workspaceSnapshotRequest.repo_root, String(preflight?.task_id || ''), currentDetectionSource,
            currentDetectionSource !== 'git_staged_only',
            Array.isArray(preflight?.changed_files) ? preflight.changed_files.map(String) : [], workspaceSnapshotRequest
        );
    } catch {
        return { binding: null, sourceLabel };
    }
    if (currentSnapshot.changed_files.length === 0) {
        return { binding: null, sourceLabel };
    }
    return {
        binding: {
            changedFilesSha256: currentSnapshot.changed_files_sha256 || null,
            scopeSha256: null,
            scopeContentSha256: currentSnapshot.scope_content_sha256 || null
        },
        sourceLabel
    };
}

function taskQualityChecklistFreshnessReasons(
    payload: Record<string, unknown> | null,
    repoRoot: string,
    currentPreflightPath: string,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): string[] {
    if (!payload) {
        return [];
    }
    const reasons: string[] = [];
    const artifactBinding = artifactScopeBinding(payload);
    const preflightReference = resolveRepoPath(repoRoot, payload.preflight_path, 'Preflight artifact path');
    addHashFreshnessReason(
        reasons,
        'Preflight artifact',
        preflightReference,
        normalizeHash(payload.preflight_sha256)
    );
    addScopeMismatchReasons(
        reasons,
        artifactBinding,
        readPreflightScopeBinding(preflightReference.filePath),
        'the recorded preflight artifact'
    );
    const expectedPreflightSha256 = normalizeHash(payload.preflight_sha256);
    const currentPreflightSha256 = fileSha256(currentPreflightPath);
    if (
        currentPreflightSha256
        && expectedPreflightSha256
        && currentPreflightSha256 !== expectedPreflightSha256
    ) {
        reasons.push('A newer task preflight artifact exists after the quality checklist was recorded.');
    }
    addScopeMismatchReasons(
        reasons,
        artifactBinding,
        readPreflightScopeBinding(currentPreflightPath),
        'the current task preflight scope'
    );
    const currentGitScope = readCurrentGitScopeBinding(workspaceSnapshotRequest, currentPreflightPath);
    addScopeMismatchReasons(
        reasons,
        artifactBinding,
        currentGitScope.binding,
        currentGitScope.sourceLabel
    );
    addWorkflowConfigFreshnessReasons(reasons, repoRoot, payload);
    return reasons;
}

export function assessTaskQualityChecklistEvidence(
    payload: Record<string, unknown> | null,
    taskId: string,
    repoRoot: string,
    currentPreflightPath: string,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): { evidenceStatus: 'current' | 'stale' | 'invalid'; staleReasons: string[] } {
    const invalidReasons = validateTaskQualityChecklistPayload(payload, taskId);
    if (invalidReasons.length > 0) {
        return { evidenceStatus: 'invalid', staleReasons: invalidReasons };
    }
    const staleReasons = taskQualityChecklistFreshnessReasons(
        payload,
        repoRoot,
        currentPreflightPath,
        workspaceSnapshotRequest
    );
    return { evidenceStatus: staleReasons.length > 0 ? 'stale' : 'current', staleReasons };
}

export function taskQualityChecklistTimelineEvidenceStatus(
    repoRoot: string,
    details: Record<string, unknown>
): ReportQualityGateEvidenceStatus {
    const reference = resolveRepoPath(repoRoot, details.artifact_path, 'Quality checklist artifact path');
    const expectedHash = normalizeHash(details.artifact_hash);
    if (reference.staleReason || !reference.filePath || !expectedHash) {
        return 'stale';
    }
    return fileSha256(reference.filePath) === expectedHash ? 'current' : 'stale';
}
