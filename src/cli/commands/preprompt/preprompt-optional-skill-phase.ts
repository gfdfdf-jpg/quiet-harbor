import * as fs from 'node:fs';
import {
    computeTaskPlanDigest,
    isApprovedPlan,
    validateTaskPlan
} from '../../../schemas/task-plan';
import { resolvePathInsideRepo } from '../../../gates/shared/helpers';
import type {
    OptionalSkillPathEvidenceSource,
    OptionalSkillSelectionPhase
} from '../../../runtime/optional-skill-selection';

export function readPlannedChangedFiles(taskModePayload: Record<string, unknown> | null): string[] {
    if (!Array.isArray(taskModePayload?.planned_changed_files)) {
        return [];
    }
    return taskModePayload.planned_changed_files
        .map((entry) => String(entry || '').trim().replace(/\\/g, '/'))
        .filter(Boolean);
}

function normalizePortablePathList(paths: readonly string[] | null | undefined): string[] {
    return [...new Set((Array.isArray(paths) ? paths : [])
        .map((entry) => String(entry || '').replace(/\\/g, '/').trim())
        .filter(Boolean))]
        .sort();
}

function pathScopeContainsAll(scopePaths: readonly string[], changedPaths: readonly string[]): boolean {
    if (changedPaths.length === 0) {
        return true;
    }
    const scope = new Set(normalizePortablePathList(scopePaths));
    return normalizePortablePathList(changedPaths).every((entry) => scope.has(entry));
}

function readApprovedTaskPlanScopeFiles(
    repoRoot: string,
    taskId: string,
    taskModePayload: Record<string, unknown> | null
): string[] {
    const planMetadata = taskModePayload?.plan;
    if (!planMetadata || typeof planMetadata !== 'object' || Array.isArray(planMetadata)) {
        return [];
    }
    const planRecord = planMetadata as Record<string, unknown>;
    const planPath = String(planRecord.plan_path || '').trim();
    const planSha256 = String(planRecord.plan_sha256 || '').trim();
    if (!planPath || !planSha256) {
        return [];
    }
    try {
        const planFilePath = resolvePathInsideRepo(planPath, repoRoot, { allowMissing: false });
        if (!planFilePath || !fs.existsSync(planFilePath) || !fs.statSync(planFilePath).isFile()) {
            return [];
        }
        const validatedPlan = validateTaskPlan(JSON.parse(fs.readFileSync(planFilePath, 'utf8')));
        if (validatedPlan.task_id !== taskId || !isApprovedPlan(validatedPlan)) {
            return [];
        }
        const currentDigest = computeTaskPlanDigest(validatedPlan);
        if (currentDigest !== planSha256) {
            return [];
        }
        return normalizePortablePathList(validatedPlan.scope_files);
    } catch {
        return [];
    }
}

export function resolveOptionalSkillPreviewPhaseInput(
    repoRoot: string,
    taskId: string,
    preflightPayload: Record<string, unknown> | null,
    taskModePayload: Record<string, unknown> | null,
    previewChangedPaths: readonly string[]
): {
    selectionPhase: OptionalSkillSelectionPhase;
    pathEvidenceSource: OptionalSkillPathEvidenceSource;
} {
    const changedPaths = normalizePortablePathList(previewChangedPaths);
    if (changedPaths.length === 0) {
        return {
            selectionPhase: 'pre_implementation',
            pathEvidenceSource: 'none'
        };
    }
    const plannedChangedFiles = readPlannedChangedFiles(taskModePayload);
    if (!preflightPayload || pathScopeContainsAll(plannedChangedFiles, changedPaths)) {
        return {
            selectionPhase: 'pre_implementation',
            pathEvidenceSource: 'planned_changed_files'
        };
    }
    if (pathScopeContainsAll(readApprovedTaskPlanScopeFiles(repoRoot, taskId, taskModePayload), changedPaths)) {
        return {
            selectionPhase: 'pre_implementation',
            pathEvidenceSource: 'task_plan_scope'
        };
    }
    if (String(preflightPayload.detection_source || '').trim() === 'explicit_changed_files') {
        return {
            selectionPhase: 'pre_implementation',
            pathEvidenceSource: 'explicit_scope'
        };
    }
    return {
        selectionPhase: 'post_diff',
        pathEvidenceSource: 'actual_changed_files'
    };
}
