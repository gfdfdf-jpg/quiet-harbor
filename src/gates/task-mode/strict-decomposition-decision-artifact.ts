import { parseParentCompletionPolicy, type ParentCompletionPolicy } from '../../core/parent-completion-policy';

import { assertValidTaskId } from '../../gate-runtime/task-events';
import { stringSha256, toStringArray } from '../shared/helpers';
import {
    normalizeStrictDecompositionWorkPackageContract,
    STRICT_DECOMPOSITION_REVIEW_TYPES,
    type StrictDecompositionReviewType,
    type StrictDecompositionWorkPackageContract
} from './strict-decomposition-work-package-contract';
import { normalizeStrictDecompositionTaskPlan, type StrictDecompositionTaskPlan } from './strict-decomposition-plan';
import {
    assessStrictDecompositionPlanConformance,
    normalizeStrictDecompositionPlanCapRevision,
    normalizeStrictDecompositionPlanDispositions,
    normalizeStrictDecompositionRecheckBaseline,
    type StrictDecompositionPlanCapRevision,
    type StrictDecompositionPlanDisposition,
    type StrictDecompositionRecheckBaseline
} from './strict-decomposition-plan-conformance';

export const STRICT_DECOMPOSITION_DECISIONS = Object.freeze([
    'atomic',
    'single-cycle',
    'split-required'
] as const);

export type StrictDecompositionDecision = (typeof STRICT_DECOMPOSITION_DECISIONS)[number];

export interface StrictDecompositionProposedChild {
    task_id: string;
    profile: string;
}

export interface StrictDecompositionDecisionArtifact {
    parent_completion_policy?: ParentCompletionPolicy;
    timestamp_utc: string;
    event_source: 'strict-decomposition-decision';
    task_id: string;
    status: 'PASSED';
    outcome: 'PASS';
    decision: StrictDecompositionDecision;
    task_profile: string;
    task_summary: string;
    task_summary_sha256: string;
    reason: string;
    scope_risk: string;
    expected_review_types: StrictDecompositionReviewType[];
    expected_review_types_declared_none: boolean;
    atomicity_constraints: string[];
    proposed_children: StrictDecompositionProposedChild[];
    work_package_contract: StrictDecompositionWorkPackageContract | null;
    work_package_contract_sha256: string | null;
    estimated_changed_files?: number;
    plan_dispositions?: StrictDecompositionPlanDisposition[];
    plan_cap_revision?: StrictDecompositionPlanCapRevision;
    task_plan?: StrictDecompositionTaskPlan;
    recheck_baseline?: StrictDecompositionRecheckBaseline;
}

export interface BuildStrictDecompositionDecisionArtifactOptions {
    parentCompletionPolicy?: unknown;
    taskId: unknown;
    decision: unknown;
    taskSummary: unknown;
    taskProfile?: unknown;
    reason: unknown;
    scopeRisk: unknown;
    expectedReviewTypes?: unknown;
    atomicityConstraints?: unknown;
    proposedChildTaskIds?: unknown;
    workPackageContract?: unknown;
    estimatedChangedFiles?: unknown;
    planDispositions?: unknown;
    planCapRevision?: unknown;
    taskPlan?: unknown;
    recheckBaseline?: unknown;
}

export function normalizeShortKebab(value: unknown): string {
    return String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
}

export function normalizeStrictDecompositionDecision(value: unknown): StrictDecompositionDecision {
    const normalized = normalizeShortKebab(value);
    if (STRICT_DECOMPOSITION_DECISIONS.includes(normalized as StrictDecompositionDecision)) {
        return normalized as StrictDecompositionDecision;
    }
    throw new Error(`Decision must be one of: ${STRICT_DECOMPOSITION_DECISIONS.join(', ')}.`);
}

function normalizeExpectedReviewTypes(value: unknown): {
    expected_review_types: StrictDecompositionReviewType[];
    expected_review_types_declared_none: boolean;
} {
    const rawValues = toStringArray(value, { trimValues: true })
        .flatMap((entry) => String(entry).split(/[\r\n,;]+/))
        .map((entry) => normalizeShortKebab(entry))
        .filter(Boolean);
    const uniqueValues = [...new Set(rawValues)];

    if (uniqueValues.length === 0) {
        throw new Error('ExpectedReviewType is required; pass at least one review type or "none".');
    }
    if (uniqueValues.includes('none')) {
        if (uniqueValues.length > 1) {
            throw new Error('ExpectedReviewType "none" cannot be combined with concrete review types.');
        }
        return {
            expected_review_types: [],
            expected_review_types_declared_none: true
        };
    }

    const invalidValues = uniqueValues.filter(
        (entry) => !STRICT_DECOMPOSITION_REVIEW_TYPES.includes(entry as StrictDecompositionReviewType)
    );
    if (invalidValues.length > 0) {
        throw new Error(
            `ExpectedReviewType contains unsupported value(s): ${invalidValues.join(', ')}. ` +
            `Valid values: ${STRICT_DECOMPOSITION_REVIEW_TYPES.join(', ')}, none.`
        );
    }
    return {
        expected_review_types: uniqueValues as StrictDecompositionReviewType[],
        expected_review_types_declared_none: false
    };
}

function normalizeAtomicityConstraints(value: unknown): string[] {
    const constraints = toStringArray(value, { trimValues: true })
        .flatMap((entry) => String(entry).split(/[\r\n;]+/))
        .map((entry) => entry.trim())
        .filter(Boolean);
    const uniqueConstraints = [...new Set(constraints)];
    if (uniqueConstraints.length === 0) {
        throw new Error('AtomicityConstraint is required; use "none" only when there is no atomicity constraint.');
    }
    for (const constraint of uniqueConstraints) {
        if (constraint.length < 4) {
            throw new Error('AtomicityConstraint entries must be at least 4 characters.');
        }
    }
    return uniqueConstraints;
}

function parseProposedChildTaskIds(value: unknown): string[] {
    return toStringArray(value, { trimValues: true })
        .flatMap((entry) => String(entry).split(/[\r\n,;]+/))
        .map((entry) => entry.trim())
        .filter(Boolean);
}

function normalizeProposedChildTaskIds(taskId: string, decision: StrictDecompositionDecision, value: unknown): string[] {
    const childIds = parseProposedChildTaskIds(value);
    const uniqueChildIds = [...new Set(childIds)];

    if (decision === 'split-required' && childIds.length !== uniqueChildIds.length) {
        throw new Error('Decision split-required requires unique ProposedChildTaskId values.');
    }
    if (decision === 'split-required' && uniqueChildIds.length < 2) {
        throw new Error('Decision split-required requires at least two ProposedChildTaskId values.');
    }

    return uniqueChildIds.map((childId) => {
        const normalizedChildId = assertValidTaskId(childId);
        if (!normalizedChildId.toLowerCase().startsWith(`${taskId.toLowerCase()}-`)) {
            throw new Error(`ProposedChildTaskId '${normalizedChildId}' must be parent-derived from '${taskId}'.`);
        }
        if (normalizedChildId.toLowerCase() === taskId.toLowerCase()) {
            throw new Error('ProposedChildTaskId must not equal the parent task id.');
        }
        return normalizedChildId;
    });
}

const MAX_ESTIMATED_CHANGED_FILES = 10000;

function isAbsentOption(value: unknown): boolean {
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

export function normalizeEstimatedChangedFiles(value: unknown): number | null {
    if (isAbsentOption(value)) return null;
    const parsed = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ESTIMATED_CHANGED_FILES) {
        throw new Error(`EstimatedChangedFiles must be an integer from 1 to ${MAX_ESTIMATED_CHANGED_FILES}.`);
    }
    return parsed;
}

function validateNonEmptyField(value: unknown, label: string, minimumLength = 12): string {
    const text = String(value || '').trim();
    if (text.length < minimumLength) {
        throw new Error(`${label} is required and must be at least ${minimumLength} characters.`);
    }
    return text;
}

/** The children and the contract of a split, which must name the same tasks; other decisions carry no contract. */
function resolveProposedWorkPackages(input: {
    taskId: string;
    decision: StrictDecompositionDecision;
    taskProfile: string;
    expectedReviewTypes: StrictDecompositionReviewType[];
    proposedChildTaskIds: unknown;
    workPackageContract: unknown;
}): { proposedChildren: StrictDecompositionProposedChild[]; workPackageContract: StrictDecompositionWorkPackageContract | null } {
    const { taskId, decision } = input;
    const rawProposedChildTaskIds = parseProposedChildTaskIds(input.proposedChildTaskIds);
    let proposedChildTaskIds = rawProposedChildTaskIds.length > 0 || decision !== 'split-required'
        ? normalizeProposedChildTaskIds(taskId, decision, rawProposedChildTaskIds)
        : [];
    const workPackageContract = decision === 'split-required'
        ? normalizeStrictDecompositionWorkPackageContract(
            taskId,
            input.workPackageContract,
            input.expectedReviewTypes,
            input.taskProfile
        )
        : null;
    if (decision !== 'split-required' && input.workPackageContract != null) {
        throw new Error('WorkPackageContract is only allowed for decision split-required.');
    }
    if (workPackageContract) {
        const contractTaskIds = workPackageContract.work_packages.map((entry) => entry.task_id);
        if (proposedChildTaskIds.length === 0) {
            proposedChildTaskIds = normalizeProposedChildTaskIds(taskId, decision, contractTaskIds);
        } else if (
            proposedChildTaskIds.length !== contractTaskIds.length
            || proposedChildTaskIds.some((childTaskId) => !contractTaskIds.includes(childTaskId))
        ) {
            throw new Error('ProposedChildTaskId values must exactly match WorkPackageContract work package task ids.');
        }
    }
    const profile = workPackageContract?.work_packages[0]?.profile || 'strict';
    return { proposedChildren: proposedChildTaskIds.map((childTaskId) => ({ task_id: childTaskId, profile })), workPackageContract };
}

export function buildStrictDecompositionDecisionArtifact(
    options: BuildStrictDecompositionDecisionArtifactOptions
): StrictDecompositionDecisionArtifact {
    const taskId = assertValidTaskId(options.taskId);
    const decision = normalizeStrictDecompositionDecision(options.decision);
    const taskProfile = normalizeShortKebab(options.taskProfile || 'strict');
    if (!taskProfile) {
        throw new Error('TaskProfile is required for guarded decomposition decisions.');
    }
    const taskSummary = validateNonEmptyField(options.taskSummary, 'TaskSummary');
    const reason = validateNonEmptyField(options.reason, 'Reason');
    const scopeRisk = validateNonEmptyField(options.scopeRisk, 'ScopeRisk');
    const expectedReviews = normalizeExpectedReviewTypes(options.expectedReviewTypes);
    const atomicityConstraints = normalizeAtomicityConstraints(options.atomicityConstraints);
    const { proposedChildren, workPackageContract } = resolveProposedWorkPackages({
        taskId,
        decision,
        taskProfile,
        expectedReviewTypes: expectedReviews.expected_review_types,
        proposedChildTaskIds: options.proposedChildTaskIds,
        workPackageContract: options.workPackageContract
    });
    const workPackageContractSha256 = workPackageContract
        ? stringSha256(JSON.stringify(workPackageContract))
        : null;
    const estimatedChangedFiles = normalizeEstimatedChangedFiles(options.estimatedChangedFiles);
    const planDispositions = normalizeStrictDecompositionPlanDispositions(options.planDispositions);
    const planCapRevision = normalizeStrictDecompositionPlanCapRevision(options.planCapRevision);
    const taskPlan = normalizeStrictDecompositionTaskPlan(options.taskPlan);
    const recheckBaseline = normalizeStrictDecompositionRecheckBaseline(options.recheckBaseline);
    const planViolations = assessStrictDecompositionPlanConformance({
        decision, taskId, plan: taskPlan, estimatedChangedFiles, planDispositions, planCapRevision, recheckBaseline
    });
    if (planViolations.length > 0) {
        throw new Error(planViolations.join(' '));
    }

    return {
        timestamp_utc: new Date().toISOString(),
        ...(decision === 'split-required' && options.parentCompletionPolicy !== undefined
            ? { parent_completion_policy: parseParentCompletionPolicy(options.parentCompletionPolicy) } : {}),
        event_source: 'strict-decomposition-decision',
        task_id: taskId,
        status: 'PASSED',
        outcome: 'PASS',
        decision,
        task_profile: taskProfile,
        task_summary: taskSummary,
        task_summary_sha256: stringSha256(taskSummary) || '',
        reason,
        scope_risk: scopeRisk,
        expected_review_types: expectedReviews.expected_review_types,
        expected_review_types_declared_none: expectedReviews.expected_review_types_declared_none,
        atomicity_constraints: atomicityConstraints,
        proposed_children: proposedChildren,
        work_package_contract: workPackageContract,
        work_package_contract_sha256: workPackageContractSha256,
        // Legacy decisions omit these fields; their rechecks rely only on what they recorded.
        ...(estimatedChangedFiles !== null ? { estimated_changed_files: estimatedChangedFiles } : {}),
        ...(planDispositions.length > 0 ? { plan_dispositions: planDispositions } : {}),
        ...(planCapRevision !== null && taskPlan?.file_cap
            ? { plan_cap_revision: { file_cap: taskPlan.file_cap, justification: planCapRevision } } : {}),
        ...(taskPlan !== null ? { task_plan: taskPlan } : {}),
        ...(recheckBaseline !== null ? { recheck_baseline: recheckBaseline } : {})
    };
}
