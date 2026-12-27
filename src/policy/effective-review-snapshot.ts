import { taskValidationSemanticReviewLanes } from '../core/task-validation-plan';
import type {
    NormalizedReviewCatalog,
    NormalizedReviewTypeDefinition
} from '../core/review-catalog';
import { listKnownReviewSkillDirectories } from '../core/review-capabilities';
import {
    compileReviewDependencyGraph,
    normalizeReviewDependencyGraphDeclaration,
    type CompiledReviewDependencyGraph,
    type ReviewDependencyGraphDeclaration
} from '../core/review-dependency-graph';
import {
    LEGACY_REVIEW_EXECUTION_POLICY_MODE,
    getReviewExecutionDependencies,
    getReviewExecutionPreparationOrder,
    type EffectiveReviewExecutionPolicyMode
} from '../core/review-execution-policy';
import {
    FULL_SUITE_VALIDATION_PLACEMENTS,
    type FullSuiteValidationPlacement
} from '../core/workflow-config';
import { sha256CanonicalJson } from './effective-review-canonical-hash';
import type {
    ProfileReviewCatalogLane,
    ResolvedProfileReviewCatalogPolicy
} from './profile-review-catalog-policy';
import {
    deriveReviewPackageHints,
    isLaneRequiredByTask,
    normalizeTokenSet,
    selectEffectiveReviewLane
} from './effective-review-lane-selection';
import {
    getEffectiveReviewSnapshotViolations,
    isEffectiveReviewExecutionPolicyMode
} from './effective-review-snapshot-violations';

export { deriveReviewPackageHints, matchConfiguredReviewSignal } from './effective-review-lane-selection';
export { getEffectiveReviewSnapshotViolations } from './effective-review-snapshot-violations';

export type EffectiveReviewSelection = 'required' | 'optional' | 'inactive';

interface ConfiguredReviewSkill {
    id: string;
    directory: string;
    implemented: boolean;
}

export function collectKnownReviewSkillIds(
    configuredSkills: readonly ConfiguredReviewSkill[] = []
): string[] {
    const knownSkillIds = new Set(listKnownReviewSkillDirectories());
    for (const skill of configuredSkills) {
        if (!skill.implemented) {
            continue;
        }
        const id = skill.id.trim();
        const directory = skill.directory.trim();
        if (id) {
            knownSkillIds.add(id);
        }
        if (directory) {
            knownSkillIds.add(directory);
        }
    }
    return [...knownSkillIds].sort((left, right) => left.localeCompare(right));
}

export interface EffectiveReviewSnapshotLane {
    id: string;
    selection: EffectiveReviewSelection;
    trigger_reasons: readonly string[];
    inactive_reasons: readonly string[];
    profile: ProfileReviewCatalogLane;
    definition: NormalizedReviewTypeDefinition;
}

export interface EffectiveReviewSnapshot {
    schema_version: 1;
    catalog_sha256: string;
    profile_policy_sha256: string;
    profile_snapshot_sha256: string;
    inputs: Readonly<{
        legacy_required_reviews: Readonly<Record<string, boolean>>;
        code_review_safety_floor?: true;
        task_required_review_ids?: readonly string[];
        scope_category: string;
        task_intent: string;
        changed_files: readonly string[];
        task_triggers: Readonly<Record<string, boolean>>;
        package_hints: readonly string[];
        optional_skill_ids: readonly string[];
        zero_diff_baseline_only: boolean;
        review_execution_policy?: Readonly<{
            mode: EffectiveReviewExecutionPolicyMode;
            review_dependency_graph: ReviewDependencyGraphDeclaration | null;
            full_suite_validation: Readonly<{
                enabled: boolean;
                placement: FullSuiteValidationPlacement;
            }>;
        }>;
    }>;
    required_review_ids: readonly string[];
    optional_review_ids: readonly string[];
    required_reviews: Readonly<Record<string, boolean>>;
    optional_reviews: Readonly<Record<string, boolean>>;
    lanes: readonly EffectiveReviewSnapshotLane[];
    review_dependency_graph?: CompiledReviewDependencyGraph;
    snapshot_sha256: string;
}

export function resolveValidationSemanticReviewLanes(snapshot: EffectiveReviewSnapshot): Array<'code' | 'test'> {
    const violations = getEffectiveReviewSnapshotViolations(snapshot);
    if (violations.length > 0) throw new Error(`Validation semantic review snapshot is invalid: ${violations.join(' ')}`);
    return taskValidationSemanticReviewLanes(snapshot.lanes);
}

export interface BuildEffectiveReviewSnapshotOptions {
    catalog: NormalizedReviewCatalog;
    profilePolicy: ResolvedProfileReviewCatalogPolicy;
    profileSnapshotSha256: string;
    legacyRequiredReviews: Readonly<Record<string, boolean>>;
    codeReviewSafetyFloor?: boolean;
    taskRequiredReviewIds?: readonly string[];
    scopeCategory: string;
    taskIntent: string;
    changedFiles: readonly string[];
    taskTriggers: Readonly<Record<string, boolean>>;
    packageHints?: readonly string[];
    optionalSkillIds?: readonly string[];
    zeroDiffBaselineOnly?: boolean;
    reviewExecutionPolicyMode?: EffectiveReviewExecutionPolicyMode;
    reviewDependencyGraph?: ReviewDependencyGraphDeclaration | null;
    fullSuiteValidation?: {
        enabled: boolean;
        placement: FullSuiteValidationPlacement;
    };
    includeDependencyGraph?: boolean;
}

export interface FrozenReviewExecutionPolicyBinding {
    mode: EffectiveReviewExecutionPolicyMode;
    review_dependency_graph?: ReviewDependencyGraphDeclaration | null;
    full_suite_validation?: {
        enabled: boolean;
        placement: FullSuiteValidationPlacement;
    };
}

type SnapshotReviewExecutionPolicy = NonNullable<EffectiveReviewSnapshot['inputs']['review_execution_policy']>;

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export function resolveEffectiveReviewTaskIntent(
    explicitTaskIntent: unknown,
    currentTaskSummary: string | null | undefined
): string {
    const explicit = String(explicitTaskIntent || '').trim();
    return explicit || String(currentTaskSummary || '').trim();
}

function deepFreeze<T>(value: T): T {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
        return value;
    }
    for (const child of Object.values(value as Record<string, unknown>)) {
        deepFreeze(child);
    }
    return Object.freeze(value);
}

/** Extend task-specific lanes without changing the frozen profile graph or any of its edges. */
function expandTaskRequiredReviewGraph(
    declaration: ReviewDependencyGraphDeclaration | null,
    lanes: readonly EffectiveReviewSnapshotLane[],
    inputs: EffectiveReviewSnapshot['inputs'],
    mode: EffectiveReviewExecutionPolicyMode
): ReviewDependencyGraphDeclaration | null {
    if (!declaration) return null;
    const order = [...declaration.preparation_order];
    const dependencies = { ...declaration.dependencies };
    const required = Object.fromEntries(lanes.map(lane => [lane.id, lane.selection === 'required']));
    const compatibilityOrder = [...getReviewExecutionPreparationOrder(), ...lanes.map(lane => lane.id)];
    const additions = lanes.filter(lane => !lane.profile.active && lane.selection === 'required'
        && isLaneRequiredByTask(lane.id, inputs) && !order.includes(lane.id))
        .sort((left, right) => compatibilityOrder.indexOf(left.id) - compatibilityOrder.indexOf(right.id));
    for (const lane of additions) {
        // Append new requirements after declared producers. Existing ordering and dependencies stay exact.
        dependencies[lane.id] = mode === 'strict_sequential'
            ? order.filter(id => required[id])
            : getReviewExecutionDependencies(lane.id, required, mode).filter(id => order.includes(id));
        order.push(lane.id);
    }
    return { preparation_order: order, dependencies };
}

function compileSnapshotDependencyGraph(
    lanes: readonly EffectiveReviewSnapshotLane[],
    requiredReviewIds: readonly string[],
    policy: SnapshotReviewExecutionPolicy,
    inputs: EffectiveReviewSnapshot['inputs']
): CompiledReviewDependencyGraph {
    return compileReviewDependencyGraph({
        catalogLaneIds: lanes.map((lane) => lane.id),
        activeLaneIds: lanes.filter((lane) => lane.profile.active || lane.selection === 'required').map((lane) => lane.id),
        requiredReviewIds,
        mode: policy.mode,
        declaration: expandTaskRequiredReviewGraph(
            policy.review_dependency_graph, lanes, inputs, policy.mode
        ),
        fullSuiteValidation: policy.full_suite_validation
    });
}

function normalizeTaskRequiredReviewIds(
    options: Pick<BuildEffectiveReviewSnapshotOptions, 'taskRequiredReviewIds' | 'profilePolicy' | 'catalog'>
): string[] {
    const taskRequiredReviewIds = [...(options.taskRequiredReviewIds || [])].sort();
    if (new Set(taskRequiredReviewIds).size !== taskRequiredReviewIds.length) {
        throw new Error('Effective review snapshot task-required review ids must be unique.');
    }
    for (const id of taskRequiredReviewIds) {
        const profile = options.profilePolicy.lanes.find(lane => lane.id === id);
        if (!options.catalog.review_types.some(definition => definition.id === id) || !profile?.capability_enabled) {
            throw new Error(`Effective review snapshot task-required lane '${id}' is unknown or capability-disabled.`);
        }
    }
    return taskRequiredReviewIds;
}

/** Validates the caller's decision inputs and brings them to the form that the snapshot freezes. */
function normalizeSnapshotInputs(options: BuildEffectiveReviewSnapshotOptions): EffectiveReviewSnapshot['inputs'] {
    const taskRequiredReviewIds = normalizeTaskRequiredReviewIds(options);
    const codeReviewSafetyFloor = options.codeReviewSafetyFloor === true && options.zeroDiffBaselineOnly !== true;
    if (codeReviewSafetyFloor && (options.legacyRequiredReviews.code !== true
        || !['code', 'mixed'].includes(String(options.scopeCategory || '').trim().toLowerCase()))) {
        throw new Error('Effective review snapshot code-review safety floor binding is invalid.');
    }
    const normalizedDependencyGraph = options.reviewDependencyGraph == null
        ? null
        : normalizeReviewDependencyGraphDeclaration(options.reviewDependencyGraph);
    return {
        legacy_required_reviews: Object.fromEntries(
            options.catalog.review_types.map((definition) => [
                definition.id,
                options.legacyRequiredReviews[definition.id] === true
            ])
        ),
        ...(taskRequiredReviewIds.length > 0 ? { task_required_review_ids: taskRequiredReviewIds } : {}),
        ...(codeReviewSafetyFloor ? { code_review_safety_floor: true as const } : {}),
        scope_category: String(options.scopeCategory || '').trim().toLowerCase(),
        task_intent: String(options.taskIntent || '').trim(),
        changed_files: options.changedFiles.map((changedFile) => String(changedFile).replace(/\\/g, '/')),
        task_triggers: Object.fromEntries(
            Object.entries(options.taskTriggers)
                .filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
        ),
        package_hints: [...normalizeTokenSet([
            ...deriveReviewPackageHints(options.changedFiles),
            ...(options.packageHints || [])
        ])].sort(),
        optional_skill_ids: [...normalizeTokenSet(options.optionalSkillIds || [])].sort(),
        zero_diff_baseline_only: options.zeroDiffBaselineOnly === true,
        ...(options.includeDependencyGraph !== false
            ? {
                review_execution_policy: {
                    mode: options.reviewExecutionPolicyMode || LEGACY_REVIEW_EXECUTION_POLICY_MODE,
                    review_dependency_graph: normalizedDependencyGraph,
                    full_suite_validation: {
                        enabled: options.fullSuiteValidation?.enabled === true,
                        placement: options.fullSuiteValidation?.placement || 'after_compile_before_reviews'
                    }
                }
            }
            : {})
    };
}

export function buildEffectiveReviewSnapshot(options: BuildEffectiveReviewSnapshotOptions): EffectiveReviewSnapshot {
    if (options.catalog.catalog_sha256 !== options.profilePolicy.catalog_sha256) {
        throw new Error('Effective review snapshot catalog hash does not match the resolved profile review policy.');
    }
    if (!SHA256_PATTERN.test(options.profileSnapshotSha256)) {
        throw new Error('Effective review snapshot profileSnapshotSha256 must be a SHA-256 hex string.');
    }
    const inputs = normalizeSnapshotInputs(options);
    const profilesById = new Map(options.profilePolicy.lanes.map((lane) => [lane.id, lane]));
    const lanes = options.catalog.review_types.map((definition): EffectiveReviewSnapshotLane => {
        const profile = profilesById.get(definition.id);
        if (!profile) {
            throw new Error(`Effective review snapshot is missing profile policy for catalog lane '${definition.id}'.`);
        }
        return { id: definition.id, ...selectEffectiveReviewLane(definition, profile, inputs), profile, definition };
    });
    const requiredReviewIds = lanes.filter((lane) => lane.selection === 'required').map((lane) => lane.id);
    const optionalReviewIds = lanes.filter((lane) => lane.selection === 'optional').map((lane) => lane.id);
    const requiredReviews = Object.fromEntries(lanes.map((lane) => [lane.id, lane.selection === 'required']));
    const optionalReviews = Object.fromEntries(lanes.map((lane) => [lane.id, lane.selection === 'optional']));
    const reviewDependencyGraph = inputs.review_execution_policy
        ? compileSnapshotDependencyGraph(
            lanes, requiredReviewIds, inputs.review_execution_policy, inputs
        )
        : null;
    const body: Omit<EffectiveReviewSnapshot, 'snapshot_sha256'> = {
        schema_version: 1,
        catalog_sha256: options.catalog.catalog_sha256,
        profile_policy_sha256: options.profilePolicy.policy_sha256,
        profile_snapshot_sha256: options.profileSnapshotSha256,
        inputs,
        required_review_ids: requiredReviewIds,
        optional_review_ids: optionalReviewIds,
        required_reviews: requiredReviews,
        optional_reviews: optionalReviews,
        lanes,
        ...(reviewDependencyGraph ? { review_dependency_graph: reviewDependencyGraph } : {})
    };
    return deepFreeze({ ...body, snapshot_sha256: sha256CanonicalJson(body) });
}

export function hasCurrentReviewDependencyGraphContract(
    value: FrozenReviewExecutionPolicyBinding
): boolean {
    return Object.prototype.hasOwnProperty.call(value, 'review_dependency_graph')
        || Object.prototype.hasOwnProperty.call(value, 'full_suite_validation');
}

export function assertEffectiveReviewSnapshotExecutionPolicyBinding(
    snapshot: EffectiveReviewSnapshot,
    frozenPolicy: FrozenReviewExecutionPolicyBinding
): CompiledReviewDependencyGraph | null {
    if (!hasCurrentReviewDependencyGraphContract(frozenPolicy)) {
        return null;
    }
    if (!isEffectiveReviewExecutionPolicyMode(frozenPolicy.mode)) {
        throw new Error('Frozen review execution policy mode is invalid.');
    }
    if (!frozenPolicy.full_suite_validation ||
        typeof frozenPolicy.full_suite_validation.enabled !== 'boolean' ||
        !FULL_SUITE_VALIDATION_PLACEMENTS.includes(frozenPolicy.full_suite_validation.placement)) {
        throw new Error('Frozen review execution policy task-test binding is invalid.');
    }
    const normalizedDeclaration = frozenPolicy.review_dependency_graph == null
        ? null
        : normalizeReviewDependencyGraphDeclaration(
            frozenPolicy.review_dependency_graph,
            'frozen_review_execution_policy.review_dependency_graph'
        );
    const expectedPolicy: SnapshotReviewExecutionPolicy = {
        mode: frozenPolicy.mode,
        review_dependency_graph: normalizedDeclaration,
        full_suite_validation: {
            enabled: frozenPolicy.full_suite_validation.enabled,
            placement: frozenPolicy.full_suite_validation.placement
        }
    };
    if (sha256CanonicalJson(snapshot.inputs.review_execution_policy ?? null) !== sha256CanonicalJson(expectedPolicy)) {
        throw new Error(
            'Effective review snapshot review execution policy does not match the frozen task profile policy.'
        );
    }
    const expectedGraph = compileSnapshotDependencyGraph(
        snapshot.lanes, snapshot.required_review_ids, expectedPolicy, snapshot.inputs
    );
    if (!snapshot.review_dependency_graph ||
        sha256CanonicalJson(snapshot.review_dependency_graph) !== sha256CanonicalJson(expectedGraph)) {
        throw new Error(
            'Effective review snapshot dependency graph does not match the canonical frozen task profile graph.'
        );
    }
    return expectedGraph;
}

/** Repeats the selection from the frozen inputs, with the current graph contract of the task taking precedence. */
function rebuildEffectiveReviewSnapshot(
    snapshot: EffectiveReviewSnapshot,
    catalog: NormalizedReviewCatalog,
    profilePolicy: ResolvedProfileReviewCatalogPolicy,
    profileSnapshotSha256: string,
    frozenPolicy: FrozenReviewExecutionPolicyBinding | null
): EffectiveReviewSnapshot {
    const { inputs } = snapshot;
    return buildEffectiveReviewSnapshot({
        catalog,
        profilePolicy,
        profileSnapshotSha256,
        legacyRequiredReviews: inputs.legacy_required_reviews,
        codeReviewSafetyFloor: inputs.code_review_safety_floor === true,
        taskRequiredReviewIds: inputs.task_required_review_ids,
        scopeCategory: inputs.scope_category,
        taskIntent: inputs.task_intent,
        changedFiles: inputs.changed_files,
        taskTriggers: inputs.task_triggers,
        packageHints: inputs.package_hints,
        optionalSkillIds: inputs.optional_skill_ids,
        zeroDiffBaselineOnly: inputs.zero_diff_baseline_only,
        reviewExecutionPolicyMode: frozenPolicy?.mode ?? inputs.review_execution_policy?.mode,
        reviewDependencyGraph: frozenPolicy?.review_dependency_graph
            ?? inputs.review_execution_policy?.review_dependency_graph,
        fullSuiteValidation: frozenPolicy?.full_suite_validation
            ?? inputs.review_execution_policy?.full_suite_validation,
        includeDependencyGraph: frozenPolicy !== null || inputs.review_execution_policy !== undefined
    });
}

export function assertEffectiveReviewSnapshotCurrent(
    snapshot: EffectiveReviewSnapshot,
    catalogOrSha256: NormalizedReviewCatalog | string,
    profileSnapshotSha256: string,
    profilePolicy?: ResolvedProfileReviewCatalogPolicy,
    frozenReviewExecutionPolicy?: FrozenReviewExecutionPolicyBinding
): void {
    const violations = getEffectiveReviewSnapshotViolations(snapshot);
    const currentFrozenPolicy = frozenReviewExecutionPolicy
        && hasCurrentReviewDependencyGraphContract(frozenReviewExecutionPolicy)
        ? frozenReviewExecutionPolicy
        : null;
    if (currentFrozenPolicy) {
        try {
            assertEffectiveReviewSnapshotExecutionPolicyBinding(snapshot, currentFrozenPolicy);
        } catch (error) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
    }
    const catalogSha256 = typeof catalogOrSha256 === 'string'
        ? catalogOrSha256
        : catalogOrSha256.catalog_sha256;
    if (snapshot.catalog_sha256 !== catalogSha256) {
        violations.push('Effective review snapshot catalog drift detected; run a fresh classify-change preflight.');
    }
    if (snapshot.profile_snapshot_sha256 !== profileSnapshotSha256) {
        violations.push('Effective review snapshot profile drift detected; run a fresh classify-change preflight.');
    }
    if (typeof catalogOrSha256 !== 'string') {
        const snapshotDefinitions = snapshot.lanes.map((lane) => lane.definition);
        if (sha256CanonicalJson(snapshotDefinitions) !== sha256CanonicalJson(catalogOrSha256.review_types)) {
            violations.push('Effective review snapshot definitions do not match the current normalized catalog.');
        }
    }
    if (profilePolicy) {
        if (snapshot.profile_policy_sha256 !== profilePolicy.policy_sha256 ||
            sha256CanonicalJson(snapshot.lanes.map((lane) => lane.profile)) !== sha256CanonicalJson(profilePolicy.lanes)) {
            violations.push('Effective review snapshot profile policy does not match the frozen active profile.');
        }
        if (typeof catalogOrSha256 === 'string') {
            violations.push('Effective review snapshot canonical reconstruction requires the normalized catalog.');
        } else if (getEffectiveReviewSnapshotViolations(snapshot).length === 0) {
            const rebuilt = rebuildEffectiveReviewSnapshot(
                snapshot, catalogOrSha256, profilePolicy, profileSnapshotSha256, currentFrozenPolicy
            );
            if (rebuilt.snapshot_sha256 !== snapshot.snapshot_sha256) {
                violations.push(
                    'Effective review snapshot canonical reconstruction mismatch; run a fresh classify-change preflight.'
                );
            }
        }
    }
    if (violations.length > 0) {
        throw new Error(violations.join(' '));
    }
}
