import type { NextStepResult } from './';
import { formatInlineText } from './next-step-command-parts';

type OptionalSkillStep = Pick<NextStepResult, 'optional_skill_selection' | 'commands'>;

/** Optional-skill activation and decline commands, without the ones the route already prints as its commands. */
function formatOptionalSkillCommandLines(result: OptionalSkillStep): string[] {
    const optionalSkills = result.optional_skill_selection;
    if (!optionalSkills) return [];
    const routeCommands = new Set(result.commands.map((command) => command.command));
    const lines: string[] = [];
    for (const [heading, commands] of [
        ['OptionalSkillActivationCommands:', optionalSkills.activation_commands],
        ['OptionalSkillDeclineCommands:', optionalSkills.decline_commands]
    ] as const) {
        const remaining = commands.filter((command) => !routeCommands.has(command));
        if (remaining.length > 0) lines.push(heading, ...remaining.map((command) => `  - ${command}`));
    }
    return lines;
}

function formatOptionalSkillSelectedLines(optionalSkills: NonNullable<NextStepResult['optional_skill_selection']>): string[] {
    if (optionalSkills.selected_skill_details.length > 0) {
        return [`OptionalSkillSelectedDetails: ${optionalSkills.selected_skill_details.map((entry) => `${entry.id}:${entry.source}:${entry.allowed_skill_path}`).join(', ')}`];
    }
    return optionalSkills.selected_skill_sources.length > 0
        ? [`OptionalSkillSelectedSources: ${optionalSkills.selected_skill_sources.join(', ')}`]
        : [];
}

/**
 * This step prints an optional-skill activation or decline command: as a route command, or listed under
 * `OptionalSkillActivationCommands` / `OptionalSkillDeclineCommands` (every one the route does not print).
 */
export function hasNextStepOptionalSkillCommand(result: Pick<NextStepResult, 'optional_skill_selection'>): boolean {
    const optionalSkills = result.optional_skill_selection;
    return Boolean(optionalSkills && (optionalSkills.activation_commands.length > 0 || optionalSkills.decline_commands.length > 0));
}

/** Every recorded fact of the optional-skill selection, for the full text. */
export function formatOptionalSkillLines(result: OptionalSkillStep): string[] {
    const optionalSkills = result.optional_skill_selection;
    if (!optionalSkills) return [];
    const lines: string[] = [];
    if (optionalSkills.visible_summary_line) {
        lines.push(optionalSkills.visible_summary_line);
    }
    lines.push(
        `OptionalSkillDecision: policy=${optionalSkills.policy_mode || 'unknown'}; ` +
        `decision=${optionalSkills.decision || 'unknown'}; artifact=${optionalSkills.artifact_path || 'none'}; ` +
        `present=${optionalSkills.artifact_present}`
    );
    if (optionalSkills.current_policy_mode) {
        lines.push(`OptionalSkillCurrentPolicyMode: ${optionalSkills.current_policy_mode}`);
    }
    lines.push(
        `OptionalSkillPhase: ${optionalSkills.selection_phase}; ` +
        `path_evidence_source=${optionalSkills.path_evidence_source}`
    );
    if (optionalSkills.post_diff_self_check) {
        lines.push('OptionalSkillPostDiffSelfCheck: true');
    }
    if (optionalSkills.timeline_invalid_json) {
        lines.push('OptionalSkillTimelineInvalidJson: true');
    }
    if (optionalSkills.artifact_violations.length > 0) {
        lines.push(`OptionalSkillArtifactViolations: ${optionalSkills.artifact_violations.join(' ')}`);
    }
    if (optionalSkills.selected_skill_ids.length > 0) {
        lines.push(`OptionalSkillSelected: ${optionalSkills.selected_skill_ids.join(', ')}`);
    }
    lines.push(...formatOptionalSkillSelectedLines(optionalSkills));
    if (optionalSkills.activated_skill_ids.length > 0) {
        lines.push(`OptionalSkillActivatedCurrentCycle: ${optionalSkills.activated_skill_ids.join(', ')}`);
    }
    if (optionalSkills.declined_skill_ids.length > 0) {
        lines.push(`OptionalSkillDeclined: ${optionalSkills.declined_skill_ids.join(', ')}`);
    }
    if (optionalSkills.pending_activation_skill_ids.length > 0) {
        lines.push(`OptionalSkillPendingActivation: ${optionalSkills.pending_activation_skill_ids.join(', ')}`);
    }
    if (optionalSkills.recommended_missing_pack_ids.length > 0) {
        lines.push(`OptionalSkillRecommendedMissingPacks: ${optionalSkills.recommended_missing_pack_ids.join(', ')}`);
    }
    if (optionalSkills.skill_catalog_path) {
        lines.push(`OptionalSkillCatalog: ${optionalSkills.skill_catalog_path}`);
    }
    lines.push(`OptionalSkillTaskStartInstruction: ${optionalSkills.task_start_instruction}`);
    lines.push(...formatOptionalSkillCommandLines(result));
    return lines;
}

/**
 * The compact optional-skill lines, printed where the agent can still act on them: on a repository-work step, or on
 * a step that prints an optional-skill activation or decline command. Elsewhere they are in the full text only.
 * The task-start instruction says whether a skill is optional, so it is printed in full next to any such command or
 * pending activation; without one it is a one-line pointer to the full text.
 */
export function formatCompactOptionalSkillLines(result: OptionalSkillStep, repositoryWorkStep: boolean): string[] {
    const optionalSkills = result.optional_skill_selection;
    if (!optionalSkills) return [];
    const skillCommandOnStep = hasNextStepOptionalSkillCommand(result);
    if (!skillCommandOnStep && !repositoryWorkStep) return [];
    const commandLines = formatOptionalSkillCommandLines(result);
    const pending = optionalSkills.pending_activation_skill_ids;
    const actionable = skillCommandOnStep || pending.length > 0;
    return [
        ...(pending.length > 0 ? [`OptionalSkillPendingActivation: ${pending.join(', ')}`] : []),
        ...formatOptionalSkillSelectedLines(optionalSkills),
        actionable
            ? `OptionalSkillTaskStartInstruction: ${optionalSkills.task_start_instruction}`
            : `OptionalSkillTaskStartInstruction: see --verbose (decision=${optionalSkills.decision || 'unknown'})`,
        ...commandLines
    ];
}

/** The advisory task-start skill and review-lane guidance; `RequiredReviews` stays authoritative. */
export function formatTaskStartGuidanceLines(guidance: NextStepResult['task_start_guidance']): string[] {
    if (!guidance) return [];
    const lines: string[] = [];
    if (guidance.skill.mode === 'direct') {
        const activationState = guidance.skill.activation_commands.length > 0
            ? 'guarded activation command(s) are listed above'
            : 'no activation command is pending';
        lines.push(`TaskStartSkillSuggestion: ${guidance.skill.suggested_skill_ids.join(', ')}; ${activationState}`);
    } else {
        lines.push(`TaskStartSkillCatalog: relevant=none; catalog=${guidance.skill.catalog_path || 'unavailable'}`);
    }
    if (guidance.review) {
        const reviewLaneSummary = guidance.review.lanes.length > 0
            ? guidance.review.lanes.map((lane) => (
                `${lane.id}:${formatInlineText(lane.display_label)}:${lane.selection}:profile_${lane.profile_state}`
            )).join(', ')
            : 'none';
        const omittedSuffix = guidance.review.omitted_lane_count > 0
            ? `; omitted=${guidance.review.omitted_lane_count}`
            : '';
        lines.push(
            `TaskStartReview${guidance.review.mode === 'direct' ? 'Suggestion' : 'Catalog'}: ` +
            `${reviewLaneSummary}${omittedSuffix}; advisory_only=true`
        );
        lines.push(
            'TaskStartReviewPolicy: guidance never makes a lane mandatory; catalog/profile policy and RequiredReviews remain authoritative.'
        );
    }
    return lines;
}
