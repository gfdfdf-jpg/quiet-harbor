import { countNextStepWork } from '../../core/next-step-measurement';
import { WHOLE_SCRIPT_SELECTOR_HINT } from '../../core/intermediate-selected-cases';
import * as path from 'node:path';

import {
    normalizePath,
    resolvePathInsideRepo
} from '../shared/helpers';
import {
    buildBundleRelativePath as buildCoreBundleRelativePath,
    resolveBundleNameForTarget
} from '../../core/constants';
import { quoteCommandValue as quoteShellCommandValue } from '../../core/command-quoting';
import type {
    NextStepCommand,
    NextStepResult
} from './';
import type {
    NextStepProjectMemorySummary
} from './next-step-doc-closeout-readiness';
import {
    formatKnownNonBlockingSignals
} from '../shared/known-nonblocking-signals';
import { buildOperatorNextActionBlock } from '../shared/operator-action-output';
import { readNextStepHintState, selectNextStepHints } from './next-step-hints';
import { readNextStepCommandExecution } from './next-step-command-execution';
import { isNextStepSafeExitCommand } from './next-step-progress-invariant';
import { formatNextStepRecommendedActionLabel, selectNextStepRecommendedAction } from './next-step-recommended-action';
import {
    canRenderProjectMemoryCommand,
    PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE,
    PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE
} from '../project-memory-impact/project-memory-impact-next-step';

function formatInlineText(value: string): string {
    return value.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim();
}

export function buildCommand(label: string, command: string): NextStepCommand {
    return { label, command };
}

export function formatExecutionProviderHint(): string {
    return 'Pass your own execution provider at entry and replace the --provider placeholder with your own client name';
}

export function buildNavigatorCommand(cliPrefix: string, taskId: string): string {
    return `${cliPrefix} next-step "${taskId}" --repo-root "."`;
}

export function buildProjectMemoryImpactCommand(
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    projectMemory: NextStepProjectMemorySummary
): string {
    if (!canRenderProjectMemoryCommand(cliPrefix, [
        taskId, preflightCommandPath, projectMemory.mode, ...projectMemory.affected_memory_files,
        ...projectMemory.command_updated_memory_files, ...projectMemory.command_skipped_memory_files
    ])) return '';
    const parts = [
        `${cliPrefix} gate project-memory-impact`,
        `--task-id ${quoteCommandValue(taskId)}`,
        `--mode ${quoteCommandValue(projectMemory.mode)}`,
        `--preflight-path ${quoteCommandValue(preflightCommandPath)}`
    ];
    if (
        projectMemory.update_needed === true
        && (projectMemory.mode === 'update' || projectMemory.mode === 'strict')
        && projectMemory.affected_memory_files.length > 0
        && !projectMemory.command_update_inference_error
    ) {
        parts.push('--confirm-updated');
        const updatedMemoryFiles = projectMemory.command_updated_memory_files;
        const updatedMemoryFileSet = new Set(updatedMemoryFiles);
        const skippedMemoryFiles = projectMemory.command_skipped_memory_files.length > 0
            ? projectMemory.command_skipped_memory_files
            : projectMemory.affected_memory_files.filter((candidate) => !updatedMemoryFileSet.has(candidate));
        for (const file of updatedMemoryFiles) {
            parts.push(`--updated-memory-file ${quoteCommandValue(file)}`);
        }
        for (const file of skippedMemoryFiles) {
            parts.push(`--skipped-memory-file ${quoteCommandValue(file)}`);
        }
        if (skippedMemoryFiles.length > 0) {
            parts.push(`--skip-unchanged-candidates-rationale ${quoteCommandValue(PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE)}`);
        }
    }
    parts.push('--repo-root "."');
    return parts.join(' ');
}

export function quoteCommandValue(value: string): string {
    return quoteShellCommandValue(value);
}

export function buildGatePathCommandParts(paths: Partial<Record<
    'preflight_path' | 'output_path' | 'task_mode_path' | 'rule_pack_path' | 'artifact_path', string | null
>>): string[] {
    return Object.entries(paths).flatMap(([name, value]) =>
        value ? [`--${name.replace(/_/gu, '-')} ${quoteCommandValue(value)}`] : []);
}

export function buildBundleRelativePath(repoRoot: string, relativePath: string): string {
    return normalizePath(buildCoreBundleRelativePath(relativePath, resolveBundleNameForTarget(repoRoot)));
}

export function toRepoDisplayPath(repoRoot: string, filePath: string): string {
    const resolved = resolvePathInsideRepo(filePath, repoRoot, { allowMissing: true });
    if (!resolved) {
        return normalizePath(filePath);
    }
    return normalizePath(path.relative(repoRoot, resolved));
}

/** No commands, or only the T-403 safe-exit preview the output builder appended. */
export function isOnlySafeExit(commands: readonly NextStepCommand[]): boolean {
    return commands.every(command => isNextStepSafeExitCommand(command));
}

/** The exact ` --selected-case <claim>` parts a route printed in its Reason, in order and without duplicates. */
function readBoundSelectedCaseParts(reason: string): string[] {
    const parts = [...reason.matchAll(/ --selected-case ('(?:[^']|''|'\\'')*'|"(?:[^"\\]|\\.)*")/gu)].map(match => ` --selected-case ${match[1]}`);
    return [...new Set(parts)];
}

/** The claim object of one printed ` --selected-case <quoted JSON>` part, or null when it cannot be read back. */
function parseSelectedCasePart(part: string): { source: string } & Record<string, unknown> | null {
    const quoted = part.replace(/^ --selected-case /u, '');
    try {
        const text = quoted.startsWith('\'')
            // The inverse of quoteCommandValue for this platform.
            ? quoted.slice(1, -1).replace(process.platform === 'win32' ? /''/gu : /'\\''/gu, '\'')
            : JSON.parse(quoted) as string;
        const claim = JSON.parse(text) as unknown;
        return claim && typeof claim === 'object' && typeof (claim as { source?: unknown }).source === 'string'
            ? claim as { source: string } & Record<string, unknown> : null;
    } catch {
        return null;
    }
}

/**
 * A ready grouped form for claims from more than one top-level directory (separate builds usually need separate
 * commands), built from the actual claims; null when they share one root or a claim cannot be read back.
 */
export function buildGroupedSelectedCaseExample(cliPrefix: string, taskId: string, preflightPath: string,
    claimParts: readonly string[]): string | null {
    const roots = new Map<string, Array<Record<string, unknown>>>();
    for (const part of claimParts) {
        const claim = parseSelectedCasePart(part);
        if (!claim) return null;
        const segments = normalizePath(claim.source).split('/');
        const root = segments.length > 1 ? segments[0] : '.';
        roots.set(root, [...(roots.get(root) ?? []), claim]);
    }
    if (roots.size < 2) return null;
    const groups = [...roots].map(([root, cases]) => ` --group ${quoteCommandValue(JSON.stringify({
        command: `<focused command for ${root}>`, selected_cases: cases }))}`);
    return `These cases come from ${[...roots.keys()].join(', ')}; when they need different commands, repeat --group with JSON `
        + '{"command":...,"selected_cases":[...]} instead of --command-source, --command and --selected-case, for example: '
        + `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(taskId)} `
        + `${buildGatePathCommandParts({ preflight_path: preflightPath }).join(' ')}${groups.join('')} --repo-root "." `;
}

/**
 * Short instruction for a non-terminal result without an executable command, so the
 * navigator never leaves the agent at a dead end. Kept to one line to save tokens.
 */
export function buildNextStepInstruction(
    result: Pick<NextStepResult, 'status' | 'next_gate' | 'task_id' | 'navigator_command' | 'commands'>
        & Partial<Pick<NextStepResult, 'route_decision' | 'present_artifacts'>> & { reason?: string }
): string | null {
    // The T-403 reopen preview is the operator's read-only fallback, not the route's step: keep the route's own instruction.
    if (result.status === 'DONE' || !isOnlySafeExit(result.commands)) return null;
    const rerun = 'then rerun the Navigator.';
    const cliPrefix = result.navigator_command.split(' next-step ')[0] || 'garda';
    const preflightPath = result.present_artifacts?.find(artifact => artifact.key === 'preflight')?.path
        ?? `garda-agent-orchestrator/runtime/reviews/${result.task_id}-preflight.json`;
    const focusedCommand = `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(result.task_id)} `
        + `--command-source targeted-test --command "<project focused test command>" `
        + `${buildGatePathCommandParts({ preflight_path: preflightPath }).join(' ')} --repo-root "."`;
    switch (result.next_gate) {
        case 'quality-checklist': {
            // Name the file here: a long Reason can push the path out of view.
            const answersPath = /answer in "?([^\s"]+\.json)"?/u.exec(result.reason || '')?.[1];
            return `fill "status" (PASS, WARN or ACTION_REQUIRED) and "answer" only for missing or stale entries after rechecking the current files in `
                + `${answersPath ? answersPath : 'the answers file named in Reason'}, `
                + `cite trust-boundary negative-path evidence as "path#exact test name", ${rerun}`;
        }
        case 'run-intermediate-command': {
            // A route that already bound its cases names them in the full Reason; keep every exact claim here, since a
            // compact Reason may be cut before them. The generic claim is only for a route that named none.
            const claims = readBoundSelectedCaseParts(result.reason || '');
            const split = claims.length > 1
                ? buildGroupedSelectedCaseExample(cliPrefix, result.task_id, preflightPath, claims)
                    ?? 'For separate runners replace --command-source, --command and --selected-case with one '
                    + '--group \'{"command":"<focused command>","selected_cases":[<claims for this stack>]}\' per stack. '
                : '';
            return claims.length > 0
                ? `${focusedCommand.replace(/ --repo-root "\."$/u, '')}${claims.join('')} --repo-root "." `
                    + `Keep every --selected-case and match its selector to --command. ${WHOLE_SCRIPT_SELECTOR_HINT} ${split}${rerun}`
                : `${focusedCommand} `
                    + `(optional --selected-case '{"source":"<file>","case_id":"<id>","selector":"<arg>"}', bash t.sh uses t.sh per case), ${rerun}`;
        }
        case 'project-validation-evidence': {
            const reason = result.reason || '';
            // The producing route decided from typed facts and named the decision in Reason: never re-derive it from text.
            // Every producer of an approval or authority rejection is typed (declared validation, review recovery) and
            // marks that operator decision, so no text cue here can turn a user case id or path into one.
            if (result.route_decision === 'operator') {
                return `report the decision Reason names to the operator and wait; do not decide it yourself, ${rerun}`;
            }
            const rejectedRecipe = /\bRecipe (\S+) (?:retained\b|evidence rejected:)/iu.exec(reason);
            if (rejectedRecipe) {
                const recipeCommand = `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(result.task_id)} `
                    + `--recipe-id ${quoteCommandValue(rejectedRecipe[1])} --repo-root "."`;
                return `fix the recipe failure named in Reason, then record a fresh current run: ${recipeCommand}, ${rerun}`;
            }
            // A selected case without a bound execution: rerun the focused check bound to that case.
            const unboundCase = /latest matching command for (\S+) \/ (\S+) is not an authenticated successful execution/u
                .exec(reason);
            if (unboundCase) {
                const selectedCase = JSON.stringify({ source: unboundCase[1], case_id: unboundCase[2], selector: '<selector>' });
                return `${focusedCommand} --selected-case '${selectedCase}', ${rerun}`;
            }
            if (/native case execution|focused intermediate evidence/iu.test(reason)) {
                return `fix what Reason names, then record a fresh current run: ${focusedCommand}, ${rerun}`;
            }
            // Untyped blocker (missing suite or recovery evidence, for example): a contract re-approval is offered only
            // by the typed operator decision above, never as a generic option here.
            return 'resolve the declared validation rejection in Reason; retry recipe evidence with its admitted --recipe-id, '
                + `or record the evidence Reason names, ${rerun}`;
        }
        case 'await-project-validation':
            return `wait for the running project check to finish, ${rerun}`;
        case 'implementation':
        case 'test-first-expected-failure':
            return `make the code or test change described in Reason, ${rerun}`;
        case 'materialize-planned-scope':
            return `create or edit the planned files named in Reason, ${rerun}`;
        default:
            return `do what Reason says (report it to the operator if it needs an operator decision), ${rerun}`;
    }
}

const SINGLE_COMMAND_REFERENCE = 'the Command under Next action above';

/**
 * A step where the agent reads or edits the repository itself instead of running a printed gate command:
 * implementation work, a route without an executable command, or the last step before code (TASK_ENTRY rules).
 * Hint placement only; never a routing input.
 */
export function isNextStepRepositoryWorkStep(result: Pick<NextStepResult, 'status' | 'next_gate' | 'commands'>): boolean {
    return result.status !== 'DONE' && (result.commands.length === 0 || result.next_gate === 'implementation'
        || readNextStepHintState(result)?.step === 'implementation-start');
}

/** The performance note repeats the task test command as optimized_command; print it once, in TaskTestValidation. */
function formatTaskTestPerformanceNote(fullSuite: NextStepResult['full_suite_validation']): string {
    const note = String(fullSuite.performance_guidance_note || '');
    const command = String(fullSuite.command || '').trim();
    if (!command || fullSuite.config_source === 'unavailable_workflow_config') return note;
    return note.split(`; optimized_command="${command}"`).join('; optimized_command=TaskTestValidation command');
}

/** Optional-skill activation and decline commands, without the ones the route already prints as its commands. */
function formatOptionalSkillCommandLines(result: NextStepResult): string[] {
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

/**
 * The compact optional-skill lines, printed where the agent can still act on them: on a repository-work step, or on
 * a step that prints an optional-skill activation or decline command. Elsewhere they are in the full text only.
 * The task-start instruction says whether a skill is optional, so it is printed in full next to any such command or
 * pending activation; without one it is a one-line pointer to the full text.
 */
function formatCompactOptionalSkillLines(result: NextStepResult): string[] {
    const optionalSkills = result.optional_skill_selection;
    if (!optionalSkills) return [];
    const skillCommandOnStep = hasNextStepOptionalSkillCommand(result);
    if (!skillCommandOnStep && !isNextStepRepositoryWorkStep(result)) return [];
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
function formatTaskStartGuidanceLines(result: NextStepResult): string[] {
    const guidance = result.task_start_guidance;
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

function formatKnownNonBlockingSignalLines(result: NextStepResult): string[] {
    const line = formatKnownNonBlockingSignals(result.known_non_blocking_signals || []);
    return line ? [line] : [];
}

export function formatNextStepWarningLines(result: Pick<NextStepResult, 'warnings'>): string[] {
    return result.warnings.length > 0 ? ['Warnings:', ...result.warnings.map((warning) => `  - ${warning}`)] : [];
}

/**
 * The operator-decision block of a review-cycle stop. The compact answer keeps every decision line; the
 * per-type counters and cumulative counts are printed only in the full text.
 */
function formatReviewCycleBlockLines(block: NonNullable<NextStepResult['review_cycle_block']>, detailed: boolean): string[] {
    const lines: string[] = [];
    lines.push(`OperatorDecisionRequired: ${block.operator_decision_required}`);
    lines.push(`ReviewCycleBlock: reason=${formatNextStepInlineValue(block.reason)}; auto_split_enabled=${block.auto_split_enabled}; wait_for_operator=${block.wait_for_operator}`);
    lines.push(
        `ReviewCycleCounts: total_non_test_reviews=${block.total_non_test_review_count}; ` +
        `failed_non_test_reviews=${block.failed_non_test_review_count}; ` +
        `excluded_review_types=${formatNextStepInlineList(block.excluded_review_types)}`
    );
    if (detailed) {
        lines.push(
            `ReviewCycleCumulativeCounts: total_non_test_reviews=${block.cumulative_total_non_test_review_count}; ` +
            `failed_non_test_reviews=${block.cumulative_failed_non_test_review_count}; ` +
            `fresh_non_test_reviews=${block.fresh_non_test_review_count}; ` +
            `reused_non_test_reviews=${block.reused_non_test_review_count}`
        );
        lines.push(
            `ReviewCycleCurrentScopeCounts: total_non_test_reviews=${block.current_scope_total_non_test_review_count}; ` +
            `failed_non_test_reviews=${block.current_scope_failed_non_test_review_count}`
        );
    }
    lines.push(
        `ReviewCycleLimits: max_total_non_test_reviews=${block.max_total_non_test_reviews}; ` +
        `max_failed_non_test_reviews=${block.max_failed_non_test_reviews}`
    );
    if (detailed) {
        const countEntries = Object.entries(block.counts_by_review_type);
        lines.push('ReviewCycleCountsByType:');
        if (countEntries.length === 0) {
            lines.push('  none');
        } else {
            for (const [reviewType, counts] of countEntries) {
                countNextStepWork('visit:next-step-command-formatters:event:212');
                lines.push(`  ${formatNextStepInlineValue(reviewType)}: total=${counts.total}; passed=${counts.passed}; failed=${counts.failed}; pending=${counts.pending}`);
            }
        }
        const currentScopeEntries = Object.entries(block.current_scope_counts_by_review_type);
        lines.push('ReviewCycleCurrentScopeCountsByType:');
        if (currentScopeEntries.length === 0) {
            lines.push('  none');
        } else {
            for (const [reviewType, counts] of currentScopeEntries) {
                countNextStepWork('visit:next-step-command-formatters:event:221');
                lines.push(`  ${formatNextStepInlineValue(reviewType)}: total=${counts.total}; passed=${counts.passed}; failed=${counts.failed}; pending=${counts.pending}`);
            }
        }
        const freshReuseEntries = Object.entries(block.fresh_reused_by_review_type);
        lines.push('ReviewCycleFreshReuseByType:');
        if (freshReuseEntries.length === 0) {
            lines.push('  none');
        } else {
            for (const [reviewType, counts] of freshReuseEntries) {
                countNextStepWork('visit:next-step-command-formatters:event:230');
                lines.push(`  ${formatNextStepInlineValue(reviewType)}: fresh=${counts.fresh}; reused=${counts.reused}`);
            }
        }
        const scopeHashEntries = Object.entries(block.top_scope_hashes_by_review_type);
        lines.push('ReviewCycleTopScopeHashesByType:');
        if (scopeHashEntries.length === 0) {
            lines.push('  none');
        } else {
            for (const [reviewType, scopeHashes] of scopeHashEntries) {
                countNextStepWork('visit:next-step-command-formatters:event:239');
                const uniqueCount = block.scope_hash_count_by_review_type[reviewType] ?? scopeHashes.length;
                const topScopeHashes = scopeHashes
                    .map((entry) =>
                        `${entry.scope_hash}:total=${entry.total};failed=${entry.failed};passed=${entry.passed};pending=${entry.pending};fresh=${entry.fresh};reused=${entry.reused};current_scope=${entry.current_scope}`
                    )
                    .join(', ');
                lines.push(`  ${formatNextStepInlineValue(reviewType)}: unique=${uniqueCount}; top=${topScopeHashes || 'none'}`);
            }
        }
    }
    if (block.latest_failed_review) {
        const latest = block.latest_failed_review;
        const summary = latest.summary ? `; summary=${formatNextStepInlineValue(latest.summary)}` : '';
        const artifactPath = latest.review_artifact_path ? `; artifact=${formatNextStepInlineValue(latest.review_artifact_path)}` : '';
        lines.push(
            `LatestFailedReview: review_type=${formatNextStepInlineValue(latest.review_type)}; event=${formatNextStepInlineValue(latest.event_type)}; ` +
            `outcome=${formatNextStepInlineValue(latest.outcome || 'unknown')}; sequence=${latest.sequence}${artifactPath}${summary}`
        );
    } else {
        lines.push('LatestFailedReview: none');
    }
    if (detailed) {
        lines.push(`TestReviewExcluded: ${block.excluded_review_types.includes('test')}`);
    }
    lines.push(`OperatorChoices: ${block.choices.join(', ')}`);
    if (block.operator_choice_guidance.length > 0) {
        lines.push('OperatorChoiceGuidance:');
        for (const guidance of block.operator_choice_guidance) {
            lines.push(`  - ${guidance}`);
        }
    }
    if (block.auto_split_prompt) {
        lines.push(
            `AutoSplitPromptArtifact: path=${formatNextStepInlineValue(block.auto_split_prompt.artifact_path)}; ` +
            `sha256=${block.auto_split_prompt.artifact_sha256}; next_action=${block.auto_split_prompt.next_action}`
        );
        lines.push(`AutoSplitInstructions: ${block.auto_split_prompt.instructions.join(', ')}`);
        lines.push(`AutoSplitConstraints: ${block.auto_split_prompt.constraints.join(', ')}`);
    }
    return lines;
}

/** The compact operator-decision lines of a review-cycle stop; empty when no operator decision is pending. */
export function formatNextStepOperatorDecisionLines(result: Pick<NextStepResult, 'review_cycle_block'>): string[] {
    return result.review_cycle_block ? formatReviewCycleBlockLines(result.review_cycle_block, false) : [];
}

function formatMarkdownWorkingPlanLines(result: NextStepResult): string[] {
    if (!result.markdown_working_plan) return [];
    return [
        `MarkdownWorkingPlanPath: ${result.markdown_working_plan.working_plan_path}`,
        `MarkdownWorkingPlanSha256: ${result.markdown_working_plan.working_plan_sha256}`
    ];
}

/** RequiredReviews and the launch batch, blocked lanes and failed or next review the agent acts on. */
function formatReviewNavigationLines(result: NextStepResult, includeDocReviewSkips: boolean): string[] {
    const lines: string[] = [];
    if (result.review.required_reviews.length > 0) {
        lines.push(`RequiredReviews: ${result.review.required_reviews.join(', ')}`);
    } else {
        lines.push('RequiredReviews: none');
    }
    if (result.review.launchable_review_types.length > 0) {
        lines.push(`ReviewLaunchableBatch: ${result.review.launchable_review_types.join(', ')}`);
    }
    if (result.review.blocked_review_lanes.length > 0) {
        const blockedLanes = result.review.blocked_review_lanes
            .map((lane) => `${lane.review_type} blocked by ${lane.blocked_by.join(', ') || 'unknown'}`)
            .join('; ');
        lines.push(`BlockedReviewLanes: ${blockedLanes}`);
    }
    if (result.review.failed_review_type) {
        lines.push(`ReviewFailedCurrent: ${result.review.failed_review_type}`);
    }
    if (includeDocReviewSkips && result.review.ordinary_doc_review_skips.length > 0 && result.review.required_reviews.length === 0) {
        const skipped = result.review.ordinary_doc_review_skips
            .map((entry) => `${entry.path} (matched ${entry.pattern})`)
            .join('; ');
        lines.push(`OrdinaryDocReviewSkips: ${skipped}`);
    }
    if (result.review.next_review_type) {
        lines.push(`NextReview: ${result.review.next_review_type}`);
    }
    if (result.review.blocked_review_dependencies.length > 0) {
        lines.push(`ReviewBlockedBy: ${result.review.blocked_review_dependencies.join(', ')}`);
        lines.push(`BlockedReviewerLaunches: do not prepare or launch '${result.review.next_review_type}' until current-cycle ${result.review.blocked_review_dependencies.join(', ')} review artifacts and receipts pass.`);
    }
    return lines;
}

/** The canonical final report block; printed verbatim in both the compact and the full text. */
function formatFinalReportLines(result: NextStepResult): string[] {
    return formatNextStepFinalReportLines(result.final_report);
}

/** The same canonical block for a report carried outside a navigator result, such as a `task <id> finish` stop. */
export function formatNextStepFinalReportLines(report: NextStepResult['final_report']): string[] {
    if (!report) return [];
    const lines: string[] = [];
    lines.push(`FinalUserReportPath: ${report.final_user_report_path}`);
    lines.push(`CopyPasteFinalUserReportSha256: ${report.final_user_report_sha256}`);
    lines.push('FinalUserReportInstruction: Paste CopyPasteFinalUserReport verbatim and unchanged to the user before adding any summary or presenting or running the commit command. Then follow FinalReportOrder.');
    lines.push(`CopyPasteFinalUserReport:\n${report.final_user_report_body}`);
    // The closeout artifact paths are agent-side data: they stay in --as-json and in the closeout files only.
    lines.push('FinalReportOrder:');
    for (const [index, entry] of report.required_order.entries()) {
        countNextStepWork('visit:next-step-command-formatters:event:488');
        lines.push(`  ${index + 1}. ${entry}`);
    }
    return lines;
}

function formatAfterCommandLine(result: NextStepResult, recommended: boolean): string | null {
    if (result.status === 'DONE') return null;
    if (result.review_cycle_block?.auto_split_prompt) {
        return 'AfterCommand: follow AutoSplitPromptArtifact instructions; do not run parent compile, review, or task test gates before split handling.';
    }
    // Several commands are alternatives for this step: the agent runs one of them, never all.
    const several = result.commands.length > 1;
    if (result.review_cycle_block) {
        return result.commands.length > 0
            ? `AfterCommand: after the operator-approved ${several ? 'chosen command' : 'command above'} completes, rerun ${result.navigator_command}; do not run compile, review, or task test gates before the approval evidence exists.`
            : 'AfterCommand: inspect diagnostics only if needed, then wait for operator choice; do not run compile, review, or task test gates.';
    }
    return recommended ? 'AfterCommand: follow a current next action, or rerun the Navigator.'
        : 'AfterCommand: follow the next action, or rerun the Navigator if none is stated.';
}

export function formatNextStepTestPlanLines(result: Pick<NextStepResult, 'commands'>): string[] {
    return result.commands.flatMap(command => command.test_plan_declaration
        ? ['TestPlan: verify the relationships and save this JSON to the file named by --task-test-plan.',
            JSON.stringify(command.test_plan_declaration)] : []);
}

/**
 * The Commands heading. Two or more commands are alternatives for this one step; a route that needs several of them
 * in turn names the order in its Reason and prints the next one after the navigator is rerun.
 */
export const MULTIPLE_COMMANDS_HEADING = 'Commands (run exactly one, then rerun the Navigator):';

export function formatCommandsHeading(result: Pick<NextStepResult, 'commands'>): string {
    return result.commands.length > 1 ? MULTIPLE_COMMANDS_HEADING : 'Commands:';
}

/** One explicit line per command whose typed descriptor declares an operator boundary. */
export function formatNextStepOperatorBoundaryLines(result: Pick<NextStepResult, 'commands'>): string[] {
    return result.commands
        .filter((command) => readNextStepCommandExecution(command)?.boundary === 'operator')
        .map((command) => `OperatorBoundary: ${formatInlineText(command.label)} - an operator step: ask the operator, run it only after `
            + 'their explicit approval, and never supply the approval yourself.');
}

export function formatNextStepText(result: NextStepResult): string {
    const recommended = selectNextStepRecommendedAction(result);
    // The reopen preview alone is listed under Commands; the block keeps the route's full reason and instruction.
    const primaryCommand = result.commands.length === 1 && !isOnlySafeExit(result.commands) ? result.commands[0] : null;
    const commandReference = result.status === 'DONE'
        ? 'none'
        : result.commands.length > 1
            ? `choose one of the ${result.commands.length} Commands entries below`
            : null;
    const detailsPath = result.final_report?.closeout_json_path
        || `garda-agent-orchestrator/runtime/task-events/${result.task_id}.jsonl`;
    const lines = [
        ...buildOperatorNextActionBlock({
            status: result.status,
            gate: result.next_gate || 'none',
            action: recommended ? formatNextStepRecommendedActionLabel(recommended) : primaryCommand?.label || result.title,
            reason: result.reason,
            command: recommended?.command || primaryCommand?.command,
            commandReference,
            nextInstruction: buildNextStepInstruction(result),
            detailsPath,
            detailsHint: `For structured diagnostics, rerun the navigator with --as-json.`
        }),
        '',
        'GARDA_NEXT_STEP',
        `Task: ${result.task_id}`,
        `Navigator: ${result.navigator_command}`,
        'Loop: run the Navigator first and whenever the preceding output gives no current next action. Follow a stated next action directly. Choose exactly one when the output offers alternatives.',
        `Status: ${result.status}`,
        `NextGate: ${result.next_gate || 'none'}`
    ];
    lines.push(...formatNextStepWarningLines(result));
    if (result.review_cycle_block) {
        lines.push(...formatReviewCycleBlockLines(result.review_cycle_block, true));
    }
    if (result.profile) {
        lines.push(`TaskProfile: ${result.profile.task_selected_profile || 'default'} (${result.profile.profile_selection_source || 'unknown'})`);
        if (result.profile.runtime_active_profile) {
            lines.push(`RuntimeActiveProfile: ${result.profile.runtime_active_profile} (${result.profile.runtime_active_profile_source || 'unknown'})`);
        }
        if (result.profile.effective_profile) {
            lines.push(`EffectiveProfile: ${result.profile.effective_profile} (${result.profile.effective_profile_source || 'unknown'})`);
        }
        if (result.profile.total_forecast_tokens != null) {
            const tokenParts = [`total~${result.profile.total_forecast_tokens}`];
            if (result.profile.effective_forecast_tokens != null) {
                tokenParts.push(`effective~${result.profile.effective_forecast_tokens}`);
            }
            if (result.profile.token_economy_active_for_depth != null) {
                tokenParts.push(`token_economy_active=${result.profile.token_economy_active_for_depth}`);
            }
            lines.push(`TokenBudget: ${tokenParts.join('; ')}`);
        }
    }
    lines.push(...formatMarkdownWorkingPlanLines(result));
    if (result.full_suite_validation.config_source === 'unavailable_workflow_config') {
        lines.push(`TaskTestValidation: unavailable; ${result.full_suite_validation.note}`);
    } else {
        const taskTestCommand = result.full_suite_validation.config_source === 'project_command_reference'
            ? 'not selected for this task (select task tests first)' : `"${result.full_suite_validation.command}"`;
        lines.push(`TaskTestValidation: enabled=${result.full_suite_validation.enabled}; placement=${result.full_suite_validation.placement}; command=${taskTestCommand}; config=${result.full_suite_validation.config_path}`);
    }
    if (result.full_suite_validation.performance_guidance_note) {
        lines.push(`TaskTestPerformance: ${formatTaskTestPerformanceNote(result.full_suite_validation)}`);
    }
    if (result.full_suite_validation.timeout_forecast_note) {
        lines.push(`TaskTestTimeout: ${result.full_suite_validation.timeout_forecast_note}`);
    }
    if (result.project_memory) {
        lines.push(result.project_memory.visible_summary_line);
        if (result.next_gate === 'project-memory-impact' && result.project_memory.update_needed
            && result.project_memory.affected_memory_files.length > 0) {
            lines.push(`ProjectMemoryWriteAuthority: ${PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE}`);
        }
        if (result.project_memory.command_updated_memory_files.length > 0) {
            lines.push(`ProjectMemoryCommandUpdatedFiles: ${result.project_memory.command_updated_memory_files.join(', ')}`);
        }
        if (
            result.project_memory.command_skipped_memory_files.length > 0
            && !result.project_memory.command_update_inference_error
        ) {
            lines.push(`ProjectMemoryCommandSkippedFiles: ${result.project_memory.command_skipped_memory_files.join(', ')}`);
        }
        if (result.project_memory.command_update_inference_error) {
            lines.push(`ProjectMemoryCommandUpdateInference: ${result.project_memory.command_update_inference_error}`);
        }
    }
    if (result.optional_skill_selection) {
        const optionalSkills = result.optional_skill_selection;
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
    }
    lines.push(...formatTaskStartGuidanceLines(result));
    if (result.quality_checklist) {
        lines.push(result.quality_checklist.visible_summary_line);
    }
    lines.push(`ReviewExecutionOrder: ${result.review.review_execution_policy_mode} (${result.review.review_execution_policy_source})`);
    const findingPolicyActions = result.review.review_finding_policy_actions;
    lines.push(
        `FindingPolicy: ${result.review.review_finding_policy_id} (${result.review.review_finding_policy_source}); `
        + `critical=${findingPolicyActions.critical}; high=${findingPolicyActions.high}; `
        + `medium=${findingPolicyActions.medium}; low=${findingPolicyActions.low}; `
        + `residual_risk=${findingPolicyActions.residual_risk}`
        + (findingPolicyActions.fix_all_on_blocking ? '; fix_all_on_blocking=true' : '')
    );
    lines.push(...formatReviewNavigationLines(result, true));
    if (result.review.trust_note) {
        lines.push(result.review.trust_note);
    }
    if (result.invalidation_impact) {
        lines.push('InvalidationImpact:');
        lines.push(`  StaleArtifacts: ${result.invalidation_impact.stale_artifact_classes.join(', ') || 'none'}`);
        lines.push(`  AffectedReviewLanes: ${result.invalidation_impact.affected_review_lanes.join(', ') || 'none'}`);
        lines.push(`  MinimalRecoveryChain: ${result.invalidation_impact.minimal_recovery_chain.join(' -> ') || 'none'}`);
        lines.push(`  ReuseCandidates: ${result.invalidation_impact.reuse_candidates.join('; ') || 'none indicated'}`);
    }
    lines.push(...formatKnownNonBlockingSignalLines(result));
    lines.push(result.task_queue_status_contract.visible_summary_line);
    if (result.missing_artifacts.length > 0) {
        lines.push(`MissingArtifacts: ${result.missing_artifacts.map((artifact) => artifact.key).join(', ')}`);
    }
    lines.push(...formatFinalReportLines(result));
    lines.push(...selectNextStepHints(result));
    if (result.commands.length > 0 || result.final_report) {
        lines.push('');
        lines.push(recommended ? 'Single-step alternative:' : formatCommandsHeading(result));
        if (result.commands.length === 0) {
            lines.push('  none');
        } else {
            for (const command of result.commands) {
                // A single command is already printed in full as the Next action Command.
                lines.push(!recommended && primaryCommand === command
                    ? `  ${command.label}: ${SINGLE_COMMAND_REFERENCE}`
                    : `  ${command.label}: ${command.command}`);
            }
        }
    }
    lines.push(...formatNextStepOperatorBoundaryLines(result));
    lines.push(...formatNextStepTestPlanLines(result));
    const afterCommand = formatAfterCommandLine(result, Boolean(recommended));
    if (afterCommand) lines.push(afterCommand);
    return `${lines.join('\n')}\n`;
}

// The same bound the Next action block applies to a reason without a command (1,197 characters of text before its
// `...`); the pointer to the full reason is added after that text, so no route shows less of its reason than before.
const COMPACT_REASON_MAX_CHARS = 1_200;
const COMPACT_REASON_KEPT_CHARS = COMPACT_REASON_MAX_CHARS - 3;
const COMPACT_REASON_TRUNCATION_SUFFIX = '... (full reason: --as-json)';

function formatCompactReason(result: Pick<NextStepResult, 'reason' | 'review_cycle_block'>): string {
    // A review-cycle stop repeats the block reason inside the route reason; the ReviewCycleBlock line prints it once.
    const blockReason = result.review_cycle_block?.reason || '';
    const reason = blockReason && result.reason.includes(blockReason)
        ? result.reason.split(blockReason).join('(see ReviewCycleBlock reason)')
        : result.reason;
    const compact = reason.replace(/\s+/gu, ' ').trim();
    return compact.length <= COMPACT_REASON_MAX_CHARS
        ? compact
        : `${compact.slice(0, COMPACT_REASON_KEPT_CHARS).trimEnd()}${COMPACT_REASON_TRUNCATION_SUFFIX}`;
}

/**
 * The default navigator text: the same shape as the `task <id> start|advance` stop (NextGate, Next, Reason,
 * Commands, Navigator), plus every warning, the operator-decision block, review navigation, the working-plan and
 * final-report artifacts. Static configuration and diagnostics stay in the full text (`--verbose`) and `--as-json`.
 */
export function formatNextStepCompactText(result: NextStepResult): string {
    const recommended = selectNextStepRecommendedAction(result);
    const lines = [
        'GARDA_NEXT_STEP',
        `Task: ${result.task_id}`,
        `Status: ${result.status}`,
        `NextGate: ${result.next_gate || 'none'}`,
        `Next: ${formatInlineText(result.title)}`,
        `Reason: ${formatCompactReason(result)}`,
        ...formatNextStepWarningLines(result),
        ...formatNextStepOperatorDecisionLines(result)
    ];
    lines.push(...formatReviewNavigationLines(result, false));
    lines.push(...formatKnownNonBlockingSignalLines(result));
    // The executor's working plan matters where the agent itself works on the repository; elsewhere it is --verbose.
    if (isNextStepRepositoryWorkStep(result)) lines.push(...formatMarkdownWorkingPlanLines(result));
    lines.push(...formatCompactOptionalSkillLines(result));
    // Task-start skill and review guidance can change what the agent does only while it works on the repository.
    if (isNextStepRepositoryWorkStep(result)) lines.push(...formatTaskStartGuidanceLines(result));
    lines.push(...formatFinalReportLines(result));
    lines.push(...selectNextStepHints(result));
    if (recommended) {
        lines.push(`${formatNextStepRecommendedActionLabel(recommended)}: ${recommended.command}`, 'Single step: --verbose.');
    } else if (result.commands.length > 0) {
        lines.push(formatCommandsHeading(result), ...result.commands.map((command) => `  ${command.label}: ${command.command}`));
        lines.push(...formatNextStepOperatorBoundaryLines(result));
        lines.push(...formatNextStepTestPlanLines(result));
        const instruction = buildNextStepInstruction(result);
        if (instruction) lines.push(`Instruction: ${instruction}`);
    } else {
        const instruction = buildNextStepInstruction(result);
        if (instruction) lines.push(`Instruction: ${instruction}`);
    }
    const afterCommand = formatAfterCommandLine(result, Boolean(recommended));
    if (afterCommand) lines.push(afterCommand);
    lines.push(`Navigator: ${result.navigator_command}`);
    lines.push('Details: rerun with --verbose for the full text or --as-json for structured output.');
    return `${lines.join('\n')}\n`;
}

export function formatNextStepInlineValue(value: string): string {
    return JSON.stringify(value);
}

export function formatNextStepInlineList(values: string[]): string {
    return values.length > 0
        ? values.map((value) => formatNextStepInlineValue(value)).join(',')
        : 'none';
}
