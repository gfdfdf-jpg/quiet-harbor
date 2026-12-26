import { quoteCommandValue } from '../core/command-quoting';
import { isPlainRecord } from '../core/records';
import type { NormalizedReviewTypeDefinition } from '../core/review-catalog';
import type {
    BuildEffectiveReviewSnapshotOptions,
    EffectiveReviewSnapshot,
    EffectiveReviewSnapshotLane
} from './effective-review-snapshot';
import type { ProfileReviewCatalogLane } from './profile-review-catalog-policy';

type EffectiveReviewSnapshotInputs = EffectiveReviewSnapshot['inputs'];
type LaneDecision = Pick<EffectiveReviewSnapshotLane, 'selection' | 'trigger_reasons' | 'inactive_reasons'>;

const SIGNAL_TOKEN_PATTERN = /^[a-z][a-z0-9-]*$/u;
const CONFIGURED_SIGNAL_TOKEN_PATTERN = /^[a-z][a-z0-9-]*(?:[.:][a-z0-9-]+)*$/u;
const WORKSPACE_PACKAGE_ROOTS = new Set(['apps', 'libs', 'modules', 'packages', 'plugins', 'services']);

export function normalizeTokenSet(values: readonly string[]): Set<string> {
    return new Set(values
        .map((value) => String(value || '').trim().toLowerCase())
        .filter((value) => SIGNAL_TOKEN_PATTERN.test(value)));
}

function tokenize(value: string): Set<string> {
    return normalizeTokenSet(String(value || '').toLowerCase().split(/[^a-z0-9-]+/u));
}

export function deriveReviewPackageHints(changedFiles: readonly string[]): string[] {
    const hints = new Set<string>();
    for (const rawPath of changedFiles) {
        const segments = String(rawPath || '').replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
        if (segments.length === 1 && /^(?:package|composer)\.json$|^(?:pom\.xml|go\.mod|cargo\.toml)$/u.test(segments[0])) {
            hints.add('root');
        }
        for (let index = 0; index < segments.length - 1; index += 1) {
            if (WORKSPACE_PACKAGE_ROOTS.has(segments[index]) && SIGNAL_TOKEN_PATTERN.test(segments[index + 1])) {
                hints.add(segments[index + 1]);
            }
        }
    }
    return [...hints].sort();
}

export function matchConfiguredReviewSignal(signalId: string, options: Pick<BuildEffectiveReviewSnapshotOptions,
    'scopeCategory' | 'taskIntent' | 'changedFiles' | 'taskTriggers' | 'packageHints' | 'optionalSkillIds'>): string | null {
    const separatorIndexes = [signalId.indexOf(':'), signalId.indexOf('.')]
        .filter((index) => index > 0);
    const separatorIndex = separatorIndexes.length > 0 ? Math.min(...separatorIndexes) : -1;
    if (separatorIndex <= 0 || separatorIndex === signalId.length - 1) {
        return null;
    }
    const namespace = signalId.slice(0, separatorIndex);
    const token = signalId.slice(separatorIndex + 1);
    if (!CONFIGURED_SIGNAL_TOKEN_PATTERN.test(token)) {
        return null;
    }
    if (namespace === 'scope') {
        if (token === options.scopeCategory.toLowerCase()) {
            return `${signalId}=scope_category`;
        }
        if (options.taskTriggers[token] === true) {
            return `${signalId}=scope_trigger`;
        }
        return null;
    }
    if (namespace === 'trigger') {
        const triggerKey = token.replace(/-/g, '_');
        return options.taskTriggers[triggerKey] === true ? `${signalId}=task_scope_trigger` : null;
    }
    if (namespace === 'task') {
        const taskTokens = tokenize(options.taskIntent);
        const configuredTokens = token.split(/[.:]/u);
        return configuredTokens.every((configuredToken) => taskTokens.has(configuredToken))
            ? `${signalId}=task_intent_token`
            : null;
    }
    if (namespace === 'path' || namespace === 'paths') {
        const pathTokens = tokenize(options.changedFiles.join('/'));
        const configuredTokens = token.split(/[.:]/u);
        return configuredTokens.every((configuredToken) => pathTokens.has(configuredToken))
            ? `${signalId}=changed_path_token`
            : null;
    }
    if (namespace === 'package') {
        const packageHints = normalizeTokenSet([
            ...deriveReviewPackageHints(options.changedFiles),
            ...(options.packageHints || [])
        ]);
        return packageHints.has(token) ? `${signalId}=package_hint` : null;
    }
    if (namespace === 'skill') {
        const optionalSkillIds = normalizeTokenSet(options.optionalSkillIds || []);
        return optionalSkillIds.has(token) ? `${signalId}=selected_optional_skill` : null;
    }
    return null;
}

function selectCustomLane(
    definition: NormalizedReviewTypeDefinition,
    profile: ProfileReviewCatalogLane,
    inputs: EffectiveReviewSnapshotInputs
): LaneDecision {
    if (inputs.task_required_review_ids?.includes(definition.id)) {
        return inputs.zero_diff_baseline_only
            ? { selection: 'inactive', trigger_reasons: [], inactive_reasons: ['zero_diff_no_reviewable_scope'] }
            : { selection: 'required', trigger_reasons: ['task_required_declaration'], inactive_reasons: [] };
    }
    if (!profile.active) {
        return {
            selection: 'inactive',
            trigger_reasons: [],
            inactive_reasons: [profile.inactive_reason || 'profile_or_capability_inactive']
        };
    }
    if (inputs.zero_diff_baseline_only) {
        return {
            selection: 'inactive',
            trigger_reasons: [],
            inactive_reasons: ['zero_diff_no_reviewable_scope']
        };
    }
    if (inputs.legacy_required_reviews[definition.id] === true) {
        return {
            selection: 'required',
            trigger_reasons: ['task_required_declaration'],
            inactive_reasons: []
        };
    }
    if (profile.state === 'required') {
        return {
            selection: 'required',
            trigger_reasons: ['profile_state=required'],
            inactive_reasons: []
        };
    }
    if (definition.trigger.mode === 'manual') {
        return {
            selection: 'optional',
            trigger_reasons: ['catalog_trigger=manual'],
            inactive_reasons: []
        };
    }
    const signalOptions = {
        scopeCategory: inputs.scope_category,
        taskIntent: inputs.task_intent,
        changedFiles: inputs.changed_files,
        taskTriggers: inputs.task_triggers,
        packageHints: inputs.package_hints,
        optionalSkillIds: inputs.optional_skill_ids
    };
    const matchedReasons = definition.trigger.signal_ids
        .map((signalId) => matchConfiguredReviewSignal(signalId, signalOptions))
        .filter((reason): reason is string => Boolean(reason));
    return matchedReasons.length > 0
        ? { selection: 'required', trigger_reasons: matchedReasons, inactive_reasons: [] }
        : {
            selection: 'inactive',
            trigger_reasons: [],
            inactive_reasons: ['configured_signals_not_matched']
        };
}

/**
 * The task's own facts require this lane: its declaration, the code-review safety floor or explicit security intent.
 * Such a lane is required even when the frozen profile leaves it out. The profile itself stays as it was bound.
 */
export function isLaneRequiredByTask(
    reviewId: string,
    inputs: { task_required_review_ids?: unknown; code_review_safety_floor?: unknown; task_triggers?: unknown }
): boolean {
    return (Array.isArray(inputs.task_required_review_ids) && inputs.task_required_review_ids.includes(reviewId))
        || (reviewId === 'code' && inputs.code_review_safety_floor === true)
        || (reviewId === 'security' && isPlainRecord(inputs.task_triggers)
            && inputs.task_triggers.security_intent === true);
}

/** `codeFiles` are the changed files that need the code review, as the change classifier sees them. */
export function buildSwitchedOffReviewRefusal(review: 'code' | 'security', codeFiles: readonly string[] = []): string {
    return `This task needs a ${review} review, but this project has the ${review} review switched off `
        + `(live/config/review-capabilities.json, ${review}: false). `
        + (codeFiles.length
            ? `Keep the code edit out of this task: run git stash push --include-untracked -- ${codeFiles.map(quoteCommandValue).join(' ')} `
                + 'and then next-step. The stash keeps the edit for a task of its own. '
            : '')
        + `Otherwise ask the operator to switch the ${review} review on, then to reset the task (garda gate task-reset) and enter it again.`;
}

/** A review that the task itself needs: the task gets stricter than its profile, it is never stopped for it. */
function requireForTask(
    review: 'code' | 'security', reason: string, profile: ProfileReviewCatalogLane
): LaneDecision {
    if (!profile.capability_enabled) {
        throw new Error(buildSwitchedOffReviewRefusal(review));
    }
    return {
        selection: 'required',
        trigger_reasons: profile.active ? [reason] : [reason, 'added_although_profile_leaves_it_out'],
        inactive_reasons: []
    };
}

function selectBuiltInLane(
    definition: NormalizedReviewTypeDefinition,
    profile: ProfileReviewCatalogLane,
    inputs: EffectiveReviewSnapshotInputs
): LaneDecision {
    if (inputs.zero_diff_baseline_only) {
        return {
            selection: 'inactive',
            trigger_reasons: [],
            inactive_reasons: ['zero_diff_no_reviewable_scope']
        };
    }
    if (inputs.task_required_review_ids?.includes(definition.id)) {
        return { selection: 'required', trigger_reasons: ['task_required_declaration'], inactive_reasons: [] };
    }
    if (definition.id === 'code' && inputs.code_review_safety_floor === true) {
        return requireForTask('code', 'code_review_safety_floor', profile);
    }
    if (definition.id === 'security' && inputs.task_triggers.security_intent === true) {
        return requireForTask('security', 'explicit_security_review_intent', profile);
    }
    if (!profile.active) {
        return {
            selection: 'inactive',
            trigger_reasons: [],
            inactive_reasons: [profile.inactive_reason || 'profile_or_capability_inactive']
        };
    }
    if (inputs.legacy_required_reviews[definition.id] === true) {
        return {
            selection: 'required',
            trigger_reasons: ['built_in_compatibility_required'],
            inactive_reasons: []
        };
    }
    return { selection: 'optional', trigger_reasons: ['built_in_compatibility_not_required'], inactive_reasons: [] };
}

/** Decides one catalog lane from the frozen inputs of the snapshot. */
export function selectEffectiveReviewLane(
    definition: NormalizedReviewTypeDefinition,
    profile: ProfileReviewCatalogLane,
    inputs: EffectiveReviewSnapshotInputs
): LaneDecision {
    return definition.built_in
        ? selectBuiltInLane(definition, profile, inputs)
        : selectCustomLane(definition, profile, inputs);
}
