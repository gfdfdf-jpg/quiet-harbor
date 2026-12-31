import { isPlainRecord } from '../core/records';
import {
    getCompiledReviewDependencyGraphViolations,
    normalizeReviewDependencyGraphDeclaration
} from '../core/review-dependency-graph';
import {
    LEGACY_REVIEW_EXECUTION_POLICY_MODE,
    REVIEW_EXECUTION_POLICY_MODES,
    type EffectiveReviewExecutionPolicyMode,
    type ReviewExecutionPolicyMode
} from '../core/review-execution-policy';
import {
    FULL_SUITE_VALIDATION_PLACEMENTS,
    type FullSuiteValidationPlacement
} from '../core/workflow-config';
import { sha256CanonicalJson } from './effective-review-canonical-hash';
import { isLaneRequiredByTask } from './effective-review-lane-selection';

type JsonRecord = Record<string, unknown>;

interface SnapshotLaneIds {
    all: string[];
    required: string[];
    optional: string[];
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const REVIEW_ID_PATTERN = /^[a-z][a-z0-9-]*$/u;
const TRIGGER_KEY_PATTERN = /^[a-z][a-z0-9_-]*$/u;

export function isEffectiveReviewExecutionPolicyMode(value: unknown): value is EffectiveReviewExecutionPolicyMode {
    return value === LEGACY_REVIEW_EXECUTION_POLICY_MODE
        || REVIEW_EXECUTION_POLICY_MODES.includes(value as ReviewExecutionPolicyMode);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function isBooleanMap(value: JsonRecord, keyPattern: RegExp): boolean {
    return Object.entries(value).every(([key, entry]) => keyPattern.test(key) && typeof entry === 'boolean');
}

function validateReviewExecutionPolicyInput(policy: unknown, violations: string[]): void {
    if (!isPlainRecord(policy) ||
        !isEffectiveReviewExecutionPolicyMode(policy.mode) ||
        !isPlainRecord(policy.full_suite_validation) ||
        typeof policy.full_suite_validation.enabled !== 'boolean' ||
        !FULL_SUITE_VALIDATION_PLACEMENTS.includes(
            policy.full_suite_validation.placement as FullSuiteValidationPlacement
        )) {
        violations.push('Effective review snapshot inputs.review_execution_policy is invalid.');
        return;
    }
    if (policy.review_dependency_graph === null) {
        return;
    }
    try {
        normalizeReviewDependencyGraphDeclaration(
            policy.review_dependency_graph,
            'effective_review_snapshot.inputs.review_execution_policy.review_dependency_graph'
        );
    } catch (error) {
        violations.push(error instanceof Error ? error.message : String(error));
    }
}

function validateInputs(inputs: JsonRecord, violations: string[]): void {
    if (!isPlainRecord(inputs.legacy_required_reviews) ||
        typeof inputs.scope_category !== 'string' || typeof inputs.task_intent !== 'string' ||
        !isStringArray(inputs.changed_files) || !isPlainRecord(inputs.task_triggers) ||
        !isStringArray(inputs.package_hints) || !isStringArray(inputs.optional_skill_ids) ||
        typeof inputs.zero_diff_baseline_only !== 'boolean') {
        violations.push('Effective review snapshot inputs must contain normalized decision inputs.');
        return;
    }
    if (inputs.code_review_safety_floor !== undefined && (
        inputs.code_review_safety_floor !== true
        || inputs.zero_diff_baseline_only === true
        || !['code', 'mixed'].includes(inputs.scope_category)
        || inputs.legacy_required_reviews.code !== true
    )) {
        violations.push('Effective review snapshot code-review safety floor binding is invalid.');
    }
    if (inputs.task_required_review_ids !== undefined && (
        !isStringArray(inputs.task_required_review_ids)
        || new Set(inputs.task_required_review_ids).size !== inputs.task_required_review_ids.length
        || inputs.task_required_review_ids.some(id => !REVIEW_ID_PATTERN.test(id))
    )) {
        violations.push('Effective review snapshot task_required_review_ids must contain unique stable review ids.');
    }
    if (!isBooleanMap(inputs.legacy_required_reviews, REVIEW_ID_PATTERN)) {
        violations.push('Effective review snapshot inputs.legacy_required_reviews must be a boolean review map.');
    }
    if (!isBooleanMap(inputs.task_triggers, TRIGGER_KEY_PATTERN)) {
        violations.push('Effective review snapshot inputs.task_triggers must be a boolean trigger map.');
    }
    if (inputs.review_execution_policy !== undefined) {
        validateReviewExecutionPolicyInput(inputs.review_execution_policy, violations);
    }
}

function validateLaneReasons(lane: JsonRecord, laneName: string, violations: string[]): void {
    if (!isStringArray(lane.trigger_reasons) || !isStringArray(lane.inactive_reasons)) {
        violations.push(`Effective review snapshot lane '${laneName}' reasons must be string arrays.`);
    } else if (lane.selection === 'inactive') {
        if (lane.trigger_reasons.length > 0 || lane.inactive_reasons.length === 0) {
            violations.push(`Effective review snapshot inactive lane '${laneName}' has inconsistent reasons.`);
        }
    } else if (lane.selection === 'required' || lane.selection === 'optional') {
        if (lane.trigger_reasons.length === 0 || lane.inactive_reasons.length > 0) {
            violations.push(`Effective review snapshot selected lane '${laneName}' has inconsistent reasons.`);
        }
    }
}

/** A task, safety-floor, security-intent or active-profile requirement leaves no freedom in lane selection. */
function isMandatoryLane(
    id: string,
    profile: JsonRecord,
    definition: unknown,
    inputs: JsonRecord,
    taskRequired: boolean
): boolean {
    if (taskRequired) {
        return true;
    }
    if (profile.active !== true || !isPlainRecord(definition)) {
        return false;
    }
    return definition.built_in === true
        ? isPlainRecord(inputs.legacy_required_reviews) && inputs.legacy_required_reviews[id] === true
        : definition.built_in === false && profile.state === 'required';
}

function isSuppressedByZeroDiff(lane: JsonRecord, inputs: JsonRecord): boolean {
    return inputs.zero_diff_baseline_only === true
        && lane.selection === 'inactive'
        && Array.isArray(lane.inactive_reasons)
        && lane.inactive_reasons.length === 1
        && lane.inactive_reasons[0] === 'zero_diff_no_reviewable_scope';
}

function validateLaneProfile(
    lane: JsonRecord,
    id: string,
    laneName: string,
    inputs: JsonRecord,
    violations: string[]
): void {
    const { profile, selection } = lane;
    if (!isPlainRecord(profile)) {
        violations.push(`Effective review snapshot lane '${laneName}' profile must be a JSON object.`);
        return;
    }
    if (profile.id !== id || typeof profile.built_in !== 'boolean' || typeof profile.active !== 'boolean' ||
        typeof profile.capability_enabled !== 'boolean' ||
        (profile.state !== 'disabled' && profile.state !== 'auto' && profile.state !== 'required')) {
        violations.push(`Effective review snapshot lane '${laneName}' profile binding is invalid.`);
    }
    const expectedActive = profile.state !== 'disabled'
        && (profile.capability_enabled === true || (profile.built_in === true && profile.state === 'required'));
    if (profile.active !== expectedActive) {
        violations.push(`Effective review snapshot lane '${laneName}' profile activity is inconsistent.`);
    }
    const declared = isStringArray(inputs.task_required_review_ids) && inputs.task_required_review_ids.includes(id);
    const taskRequired = isLaneRequiredByTask(id, inputs);
    if (taskRequired && profile.capability_enabled !== true && (declared || !isSuppressedByZeroDiff(lane, inputs))) {
        violations.push(`Effective review snapshot task-required lane '${laneName}' is capability-disabled.`);
    }
    if (profile.active === false && selection !== 'inactive' && !taskRequired) {
        violations.push(`Effective review snapshot inactive profile lane '${laneName}' must be inactive.`);
    }
    if (selection !== 'required'
        && isMandatoryLane(id, profile, lane.definition, inputs, taskRequired)
        && !isSuppressedByZeroDiff(lane, inputs)) {
        violations.push(`Effective review snapshot required profile lane '${laneName}' must be required.`);
    }
}

function validateLaneDefinition(lane: JsonRecord, id: string, laneName: string, violations: string[]): void {
    const { profile, definition } = lane;
    if (!isPlainRecord(definition)) {
        violations.push(`Effective review snapshot lane '${laneName}' definition must be a JSON object.`);
        return;
    }
    if (definition.id !== id || typeof definition.built_in !== 'boolean' ||
        (isPlainRecord(profile) && definition.built_in !== profile.built_in)) {
        violations.push(`Effective review snapshot lane '${laneName}' definition binding is invalid.`);
    }
    if (typeof definition.display_label !== 'string' || typeof definition.enabled_by_default !== 'boolean' ||
        !isStringArray(definition.skill_ids) || !isStringArray(definition.coverage_category_ids)) {
        violations.push(`Effective review snapshot lane '${laneName}' definition shape is invalid.`);
    }
    if (!isPlainRecord(definition.trigger) || !isStringArray(definition.trigger.signal_ids) ||
        (definition.trigger.mode !== 'compatibility' && definition.trigger.mode !== 'manual' &&
            definition.trigger.mode !== 'signals')) {
        violations.push(`Effective review snapshot lane '${laneName}' trigger definition is invalid.`);
    }
    if (!isPlainRecord(definition.reviewer_role) || typeof definition.reviewer_role.role_id !== 'string' ||
        !isStringArray(definition.reviewer_role.focus_tags) || !isPlainRecord(definition.verdict_tokens) ||
        typeof definition.verdict_tokens.pass !== 'string' || typeof definition.verdict_tokens.fail !== 'string') {
        violations.push(`Effective review snapshot lane '${laneName}' reviewer definition is invalid.`);
    }
}

function validateLanes(rawLanes: unknown, inputs: JsonRecord, violations: string[]): SnapshotLaneIds {
    const ids: SnapshotLaneIds = { all: [], required: [], optional: [] };
    if (!Array.isArray(rawLanes)) {
        violations.push('Effective review snapshot lanes must be an array.');
        return ids;
    }
    for (const [index, lane] of rawLanes.entries()) {
        if (!isPlainRecord(lane)) {
            violations.push(`Effective review snapshot lanes[${index}] must be a JSON object.`);
            continue;
        }
        const id = typeof lane.id === 'string' ? lane.id : '';
        const laneName = id || String(index);
        if (!REVIEW_ID_PATTERN.test(id)) {
            violations.push(`Effective review snapshot lanes[${index}].id must be a stable review id.`);
        } else if (ids.all.includes(id)) {
            violations.push(`Effective review snapshot lane id '${id}' is duplicated.`);
        } else {
            ids.all.push(id);
        }
        if (lane.selection !== 'required' && lane.selection !== 'optional' && lane.selection !== 'inactive') {
            violations.push(`Effective review snapshot lane '${laneName}' has invalid selection.`);
        } else if (id && lane.selection !== 'inactive') {
            ids[lane.selection].push(id);
        }
        validateLaneReasons(lane, laneName, violations);
        validateLaneProfile(lane, id, laneName, inputs, violations);
        validateLaneDefinition(lane, id, laneName, violations);
    }
    return ids;
}

function validateProjection(
    snapshot: JsonRecord,
    selection: 'required' | 'optional',
    ids: SnapshotLaneIds,
    violations: string[]
): void {
    const fieldName = `${selection}_reviews`;
    const projection = snapshot[fieldName];
    if (!isPlainRecord(projection)) {
        violations.push(`Effective review snapshot ${fieldName} must be a JSON object.`);
        return;
    }
    if (!arraysEqual(Object.keys(projection).sort(), [...ids.all].sort())) {
        violations.push(`Effective review snapshot ${fieldName} keys must match lane ids exactly.`);
    }
    const selected = new Set(ids[selection]);
    for (const laneId of ids.all) {
        if (typeof projection[laneId] !== 'boolean') {
            violations.push(`Effective review snapshot ${fieldName}.${laneId} must be boolean.`);
        } else if (projection[laneId] !== selected.has(laneId)) {
            violations.push(
                `Effective review snapshot ${fieldName}.${laneId} does not match lane selection '${selection}'.`
            );
        }
    }
}

function validateDependencyGraph(
    graph: unknown,
    hasFrozenExecutionPolicy: boolean,
    requiredLaneIds: readonly string[],
    violations: string[]
): void {
    if (hasFrozenExecutionPolicy !== (graph !== undefined)) {
        violations.push(
            'Effective review snapshot frozen review_execution_policy and compiled dependency graph must be present together.'
        );
    }
    if (graph === undefined) {
        return;
    }
    violations.push(...getCompiledReviewDependencyGraphViolations(graph));
    if (isPlainRecord(graph)) {
        const graphNodes = Array.isArray(graph.nodes)
            ? graph.nodes.filter((entry): entry is string => typeof entry === 'string')
            : [];
        if (!arraysEqual([...graphNodes].sort(), [...requiredLaneIds].sort())) {
            violations.push('Effective review snapshot dependency graph nodes must match required_review_ids.');
        }
    }
    if (!hasFrozenExecutionPolicy) {
        violations.push('Effective review snapshot dependency graph requires frozen review_execution_policy inputs.');
    }
}

export function getEffectiveReviewSnapshotViolations(snapshot: unknown): string[] {
    if (!isPlainRecord(snapshot)) {
        return ['Effective review snapshot must be a JSON object.'];
    }
    const violations: string[] = [];
    if (snapshot.schema_version !== 1) {
        violations.push('Effective review snapshot schema_version must be 1.');
    }
    for (const key of ['catalog_sha256', 'profile_policy_sha256', 'profile_snapshot_sha256', 'snapshot_sha256']) {
        if (!SHA256_PATTERN.test(String(snapshot[key] || ''))) {
            violations.push(`Effective review snapshot ${key} must be a SHA-256 hex string.`);
        }
    }
    const inputs = isPlainRecord(snapshot.inputs) ? snapshot.inputs : {};
    validateInputs(inputs, violations);
    const laneIds = validateLanes(snapshot.lanes, inputs, violations);
    if (isStringArray(inputs.task_required_review_ids)
        && inputs.task_required_review_ids.some(id => !laneIds.all.includes(id))) {
        violations.push('Effective review snapshot task_required_review_ids contains an unknown lane.');
    }
    validateProjection(snapshot, 'required', laneIds, violations);
    validateProjection(snapshot, 'optional', laneIds, violations);
    if (!isStringArray(snapshot.required_review_ids) || !arraysEqual(snapshot.required_review_ids, laneIds.required)) {
        violations.push('Effective review snapshot required_review_ids must match required lanes in catalog order.');
    }
    if (!isStringArray(snapshot.optional_review_ids) || !arraysEqual(snapshot.optional_review_ids, laneIds.optional)) {
        violations.push('Effective review snapshot optional_review_ids must match optional lanes in catalog order.');
    }
    validateDependencyGraph(
        snapshot.review_dependency_graph,
        inputs.review_execution_policy !== undefined,
        laneIds.required,
        violations
    );
    const { snapshot_sha256: actualHash, ...body } = snapshot;
    const expectedHash = sha256CanonicalJson(body);
    if (actualHash !== expectedHash) {
        violations.push(`Effective review snapshot hash mismatch. Expected ${expectedHash}, got ${String(actualHash || 'missing')}.`);
    }
    return violations;
}
