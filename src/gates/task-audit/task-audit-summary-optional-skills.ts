import {
    computeOptionalSkillTaskTextSha256,
    buildCurrentCycleOptionalSkillActivationIndex,
    buildCurrentCycleOptionalSkillDeclineIndex,
    getActivatedCurrentCycleOptionalSkillReferenceLoads,
    getOptionalSkillSelectionArtifactViolations,
    isOptionalSkillSelectionPolicyConfigured,
    normalizeOptionalSkillPathEvidenceSource,
    normalizeOptionalSkillSelectionPhase,
    readOptionalSkillSelectionPolicyConfig,
    type OptionalSkillSelectionArtifact,
    type OptionalSkillSelectionArtifactData,
    type OptionalSkillSelectionTimelineEvidence
} from '../../runtime/optional-skill-selection';

export interface FinalCloseoutOptionalSkillsSummary {
    policy_mode: string | null;
    decision: string | null;
    selection_phase?: string | null;
    path_evidence_source?: string | null;
    post_diff_self_check?: boolean;
    selected_skill_ids: string[];
    used_skill_ids: string[];
    declined_skill_ids?: string[];
    recommended_missing_pack_ids: string[];
    as_is_reason: string | null;
    visible_summary_line: string | null;
}

function readEntryIds(entries: unknown): string[] {
    return Array.isArray(entries)
        ? entries
            .map((entry) => {
                if (!entry || typeof entry !== 'object') {
                    return null;
                }
                return String((entry as Record<string, unknown>).id || '').trim() || null;
            })
            .filter((entry): entry is string => !!entry)
        : [];
}

function summarizeMissingSelection(bundleRoot: string): FinalCloseoutOptionalSkillsSummary | null {
    if (!isOptionalSkillSelectionPolicyConfigured(bundleRoot)) {
        return null;
    }
    const policyMode = readOptionalSkillSelectionPolicyConfig(bundleRoot).mode;
    if (policyMode !== 'off') {
        return null;
    }
    return {
        policy_mode: policyMode,
        decision: 'as_is',
        selected_skill_ids: [],
        used_skill_ids: [],
        declined_skill_ids: [],
        recommended_missing_pack_ids: [],
        as_is_reason: 'policy_off',
        visible_summary_line: 'Optional skills: as_is (reason: policy_off)'
    };
}

/** Names the skills behind a selection that was not used in full; otherwise the recorded line stands. */
function describeSkillUsage(
    recordedSummaryLine: string | null,
    usage: { selected: string[]; used: string[]; declined: string[]; postDiffSelfCheck: boolean }
): string | null {
    const { selected, used, declined, postDiffSelfCheck } = usage;
    const recordedReason = recordedSummaryLine?.match(/\(reason:\s*([^)]+)\)\s*$/i)?.[1]?.trim();
    if (selected.length > 0 && used.length === 0) {
        const reasonSuffix = recordedReason ? `, reason: ${recordedReason}` : '';
        if (postDiffSelfCheck) {
            return `Optional skills: post_diff_self_check (suggested: ${selected.join(', ')}${reasonSuffix})`;
        }
        return declined.length > 0
            ? `Optional skills: none_used (declined: ${declined.join(', ')}${reasonSuffix})`
            : `Optional skills: none_used (selected: ${selected.join(', ')}${reasonSuffix})`;
    }
    if (used.length > 0 && used.length !== selected.length) {
        return `Optional skills: ${used.join(', ')}${recordedReason ? ` (reason: ${recordedReason})` : ''}`;
    }
    return recordedSummaryLine;
}

/** Which selected skills the current cycle used or declined. */
function readSkillUsage(
    payload: OptionalSkillSelectionArtifact,
    selected: string[],
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): { used: string[]; declined: string[] } {
    const referenceLoads = getActivatedCurrentCycleOptionalSkillReferenceLoads(payload, timelineEvidence);
    const activationIndex = buildCurrentCycleOptionalSkillActivationIndex(payload, timelineEvidence);
    const declineIndex = buildCurrentCycleOptionalSkillDeclineIndex(payload, timelineEvidence);
    const used = selected.filter((entry) => (
        activationIndex.has(entry)
        || referenceLoads.some((load) => load.skillId === entry)
    ));
    return { used, declined: selected.filter((entry) => declineIndex.has(entry) && !used.includes(entry)) };
}

function summarizeCurrentSelection(
    optionalSkills: Record<string, unknown>,
    policyMode: string | null,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): FinalCloseoutOptionalSkillsSummary {
    const selected = readEntryIds(optionalSkills.selected_installed_skills);
    const recommendedMissingPackIds = readEntryIds(optionalSkills.recommended_missing_packs);
    const recordedSummaryLine = String(optionalSkills.visible_summary_line || '').trim() || null;
    const selectionPhase = normalizeOptionalSkillSelectionPhase(
        optionalSkills.selection_phase,
        'pre_implementation'
    );
    const pathEvidenceSource = normalizeOptionalSkillPathEvidenceSource(
        optionalSkills.path_evidence_source,
        selectionPhase === 'post_diff' ? 'actual_changed_files' : 'none'
    );
    const postDiffSelfCheck = selectionPhase === 'post_diff' && selected.length > 0;
    if (timelineEvidence.invalidJson) {
        return {
            policy_mode: policyMode,
            decision: 'unavailable',
            selection_phase: selectionPhase,
            path_evidence_source: pathEvidenceSource,
            post_diff_self_check: postDiffSelfCheck,
            selected_skill_ids: selected,
            used_skill_ids: [],
            declined_skill_ids: [],
            recommended_missing_pack_ids: recommendedMissingPackIds,
            as_is_reason: 'task_events_integrity',
            visible_summary_line: 'Optional skills: unavailable (reason: task_events_integrity)'
        };
    }
    const payload = optionalSkills as unknown as OptionalSkillSelectionArtifact;
    const { used, declined } = readSkillUsage(payload, selected, timelineEvidence);
    return {
        policy_mode: policyMode,
        decision: String(optionalSkills.decision || '').trim() || null,
        selection_phase: selectionPhase,
        path_evidence_source: pathEvidenceSource,
        post_diff_self_check: postDiffSelfCheck,
        selected_skill_ids: selected,
        used_skill_ids: used,
        declined_skill_ids: declined,
        recommended_missing_pack_ids: recommendedMissingPackIds,
        as_is_reason: String(optionalSkills.as_is_reason || '').trim() || null,
        visible_summary_line: describeSkillUsage(recordedSummaryLine, { selected, used, declined, postDiffSelfCheck })
    };
}

export function readOptionalSkillsSummary(
    bundleRoot: string,
    preflightPath: string,
    preflightSha256: string | null,
    currentTaskText: string | null,
    invalidateOnMissingTaskRow: boolean,
    optionalSkillsPath: string,
    optionalSkills: Record<string, unknown> | null,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): FinalCloseoutOptionalSkillsSummary | null {
    if (!optionalSkills) {
        return summarizeMissingSelection(bundleRoot);
    }
    const policyMode = String(optionalSkills.policy_mode || '').trim() || null;
    const artifact = {
        artifactPath: optionalSkillsPath,
        payload: optionalSkills
    } as unknown as OptionalSkillSelectionArtifactData;
    if (!preflightSha256 || getOptionalSkillSelectionArtifactViolations(bundleRoot, artifact, {
        requireMaterializedArtifact: true,
        expectedPreflightPath: preflightPath,
        expectedPreflightSha256: preflightSha256,
        validateAgainstCurrentHeadlines: false,
        validateAgainstCurrentInventory: false,
        ...(currentTaskText != null
            ? { expectedTaskTextSha256: computeOptionalSkillTaskTextSha256(String(currentTaskText || '')) }
            : invalidateOnMissingTaskRow ? { expectedTaskTextSha256: null } : {})
    }).length > 0) {
        return {
            policy_mode: policyMode,
            decision: 'invalidated',
            selected_skill_ids: [],
            used_skill_ids: [],
            declined_skill_ids: [],
            recommended_missing_pack_ids: [],
            as_is_reason: 'artifact_drift',
            visible_summary_line: 'Optional skills: unavailable (reason: artifact_drift)'
        };
    }
    return summarizeCurrentSelection(optionalSkills, policyMode, timelineEvidence);
}
