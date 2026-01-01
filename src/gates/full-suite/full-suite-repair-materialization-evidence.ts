import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import {
    hasFullSuiteRepairRestoreClearedEvidence,
    readSplitRequiredLatchEvidence
} from '../next-step/next-step-split-required-latch';
import {
    fileSha256,
    normalizePath
} from '../shared/helpers';
import { readImmutableRegularFileSnapshot } from './full-suite-repair-capture';
import {
    parseRepairChildScopeEvidence,
    sameRepairChildScopes
} from './full-suite-repair-child-scope';
import {
    LEGACY_REPAIR_ARTIFACT_SCHEMA_VERSION,
    REPAIR_ARTIFACT_SCHEMA_VERSION
} from './full-suite-repair-contracts';
import type {
    RepairChildScopeEvidence,
    RepairWipManifest
} from './full-suite-repair-contracts';
import {
    isRepairQualifiedFullSuiteArtifact,
    sameRepairChildTaskIds
} from './full-suite-repair-decomposition';
import {
    isSha256,
    parseRepairWipManifest,
    resolveInputPathInsideRepo,
    validatePhysicalRepoContainment
} from './full-suite-repair-manifest';

interface MaterializationEvidenceParams {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    fullSuiteArtifactPath: string;
    childTaskId: string | null;
    childTaskIds?: string[];
}

export interface FullSuiteRepairTaskMaterializationEvidence {
    materialized: boolean;
    reason: string;
    artifact_path: string;
    child_task_id?: string | null;
    child_task_ids?: string[];
    child_scopes?: RepairChildScopeEvidence[];
    scoped_handoff?: boolean;
    wip_manifest_path?: string | null;
    wip_manifest_sha256?: string | null;
    split_required_artifact_path?: string | null;
}

/** The validated value, or the reason why the evidence is rejected. */
type Checked<T> = { value: T; reason?: undefined } | { value?: undefined; reason: string };

export function resolveFullSuiteRepairTaskArtifactPath(reviewsRoot: string, taskId: string): string {
    return path.join(reviewsRoot, `${taskId}-full-suite-repair-task.json`);
}

function checkMaterializedChildTaskIds(
    artifact: Record<string, unknown>,
    params: Pick<MaterializationEvidenceParams, 'taskId' | 'childTaskId' | 'childTaskIds'>
): Checked<string[]> {
    if (artifact.task_id !== params.taskId) {
        return { reason: 'task-test repair artifact task_id mismatch' };
    }
    if (
        artifact.schema_version !== REPAIR_ARTIFACT_SCHEMA_VERSION
        && artifact.schema_version !== LEGACY_REPAIR_ARTIFACT_SCHEMA_VERSION
    ) {
        return {
            reason:
                `task-test repair artifact schema_version must be ${REPAIR_ARTIFACT_SCHEMA_VERSION} `
                + `or legacy ${LEGACY_REPAIR_ARTIFACT_SCHEMA_VERSION}`
        };
    }
    const rawChildTaskIds = Array.isArray(artifact.child_task_ids)
        ? artifact.child_task_ids
        : [];
    const childTaskIds = rawChildTaskIds
        .map((entry) => typeof entry === 'string' ? entry.trim() : '')
        .filter(Boolean);
    const childTaskIdsWellFormed = rawChildTaskIds.every((entry) => (
        typeof entry === 'string'
        && entry.length > 0
        && entry === entry.trim()
        && !/[\u0000-\u001F\u007F]/u.test(entry)
    ));
    if (
        !childTaskIdsWellFormed
        || childTaskIds.length < 1
        || new Set(childTaskIds).size !== childTaskIds.length
        || Object.prototype.hasOwnProperty.call(artifact, 'child_task_id')
    ) {
        return { reason: 'task-test repair artifact requires one or more unique child_task_ids and must not use child_task_id' };
    }
    if (params.childTaskId && !childTaskIds.includes(params.childTaskId)) {
        return { reason: 'task-test repair artifact does not include requested repair child' };
    }
    if (params.childTaskIds && !sameRepairChildTaskIds(childTaskIds, params.childTaskIds)) {
        return { reason: 'task-test repair artifact child_task_ids mismatch' };
    }
    return { value: childTaskIds };
}

function readBoundWipManifest(
    repoRoot: string,
    artifact: Record<string, unknown>
): Checked<{ path: string; sha256: string; manifest: RepairWipManifest }> {
    let manifestPath = String(artifact.wip_manifest_path || '');
    try {
        manifestPath = resolveInputPathInsideRepo(repoRoot, manifestPath, 'WipManifestPath');
    } catch {
        return { reason: 'task-test repair WIP manifest path escapes repo root' };
    }
    const expectedSha256 = String(artifact.wip_manifest_sha256 || '').trim();
    let manifestBytes: Buffer;
    try {
        manifestBytes = readImmutableRegularFileSnapshot({
            repoRoot,
            filePath: manifestPath,
            label: 'task-test repair WIP manifest'
        }).content;
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return { reason: `task-test repair WIP manifest cannot be read safely: ${message}` };
    }
    const actualSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    if (!isSha256(expectedSha256) || actualSha256 !== expectedSha256) {
        return { reason: 'task-test repair WIP manifest sha256 mismatch' };
    }
    let manifestValue: unknown = null;
    try {
        manifestValue = JSON.parse(manifestBytes.toString('utf8')) as unknown;
    } catch {
        manifestValue = null;
    }
    const { manifest, violations } = parseRepairWipManifest(repoRoot, manifestPath, manifestValue);
    return manifest
        ? { value: { path: manifestPath, sha256: expectedSha256, manifest } }
        : { reason: `task-test repair WIP manifest schema is invalid: ${violations.join(' ')}` };
}

/** The current schema requires equal scopes in the artifact and the manifest; the legacy schema must claim none. */
function checkMaterializedChildScopes(
    repoRoot: string,
    artifact: Record<string, unknown>,
    manifest: RepairWipManifest,
    childTaskIds: string[]
): Checked<RepairChildScopeEvidence[] | null> {
    if (artifact.schema_version !== REPAIR_ARTIFACT_SCHEMA_VERSION) {
        return Object.prototype.hasOwnProperty.call(artifact, 'child_scopes') || manifest.child_scopes !== undefined
            ? { reason: 'legacy task-test repair evidence must not claim scoped handoff fields' }
            : { value: null };
    }
    const artifactScopes = parseRepairChildScopeEvidence(
        repoRoot,
        artifact.child_scopes,
        childTaskIds,
        'task-test repair artifact child_scopes'
    );
    if (!artifactScopes.scopes) {
        return { reason: `task-test repair artifact child_scopes are invalid: ${artifactScopes.violations.join(' ')}` };
    }
    const manifestScopes = parseRepairChildScopeEvidence(
        repoRoot,
        manifest.child_scopes,
        childTaskIds,
        'task-test repair WIP manifest child_scopes'
    );
    if (!manifestScopes.scopes) {
        return { reason: `task-test repair WIP manifest child_scopes are invalid: ${manifestScopes.violations.join(' ')}` };
    }
    return sameRepairChildScopes(artifactScopes.scopes, manifestScopes.scopes)
        ? { value: artifactScopes.scopes }
        : { reason: 'task-test repair artifact and WIP manifest child_scopes mismatch' };
}

export function readFullSuiteRepairTaskMaterializationEvidence(
    params: MaterializationEvidenceParams
): FullSuiteRepairTaskMaterializationEvidence {
    const { repoRoot, taskId } = params;
    let artifactPath = resolveFullSuiteRepairTaskArtifactPath(params.reviewsRoot, taskId);
    const reject = (reason: string) => ({ materialized: false, reason, artifact_path: normalizePath(artifactPath) });
    let artifact: unknown = null;
    try {
        const reviewsRoot = resolveInputPathInsideRepo(repoRoot, params.reviewsRoot, 'ReviewsRoot');
        artifactPath = resolveFullSuiteRepairTaskArtifactPath(reviewsRoot, taskId);
        const containmentViolations = validatePhysicalRepoContainment(
            repoRoot,
            artifactPath,
            'task-test repair materialization artifact'
        );
        if (containmentViolations.length > 0) {
            return reject(`task-test repair materialization artifact is outside its physical repository boundary: ${containmentViolations.join(' ')}`);
        }
        if (!fs.existsSync(artifactPath)) {
            return reject(`task-test repair materialization artifact is missing at ${normalizePath(artifactPath)}`);
        }
        const artifactSnapshot = readImmutableRegularFileSnapshot({
            repoRoot,
            filePath: artifactPath,
            label: 'task-test repair materialization artifact'
        });
        artifact = JSON.parse(artifactSnapshot.content.toString('utf8')) as unknown;
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return reject(`task-test repair materialization artifact cannot be read safely: ${message}`);
    }
    if (!isPlainRecord(artifact)) {
        return reject(`task-test repair materialization artifact is invalid at ${normalizePath(artifactPath)}`);
    }
    const children = checkMaterializedChildTaskIds(artifact, params);
    if (!children.value) return reject(children.reason);
    if (artifact.status !== 'MATERIALIZED') {
        return reject('task-test repair artifact status is not MATERIALIZED');
    }
    const expectedFullSuiteSha = fileSha256(params.fullSuiteArtifactPath);
    if (!expectedFullSuiteSha || artifact.full_suite_artifact_sha256 !== expectedFullSuiteSha) {
        return reject('task-test repair artifact is not bound to the current task-test artifact');
    }
    const wip = readBoundWipManifest(repoRoot, artifact);
    if (!wip.value) return reject(wip.reason);
    const { manifest } = wip.value;
    if (manifest.task_id !== taskId) {
        return reject('task-test repair WIP manifest task_id mismatch');
    }
    if (!sameRepairChildTaskIds(manifest.child_task_ids, children.value)) {
        return reject('task-test repair WIP manifest child_task_ids mismatch');
    }
    const childScopes = checkMaterializedChildScopes(repoRoot, artifact, manifest, children.value);
    if (childScopes.value === undefined) return reject(childScopes.reason);
    if (manifest.full_suite_artifact_sha256 !== expectedFullSuiteSha) {
        return reject('task-test repair WIP manifest is not bound to the current task-test artifact');
    }
    return {
        materialized: true,
        reason: 'task-test repair child handoff and WIP manifest are materialized',
        artifact_path: normalizePath(artifactPath),
        child_task_id: null,
        child_task_ids: children.value,
        ...(childScopes.value ? { child_scopes: childScopes.value } : {}),
        scoped_handoff: childScopes.value !== null,
        wip_manifest_path: normalizePath(wip.value.path),
        wip_manifest_sha256: wip.value.sha256,
        split_required_artifact_path: typeof artifact.split_required_artifact_path === 'string'
            ? normalizePath(artifact.split_required_artifact_path)
            : null
    };
}

/**
 * The restored parent revalidates its original command when the failure that qualified the materialization is still
 * the current artifact, the authenticated handoff is bound to it, and the restore cleared the parent latch. An
 * unattributed broad failure qualifies the handoff, so it also qualifies the restored-parent revalidation.
 */
export function isRestoredFullSuiteRepairParent(params: {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    fullSuiteArtifactPath: string;
    artifact: unknown;
}): boolean {
    if (!isRepairQualifiedFullSuiteArtifact(params.artifact, params.taskId)) {
        return false;
    }
    const { reviewsRoot, eventsRoot, taskId } = params;
    const latchEvidence = readSplitRequiredLatchEvidence({ reviewsRoot, eventsRoot, taskId });
    return hasFullSuiteRepairRestoreClearedEvidence({ eventsRoot, taskId, latchEvidence })
        && readFullSuiteRepairTaskMaterializationEvidence({ repoRoot: params.repoRoot, reviewsRoot, taskId,
            fullSuiteArtifactPath: params.fullSuiteArtifactPath, childTaskId: null }).materialized;
}
