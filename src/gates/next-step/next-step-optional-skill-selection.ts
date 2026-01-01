import * as fs from 'node:fs';
import * as path from 'node:path';

import { resolveBundleNameForTarget } from '../../core/constants';
import {
    buildCurrentCycleOptionalSkillActivationIndex,
    buildCurrentCycleOptionalSkillDeclineIndex,
    buildMandatoryCurrentCycleOptionalSkillActivationIndex,
    computeOptionalSkillTaskTextSha256,
    getOptionalSkillSelectionArtifactViolations,
    getOptionalSkillSelectionConfigPath,
    isMandatoryOptionalSkillSelectionPolicyMode,
    isOptionalSkillSelectionPolicyConfigured,
    normalizeOptionalSkillPathEvidenceSource,
    normalizeOptionalSkillSelectionPolicyMode,
    normalizeOptionalSkillSelectionPhase,
    readOptionalSkillSelectionArtifact,
    readOptionalSkillSelectionPolicyConfig,
    readOptionalSkillSelectionTimelineEvidence,
    type OptionalSkillSelectionArtifact,
    type OptionalSkillSelectionTimelineEvidence
} from '../../runtime/optional-skill-selection';
import {
    readInstalledSkillPacks,
    suggestSkills
} from '../../runtime/skills';
import {
    normalizePath,
    resolvePathInsideRepo
} from '../shared/helpers';
import {
    formatNextStepInlineList,
    formatNextStepInlineValue,
    quoteCommandValue
} from './next-step-command-formatters';
import {
    resolveOptionalSkillSelectionDecisionRoute,
    type NextStepDecisionRoutePayload
} from './next-step-decision-route-groups';
import type { ValidationPreflightRefresh } from './next-step-validation-routes';

export interface NextStepOptionalSkillSelectionSummary {
    artifact_path: string | null;
    artifact_present: boolean;
    artifact_violations: string[];
    timeline_invalid_json: boolean;
    current_policy_mode: string | null;
    policy_mode: string | null;
    decision: string | null;
    selection_phase: string;
    path_evidence_source: string;
    post_diff_self_check: boolean;
    selected_skill_ids: string[];
    selected_skill_sources: string[];
    selected_skill_details: Array<{
        id: string;
        pack: string | null;
        source: string;
        allowed_skill_path: string;
    }>;
    activated_skill_ids: string[];
    declined_skill_ids: string[];
    pending_activation_skill_ids: string[];
    recommended_missing_pack_ids: string[];
    as_is_reason: string | null;
    changed_paths: string[];
    changed_paths_count: number;
    visible_summary_line: string | null;
    activation_commands: string[];
    decline_commands: string[];
    skill_catalog_path: string | null;
    task_start_instruction: string;
}

export interface NextStepOptionalSkillSelectionRouteOptions {
    repoRoot: string;
    cliPrefix: string;
    taskId: string;
    /** The task title, or its id when the queue row names none. */
    taskText: string;
    optionalSkillSelection: NextStepOptionalSkillSelectionSummary | null;
    /** Formatting this command may query the Git index, so only a route that prints it calls this. */
    buildRefresh: ValidationPreflightRefresh;
}

function readStringArrayFromObjects(value: unknown, fieldName: string): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .map((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return null;
            }
            return String((entry as Record<string, unknown>)[fieldName] || '').trim() || null;
        })
        .filter((entry): entry is string => entry !== null)
        .sort();
}

function readOptionalSkillSelectionDetails(value: unknown): NextStepOptionalSkillSelectionSummary['selected_skill_details'] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .map((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return null;
            }
            const raw = entry as Record<string, unknown>;
            const id = String(raw.id || '').trim();
            const source = String(raw.source || '').trim();
            const allowedSkillPath = String(raw.allowed_skill_path || '').trim();
            if (!id || !source || !allowedSkillPath) {
                return null;
            }
            const pack = String(raw.pack || '').trim() || null;
            return {
                id,
                pack,
                source,
                allowed_skill_path: allowedSkillPath
            };
        })
        .filter((entry): entry is NextStepOptionalSkillSelectionSummary['selected_skill_details'][number] => entry !== null)
        .sort((left, right) => left.id.localeCompare(right.id));
}

function buildOptionalSkillTaskStartInstruction(input: {
    policyMode: string | null;
    selectedSkillIds: string[];
    pendingActivationSkillIds: string[];
    declinedSkillIds: string[];
    recommendedMissingPackIds: string[];
    asIsReason: string | null;
    skillCatalogPath: string | null;
    activationCommands: string[];
    declineCommands: string[];
    selectionPhase: string;
    pathEvidenceSource: string;
    artifactViolations: string[];
}): string {
    if (input.artifactViolations.length > 0) {
        return `Optional skill selection artifact is invalid for current navigator use: ${input.artifactViolations.join(' ')} Rerun classify-change for the current task cycle before activation or review continuation.`;
    }
    if (input.policyMode === 'off') {
        return 'Optional skill selection is disabled by policy; proceed without specialized optional skill activation.';
    }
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
        if (input.declinedSkillIds.length > 0 && input.pendingActivationSkillIds.length === 0) {
            return `Selected optional skill(s): ${skillList}. Explicit non-use is recorded for ${input.declinedSkillIds.join(', ')}; continue with the normal navigator command.`;
        }
        if (input.pendingActivationSkillIds.length > 0 && input.activationCommands.length > 0) {
            if (isMandatoryOptionalSkillSelectionPolicyMode(input.policyMode)) {
                return `Selected optional skill(s): ${skillList}. Run the activation command(s) before implementation so the timeline records the required chosen role/skill.`;
            }
            const declineHint = input.declineCommands.length > 0
                ? ' If you intentionally will not use it, run the decline command so next-step stops repeating the activation hint.'
                : '';
            return `Selected optional skill(s): ${skillList}. If you use the selected skill, run the activation command(s) before implementation so the timeline records that choice; otherwise continue with the normal navigator command.${declineHint}`;
        }
        if (input.pendingActivationSkillIds.length === 0) {
            return `Selected optional skill(s): ${skillList}. Current-cycle activation evidence is present; continue with the normal navigator command.`;
        }
        return `Selected optional skill(s): ${skillList}. Rerun the navigator until classify-change materializes current-cycle selection evidence, then activate the selected skill before implementation.`;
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
    const catalogHint = input.skillCatalogPath ? ` Compact catalog: ${input.skillCatalogPath}.` : '';
    return `No specialized optional skill selected; current-cycle evidence records as_is (${reason}). Inspect the compact skill catalog if that looks wrong; otherwise this is the explicit no-specialized-skill-needed decision.${catalogHint}`;
}

/** The stored selection artifact and why the current task text or the live policy, if one is configured, refuses it. */
function readCheckedSelectionArtifact(bundleRoot: string, taskId: string, taskText: string | null) {
    const artifact = readOptionalSkillSelectionArtifact(bundleRoot, taskId);
    const hasCurrentPolicyConfig = fs.existsSync(getOptionalSkillSelectionConfigPath(bundleRoot))
        || isOptionalSkillSelectionPolicyConfigured(bundleRoot);
    const currentPolicyMode = hasCurrentPolicyConfig
        ? readOptionalSkillSelectionPolicyConfig(bundleRoot).mode
        : null;
    const artifactViolations = artifact
        ? getOptionalSkillSelectionArtifactViolations(bundleRoot, artifact, {
            requireMaterializedArtifact: false,
            validateAgainstCurrentHeadlines: false,
            validateAgainstCurrentInventory: false,
            expectedTaskTextSha256: computeOptionalSkillTaskTextSha256(String(taskText || '')),
            ...(currentPolicyMode ? { expectedPolicyMode: currentPolicyMode } : {})
        })
        : [];
    return { artifactPayload: artifact?.payload || null, currentPolicyMode, artifactViolations };
}

/** The recorded selection: the preflight entry names the decision, the artifact holds its details. */
function normalizeRecordedSelection(
    preflightEntry: Record<string, unknown>, artifactPayload: OptionalSkillSelectionArtifact | null
) {
    const rawPolicyMode = String(preflightEntry.policy_mode || artifactPayload?.policy_mode || '').trim();
    const selectionPhase = normalizeOptionalSkillSelectionPhase(
        artifactPayload?.selection_phase || preflightEntry.selection_phase,
        'pre_implementation'
    );
    return {
        selectedSkillIds: readStringArrayFromObjects(artifactPayload?.selected_installed_skills, 'id'),
        recommendedMissingPackIds: readStringArrayFromObjects(artifactPayload?.recommended_missing_packs, 'id'),
        snapshotPolicyMode: rawPolicyMode ? normalizeOptionalSkillSelectionPolicyMode(rawPolicyMode) : null,
        decision: String(preflightEntry.decision || artifactPayload?.decision || '').trim() || null,
        selectionPhase,
        pathEvidenceSource: normalizeOptionalSkillPathEvidenceSource(
            artifactPayload?.path_evidence_source || preflightEntry.path_evidence_source,
            selectionPhase === 'post_diff' ? 'actual_changed_files' : 'none'
        ),
        asIsReason: String(artifactPayload?.as_is_reason || '').trim() || null,
        changedPaths: Array.isArray(artifactPayload?.changed_paths)
            ? artifactPayload.changed_paths
                .map((entry) => String(entry || '').trim())
                .filter(Boolean)
            : [],
        visibleSummaryLine: String(preflightEntry.visible_summary_line || artifactPayload?.visible_summary_line || '').trim() || null,
        skillCatalogPath: String(artifactPayload?.headlines_path || '').trim() || null
    };
}

/** What the current cycle decided about each selected skill. A mandatory policy accepts no decline. */
function resolveSkillDecisions(
    selectedSkillIds: string[],
    validPayload: OptionalSkillSelectionArtifact | null,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence | null,
    mandatoryPolicy: boolean
): { activatedSkillIds: string[]; declinedSkillIds: string[]; undecidedSkillIds: string[] } {
    if (!validPayload || !timelineEvidence || timelineEvidence.invalidJson) {
        return { activatedSkillIds: [], declinedSkillIds: [], undecidedSkillIds: selectedSkillIds };
    }
    const activationIndex = mandatoryPolicy
        ? buildMandatoryCurrentCycleOptionalSkillActivationIndex(validPayload, timelineEvidence)
        : buildCurrentCycleOptionalSkillActivationIndex(validPayload, timelineEvidence);
    const declineIndex = mandatoryPolicy
        ? new Map<string, number>()
        : buildCurrentCycleOptionalSkillDeclineIndex(validPayload, timelineEvidence);
    const inactiveSkillIds = selectedSkillIds.filter((skillId) => !activationIndex.has(skillId));
    return {
        activatedSkillIds: selectedSkillIds.filter((skillId) => activationIndex.has(skillId)),
        declinedSkillIds: inactiveSkillIds.filter((skillId) => declineIndex.has(skillId)),
        undecidedSkillIds: inactiveSkillIds.filter((skillId) => !declineIndex.has(skillId))
    };
}

/** Reads the selection the current preflight points at, its live policy and the current cycle's activation evidence. */
export function buildOptionalSkillSelectionSummary(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    preflight: Record<string, unknown> | null,
    taskText: string | null
): NextStepOptionalSkillSelectionSummary | null {
    const preflightOptional = preflight?.optional_skill_selection;
    if (!preflightOptional || typeof preflightOptional !== 'object' || Array.isArray(preflightOptional)) {
        return null;
    }
    const preflightOptionalRecord = preflightOptional as Record<string, unknown>;
    const bundleRoot = path.join(repoRoot, resolveBundleNameForTarget(repoRoot));
    const artifactPath = normalizePath(String(preflightOptionalRecord.artifact_path || '').trim());
    const resolvedArtifactPath = artifactPath
        ? resolvePathInsideRepo(artifactPath, repoRoot, { allowMissing: true })
        : null;
    const { artifactPayload, currentPolicyMode, artifactViolations } = readCheckedSelectionArtifact(bundleRoot, taskId, taskText);
    const artifactValid = artifactViolations.length === 0;
    const recorded = normalizeRecordedSelection(preflightOptionalRecord, artifactPayload);
    const { selectedSkillIds, decision, selectionPhase } = recorded;
    // Prefer live config when present so policy switches invalidate stale selection routing.
    const policyMode = currentPolicyMode ?? recorded.snapshotPolicyMode;
    const isPostDiffSelection = selectionPhase === 'post_diff';
    const timelineEvidence = artifactPayload
        ? readOptionalSkillSelectionTimelineEvidence(
            bundleRoot,
            taskId
        )
        : null;
    const isMandatoryPolicy = isMandatoryOptionalSkillSelectionPolicyMode(policyMode);
    const decisions = resolveSkillDecisions(
        selectedSkillIds, artifactValid ? artifactPayload : null, timelineEvidence, isMandatoryPolicy
    );
    const pendingActivationSkillIds = artifactValid && decision === 'selected_installed_skills' && !isPostDiffSelection
        ? decisions.undecidedSkillIds
        : [];
    const activationCommands = pendingActivationSkillIds.map((skillId) => (
        `${cliPrefix} gate activate-optional-skill --task-id ${quoteCommandValue(taskId)} --skill-id ${quoteCommandValue(skillId)} --repo-root "."`
    ));
    const declineCommands = isMandatoryPolicy ? [] : pendingActivationSkillIds.map((skillId) => (
        `${cliPrefix} gate decline-optional-skill --task-id ${quoteCommandValue(taskId)} --skill-id ${quoteCommandValue(skillId)} --reason "not_used_for_current_implementation" --repo-root "."`
    ));
    return {
        artifact_path: artifactPath || null,
        artifact_present: resolvedArtifactPath ? fs.existsSync(resolvedArtifactPath) : false,
        artifact_violations: artifactViolations,
        timeline_invalid_json: timelineEvidence?.invalidJson === true,
        current_policy_mode: currentPolicyMode,
        policy_mode: policyMode,
        decision,
        selection_phase: selectionPhase,
        path_evidence_source: recorded.pathEvidenceSource,
        post_diff_self_check: isPostDiffSelection && selectedSkillIds.length > 0,
        selected_skill_ids: selectedSkillIds,
        selected_skill_sources: readStringArrayFromObjects(artifactPayload?.selected_installed_skills, 'source'),
        selected_skill_details: readOptionalSkillSelectionDetails(artifactPayload?.selected_installed_skills),
        activated_skill_ids: decisions.activatedSkillIds,
        declined_skill_ids: decisions.declinedSkillIds,
        pending_activation_skill_ids: pendingActivationSkillIds,
        recommended_missing_pack_ids: recorded.recommendedMissingPackIds,
        as_is_reason: recorded.asIsReason,
        changed_paths: recorded.changedPaths,
        changed_paths_count: recorded.changedPaths.length,
        visible_summary_line: recorded.visibleSummaryLine,
        activation_commands: activationCommands,
        decline_commands: declineCommands,
        skill_catalog_path: recorded.skillCatalogPath,
        task_start_instruction: buildOptionalSkillTaskStartInstruction({
            ...recorded,
            policyMode,
            pendingActivationSkillIds,
            declinedSkillIds: decisions.declinedSkillIds,
            activationCommands,
            declineCommands,
            artifactViolations
        })
    };
}

export function getPendingOptionalSkillActivationCommand(
    optionalSkillSelection: NextStepOptionalSkillSelectionSummary | null
): { skillId: string; command: string } | null {
    if (!optionalSkillSelection || optionalSkillSelection.decision !== 'selected_installed_skills') {
        return null;
    }
    if (optionalSkillSelection.artifact_violations.length > 0) {
        return null;
    }
    if (optionalSkillSelection.timeline_invalid_json) {
        return null;
    }
    if (!isMandatoryOptionalSkillSelectionPolicyMode(optionalSkillSelection.policy_mode)) {
        return null;
    }
    const pendingSkillId = optionalSkillSelection.pending_activation_skill_ids[0];
    if (!pendingSkillId) {
        return null;
    }
    const command = optionalSkillSelection.activation_commands[0] || null;
    return command ? { skillId: pendingSkillId, command } : null;
}

function getAvailableRelevantOptionalSkillSuggestions(input: {
    repoRoot: string;
    taskText: string;
    changedPaths: string[];
}): string[] {
    try {
        const result = suggestSkills(
            path.join(input.repoRoot, resolveBundleNameForTarget(input.repoRoot)),
            input.repoRoot,
            {
                taskText: input.taskText,
                changedPaths: input.changedPaths,
                limit: 5,
                packLimit: 0
            }
        );
        return result.availableRelevantSkills
            .map((skill) => String(skill.id || '').trim())
            .filter(Boolean)
            .sort();
    } catch {
        return [];
    }
}

function isOptionalSkillPackInstalled(repoRoot: string, packId: string): boolean {
    try {
        const bundleRoot = path.join(repoRoot, resolveBundleNameForTarget(repoRoot));
        return readInstalledSkillPacks(bundleRoot).installedPackIds.includes(packId);
    } catch {
        return false;
    }
}

function getMandatoryOptionalSkillRemediationCommand(
    options: NextStepOptionalSkillSelectionRouteOptions
): { label: string; command: string; reason: string } | null {
    const { repoRoot, cliPrefix, taskText, optionalSkillSelection, buildRefresh } = options;
    if (!optionalSkillSelection || !isMandatoryOptionalSkillSelectionPolicyMode(optionalSkillSelection.policy_mode)) {
        return null;
    }
    if (optionalSkillSelection.artifact_violations.length > 0) {
        return null;
    }
    if (optionalSkillSelection.selection_phase === 'post_diff') {
        return null;
    }
    if (optionalSkillSelection.decision === 'selected_installed_skills') {
        return null;
    }
    if (optionalSkillSelection.decision === 'as_is' && optionalSkillSelection.changed_paths_count === 0) {
        return null;
    }

    const recommendedPackId = optionalSkillSelection.recommended_missing_pack_ids[0] || null;
    if (recommendedPackId) {
        // Cheap inventory check avoids suggestSkills discovery I/O on the missing-pack path.
        if (isOptionalSkillPackInstalled(repoRoot, recommendedPackId)) {
            return {
                label: 'Rematerialize optional skill selection',
                command: buildRefresh().command,
                reason:
                    `Mandatory optional skill selection recommended missing pack ${formatNextStepInlineValue(recommendedPackId)}, ` +
                    `but pack ${formatNextStepInlineValue(recommendedPackId)} is already installed. ` +
                    'Rerun classify-change to materialize selected_installed_skills evidence, then activate the selected skill before implementation. ' +
                    'Do not treat the current as_is/missing-pack decision as activation; choose the installed specialist through rematerialization.'
            };
        }
        return {
            label: `Install optional skill pack ${recommendedPackId}`,
            command: `${cliPrefix} skills add ${quoteCommandValue(recommendedPackId)} --target-root "."`,
            reason:
                `Mandatory optional skill selection recommended missing pack ${formatNextStepInlineValue(recommendedPackId)}, ` +
                'but no installed specialist skill is selected. Install or create an appropriate specialist skill, then rerun classify-change and activate the selected skill before implementation.'
        };
    }

    // For as_is (and other non-missing-pack decisions), probe installed relevant suggestions
    // so the navigator rematerializes instead of looping on skills suggest.
    const relevantInstalledSuggestionIds = getAvailableRelevantOptionalSkillSuggestions({
        repoRoot,
        taskText,
        changedPaths: optionalSkillSelection.changed_paths
    });
    if (relevantInstalledSuggestionIds.length > 0) {
        return {
            label: 'Rematerialize optional skill selection',
            command: buildRefresh().command,
            reason:
                `Mandatory optional skill selection produced decision ${formatNextStepInlineValue(optionalSkillSelection.decision || 'unknown')}, ` +
                `but installed relevant skill suggestion(s) are already available: ${formatNextStepInlineList(relevantInstalledSuggestionIds)}. ` +
                'Rerun classify-change to materialize selected_installed_skills evidence, then activate the selected skill before implementation. ' +
                'Do not treat the current as_is/missing-pack decision as activation; choose the installed specialist through rematerialization.'
        };
    }

    return {
        label: 'Inspect specialist skill suggestions',
        command: `${cliPrefix} skills suggest --task-text ${quoteCommandValue(taskText)} --target-root "."`,
        reason:
            `Mandatory optional skill selection produced decision ${formatNextStepInlineValue(optionalSkillSelection.decision || 'unknown')} ` +
            'without an installed specialist skill. Install or create an appropriate specialist skill, choose it for this task, then rerun classify-change and activate it before implementation.'
    };
}

/** The candidate route of the optional-skill-selection checkpoint. */
export function resolveOptionalSkillSelectionRoute(
    options: NextStepOptionalSkillSelectionRouteOptions
): NextStepDecisionRoutePayload | null {
    const { cliPrefix, taskId, optionalSkillSelection, buildRefresh } = options;
    return resolveOptionalSkillSelectionDecisionRoute({
        optionalSkillSelection,
        mandatoryRemediation: getMandatoryOptionalSkillRemediationCommand(options),
        mandatoryPolicyMode: isMandatoryOptionalSkillSelectionPolicyMode(optionalSkillSelection?.policy_mode),
        get refreshCommand() { return buildRefresh().command; },
        get refreshArguments() { return buildRefresh().arguments; },
        timelineIntegrityCommand:
            `${cliPrefix} gate task-events-summary --task-id ${quoteCommandValue(taskId)} --as-json --repo-root "."`
    });
}
