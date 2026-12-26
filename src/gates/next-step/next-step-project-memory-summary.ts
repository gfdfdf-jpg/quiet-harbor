import * as path from 'node:path';
import { resolveBundleNameForTarget } from '../../core/constants';
import {
    readProjectMemoryImpactProjection,
    type ProjectMemoryImpactEvidenceStatus,
    type ProjectMemoryImpactLifecycleEvidence,
    type ProjectMemoryImpactStatus
} from '../project-memory-impact/project-memory-impact';
import { collectScopedChangedProjectMemoryFiles } from '../project-memory-impact/project-memory-impact-routing';
import { collectChangedProjectMemoryFiles } from '../project-memory-impact/project-memory-impact-update-evidence';
import { normalizePath } from '../shared/helpers';

export interface NextStepProjectMemorySummary {
    enabled: boolean;
    required: boolean;
    mode: string;
    evidence_status: ProjectMemoryImpactEvidenceStatus;
    status: ProjectMemoryImpactStatus | null;
    update_needed: boolean | null;
    affected_memory_files: string[];
    updated_memory_files: string[];
    command_updated_memory_files: string[];
    command_skipped_memory_files: string[];
    command_update_inference_error: string | null;
    compact_status: string | null;
    compact_refreshed: boolean | null;
    artifact_path: string;
    update_artifact_path: string;
    visible_summary_line: string;
}

function normalizeMemoryFiles(files: readonly string[]): string[] {
    return files.map((file) => normalizePath(file)).filter(Boolean).sort();
}

function resolveProjectMemoryCommandUpdateSplit(
    repoRoot: string,
    evidence: ProjectMemoryImpactLifecycleEvidence,
    currentArtifact: ReturnType<typeof readProjectMemoryImpactProjection> | null
): { updated: string[]; skipped: string[]; error: string | null } {
    const affected = normalizeMemoryFiles(currentArtifact?.affected_memory_files || evidence.affected_memory_files);
    const recordedUpdated = normalizeMemoryFiles(
        currentArtifact?.update_evidence.updated_memory_files || evidence.updated_memory_files
    );
    const updateNeeded = currentArtifact?.update_needed ?? evidence.update_needed;
    if (updateNeeded !== true || affected.length === 0) {
        return { updated: recordedUpdated, skipped: [], error: null };
    }
    const splitAffected = (updated: string[]) => ({
        updated,
        skipped: affected.filter((candidate) => !updated.includes(candidate)),
        error: null
    });
    const updateEvidenceAccepted = currentArtifact
        ? currentArtifact.status === 'UPDATED' && currentArtifact.update_evidence.status === 'VALID'
        : evidence.evidence_status === 'CURRENT' && evidence.status === 'UPDATED';
    if (updateEvidenceAccepted && recordedUpdated.length > 0) {
        return splitAffected(recordedUpdated);
    }
    const affectedSet = new Set(affected);
    const bundleName = resolveBundleNameForTarget(repoRoot);
    const scopedChangedMemoryFiles = currentArtifact
        ? normalizeMemoryFiles(collectScopedChangedProjectMemoryFiles(currentArtifact.changed_files, bundleName))
            .filter((file) => affectedSet.has(file))
        : [];
    const changed = collectChangedProjectMemoryFiles(repoRoot, path.join(repoRoot, bundleName));
    if (changed.error) {
        return scopedChangedMemoryFiles.length > 0
            ? splitAffected(scopedChangedMemoryFiles)
            : { updated: [], skipped: affected, error: changed.error };
    }
    const changedProjectMemoryFiles = [...new Set([
        ...scopedChangedMemoryFiles,
        ...normalizeMemoryFiles(changed.files)
    ])].sort();
    const extraChangedFiles = changedProjectMemoryFiles.filter((file) => !affectedSet.has(file));
    if (extraChangedFiles.length > 0) {
        return {
            updated: [],
            skipped: [],
            error: `Current changed project-memory files include non-candidate files: ${extraChangedFiles.join(', ')}.`
        };
    }
    return splitAffected(changedProjectMemoryFiles);
}

export function buildProjectMemoryNextStepSummary(
    repoRoot: string,
    evidence: ProjectMemoryImpactLifecycleEvidence,
    context?: {
        taskId: string;
        preflightPath?: string | null;
    }
): NextStepProjectMemorySummary {
    const currentArtifact = context
        ? readProjectMemoryImpactProjection({
            repoRoot,
            taskId: context.taskId,
            preflightPath: context.preflightPath
        })
        : null;
    const commandUpdateSplit = resolveProjectMemoryCommandUpdateSplit(repoRoot, evidence, currentArtifact);
    return {
        enabled: evidence.enabled,
        required: evidence.required,
        // The mode a new record needs: a stored record of another configured mode stays stale until it is replaced.
        mode: currentArtifact?.mode ?? evidence.mode,
        evidence_status: evidence.evidence_status,
        status: evidence.status,
        update_needed: currentArtifact?.update_needed ?? evidence.update_needed,
        affected_memory_files: [...(currentArtifact?.affected_memory_files || evidence.affected_memory_files)],
        updated_memory_files: [...(currentArtifact?.update_evidence.updated_memory_files || evidence.updated_memory_files)],
        command_updated_memory_files: commandUpdateSplit.updated,
        command_skipped_memory_files: commandUpdateSplit.skipped,
        command_update_inference_error: commandUpdateSplit.error,
        compact_status: evidence.compact_status,
        compact_refreshed: evidence.compact_refreshed,
        artifact_path: evidence.artifact_path,
        update_artifact_path: evidence.update_artifact_path,
        visible_summary_line: evidence.visible_summary_line
    };
}
