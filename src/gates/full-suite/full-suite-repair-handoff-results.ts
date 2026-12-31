import { normalizePath } from '../shared/helpers';
import { formatFullSuiteRepairOutput } from './full-suite-repair-contracts';
import type { FullSuiteRepairTaskMaterializationResult } from './full-suite-repair-contracts';
import type { RepairHandoff } from './full-suite-repair-handoff-commit';
import type { FullSuiteRepairTaskMaterializationEvidence } from './full-suite-repair-materialization-evidence';

export function buildBlockedResult(params: {
    repoRoot: string;
    taskId: string;
    artifactPath: string;
    action: string;
    violations: string[];
    childTaskIds?: string[];
    wipManifestPath?: string | null;
    splitRequiredArtifactPath?: string | null;
    detailsPath?: string;
    legacyDetails?: string[];
}): FullSuiteRepairTaskMaterializationResult {
    const { repoRoot, taskId, violations } = params;
    return {
        status: 'BLOCKED',
        task_id: taskId,
        child_task_id: null,
        child_task_ids: params.childTaskIds ?? [],
        artifact_path: normalizePath(params.artifactPath),
        wip_manifest_path: params.wipManifestPath ?? null,
        split_required_artifact_path: params.splitRequiredArtifactPath ?? null,
        violations,
        output_lines: formatFullSuiteRepairOutput({
            repoRoot,
            taskId,
            status: 'BLOCKED',
            action: params.action,
            reason: violations.join(' '),
            detailsPath: params.detailsPath ?? params.artifactPath,
            legacyLines: [
                'FULL_SUITE_REPAIR_TASK_BLOCKED',
                ...(params.legacyDetails ?? []),
                ...violations.map((violation) => `Violation: ${violation}`)
            ]
        })
    };
}

export function buildExistingHandoffResult(
    evidence: FullSuiteRepairTaskMaterializationEvidence,
    { repoRoot, taskId, artifactPath, childTaskIds }: Pick<RepairHandoff, 'repoRoot' | 'taskId' | 'artifactPath' | 'childTaskIds'>
): FullSuiteRepairTaskMaterializationResult {
    const wipManifestPath = evidence.wip_manifest_path || null;
    const splitRequiredArtifactPath = evidence.split_required_artifact_path || null;
    if (!evidence.scoped_handoff || !evidence.child_scopes) {
        return buildBlockedResult({
            repoRoot,
            taskId,
            artifactPath,
            action: 'Restore or migrate the legacy suspended parent WIP before materializing a scoped handoff.',
            violations: [
                'task-test repair materialized handoff predates scoped child isolation; restore or migrate the '
                + 'legacy suspended parent WIP and do not rematerialize over its capture.'
            ],
            childTaskIds,
            wipManifestPath,
            splitRequiredArtifactPath,
            legacyDetails: [`WipManifestPath: ${wipManifestPath || '<missing>'}`]
        });
    }
    return {
        status: 'ALREADY_MATERIALIZED',
        task_id: taskId,
        child_task_id: null,
        child_task_ids: childTaskIds,
        artifact_path: normalizePath(artifactPath),
        wip_manifest_path: wipManifestPath,
        split_required_artifact_path: splitRequiredArtifactPath,
        violations: [],
        output_lines: formatFullSuiteRepairOutput({
            repoRoot,
            taskId,
            status: 'ALREADY_MATERIALIZED',
            action: 'Continue parent routing through the existing repair children.',
            reason: evidence.reason,
            detailsPath: artifactPath,
            legacyLines: [
                'FULL_SUITE_REPAIR_TASK_ALREADY_MATERIALIZED',
                `ChildTaskIds: ${childTaskIds.join(', ')}`,
                `ArtifactPath: ${normalizePath(artifactPath)}`,
                `Reason: ${evidence.reason}`
            ]
        })
    };
}
