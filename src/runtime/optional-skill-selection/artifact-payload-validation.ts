import {
    type OptionalSkillSelectionArtifact,
    type OptionalSkillSelectionDecision,
    type OptionalSkillSelectionPolicyMode,
    OPTIONAL_SKILL_SELECTION_POLICY_MODES,
    OPTIONAL_SKILL_PATH_EVIDENCE_SOURCES,
    OPTIONAL_SKILL_SELECTION_PHASES,
    MAX_SELECTED_SKILLS,
    MAX_RECOMMENDED_PACKS,
    computeOptionalSkillSelectionFingerprint,
    isPostDiffOptionalSkillSelection,
    normalizeOptionalSkillPathEvidenceSource,
    normalizeOptionalSkillSelectionPhase,
    normalizeOptionalSkillSelectionPolicyMode
} from './types';

const OPTIONAL_SKILL_SELECTION_DECISIONS: ReadonlySet<OptionalSkillSelectionDecision> = new Set([
    'selected_installed_skills',
    'recommended_missing_packs',
    'as_is'
]);

export interface OptionalSkillSelectionBindingExpectations {
    expectedPreflightPath?: string | null;
    expectedPreflightSha256?: string | null;
    expectedTaskTextSha256?: string | null;
}

function getArtifactDecision(payload: OptionalSkillSelectionArtifact): OptionalSkillSelectionDecision {
    return String(payload.decision || '').trim() as OptionalSkillSelectionDecision;
}

export function getSelectedSkills(
    payload: OptionalSkillSelectionArtifact
): OptionalSkillSelectionArtifact['selected_installed_skills'] {
    return Array.isArray(payload.selected_installed_skills) ? payload.selected_installed_skills : [];
}

export function getRecommendedPacks(
    payload: OptionalSkillSelectionArtifact
): OptionalSkillSelectionArtifact['recommended_missing_packs'] {
    return Array.isArray(payload.recommended_missing_packs) ? payload.recommended_missing_packs : [];
}

function hasDuplicateIds(entries: ReadonlyArray<{ id: string }>): boolean {
    const ids = entries
        .map((entry) => String(entry?.id || '').trim())
        .filter(Boolean);
    return new Set(ids).size !== ids.length;
}

export function pushArtifactContractViolations(
    violations: string[],
    payload: OptionalSkillSelectionArtifact,
    currentPolicyMode: OptionalSkillSelectionPolicyMode | null | undefined
): void {
    const schemaVersion = Number(payload.schema_version || 0);
    const eventSource = String(payload.event_source || '').trim();
    const rawPolicyMode = String(payload.policy_mode || '').trim() as OptionalSkillSelectionPolicyMode;
    const decision = getArtifactDecision(payload);
    if (schemaVersion !== 1) {
        violations.push(`Optional skill selection artifact schema_version '${schemaVersion}' is invalid.`);
    }
    if (eventSource !== 'optional-skill-selection') {
        violations.push("Optional skill selection artifact event_source must equal 'optional-skill-selection'.");
    }

    if (!OPTIONAL_SKILL_SELECTION_POLICY_MODES.includes(rawPolicyMode)) {
        violations.push(`Optional skill selection policy mode '${rawPolicyMode}' is invalid.`);
    }
    const expectedPolicyMode = String(currentPolicyMode || '').trim() as OptionalSkillSelectionPolicyMode;
    if (
        expectedPolicyMode
        && normalizeOptionalSkillSelectionPolicyMode(rawPolicyMode) !== normalizeOptionalSkillSelectionPolicyMode(expectedPolicyMode)
    ) {
        violations.push(`Optional skill selection artifact must match the current policy mode '${expectedPolicyMode}'.`);
    }
    if (!OPTIONAL_SKILL_SELECTION_DECISIONS.has(decision)) {
        violations.push(`Optional skill selection decision '${decision}' is invalid.`);
    }
    pushPhaseEvidenceViolations(violations, payload, decision);
    if (!String(payload.visible_summary_line || '').trim()) {
        violations.push('Optional skill selection artifact must include a compact visible_summary_line.');
    }
}

function pushPhaseEvidenceViolations(
    violations: string[],
    payload: OptionalSkillSelectionArtifact,
    decision: OptionalSkillSelectionDecision
): void {
    const rawSelectionPhase = String(payload.selection_phase || '').trim();
    const rawPathEvidenceSource = String(payload.path_evidence_source || '').trim();
    const selectionPhase = normalizeOptionalSkillSelectionPhase(payload.selection_phase, 'pre_implementation');
    const pathEvidenceSource = normalizeOptionalSkillPathEvidenceSource(payload.path_evidence_source, 'none');
    if (rawSelectionPhase && !(OPTIONAL_SKILL_SELECTION_PHASES as readonly string[]).includes(rawSelectionPhase)) {
        violations.push(`Optional skill selection phase '${rawSelectionPhase}' is invalid.`);
    }
    if (rawPathEvidenceSource && !(OPTIONAL_SKILL_PATH_EVIDENCE_SOURCES as readonly string[]).includes(rawPathEvidenceSource)) {
        violations.push(`Optional skill selection path_evidence_source '${rawPathEvidenceSource}' is invalid.`);
    }
    if (decision !== 'as_is' && !rawSelectionPhase) {
        violations.push('Optional skill selection artifact must include selection_phase for selected or recommended optional-skill decisions.');
    }
    if (decision !== 'as_is' && !rawPathEvidenceSource) {
        violations.push('Optional skill selection artifact must include path_evidence_source for selected or recommended optional-skill decisions.');
    }
    if (selectionPhase === 'post_diff' && pathEvidenceSource !== 'actual_changed_files') {
        violations.push("Optional skill selection phase 'post_diff' requires path_evidence_source 'actual_changed_files'.");
    }
    if (pathEvidenceSource === 'actual_changed_files' && selectionPhase !== 'post_diff') {
        violations.push("Optional skill selection path_evidence_source 'actual_changed_files' requires selection_phase 'post_diff'.");
    }
}

export function pushArtifactBindingViolations(
    violations: string[],
    payload: OptionalSkillSelectionArtifact,
    expected: OptionalSkillSelectionBindingExpectations
): void {
    const expectedPreflightPath = String(expected.expectedPreflightPath || '').trim();
    if (expectedPreflightPath) {
        const expectedPortablePreflightPath = expectedPreflightPath.replace(/\\/g, '/');
        if (String(payload.preflight_path || '').trim() !== expectedPortablePreflightPath) {
            violations.push(
                `Optional skill selection artifact must bind to the current preflight artifact '${expectedPortablePreflightPath}'.`
            );
        }
    }

    const expectedPreflightSha256 = String(expected.expectedPreflightSha256 || '').trim();
    if (expectedPreflightSha256 && String(payload.preflight_sha256 || '').trim() !== expectedPreflightSha256) {
        violations.push('Optional skill selection artifact does not match the current preflight artifact hash.');
    }
    const hasExpectedTaskTextBinding = Object.prototype.hasOwnProperty.call(expected, 'expectedTaskTextSha256');
    const expectedTaskTextSha256 = String(expected.expectedTaskTextSha256 || '').trim();
    const actualTaskTextSha256 = String(payload.task_text_sha256 || '').trim();
    if (hasExpectedTaskTextBinding) {
        if (!expectedTaskTextSha256) {
            if (payload.task_text_present === true || actualTaskTextSha256) {
                violations.push('Optional skill selection artifact does not match the current task summary hash.');
            }
        } else if (actualTaskTextSha256 !== expectedTaskTextSha256) {
            violations.push('Optional skill selection artifact does not match the current task summary hash.');
        }
    }

    const actualSelectionFingerprintSha256 = String(payload.selection_fingerprint_sha256 || '').trim();
    const pathEvidenceSource = normalizeOptionalSkillPathEvidenceSource(payload.path_evidence_source, 'none');
    if (
        actualSelectionFingerprintSha256
        && actualSelectionFingerprintSha256 !== computeOptionalSkillSelectionFingerprint(payload)
        && actualSelectionFingerprintSha256 !== computeOptionalSkillSelectionFingerprint(payload, pathEvidenceSource)
    ) {
        violations.push('Optional skill selection artifact selection_fingerprint_sha256 does not match the selection payload.');
    }
}

export function pushPolicyOffViolations(violations: string[], payload: OptionalSkillSelectionArtifact): void {
    if (getSelectedSkills(payload).length > 0) {
        violations.push("Policy mode 'off' must not include selected_installed_skills entries.");
    }
    if (getRecommendedPacks(payload).length > 0) {
        violations.push("Policy mode 'off' must not include recommended_missing_packs entries.");
    }
    if (getArtifactDecision(payload) !== 'as_is') {
        violations.push("Policy mode 'off' must emit decision 'as_is'.");
    }
    if (payload.as_is_reason !== 'policy_off') {
        violations.push("Policy mode 'off' must emit as_is_reason 'policy_off'.");
    }
}

export function pushArtifactDecisionViolations(violations: string[], payload: OptionalSkillSelectionArtifact): void {
    const decision = getArtifactDecision(payload);
    const selectedSkills = getSelectedSkills(payload);
    const recommendedMissingPacks = getRecommendedPacks(payload);
    if (selectedSkills.length > MAX_SELECTED_SKILLS) {
        violations.push(`Optional skill selection artifact exceeds the maximum selected_installed_skills count (${MAX_SELECTED_SKILLS}).`);
    }
    if (hasDuplicateIds(selectedSkills)) {
        violations.push('Optional skill selection artifact must not contain duplicate selected_installed_skills entries.');
    }
    if (recommendedMissingPacks.length > MAX_RECOMMENDED_PACKS) {
        violations.push(`Optional skill selection artifact exceeds the maximum recommended_missing_packs count (${MAX_RECOMMENDED_PACKS}).`);
    }
    if (hasDuplicateIds(recommendedMissingPacks)) {
        violations.push('Optional skill selection artifact must not contain duplicate recommended_missing_packs entries.');
    }

    if (decision === 'selected_installed_skills' && selectedSkills.length === 0) {
        violations.push("Decision 'selected_installed_skills' requires at least one selected skill.");
    }
    if (decision !== 'selected_installed_skills' && selectedSkills.length > 0) {
        violations.push(`Decision '${decision}' must not include selected_installed_skills entries.`);
    }
    if (decision === 'recommended_missing_packs' && recommendedMissingPacks.length === 0) {
        violations.push("Decision 'recommended_missing_packs' requires at least one recommended pack.");
    }
    if (decision !== 'recommended_missing_packs' && recommendedMissingPacks.length > 0) {
        violations.push(`Decision '${decision}' must not include recommended_missing_packs entries.`);
    }
    if (decision === 'as_is' && !payload.as_is_reason) {
        violations.push("Decision 'as_is' requires an explicit as_is_reason.");
    }
}

export function pushMandatorySelectionViolations(violations: string[], payload: OptionalSkillSelectionArtifact): void {
    const decision = getArtifactDecision(payload);
    const baselineOnlyMandatoryAsIs = decision === 'as_is'
        && Array.isArray(payload.changed_paths)
        && payload.changed_paths.length === 0;
    if (isPostDiffOptionalSkillSelection(payload) || baselineOnlyMandatoryAsIs) {
        return;
    }
    if (decision !== 'selected_installed_skills') {
        violations.push("Policy mode 'mandatory' requires decision 'selected_installed_skills'.");
    }
    if (getSelectedSkills(payload).length === 0) {
        violations.push("Policy mode 'mandatory' requires at least one selected installed optional skill.");
    }
}
