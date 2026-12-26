import { taskManualValidationDirectory } from '../../core/orchestrator-paths';
import { createHash } from 'node:crypto';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { observedInvocationValue, readInvocationFileContent, readInvocationPathObservation } from '../../core/invocation-file-observation';
import { isPlainRecord } from '../../core/records';
import type { StagedBlobFingerprints } from '../../core/staged-index-fingerprints';
import { isReviewReuseNeutralCloseoutEvidencePath } from '../scope/closeout-evidence-paths';
import { normalizePath } from '../shared/helpers';
import { getSafeWorktreePathState } from '../workspace/worktree-path-state';
import { getDetectionSource, usesStagedContent } from './review-scope-content-fingerprint';

const REVIEW_REUSE_NEUTRAL_WORKFLOW_CONFIG_PATHS = new Set([
    'garda-agent-orchestrator/live/config/workflow-config.json',
    'live/config/workflow-config.json'
]);

const REVIEW_REUSE_NEUTRAL_WORKFLOW_CONFIG_FIELDS = new Set([
    'review_cycle_guard.max_failed_non_test_reviews',
    'review_cycle_guard.max_total_non_test_reviews'
]);

function canonicalJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((entry) => canonicalJsonValue(entry));
    }
    if (isPlainRecord(value)) {
        return Object.keys(value)
            .sort()
            .reduce<Record<string, unknown>>((accumulator, key) => {
                accumulator[key] = canonicalJsonValue(value[key]);
                return accumulator;
            }, {});
    }
    return value;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
    return JSON.stringify(canonicalJsonValue(left)) === JSON.stringify(canonicalJsonValue(right));
}

function collectJsonDiffPaths(left: unknown, right: unknown, parentPath = ''): string[] {
    if (jsonValuesEqual(left, right)) {
        return [];
    }
    if (!isPlainRecord(left) || !isPlainRecord(right)) {
        return [parentPath || '<root>'];
    }
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    const diffPaths: string[] = [];
    for (const key of [...keys].sort()) {
        const childPath = parentPath ? `${parentPath}.${key}` : key;
        diffPaths.push(...collectJsonDiffPaths(left[key], right[key], childPath));
    }
    return diffPaths;
}

function readGitObjectText(repoRoot: string, objectName: string): string | null {
    try {
        const result = childProcess.spawnSync('git', ['show', objectName], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: 30_000
        });
        if (result.status !== 0) {
            return null;
        }
        return String(result.stdout || '');
    } catch {
        return null;
    }
}

function readCurrentWorkflowConfigText(
    repoRoot: string,
    preflight: Record<string, unknown>,
    relativePath: string
): string | null {
    if (usesStagedContent(preflight)) {
        const stagedText = readGitObjectText(repoRoot, `:${relativePath}`);
        if (stagedText !== null) {
            return stagedText;
        }
        if (getDetectionSource(preflight) === 'git_staged_only') {
            return null;
        }
    }

    const absolutePath = path.resolve(repoRoot, ...relativePath.split('/'));
    try {
        const observedPath = readInvocationPathObservation(absolutePath);
        if (observedPath) {
            if (!observedInvocationValue(observedPath.targetStat).isFile()) return null;
            const content = readInvocationFileContent(absolutePath)!;
            if (content.size <= 128 * 1024 * 1024) return content.copyBytes().toString('utf8');
            const bytes = fs.readFileSync(absolutePath);
            if (createHash('sha256').update(bytes).digest('hex') !== content.sha256)
                throw new Error('Workflow config changed after observation: ' + absolutePath);
            return bytes.toString('utf8');
        }
        if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) return null;
        return fs.readFileSync(absolutePath, 'utf8');
    } catch {
        return null;
    }
}

export function isReviewReuseNeutralWorkflowConfigChange(
    preflight: Record<string, unknown>,
    repoRoot: string,
    filePath: string
): boolean {
    const relativePath = normalizePath(filePath);
    if (!REVIEW_REUSE_NEUTRAL_WORKFLOW_CONFIG_PATHS.has(relativePath)) {
        return false;
    }

    const baselineText = readGitObjectText(repoRoot, `HEAD:${relativePath}`);
    const currentText = readCurrentWorkflowConfigText(repoRoot, preflight, relativePath);
    if (baselineText === null || currentText === null) {
        return false;
    }

    try {
        const baseline = JSON.parse(baselineText) as unknown;
        const current = JSON.parse(currentText) as unknown;
        const diffPaths = collectJsonDiffPaths(baseline, current);
        return diffPaths.every((diffPath) => REVIEW_REUSE_NEUTRAL_WORKFLOW_CONFIG_FIELDS.has(diffPath));
    } catch {
        return false;
    }
}

function getTaskOwnedManualValidationEvidenceTail(repoRoot: string, preflight: Record<string, unknown>, filePath: string): string | null {
    const taskId = String(preflight.task_id || '').trim();
    if (!taskId) {
        return null;
    }
    const normalizedPath = normalizePath(filePath);
    const prefix = taskManualValidationDirectory(taskId, repoRoot) + '/';
    return normalizedPath.startsWith(prefix) ? normalizedPath.slice(prefix.length) : null;
}

function isAllowedManualValidationEvidenceTail(tail: string): boolean {
    return (
        tail === 'review-evidence.json'
        || tail === 'selector.json'
        || (/^[A-Za-z0-9._-]+\.log$/).test(tail)
    );
}

export function collectReviewReuseNeutralEvidenceFiles(
    preflight: Record<string, unknown>,
    repoRoot: string,
    allChangedFiles: readonly string[],
    stagedBlobFingerprints?: Pick<StagedBlobFingerprints, 'get'>
): string[] {
    return allChangedFiles
        .filter((filePath) => {
            const tail = getTaskOwnedManualValidationEvidenceTail(repoRoot, preflight, filePath);
            if (!tail || !isAllowedManualValidationEvidenceTail(tail)) {
                return false;
            }
            if (usesStagedContent(preflight)) {
                const stagedFingerprint = stagedBlobFingerprints?.get(filePath) || null;
                if (stagedFingerprint) {
                    const stagedMode = stagedFingerprint.split(':')[1];
                    return stagedMode === '100644' || stagedMode === '100755';
                }
                if (getDetectionSource(preflight) === 'git_staged_only') {
                    return false;
                }
            }
            return getSafeWorktreePathState(repoRoot, filePath).status === 'file';
        })
        .sort();
}

export function collectReviewReuseNeutralConfigFiles(
    preflight: Record<string, unknown>,
    repoRoot: string,
    allChangedFiles: readonly string[]
): string[] {
    return allChangedFiles
        .filter((filePath) => isReviewReuseNeutralWorkflowConfigChange(preflight, repoRoot, filePath))
        .sort();
}

export function collectReviewReuseNeutralCloseoutFiles(allChangedFiles: readonly string[]): string[] {
    return allChangedFiles
        .filter((filePath) => isReviewReuseNeutralCloseoutEvidencePath(filePath))
        .sort();
}
