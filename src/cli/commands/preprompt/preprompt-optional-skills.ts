import * as path from 'node:path';
import {
    buildCurrentCycleOptionalSkillActivationIndex,
    buildCurrentCycleOptionalSkillDeclineIndex,
    buildMandatoryCurrentCycleOptionalSkillActivationIndex,
    buildOptionalSkillSelectionArtifact,
    computeOptionalSkillTaskTextSha256,
    getOptionalSkillSelectionArtifactPath,
    getOptionalSkillSelectionArtifactViolations,
    isMandatoryOptionalSkillSelectionPolicyMode,
    isOptionalSkillSelectionPolicyConfigured,
    loadOptionalSkillSelectionHeadlinesCache,
    normalizeOptionalSkillPathEvidenceSource,
    normalizeOptionalSkillSelectionPhase,
    readOptionalSkillSelectionArtifact,
    readOptionalSkillSelectionPolicyConfig,
    readOptionalSkillSelectionTimelineEvidence,
    type OptionalSkillPathEvidenceSource,
    type OptionalSkillSelectionArtifact,
    type OptionalSkillSelectionArtifactData,
    type OptionalSkillSelectionPhase,
    type OptionalSkillSelectionPolicyMode
} from '../../../runtime/optional-skill-selection';
import { readPlannedChangedFiles, resolveOptionalSkillPreviewPhaseInput } from './preprompt-optional-skill-phase';
import { toPortableRepoPath } from './preprompt-paths';
import { buildOptionalSkillActivationCommand, buildOptionalSkillDeclineCommand } from './preprompt-task-commands';

/** The task and its current preflight the diagnostics are bound to. */
interface OptionalSkillTaskEvidence {
    repoRoot: string;
    targetRoot: string;
    bundleRoot: string;
    taskId: string;
    taskSummary: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown> | null;
    preflightSha256: string | null;
    taskModePayload: Record<string, unknown> | null;
}

interface OptionalSkillSelectionView {
    artifactPresent: boolean;
    /** The materialized artifact when it is valid for this task cycle. */
    validArtifact: OptionalSkillSelectionArtifactData | null;
    currentViolations: string[];
    /** The valid artifact, otherwise a preview computed for this brief. */
    preview: OptionalSkillSelectionArtifact;
    previewViolations: string[];
    selectionPhase: OptionalSkillSelectionPhase;
    pathEvidenceSource: OptionalSkillPathEvidenceSource;
}

interface OptionalSkillActivationState {
    ready: boolean;
    activationCommands: string[];
    declineCommands: string[];
    declinedSkillIds: string[];
    missingActivationSkillIds: string[];
    timelineUnreadable: boolean;
}

export function readOptionalSkillPolicyModeSafe(bundleRoot: string): string | null {
    try {
        return readOptionalSkillSelectionPolicyConfig(bundleRoot).mode;
    } catch {
        return null;
    }
}

function buildOptionalSkillTaskStartInstruction(input: {
    policyMode: string;
    selectedSkillIds: string[];
    recommendedMissingPackIds: string[];
    asIsReason: string | null;
    headlinesPath: string | null;
    selectionPhase: OptionalSkillSelectionPhase;
    activationReady: boolean;
    activationCommands: string[];
    declinedSkillIds: string[];
    declineCommands: string[];
}): string {
    if (input.selectionPhase === 'post_diff') {
        if (input.selectedSkillIds.length > 0) {
            return `Selected optional skill(s): ${input.selectedSkillIds.join(', ')} surfaced from post-diff changed paths. Treat this as a post-implementation self-check only; do not activate it as pre-implementation skill use.`;
        }
        if (input.recommendedMissingPackIds.length > 0) {
            return `Optional skill recommendation(s): ${input.recommendedMissingPackIds.join(', ')} surfaced from post-diff changed paths. Treat this as a post-implementation self-check only; do not install or activate them as pre-implementation gate work.`;
        }
        const reason = input.asIsReason || 'generic_context_sufficient';
        return `Optional skill selection surfaced post-diff as_is (${reason}). Treat this as a post-implementation self-check only; no pre-implementation activation is required.`;
    }
    if (input.selectedSkillIds.length > 0) {
        const skillList = input.selectedSkillIds.join(', ');
        if (input.declinedSkillIds.length > 0 && input.activationCommands.length === 0) {
            return `Selected optional skill(s): ${skillList}. Explicit non-use is recorded for ${input.declinedSkillIds.join(', ')}; continue with the normal navigator command.`;
        }
        if (input.activationReady && input.activationCommands.length > 0) {
            if (isMandatoryOptionalSkillSelectionPolicyMode(input.policyMode)) {
                return `Selected optional skill(s): ${skillList}. Run the activation command(s) before implementation so the timeline records the required chosen role/skill.`;
            }
            const declineHint = input.declineCommands.length > 0
                ? ' If you intentionally will not use it, run the decline command instead so next-step records non-use.'
                : '';
            return `Selected optional skill(s): ${skillList}. If you use the selected skill, run the activation command(s) before implementation so the timeline records that choice; otherwise continue with the normal navigator command.${declineHint}`;
        }
        return `Selected optional skill(s): ${skillList}. Materialize the current-cycle selection artifact with classify-change before implementation, then activate the selected skill.`;
    }
    if (input.recommendedMissingPackIds.length > 0) {
        if (isMandatoryOptionalSkillSelectionPolicyMode(input.policyMode)) {
            return `Mandatory optional skill selection found missing pack recommendation(s): ${input.recommendedMissingPackIds.join(', ')}. Install a recommended pack, create or choose an installed specialist skill, then rerun classify-change and activation before implementation.`;
        }
        return `No installed optional skill is selected; missing pack recommendation(s): ${input.recommendedMissingPackIds.join(', ')}. Inspect the compact skill catalog before implementation and either install/select a pack through the supported flow or proceed with the recorded no-specialized-skill decision.`;
    }
    const reason = input.asIsReason || 'generic_context_sufficient';
    if (isMandatoryOptionalSkillSelectionPolicyMode(input.policyMode)) {
        return `Mandatory optional skill selection has no installed specialist skill selected (reason: ${reason}). Install or create a relevant specialist skill, choose it for this task, then rerun classify-change and activation before implementation.`;
    }
    const catalogHint = input.headlinesPath
        ? ` Compact catalog: ${input.headlinesPath}.`
        : '';
    return `No specialized optional skill selected; current-cycle evidence records as_is (${reason}). Inspect the compact skill catalog if that looks wrong; otherwise this is the explicit no-specialized-skill-needed decision.${catalogHint}`;
}

function resolveHeadlinesPath(targetRoot: string, bundleRoot: string): string {
    return toPortableRepoPath(targetRoot, path.join(bundleRoot, 'live', 'config', 'skills-headlines.json'));
}

function buildDisabledPolicyDiagnostics(portableArtifactPath: string, skillCatalogPath: string): Record<string, unknown> {
    return {
        artifact_path: portableArtifactPath,
        artifact_present: false,
        current_policy_mode: 'off',
        policy_mode: 'off',
        decision: null,
        selected_installed_skills: [],
        selected_installed_skill_paths: [],
        selected_installed_skill_sources: [],
        selected_installed_skill_details: [],
        selected_installed_skill_activation_ready: false,
        selected_installed_skill_activation_blocker: null,
        selected_installed_skill_activation_commands: [],
        selected_installed_skill_declined_ids: [],
        selected_installed_skill_decline_commands: [],
        skill_catalog_path: skillCatalogPath,
        task_start_instruction: 'Optional skill selection is disabled by policy; proceed without specialized optional skill activation.',
        selection_phase: 'pre_implementation',
        path_evidence_source: 'none',
        recommended_missing_packs: [],
        as_is_reason: 'policy_off',
        visible_summary_line: 'Optional skills: as_is (reason: policy_off)',
        blocker: null
    };
}

/**
 * When the current artifact is stale, advisory mode still recomputes a preview instead of surfacing the
 * stale-artifact violations as a task-start blocker.
 */
function resolveOptionalSkillSelectionView(
    task: OptionalSkillTaskEvidence,
    policyMode: OptionalSkillSelectionPolicyMode
): OptionalSkillSelectionView {
    const { bundleRoot, taskId, preflightPath, preflightPayload, preflightSha256 } = task;
    const currentArtifact = preflightPayload
        ? readOptionalSkillSelectionArtifact(bundleRoot, taskId)
        : null;
    const changedPaths = Array.isArray(preflightPayload?.changed_files)
        ? preflightPayload.changed_files.map((entry) => String(entry || ''))
        : readPlannedChangedFiles(task.taskModePayload);
    const phaseInput = resolveOptionalSkillPreviewPhaseInput(
        task.repoRoot, taskId, preflightPayload, task.taskModePayload, changedPaths
    );
    let loadedHeadlinesCache = loadOptionalSkillSelectionHeadlinesCache(bundleRoot, policyMode, { preferPersistedSurface: true });
    const contract = {
        expectedPreflightPath: preflightPayload ? preflightPath : null,
        expectedPreflightSha256: preflightPayload ? (preflightSha256 || null) : null,
        expectedTaskTextSha256: computeOptionalSkillTaskTextSha256(task.taskSummary),
        expectedPolicyMode: policyMode
    };
    const currentViolations = currentArtifact
        ? getOptionalSkillSelectionArtifactViolations(bundleRoot, currentArtifact, {
            requireMaterializedArtifact: true, ...contract, loadedHeadlinesCache
        })
        : [];
    const validArtifact = currentArtifact && currentViolations.length === 0 ? currentArtifact : null;
    let preview = validArtifact;
    let previewViolations: string[] = [];
    if (!preview) {
        loadedHeadlinesCache = loadedHeadlinesCache
            || loadOptionalSkillSelectionHeadlinesCache(bundleRoot, policyMode, { preferPersistedSurface: true });
        preview = buildOptionalSkillSelectionArtifact(bundleRoot, taskId, {
            targetRoot: task.targetRoot,
            taskText: task.taskSummary,
            changedPaths,
            selectionPhase: phaseInput.selectionPhase,
            pathEvidenceSource: phaseInput.pathEvidenceSource,
            preflightPath: preflightPayload ? preflightPath : null,
            preflightSha256: preflightPayload ? preflightSha256 : null,
            loadedHeadlinesCache
        });
        previewViolations = getOptionalSkillSelectionArtifactViolations(bundleRoot, preview, {
            requireMaterializedArtifact: false, ...contract, loadedHeadlinesCache
        });
    }
    return {
        artifactPresent: currentArtifact !== null,
        validArtifact,
        currentViolations,
        preview: preview.payload,
        previewViolations,
        selectionPhase: normalizeOptionalSkillSelectionPhase(preview.payload.selection_phase, phaseInput.selectionPhase),
        pathEvidenceSource: normalizeOptionalSkillPathEvidenceSource(
            preview.payload.path_evidence_source, phaseInput.pathEvidenceSource
        )
    };
}

function resolveOptionalSkillActivationState(
    task: OptionalSkillTaskEvidence,
    view: OptionalSkillSelectionView,
    isMandatoryPolicy: boolean
): OptionalSkillActivationState {
    const { repoRoot, bundleRoot, taskId } = task;
    const { validArtifact } = view;
    const skillIds = view.preview.selected_installed_skills.map((entry) => entry.id);
    const ready = skillIds.length > 0
        && view.selectionPhase !== 'post_diff'
        && validArtifact !== null
        && task.preflightPayload !== null
        && task.preflightSha256 !== null;
    const timelineEvidence = validArtifact ? readOptionalSkillSelectionTimelineEvidence(bundleRoot, taskId) : null;
    let activationIndex = new Map<string, number>();
    let declineIndex = new Map<string, number>();
    if (validArtifact && timelineEvidence && !timelineEvidence.invalidJson) {
        activationIndex = isMandatoryPolicy
            ? buildMandatoryCurrentCycleOptionalSkillActivationIndex(validArtifact.payload, timelineEvidence)
            : buildCurrentCycleOptionalSkillActivationIndex(validArtifact.payload, timelineEvidence);
        declineIndex = buildCurrentCycleOptionalSkillDeclineIndex(validArtifact.payload, timelineEvidence);
    }
    const missingActivationSkillIds = skillIds.filter((skillId) => !activationIndex.has(skillId));
    const undecidedSkillIds = missingActivationSkillIds.filter((skillId) => !declineIndex.has(skillId));
    return {
        ready,
        activationCommands: ready
            ? (isMandatoryPolicy ? skillIds : undecidedSkillIds)
                .map((skillId) => buildOptionalSkillActivationCommand(repoRoot, taskId, skillId))
            : [],
        declineCommands: ready && !isMandatoryPolicy
            ? undecidedSkillIds.map((skillId) => buildOptionalSkillDeclineCommand(repoRoot, taskId, skillId))
            : [],
        declinedSkillIds: isMandatoryPolicy ? [] : skillIds.filter((skillId) => declineIndex.has(skillId)),
        missingActivationSkillIds,
        timelineUnreadable: timelineEvidence?.invalidJson === true
    };
}

function resolveMandatorySelectionBlocker(view: OptionalSkillSelectionView, activation: OptionalSkillActivationState): string | null {
    const isPostDiffSelection = view.selectionPhase === 'post_diff';
    if (!isPostDiffSelection && view.preview.decision !== 'selected_installed_skills') {
        return view.preview.decision === 'recommended_missing_packs'
            ? `Mandatory optional skill selection requires an installed specialist skill before implementation. Install a recommended pack (${view.preview.recommended_missing_packs.map((entry) => entry.id).join(', ')}), create or choose an installed specialist skill, then rerun classify-change and activation.`
            : 'Mandatory optional skill selection requires an installed specialist skill before implementation. Install or create a relevant specialist skill, choose it for this task, then rerun classify-change and activation.';
    }
    if (!view.artifactPresent) {
        return 'Optional skill selection policy requires a materialized current-cycle selection artifact. Re-run classify-change for this task cycle before implementation.';
    }
    if (view.currentViolations.length > 0) {
        return view.currentViolations.join(' ');
    }
    if (!isPostDiffSelection && activation.missingActivationSkillIds.length > 0) {
        return activation.timelineUnreadable
            ? 'Mandatory optional skill selection requires readable current task timeline evidence before implementation.'
            : `Mandatory optional skill selection requires current-cycle activation evidence for selected optional skill(s): ${activation.missingActivationSkillIds.join(', ')}.`;
    }
    return null;
}

function buildEnabledPolicyDiagnostics(
    task: OptionalSkillTaskEvidence,
    policyMode: OptionalSkillSelectionPolicyMode,
    portableArtifactPath: string
): Record<string, unknown> {
    const view = resolveOptionalSkillSelectionView(task, policyMode);
    const { preview, selectionPhase, pathEvidenceSource } = view;
    const isMandatoryPolicy = isMandatoryOptionalSkillSelectionPolicyMode(policyMode);
    const activation = resolveOptionalSkillActivationState(task, view, isMandatoryPolicy);
    const selectedSkills = preview.selected_installed_skills;
    const selectedSkillIds = selectedSkills.map((entry) => entry.id);
    const recommendedPackIds = preview.recommended_missing_packs.map((entry) => entry.id);
    const isPostDiffSelection = selectionPhase === 'post_diff';
    const activationBlocker = isPostDiffSelection
        ? 'Optional skill suggestion was surfaced from post-diff changed paths for self-check only; do not activate it as pre-implementation evidence.'
        : 'Optional skill activation requires a current materialized selection artifact bound to the current preflight.';
    const skillCatalogPath = preview.headlines_path
        ? preview.headlines_path.replace(/\\/g, '/')
        : resolveHeadlinesPath(task.targetRoot, task.bundleRoot);
    const taskStartInstruction = isMandatoryPolicy && view.currentViolations.length > 0
        ? `Optional skill selection artifact is invalid for current task-start guidance: ${view.currentViolations.join(' ')} Rerun classify-change for the current task cycle before activation or review continuation.`
        : buildOptionalSkillTaskStartInstruction({
            policyMode,
            selectedSkillIds,
            recommendedMissingPackIds: recommendedPackIds,
            asIsReason: preview.as_is_reason,
            headlinesPath: skillCatalogPath,
            selectionPhase,
            activationReady: activation.ready,
            activationCommands: activation.activationCommands,
            declinedSkillIds: activation.declinedSkillIds,
            declineCommands: activation.declineCommands
        });
    return {
        artifact_path: portableArtifactPath,
        artifact_present: view.artifactPresent,
        current_policy_mode: policyMode,
        policy_mode: policyMode,
        decision: preview.decision,
        selected_installed_skills: selectedSkillIds,
        selected_installed_skill_paths: selectedSkills.map((entry) => entry.allowed_skill_path),
        selected_installed_skill_sources: selectedSkills.map((entry) => entry.source),
        selected_installed_skill_details: selectedSkills.map((entry) => ({
            id: entry.id,
            pack: entry.pack,
            source: entry.source,
            allowed_skill_path: entry.allowed_skill_path,
            reason_codes: [...entry.reason_codes],
            matches: entry.matches
        })),
        selected_installed_skill_activation_ready: activation.ready,
        selected_installed_skill_activation_blocker: activation.ready ? null : activationBlocker,
        selected_installed_skill_activation_commands: activation.activationCommands,
        selected_installed_skill_declined_ids: activation.declinedSkillIds,
        selected_installed_skill_decline_commands: activation.declineCommands,
        selected_installed_skill_post_diff_self_check: isPostDiffSelection && selectedSkillIds.length > 0,
        skill_catalog_path: skillCatalogPath,
        task_start_instruction: taskStartInstruction,
        selection_phase: selectionPhase,
        path_evidence_source: pathEvidenceSource,
        recommended_missing_packs: recommendedPackIds,
        as_is_reason: preview.as_is_reason,
        visible_summary_line: preview.visible_summary_line,
        blocker: (isMandatoryPolicy ? resolveMandatorySelectionBlocker(view, activation) : null)
            ?? (view.previewViolations.length > 0 ? view.previewViolations.join(' ') : null)
    };
}

export function buildOptionalSkillsDiagnostics(
    repoRoot: string,
    targetRoot: string,
    bundleRoot: string,
    taskId: string,
    taskSummary: string,
    preflightPath: string,
    preflightPayload: Record<string, unknown> | null,
    preflightSha256: string | null,
    taskModePayload: Record<string, unknown> | null
): Record<string, unknown> | null {
    if (!isOptionalSkillSelectionPolicyConfigured(bundleRoot)) {
        return null;
    }
    const portableArtifactPath = toPortableRepoPath(targetRoot, getOptionalSkillSelectionArtifactPath(bundleRoot, taskId));
    try {
        const policyMode = readOptionalSkillSelectionPolicyConfig(bundleRoot).mode;
        if (policyMode === 'off') {
            return buildDisabledPolicyDiagnostics(portableArtifactPath, resolveHeadlinesPath(targetRoot, bundleRoot));
        }
        return buildEnabledPolicyDiagnostics({
            repoRoot, targetRoot, bundleRoot, taskId, taskSummary,
            preflightPath, preflightPayload, preflightSha256, taskModePayload
        }, policyMode, portableArtifactPath);
    } catch (error: unknown) {
        return {
            artifact_path: portableArtifactPath,
            artifact_present: false,
            current_policy_mode: readOptionalSkillPolicyModeSafe(bundleRoot),
            blocker: `Optional skill selection preview is unavailable: ${error instanceof Error ? error.message : String(error)}`
        };
    }
}
