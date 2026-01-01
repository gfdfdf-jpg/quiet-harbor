import * as fs from 'node:fs';
import * as path from 'node:path';
import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { splitCommandLine } from '../../core/command-line';
import { resolveBundleNameForTarget, resolveBundleRootForTarget } from '../../core/constants';
import { resolveWorkflowConfigPath } from '../../core/full-suite-validation-config';
import { isPlainRecord } from '../../core/records';
import { canSaveTaskPlan } from '../../core/task-plan-save';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import {
    resolveTaskProfileTaskDecompositionPolicy,
    type TaskProfilePolicySnapshot
} from '../../policy/task-profile-policy-snapshot';
import {
    normalizeTaskProfileValue,
    resolveTaskProfileSelection,
    type ResolvedTaskProfileSelection
} from '../../policy/task-profile-selection';
import { formatInstalledBundleMaintenanceGuidance } from '../protected-control-plane/installed-bundle-guard';
import { resolveProtectedManifestEntry } from '../protected-control-plane/protected-manifest-guard';
import { hasExplicitTaskDepth, readReviewPolicyAdoption } from '../required-reviews/required-reviews-check-contracts';
import { selectTaskEntryRulePackFileNames } from '../rule-pack/rule-pack-selection';
import { fileSha256, normalizePath } from '../shared/helpers';
import { getTaskModeEvidence } from '../task-mode/task-mode-evidence';
import { readLaneValidationEntryRefusal, selectTaskModePlan } from '../task-mode/task-mode-plan';
import { readFreshEntryPlanScopeProtection, type ProtectedScopeSelection } from '../task-mode/task-mode-plan-protection';
import { getWorkflowConfigPreTaskBaselineState } from '../workflow-config/workflow-config-work-baseline';
import { readImplementationTaskMode } from '../workspace/active-implementation-ownership';
import { buildBundleRelativePath, buildCommand, buildGatePathCommandParts, quoteCommandValue } from './next-step-command-formatters';
import { buildEnterTaskModeCommand, getStringField } from './next-step-lifecycle-command-builders';
import { readFreshEntryFollowUpScopeProtection } from './next-step-pre-implementation-routing';
import { buildTaskModePathCommandParts } from './next-step-review-command-builders';
import type { NextStepStartupRoute, NextStepStartupRouteOptions } from './next-step-startup-routing';
import type { EntryBesideTasks } from './next-step-task-mode-entry-commands';

export interface NextStepProfileSummary {
    task_selected_profile: string | null;
    profile_selection_source: string | null;
    effective_profile: string | null;
    effective_profile_source: string | null;
    runtime_active_profile: string | null;
    runtime_active_profile_source: string | null;
    task_decomposition_enabled: boolean | null;
    task_decomposition_configured: boolean | null;
    task_decomposition_provenance: string | null;
    requested_depth: number | null;
    effective_depth: number | null;
    depth_escalation_reason: string | null;
    total_forecast_tokens: number | null;
    effective_forecast_tokens: number | null;
    token_economy_active_for_depth: boolean | null;
}

type FreshEntryProtectedPlan = ReturnType<NonNullable<NextStepStartupRouteOptions['freshEntryProtectedPlan']>>;

type PolicyTimelineEvents = readonly { event_type: string; sequence: number; details?: Record<string, unknown> | null }[];

export function parseOptionalNumberField(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
            return null;
        }
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

/** Live profile selection for the summary; unreadable profile configuration leaves the recorded values alone. */
function readTaskProfileSelection(
    repoRoot: string,
    taskProfile: string | null,
    preflight: Record<string, unknown> | null
): ResolvedTaskProfileSelection | null {
    try {
        return resolveTaskProfileSelection(
            resolveBundleRootForTarget(repoRoot),
            taskProfile,
            typeof preflight?.scope_category === 'string' ? preflight.scope_category : null
        );
    } catch {
        return null;
    }
}

/** The policy frozen at entry wins over the live profile; the profile name decides only when neither is available. */
function resolveSummaryTaskDecomposition(
    repoRoot: string,
    taskProfile: string | null,
    effectiveProfile: string | null,
    taskMode: Record<string, unknown> | null,
    preflight: Record<string, unknown> | null
): { enabled: boolean; configured: boolean; provenance: string } {
    const policy = isPlainRecord(taskMode?.profile_policy_snapshot)
        ? resolveTaskProfileTaskDecompositionPolicy(
            taskMode.profile_policy_snapshot as unknown as TaskProfilePolicySnapshot
        )
        : readTaskProfileSelection(repoRoot, taskProfile, preflight)?.effective_policy.task_decomposition;
    if (policy) return policy;
    const legacyProfileName = String(taskMode?.active_profile || taskProfile || effectiveProfile || '').trim().toLowerCase();
    return {
        enabled: legacyProfileName === 'strict' || legacyProfileName === 'balanced',
        configured: false,
        provenance: legacyProfileName === 'strict'
            ? 'legacy_snapshot_strict_compatibility'
            : legacyProfileName === 'balanced'
                ? 'legacy_snapshot_balanced_default'
                : 'legacy_snapshot_disabled_default'
    };
}

/**
 * An entry recorded before profile policies were pinned. classify-change refuses it, so a task that still needs a
 * classification cannot continue; the operator reset is offered before any other step.
 */
export function readUnpinnedTaskModePolicyRoute(
    repoRoot: string, taskId: string, cliPrefix: string, taskMode: Record<string, unknown> | null, taskModePath: string,
    classificationCurrent: () => boolean
): { title: string; reason: string; command: string } | null {
    // Every version that pins policies writes the field, also when it had none to pin.
    if (!taskMode || 'profile_policy_snapshot_required' in taskMode || classificationCurrent()
        || !fs.existsSync(path.join(resolveBundleRootForTarget(repoRoot), 'live', 'config', 'profiles.json'))) return null;
    const evidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    if (evidence.evidence_status !== 'PASS' || evidence.profile_policy_snapshot_status !== 'MISSING') return null;
    return {
        title: 'Ask the operator to reset the task: its entry has no pinned profile policy.',
        reason: `The task-mode entry ${normalizePath(taskModePath)} was recorded by an earlier version without the task's profile `
            + 'policy, and classify-change refuses such an entry. Ask the operator to preserve the task evidence and source work, '
            + 'reset the task, then enter it again.',
        command: `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`
    };
}

export function buildNextStepProfileSummary(
    repoRoot: string,
    taskEntry: TaskQueueEntry | null,
    taskMode: Record<string, unknown> | null,
    preflight: Record<string, unknown> | null
): NextStepProfileSummary | null {
    const rawTaskProfile = getStringField(taskMode, 'task_profile', '')
        || (typeof taskEntry?.profile === 'string' && taskEntry.profile.trim()) || null;
    const selection = readTaskProfileSelection(repoRoot, rawTaskProfile, preflight)?.selection ?? null;
    const budgetForecast = isPlainRecord(preflight?.budget_forecast) ? preflight.budget_forecast : null;
    const depthEscalation = isPlainRecord(preflight?.depth_escalation) ? preflight.depth_escalation : null;
    const riskAwareDepth = isPlainRecord(preflight?.risk_aware_depth) ? preflight.risk_aware_depth : null;
    const taskDecomposition = resolveSummaryTaskDecomposition(
        repoRoot, rawTaskProfile, selection?.effective_profile ?? null, taskMode, preflight
    );

    const summary: NextStepProfileSummary = {
        task_selected_profile: rawTaskProfile || selection?.task_profile || null,
        profile_selection_source:
            getStringField(taskMode, 'profile_selection_source', '') || selection?.profile_selection_source || null,
        effective_profile: getStringField(taskMode, 'active_profile', '') || selection?.effective_profile || null,
        effective_profile_source:
            getStringField(taskMode, 'profile_source', '') || selection?.effective_profile_source || null,
        runtime_active_profile:
            getStringField(taskMode, 'runtime_active_profile', '') || selection?.runtime_active_profile || null,
        runtime_active_profile_source:
            getStringField(taskMode, 'runtime_profile_source', '') || selection?.runtime_profile_source || null,
        task_decomposition_enabled: taskDecomposition.enabled ?? null,
        task_decomposition_configured: taskDecomposition.configured ?? null,
        task_decomposition_provenance: taskDecomposition.provenance ?? null,
        requested_depth:
            parseOptionalNumberField(budgetForecast?.requested_depth)
            ?? parseOptionalNumberField(taskMode?.requested_depth),
        effective_depth:
            parseOptionalNumberField(budgetForecast?.effective_depth)
            ?? parseOptionalNumberField(riskAwareDepth?.effective_depth)
            ?? parseOptionalNumberField(taskMode?.effective_depth),
        depth_escalation_reason: getStringField(depthEscalation, 'escalation_reason', '') || null,
        total_forecast_tokens: parseOptionalNumberField(budgetForecast?.total_forecast_tokens),
        effective_forecast_tokens: parseOptionalNumberField(budgetForecast?.effective_forecast_tokens),
        token_economy_active_for_depth:
            typeof budgetForecast?.token_economy_active_for_depth === 'boolean'
                ? budgetForecast.token_economy_active_for_depth
                : null
    };

    if (
        summary.task_selected_profile == null
        && summary.effective_profile == null
        && summary.runtime_active_profile == null
        && summary.task_decomposition_enabled == null
        && summary.requested_depth == null
        && summary.effective_depth == null
        && summary.total_forecast_tokens == null
    ) {
        return null;
    }

    return summary;
}

export function buildTaskEntryRulePackCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    taskMode: Record<string, unknown> | null,
    taskModePath: string | null,
    rulePackCommandPath: string | null
): string {
    const effectiveDepth = typeof taskMode?.effective_depth === 'number'
        ? taskMode.effective_depth
        : null;
    const ruleFileNames = selectTaskEntryRulePackFileNames({ effectiveDepth });
    return [
        `${cliPrefix} gate load-rule-pack`,
        `--task-id "${taskId}"`,
        '--stage "TASK_ENTRY"',
        ...buildGatePathCommandParts({ artifact_path: rulePackCommandPath }),
        ...buildTaskModePathCommandParts(repoRoot, taskId, taskModePath),
        ...ruleFileNames.map((fileName) => (
            `--loaded-rule-file "${buildBundleRelativePath(repoRoot, `live/docs/agent-rules/${fileName}`)}"`
        )),
        '--repo-root "."'
    ].join(' ');
}

export function resolveRulePackStage(rulePack: Record<string, unknown> | null): string | null {
    return getStringField(rulePack, 'latest_stage', '') || getStringField(rulePack, 'stage', '') || null;
}

/**
 * Offer adoption for a fresh profile edit or an existing refusal due to changed review policy.
 */
export function readProfilePolicyAdoptionRoute(
    repoRoot: string,
    taskEntry: TaskQueueEntry | null,
    taskMode: Record<string, unknown> | null,
    rulePack: Record<string, unknown> | null,
    events: PolicyTimelineEvents,
    buildAdoptionCommand: (policyDigest: string) => string,
    requiredLaneConflict: string | null = null
): { route: NextStepStartupRouteOptions['profilePolicyAdoption']; warning?: string } | null {
    const refusal = requiredLaneConflict || readProfilePolicyRefusal(rulePack, events);
    const frozen = taskMode?.profile_policy_snapshot;
    if (!isPlainRecord(frozen) || !isPlainRecord(frozen.source)) return null;
    const bundleRoot = path.join(repoRoot, resolveBundleNameForTarget(repoRoot));
    const profileEdited = taskEntry != null && isTaskQueueActiveStatus(taskEntry.status)
        && normalizeTaskProfileValue(taskEntry.profile) !== frozen.source.task_profile;
    if (!refusal) {
        if (!taskEntry || !isTaskQueueActiveStatus(taskEntry.status)) return null;
        const profilesHash = isPlainRecord(frozen.config_hashes) ? frozen.config_hashes.profiles : null;
        if (!profileEdited && (typeof profilesHash !== 'string'
            || fileSha256(path.join(bundleRoot, 'live', 'config', 'profiles.json')) === profilesHash)) return null;
    }
    try {
        const snapshot = frozen as unknown as TaskProfilePolicySnapshot;
        const explicitDepth = hasExplicitTaskDepth(taskMode);
        const adoption = readReviewPolicyAdoption(bundleRoot, snapshot, undefined, taskEntry?.profile, explicitDepth);
        if (profileEdited && adoption.unadoptableChanges.length > 0) {
            const oldProfile = snapshot.source.task_profile || '(blank)';
            const newProfile = normalizeTaskProfileValue(taskEntry.profile) || '(blank)';
            const warning = `TASK.md Profile for ${taskEntry.taskId} changed from ${oldProfile} to ${newProfile}; `
                + `this change cannot be adopted by a running task because ${adoption.unadoptableChanges.join(', ')} differ; `
                + `revert the Profile cell in TASK.md (the task keeps ${snapshot.source.effective_profile}).`;
            return { route: null, warning };
        }
        const depthChangesApply = taskMode?.requested_depth_source === 'profile_default'
            && taskMode.effective_depth_source !== 'explicit';
        // A depth change alone does not stop a task entered with an explicit depth.
        const appliedPolicyChanges = adoption.policyChanges.filter(change => !explicitDepth || !change.startsWith('depth: '));
        const route = adoption.digest && (refusal || appliedPolicyChanges.length > 0)
            ? {
                reason: refusal || `Task profile policy inputs changed (${adoption.drift}).`,
                changes: [...appliedPolicyChanges.filter(change => depthChangesApply || !change.startsWith('depth: ')),
                    ...adoption.laneChanges],
                unadoptableChanges: adoption.unadoptableChanges,
                command: adoption.unadoptableChanges.length === 0 ? buildAdoptionCommand(adoption.digest) : null
            }
            : null;
        return route ? { route } : null;
    } catch {
        // Unreadable policy inputs leave the ordinary rule-pack route, whose gate reports them.
        return null;
    }
}

function readProfilePolicyRefusal(
    rulePack: Record<string, unknown> | null,
    events: PolicyTimelineEvents
): string | null {
    if (resolveRulePackStage(rulePack) !== 'POST_PREFLIGHT' || rulePack?.status === 'PASSED') return null;
    const stages = rulePack?.stages;
    const postPreflight = stages && typeof stages === 'object' ? (stages as Record<string, unknown>).post_preflight : null;
    const violations = postPreflight && typeof postPreflight === 'object'
        ? (postPreflight as Record<string, unknown>).violations : null;
    const reason = Array.isArray(violations)
        ? violations.find((entry): entry is string => typeof entry === 'string'
            && entry.includes('Task profile policy inputs changed after preflight'))
        : undefined;
    if (!reason) return null;
    let refusedAt = -1, enteredAt = -1;
    for (const event of events) {
        if (event.event_type === 'RULE_PACK_LOAD_FAILED'
            && String(event.details?.stage || '').trim().toUpperCase() === 'POST_PREFLIGHT') refusedAt = Math.max(refusedAt, event.sequence);
        else if (event.event_type === 'TASK_MODE_ENTERED') enteredAt = Math.max(enteredAt, event.sequence);
    }
    return refusedAt > enteredAt ? reason : null;
}

/** True when the frozen review policy drifted and the running task may adopt the change. Unreadable inputs throw. */
export function hasAdoptableReviewPolicyDrift(
    repoRoot: string,
    taskMode: Record<string, unknown>,
    taskProfile: string | null | undefined
): boolean {
    const proposal = readReviewPolicyAdoption(path.join(repoRoot, resolveBundleNameForTarget(repoRoot)),
        taskMode.profile_policy_snapshot as unknown as TaskProfilePolicySnapshot, undefined,
        taskProfile, hasExplicitTaskDepth(taskMode));
    return !!proposal.drift && !!proposal.snapshot && proposal.unadoptableChanges.length === 0;
}

function readOfferedPlanPath(entryCommand: string): string {
    // Keep quoted summaries opaque even if they mention --plan-path.
    const args = entryCommand.match(/"(?:\\.|[^"\\])*"|'(?:''|'\\''|[^'])*'|\S+/gu) ?? [];
    const index = args.findIndex(arg => arg === '--plan-path');
    if (index < 0) return '';
    const quoted = args[index + 1] ?? '';
    return quoted.startsWith("'") ? quoted.slice(1, -1).replace(/''|'\\''/gu, "'") : splitCommandLine(quoted)[0] ?? '';
}

/**
 * Entry refuses a declared lane without approved validation commands, so the navigator reports that work instead of
 * the entry command. It checks the plan that the offered entry would select. A running task keeps its entry decision.
 */
export function readLaneValidationEntryBlock(
    repoRoot: string,
    taskId: string,
    taskEntry: TaskQueueEntry | null,
    commands: NextStepStartupRoute['commands'],
    cliPrefix = 'garda'
): NextStepStartupRoute | null {
    const missingPlanRefusal = readLaneValidationEntryRefusal(taskEntry?.notes, null);
    const entryCommand = missingPlanRefusal
        ? commands.find(({ command }) => /\bgate enter-task-mode\b/u.test(command))?.command : undefined;
    if (!entryCommand) return null;
    const previous = readImplementationTaskMode(repoRoot, taskId);
    if (previous.evidence_status === 'PASS' && isTaskQueueActiveStatus(taskEntry?.status ?? null)) return null;
    const entered = previous.evidence_status !== 'EVIDENCE_FILE_MISSING' || !!previous.timeline_artifact_path;
    if (previous.evidence_status === 'PASS' && !previous.plan?.has_required_validation_commands) {
        return {
            status: 'BLOCKED',
            nextGate: 'task-plan-integrity',
            title: 'Preview a reset before changing the validation plan of an existing task.',
            reason: 'The current entry cannot attach new lane commands. Preserve the work and reset this attempt before saving a plan.',
            commands: [{ label: 'Preview task reset', command: `${cliPrefix} gate task-reset --task-id "${taskId}" --reopen --dry-run --repo-root "."` }]
        };
    }
    let reason: string | null;
    try {
        const { plan } = selectTaskModePlan(repoRoot, taskId, readOfferedPlanPath(entryCommand),
            entered ? previous.plan ?? null : undefined);
        reason = readLaneValidationEntryRefusal(taskEntry?.notes, plan);
    } catch (error: unknown) {
        reason = `${error instanceof Error ? error.message : String(error)} ${missingPlanRefusal}`;
    }
    return reason ? {
        status: 'BLOCKED',
        nextGate: 'task-plan-integrity',
        title: 'Provide an approved task plan with the lane validation commands before task entry.',
        reason,
        commands: buildLanePlanCommands(repoRoot, taskId, entryCommand, entered, cliPrefix)
    } : null;
}

/** The step that supplies the missing plan: save it, or attach it at entry when earlier history refuses a save. */
function buildLanePlanCommands(
    repoRoot: string, taskId: string, entryCommand: string, entered: boolean, cliPrefix: string
): NextStepStartupRoute['commands'] {
    if (canSaveTaskPlan(repoRoot, taskId)) {
        return [buildCommand('Save the approved task plan, then rerun next-step',
            `${cliPrefix} task plan save "${taskId}" --input "<approved-plan.json>" --repo-root "."`)];
    }
    // An entered task cannot attach another plan, and an entry that already names one keeps its reason.
    if (entered || readOfferedPlanPath(entryCommand)) return [];
    return [buildCommand('Enter task mode with the approved task plan',
        entryCommand.replace(/ --repo-root "\."$/u, ' --plan-path "<approved-plan.json>" --repo-root "."'))];
}

/** Protected files a first entry already names, through its attached plan, its review follow-up scope or both. */
function readFreshEntryProtectedScope(
    repoRoot: string,
    taskId: string,
    taskEntry: TaskQueueEntry | null
): { scope: ProtectedScopeSelection; scopeSource: string } | null {
    let planScope: ProtectedScopeSelection | null = null;
    try {
        planScope = readFreshEntryPlanScopeProtection(repoRoot, taskId);
    } catch {
        // Entry reports the unreadable plan. Manifest validation remains independent.
    }
    let followUpScope: ProtectedScopeSelection | null = null;
    try {
        followUpScope = readFreshEntryFollowUpScopeProtection(repoRoot, taskEntry);
    } catch {
        // An unreadable follow-up scope keeps its own fail-closed route before implementation.
    }
    const scopeSource = [planScope ? 'the attached task plan' : null,
        followUpScope ? 'the authenticated review follow-up scope' : null].filter(Boolean).join(' and ');
    if (!followUpScope) return planScope ? { scope: planScope, scopeSource } : null;
    return {
        scope: {
            protectedFiles: [...new Set([...(planScope?.protectedFiles ?? []), ...followUpScope.protectedFiles])].sort(),
            workflowConfigFiles: [...new Set([...(planScope?.workflowConfigFiles ?? []), ...followUpScope.workflowConfigFiles])].sort(),
            plannedFiles: followUpScope.plannedFiles
        },
        scopeSource
    };
}

/**
 * Protected preparation of a first task-mode entry: manifest maintenance wins over a named protected scope, and
 * null leaves the ordinary entry command. The caller evaluates it only on the first-entry route.
 */
export function readFreshEntryProtectedPlan(options: {
    repoRoot: string;
    cliPrefix: string;
    taskId: string;
    taskEntry: TaskQueueEntry | null;
    defaultExecutionProvider: string | null;
    beside: EntryBesideTasks | null;
    /** False when no workflow config exists, so the manifest check compares an absent file. */
    workflowConfigLoaded: boolean;
    /** Read after the named scopes; the caller shares the value with its later entry hint. */
    readSelfGuard: () => boolean;
}): FreshEntryProtectedPlan {
    const { repoRoot, cliPrefix, taskId, taskEntry } = options;
    const protectedScope = readFreshEntryProtectedScope(repoRoot, taskId, taskEntry);
    const selfGuard = options.readSelfGuard();
    const manifest = resolveProtectedManifestEntry({ repoRoot, orchestratorWork: false, selfGuard, verifyTree: false,
        observedWorkflowConfig: () => {
            const file = resolveWorkflowConfigPath(repoRoot);
            return { file: normalizePath(path.relative(repoRoot, file)), sha256: options.workflowConfigLoaded ? fileSha256(file) : null };
        },
        matchesWorkflowConfigCompatibilityBaseline: (file, sha256) =>
            getWorkflowConfigPreTaskBaselineState(repoRoot, { [file]: sha256 }).compatibility_baseline_files.includes(file)
    });
    if (manifest?.kind === 'maintenance') {
        return {
            protectedFiles: manifest.changedFiles, workflowConfigFiles: [], manifestDrift: !manifest.invalid,
            manifestInvalid: manifest.invalid, command: `${cliPrefix} doctor --target-root "."`,
            selfGuardGuidance: selfGuard && !manifest.invalid ? formatInstalledBundleMaintenanceGuidance(cliPrefix, taskId)
                : `Ask the operator to verify the protected files before guarded repair with ${cliPrefix} repair protected-manifest --target-root "." --confirm.`
        };
    }
    if (!protectedScope) return null;
    const { scope, scopeSource } = protectedScope;
    // Under the Garda self-guard, entry refuses agent-declared orchestrator work: route to operator maintenance.
    if (selfGuard) {
        return {
            ...scope,
            scopeSource,
            command: `${cliPrefix} doctor --target-root "."`,
            selfGuardGuidance: formatInstalledBundleMaintenanceGuidance(cliPrefix, taskId)
        };
    }
    const buildEntryCommand = (beside: EntryBesideTasks | null, files?: readonly string[]) => buildEnterTaskModeCommand(
        repoRoot, cliPrefix, taskId, taskEntry, options.defaultExecutionProvider, null, beside, files, scope);
    return {
        ...scope,
        scopeSource,
        command: buildEntryCommand(options.beside),
        buildEntryCommand
    };
}
