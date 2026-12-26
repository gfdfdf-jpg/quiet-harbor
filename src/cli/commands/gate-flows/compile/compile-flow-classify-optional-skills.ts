import * as path from 'node:path';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import {
    buildOptionalSkillSelectionArtifact,
    isMandatoryOptionalSkillSelectionPolicyMode,
    isOptionalSkillSelectionPolicyConfigured,
    readOptionalSkillSelectionPolicyConfig,
    type OptionalSkillPathEvidenceSource,
    type OptionalSkillSelectionPhase,
    writeOptionalSkillSelectionArtifact
} from '../../../../runtime/optional-skill-selection';
import { normalizeOptionalPath, removeArtifactIfExists, writeTextArtifact } from '../../../gate-cli/gates-artifacts';
import { getErrorMessage } from './gate-flow-helpers';
import { normalizePortablePathList, pathScopeContainsAll, readApprovedTaskPlan } from './compile-flow-classify-plan-scope';
import { resolveOptionalSkillTaskText } from './compile-flow-shared-evidence';

function resolveOptionalSkillSelectionPhaseInput(input: {
    changedFiles: readonly string[];
    plannedChangedFiles: readonly string[];
    taskPlanScopeFiles: readonly string[];
    explicitChangedFilesProvided: boolean;
}): {
    selectionPhase: OptionalSkillSelectionPhase;
    pathEvidenceSource: OptionalSkillPathEvidenceSource;
} {
    const changedFiles = normalizePortablePathList(input.changedFiles);
    if (changedFiles.length === 0) {
        return {
            selectionPhase: 'pre_implementation',
            pathEvidenceSource: 'none'
        };
    }
    if (pathScopeContainsAll(input.plannedChangedFiles, changedFiles)) {
        return {
            selectionPhase: 'pre_implementation',
            pathEvidenceSource: 'planned_changed_files'
        };
    }
    if (pathScopeContainsAll(input.taskPlanScopeFiles, changedFiles)) {
        return {
            selectionPhase: 'pre_implementation',
            pathEvidenceSource: 'task_plan_scope'
        };
    }
    if (input.explicitChangedFilesProvided) {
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

function getSelectionArtifactPath(orchestratorRoot: string, taskId: string): string | null {
    return normalizeOptionalPath(path.join(orchestratorRoot, 'runtime', 'reviews', `${taskId}-optional-skill-selection.json`));
}

/**
 * Selects optional skills for the classified scope and records the outcome in the preflight.
 * Returns null when no selection policy is configured.
 */
export function previewOptionalSkillSelection(input: {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    taskModeEvidence: ReturnType<typeof getTaskModeEvidence>;
    taskIntent: unknown;
    currentTaskSummary: string | null;
    explicitChangedFilesProvided: boolean;
}, result: ClassifyChangeResult) {
    const { repoRoot, orchestratorRoot, taskId, taskModeEvidence } = input;
    const { selectionPhase, pathEvidenceSource } = resolveOptionalSkillSelectionPhaseInput({
        changedFiles: result.changed_files,
        plannedChangedFiles: taskModeEvidence.planned_changed_files || [],
        taskPlanScopeFiles: readApprovedTaskPlan(repoRoot, taskId, taskModeEvidence)?.scope_files ?? [],
        explicitChangedFilesProvided: input.explicitChangedFilesProvided
    });
    const policyMode = isOptionalSkillSelectionPolicyConfigured(orchestratorRoot)
        ? readOptionalSkillSelectionPolicyConfig(orchestratorRoot).mode
        : null;
    const taskText = resolveOptionalSkillTaskText(repoRoot, taskId, input.taskIntent, input.currentTaskSummary);
    if (policyMode === null) {
        return null;
    }
    const selectionInput = {
        taskText,
        changedPaths: result.changed_files,
        targetRoot: repoRoot,
        selectionPhase,
        pathEvidenceSource
    };
    let preview: ReturnType<typeof buildOptionalSkillSelectionArtifact> | null = null;
    try {
        result.optional_skill_selection = {
            artifact_path: policyMode === 'off' ? null : getSelectionArtifactPath(orchestratorRoot, taskId),
            policy_mode: policyMode,
            decision: null,
            visible_summary_line: policyMode === 'off'
                ? 'Optional skills: as_is (reason: policy_off)'
                : null
        };
        if (policyMode !== 'off') {
            preview = buildOptionalSkillSelectionArtifact(orchestratorRoot, taskId, selectionInput);
            result.optional_skill_selection = {
                artifact_path: normalizeOptionalPath(preview.artifactPath),
                policy_mode: preview.payload.policy_mode,
                decision: preview.payload.decision,
                selection_phase: preview.payload.selection_phase,
                path_evidence_source: preview.payload.path_evidence_source,
                visible_summary_line: preview.payload.visible_summary_line
            };
        }
    } catch (error: unknown) {
        if (isMandatoryOptionalSkillSelectionPolicyMode(policyMode)) {
            throw error;
        }
        result.optional_skill_selection = {
            artifact_path: getSelectionArtifactPath(orchestratorRoot, taskId),
            policy_mode: policyMode,
            decision: null,
            visible_summary_line: null,
            warning: getErrorMessage(error)
        };
    }
    return { orchestratorRoot, taskId, policyMode, selectionInput, preview };
}

/**
 * Publishes the previewed selection bound to the written preflight bytes. A failure under a mandatory policy
 * removes the preflight; otherwise the preflight is rewritten with the warning and its new text is returned.
 */
export function publishOptionalSkillSelection(
    selection: NonNullable<ReturnType<typeof previewOptionalSkillSelection>>,
    preflightPath: string,
    preflightSha256: string,
    result: ClassifyChangeResult
): { artifactPath: string | null; rewrittenPreflightText: string | null } {
    const { orchestratorRoot, taskId, policyMode, selectionInput, preview } = selection;
    const mandatory = isMandatoryOptionalSkillSelectionPolicyMode(policyMode);
    if (!preview) {
        if (mandatory) {
            removeArtifactIfExists(preflightPath);
            throw new Error('Optional skill selection artifact is required for the current policy mode, but no current-cycle artifact could be materialized.');
        }
        return { artifactPath: null, rewrittenPreflightText: null };
    }
    let written: ReturnType<typeof writeOptionalSkillSelectionArtifact>;
    try {
        written = writeOptionalSkillSelectionArtifact(orchestratorRoot, taskId, {
            ...selectionInput,
            preflightPath,
            preflightSha256,
            preparedArtifact: preview,
            loadedHeadlinesCache: preview.loadedHeadlinesCache || null
        });
    } catch (error: unknown) {
        if (mandatory) {
            removeArtifactIfExists(preflightPath);
            throw error;
        }
        result.optional_skill_selection = {
            artifact_path: getSelectionArtifactPath(orchestratorRoot, taskId),
            policy_mode: policyMode,
            decision: preview.payload.decision || null,
            visible_summary_line: preview.payload.visible_summary_line || null,
            warning: getErrorMessage(error)
        };
        const rewrittenPreflightText = `${JSON.stringify(result, null, 2)}\n`;
        writeTextArtifact(preflightPath, rewrittenPreflightText);
        return { artifactPath: null, rewrittenPreflightText };
    }
    return { artifactPath: normalizeOptionalPath(written.artifactPath), rewrittenPreflightText: null };
}
