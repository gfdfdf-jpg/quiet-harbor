import { countNextStepWork } from '../../core/next-step-measurement';
import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { isOrchestratorSourceCheckout } from '../protected-control-plane/protected-control-plane';
import { isSourceCheckoutGeneratedRuntimeArtifactPath } from '../shared/generated-runtime-artifacts';
import { fileSha256, normalizePath } from '../shared/helpers';
import {
    normalizeWorkspaceRelativePath,
    normalizeWorkspaceRelativePaths
} from '../workspace/dirty-worktree-protection';

export function getPreflightTriggers(preflight: Record<string, unknown> | null): Record<string, unknown> {
    return isPlainRecord(preflight?.triggers) ? preflight.triggers : {};
}

export function getTriggerPathList(repoRoot: string, preflight: Record<string, unknown>, fieldName: string): string[] {
    const triggers = getPreflightTriggers(preflight);
    return normalizeWorkspaceRelativePaths(repoRoot, triggers[fieldName]);
}

export function getUnchangedProtectedDirtyWorkspaceFiles(
    repoRoot: string,
    preflight: Record<string, unknown>
): Set<string> {
    const triggers = getPreflightTriggers(preflight);
    const protectedFiles = normalizeWorkspaceRelativePaths(repoRoot, triggers.dirty_workspace_protected_files);
    const protectedHashes = isPlainRecord(triggers.dirty_workspace_protected_file_hashes)
        ? triggers.dirty_workspace_protected_file_hashes
        : {};
    const unchanged = new Set<string>();
    for (const protectedFile of protectedFiles) {
        const expectedHash = String(protectedHashes[protectedFile] || '').trim().toLowerCase();
        if (!expectedHash) {
            continue;
        }
        const currentHash = fileSha256(path.resolve(repoRoot, protectedFile));
        if (currentHash && currentHash === expectedHash) {
            unchanged.add(protectedFile);
        }
    }
    return unchanged;
}

export function dirtyBaselineFileMatchesCurrent(
    repoRoot: string,
    changedFile: string,
    dirtyBaselineFileHashes: Record<string, string>
): boolean {
    const normalizedChangedFile = normalizeWorkspaceRelativePath(repoRoot, changedFile);
    if (!normalizedChangedFile) {
        return false;
    }
    const expectedHash = dirtyBaselineFileHashes[normalizedChangedFile];
    if (!expectedHash) {
        return false;
    }
    const currentHash = fileSha256(path.resolve(repoRoot, normalizedChangedFile));
    return !!currentHash && currentHash.trim().toLowerCase() === expectedHash;
}

export type WorkflowConfigFileHashes = Record<string, string | null>;

export function getWorkflowConfigFileHashes(repoRoot: string, preflight: Record<string, unknown>): WorkflowConfigFileHashes {
    const triggers = getPreflightTriggers(preflight);
    const rawHashes = isPlainRecord(triggers.workflow_config_file_hashes)
        ? triggers.workflow_config_file_hashes
        : {};
    const hashes: WorkflowConfigFileHashes = {};
    for (const [rawPath, rawHash] of Object.entries(rawHashes)) {
        countNextStepWork('visit:next-step-preflight-workspace-readiness:event:927');
        const normalizedPath = normalizeWorkspaceRelativePath(repoRoot, rawPath);
        if (!normalizedPath) {
            continue;
        }
        hashes[normalizedPath] = typeof rawHash === 'string'
            ? rawHash.trim().toLowerCase() || null
            : null;
    }
    return hashes;
}

export function getWorkflowConfigHashViolations(
    repoRoot: string,
    workflowConfigFiles: readonly string[],
    workflowConfigFileHashes: WorkflowConfigFileHashes
): string[] {
    const violations: string[] = [];
    for (const entry of workflowConfigFiles) {
        const normalizedPath = normalizeWorkspaceRelativePath(repoRoot, entry);
        if (!normalizedPath) {
            violations.push(`invalid workflow-config path '${entry}'`);
            continue;
        }
        const hasBaseline = Object.prototype.hasOwnProperty.call(workflowConfigFileHashes, normalizedPath);
        const expectedHash = hasBaseline ? workflowConfigFileHashes[normalizedPath] : null;
        if (!expectedHash) {
            violations.push(`missing workflow_config_file_hashes baseline for ${normalizedPath}`);
            continue;
        }
        const currentHash = fileSha256(path.resolve(repoRoot, normalizedPath));
        if (!currentHash) {
            violations.push(`current workflow-config file ${normalizedPath} is missing or unreadable`);
            continue;
        }
        const normalizedCurrentHash = currentHash.trim().toLowerCase();
        if (normalizedCurrentHash !== expectedHash) {
            violations.push(
                `workflow-config ${normalizedPath} sha256 expected=${expectedHash} current=${normalizedCurrentHash}`
            );
        }
    }
    return violations;
}

export function filterSourceCheckoutGeneratedRuntimeArtifacts(repoRoot: string, changedFiles: readonly string[]): string[] {
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    return [...new Set(
        changedFiles
            .map((entry) => normalizePath(entry))
            .filter((entry) => entry && !isSourceCheckoutGeneratedRuntimeArtifactPath(entry, isSourceCheckout))
    )].sort();
}
