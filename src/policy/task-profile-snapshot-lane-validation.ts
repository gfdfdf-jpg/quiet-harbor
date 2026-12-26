import { isPlainRecord } from '../core/records';
import { REVIEW_CAPABILITY_KEYS } from '../core/review-capabilities';
import { normalizeReviewDependencyGraphDeclaration } from '../core/review-dependency-graph';
import {
    LEGACY_REVIEW_EXECUTION_POLICY_MODE,
    REVIEW_EXECUTION_POLICY_MODES,
    buildReviewExecutionPolicySummaryLine,
    type EffectiveReviewExecutionPolicyMode
} from '../core/review-execution-policy';
import {
    FULL_SUITE_VALIDATION_PLACEMENTS,
    type FullSuiteValidationPlacement
} from '../core/workflow-config';
import {
    mergeReviewPolicy,
    type EffectiveReviewPolicy,
    type ProfileReviewPolicy,
    type ReviewCapabilities
} from './profile-resolver';
import { validateExactKeys, validateLiteral, validateStringArray } from './task-profile-snapshot-validators';

const REVIEW_LANE_SELECTION_KEYS = [
    'profile_review_policy',
    'review_capabilities',
    'effective_review_policy',
    'safety_floors_applied'
] as const;

const REVIEW_EXECUTION_POLICY_KEYS = [
    'mode',
    'configured',
    'visible_summary_line'
] as const;

const CURRENT_REVIEW_EXECUTION_POLICY_KEYS = [
    ...REVIEW_EXECUTION_POLICY_KEYS,
    'review_dependency_graph',
    'full_suite_validation'
] as const;

export function normalizeEffectiveReviewPolicyForSnapshot(policy: EffectiveReviewPolicy): EffectiveReviewPolicy {
    const normalized: EffectiveReviewPolicy = { ...policy };
    for (const [key, value] of Object.entries(normalized)) {
        if (value === 'auto') {
            normalized[key] = false;
        }
    }
    return normalized;
}

function collectExpectedReviewCapabilityKeys(reviewCapabilities: Record<string, unknown>): string[] {
    return [...new Set([
        ...REVIEW_CAPABILITY_KEYS,
        ...Object.keys(reviewCapabilities)
    ])];
}

function validateReviewLaneMap(
    value: unknown,
    fieldName: 'profile_review_policy' | 'review_capabilities' | 'effective_review_policy',
    expectedReviewTypes: readonly string[],
    violations: string[]
): void {
    const label = `Task profile policy snapshot review_lane_selection.${fieldName}`;
    if (!isPlainRecord(value)) {
        violations.push(`${label} must be a JSON object.`);
        return;
    }
    const allowsAuto = fieldName === 'profile_review_policy';
    const validateEntry = (reviewType: string, entry: unknown): void => {
        if (typeof entry !== 'boolean' && !(allowsAuto && entry === 'auto')) {
            violations.push(`${label}.${reviewType} must be boolean${allowsAuto ? ' or "auto"' : ''}.`);
        }
    };
    for (const reviewType of expectedReviewTypes) {
        validateEntry(reviewType, value[reviewType]);
    }
    for (const [reviewType, entry] of Object.entries(value)) {
        if (!(REVIEW_CAPABILITY_KEYS as readonly string[]).includes(reviewType)) {
            validateEntry(reviewType, entry);
        }
    }
}

function validateReviewLaneSelectionConsistency(
    profileReviewPolicy: Record<string, unknown>,
    reviewCapabilities: Record<string, unknown>,
    effectiveReviewPolicy: Record<string, unknown>,
    safetyFloorsApplied: unknown,
    violations: string[]
): void {
    const recomputed = mergeReviewPolicy(
        profileReviewPolicy as unknown as ProfileReviewPolicy,
        reviewCapabilities as unknown as ReviewCapabilities,
        true
    );
    for (const reviewType of Object.keys(recomputed.merged)) {
        if (!(REVIEW_CAPABILITY_KEYS as readonly string[]).includes(reviewType)) {
            // Custom catalog lanes remain compatibility-inactive in task mode;
            // their task/scope selection is resolved and frozen by preflight.
            recomputed.merged[reviewType] = false;
        }
    }
    const expectedEffectiveReviewPolicy = normalizeEffectiveReviewPolicyForSnapshot(recomputed.merged);
    const reviewKeys = new Set([
        ...Object.keys(expectedEffectiveReviewPolicy),
        ...Object.keys(effectiveReviewPolicy)
    ]);
    for (const key of reviewKeys) {
        if (effectiveReviewPolicy[key] !== expectedEffectiveReviewPolicy[key]) {
            violations.push(
                `Task profile policy snapshot review_lane_selection.effective_review_policy.${key} must match recomputed profile policy.`
            );
        }
    }
    if (Array.isArray(safetyFloorsApplied)) {
        const actualFloors = safetyFloorsApplied.filter((entry): entry is string => typeof entry === 'string');
        if (actualFloors.length === safetyFloorsApplied.length) {
            const expectedJson = JSON.stringify([...recomputed.floorsApplied].sort());
            const actualJson = JSON.stringify([...actualFloors].sort());
            if (actualJson !== expectedJson) {
                violations.push(
                    'Task profile policy snapshot review_lane_selection.safety_floors_applied must match recomputed profile policy.'
                );
            }
        }
    }
}

export function validateReviewLaneSelectionSnapshot(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot review_lane_selection must be a JSON object.');
        return;
    }
    validateExactKeys(value, REVIEW_LANE_SELECTION_KEYS, 'review_lane_selection', violations);
    validateReviewLaneMap(value.review_capabilities, 'review_capabilities', REVIEW_CAPABILITY_KEYS, violations);
    const expectedReviewCapabilityKeys = isPlainRecord(value.review_capabilities)
        ? collectExpectedReviewCapabilityKeys(value.review_capabilities)
        : REVIEW_CAPABILITY_KEYS;
    validateReviewLaneMap(value.profile_review_policy, 'profile_review_policy', expectedReviewCapabilityKeys, violations);
    validateReviewLaneMap(value.effective_review_policy, 'effective_review_policy', expectedReviewCapabilityKeys, violations);
    validateStringArray(value.safety_floors_applied, 'review_lane_selection.safety_floors_applied', violations);
    if (
        isPlainRecord(value.profile_review_policy)
        && isPlainRecord(value.review_capabilities)
        && isPlainRecord(value.effective_review_policy)
    ) {
        validateReviewLaneSelectionConsistency(
            value.profile_review_policy,
            value.review_capabilities,
            value.effective_review_policy,
            value.safety_floors_applied,
            violations
        );
    }
}

function isReviewExecutionPolicyMode(value: unknown): value is EffectiveReviewExecutionPolicyMode {
    return typeof value === 'string' && (
        (REVIEW_EXECUTION_POLICY_MODES as readonly string[]).includes(value)
        || value === LEGACY_REVIEW_EXECUTION_POLICY_MODE
    );
}

function validateCurrentGraphContract(
    reviewDependencyGraph: unknown,
    fullSuiteValidation: unknown,
    violations: string[]
): void {
    if (reviewDependencyGraph !== null) {
        try {
            normalizeReviewDependencyGraphDeclaration(
                reviewDependencyGraph,
                'review_execution_policy.review_dependency_graph'
            );
        } catch (error) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
    }
    if (!isPlainRecord(fullSuiteValidation)) {
        violations.push('Task profile policy snapshot review_execution_policy.full_suite_validation must be a JSON object.');
        return;
    }
    validateExactKeys(
        fullSuiteValidation,
        ['enabled', 'placement'],
        'review_execution_policy.full_suite_validation',
        violations
    );
    if (typeof fullSuiteValidation.enabled !== 'boolean') {
        violations.push(
            'Task profile policy snapshot review_execution_policy.full_suite_validation.enabled must be boolean.'
        );
    }
    if (!FULL_SUITE_VALIDATION_PLACEMENTS.includes(fullSuiteValidation.placement as FullSuiteValidationPlacement)) {
        violations.push(
            'Task profile policy snapshot review_execution_policy.full_suite_validation.placement is invalid.'
        );
    }
}

export function validateReviewExecutionPolicySnapshot(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot review_execution_policy must be a JSON object.');
        return;
    }
    const hasCurrentGraphContract = Object.prototype.hasOwnProperty.call(value, 'review_dependency_graph')
        || Object.prototype.hasOwnProperty.call(value, 'full_suite_validation');
    validateExactKeys(
        value,
        hasCurrentGraphContract ? CURRENT_REVIEW_EXECUTION_POLICY_KEYS : REVIEW_EXECUTION_POLICY_KEYS,
        'review_execution_policy',
        violations
    );
    if (!isReviewExecutionPolicyMode(value.mode)) {
        violations.push(
            `Task profile policy snapshot review_execution_policy.mode must be one of ${[
                ...REVIEW_EXECUTION_POLICY_MODES,
                LEGACY_REVIEW_EXECUTION_POLICY_MODE
            ].join(', ')}.`
        );
    }
    if (typeof value.configured !== 'boolean') {
        violations.push('Task profile policy snapshot review_execution_policy.configured must be boolean.');
    }
    if (typeof value.visible_summary_line !== 'string') {
        violations.push('Task profile policy snapshot review_execution_policy.visible_summary_line must be a string.');
    } else if (isReviewExecutionPolicyMode(value.mode)) {
        validateLiteral(
            value.visible_summary_line,
            buildReviewExecutionPolicySummaryLine(value.mode),
            'review_execution_policy.visible_summary_line',
            violations
        );
    }
    if (hasCurrentGraphContract) {
        validateCurrentGraphContract(value.review_dependency_graph, value.full_suite_validation, violations);
    }
}
