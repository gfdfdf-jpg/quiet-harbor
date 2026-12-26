import { createHash } from 'node:crypto';

import { isPlainRecord } from './records';
import {
    LEGACY_REVIEW_EXECUTION_POLICY_MODE,
    REVIEW_EXECUTION_POLICY_MODES,
    type EffectiveReviewExecutionPolicyMode
} from './review-execution-policy';
import {
    FULL_SUITE_VALIDATION_PLACEMENTS,
    type FullSuiteValidationPlacement
} from './workflow-config';

export const REVIEW_DEPENDENCY_GRAPH_SCHEMA_VERSION = 1 as const;
export const REVIEW_DEPENDENCY_GRAPH_MAX_NODES = 64;
export const REVIEW_DEPENDENCY_GRAPH_MAX_EDGES = 256;

const REVIEW_ID_PATTERN = /^[a-z][a-z0-9-]*$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export interface ReviewDependencyGraphDeclaration {
    preparation_order: readonly string[];
    dependencies: Readonly<Record<string, readonly string[]>>;
}

export interface ReviewDependencyGraphFullSuiteBarrier {
    enabled: boolean;
    placement: FullSuiteValidationPlacement;
    before_review_ids: readonly string[];
}

export interface CompiledReviewDependencyGraph {
    schema_version: typeof REVIEW_DEPENDENCY_GRAPH_SCHEMA_VERSION;
    source: 'compatibility_mode' | 'profile';
    mode: EffectiveReviewExecutionPolicyMode;
    nodes: readonly string[];
    preparation_order: readonly string[];
    dependencies: Readonly<Record<string, readonly string[]>>;
    preparation_batches: readonly (readonly string[])[];
    full_suite_barrier: ReviewDependencyGraphFullSuiteBarrier;
    graph_sha256: string;
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalize);
    }
    if (value && typeof value === 'object') {
        return Object.keys(value as Record<string, unknown>).sort().reduce<Record<string, unknown>>((result, key) => {
            result[key] = canonicalize((value as Record<string, unknown>)[key]);
            return result;
        }, {});
    }
    return value;
}

export function sha256CanonicalJson(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(canonicalize(value)), 'utf8').digest('hex');
}

export function assertReviewId(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || !REVIEW_ID_PATTERN.test(value)) {
        throw new Error(`${fieldName} must be a stable lowercase review lane id.`);
    }
    if (value === 'full-suite-validation') {
        throw new Error(`${fieldName} cannot use the gate-owned 'full-suite-validation' barrier as a review lane.`);
    }
    return value;
}

export function assertUniqueIds(values: readonly string[], fieldName: string): void {
    const seen = new Set<string>();
    for (const value of values) {
        if (seen.has(value)) {
            throw new Error(`${fieldName} contains duplicate review lane '${value}'.`);
        }
        seen.add(value);
    }
}

function assertNoCycle(declaration: ReviewDependencyGraphDeclaration): void {
    const state = new Map<string, 'visiting' | 'visited'>();
    const visit = (reviewId: string, path: readonly string[]): void => {
        const current = state.get(reviewId);
        if (current === 'visiting') {
            const cycleStart = path.indexOf(reviewId);
            const cycle = [...path.slice(Math.max(0, cycleStart)), reviewId];
            throw new Error(`review_dependency_graph contains a cycle: ${cycle.join(' -> ')}.`);
        }
        if (current === 'visited') {
            return;
        }
        state.set(reviewId, 'visiting');
        for (const dependency of declaration.dependencies[reviewId] || []) {
            visit(dependency, [...path, reviewId]);
        }
        state.set(reviewId, 'visited');
    };
    for (const reviewId of declaration.preparation_order) {
        visit(reviewId, []);
    }
}

export function normalizeReviewDependencyGraphDeclaration(
    value: unknown,
    fieldName = 'review_dependency_graph'
): ReviewDependencyGraphDeclaration {
    if (!isPlainRecord(value)) {
        throw new Error(`${fieldName} must be a JSON object.`);
    }
    const allowedKeys = new Set(['preparation_order', 'dependencies']);
    for (const key of Object.keys(value)) {
        if (!allowedKeys.has(key)) {
            throw new Error(`${fieldName}.${key} is not allowed.`);
        }
    }
    if (!Array.isArray(value.preparation_order)) {
        throw new Error(`${fieldName}.preparation_order must be an array.`);
    }
    if (!isPlainRecord(value.dependencies)) {
        throw new Error(`${fieldName}.dependencies must be a JSON object.`);
    }
    if (value.preparation_order.length > REVIEW_DEPENDENCY_GRAPH_MAX_NODES) {
        throw new Error(`${fieldName}.preparation_order exceeds the ${REVIEW_DEPENDENCY_GRAPH_MAX_NODES}-lane limit.`);
    }

    const preparationOrder = value.preparation_order.map((entry, index) => (
        assertReviewId(entry, `${fieldName}.preparation_order[${index}]`)
    ));
    assertUniqueIds(preparationOrder, `${fieldName}.preparation_order`);
    const declaredNodes = new Set(preparationOrder);
    const dependencies: Record<string, readonly string[]> = {};
    let edgeCount = 0;
    for (const [rawReviewId, rawDependencies] of Object.entries(value.dependencies)) {
        const reviewId = assertReviewId(rawReviewId, `${fieldName}.dependencies key`);
        if (!declaredNodes.has(reviewId)) {
            throw new Error(`${fieldName}.dependencies.${reviewId} is missing from preparation_order.`);
        }
        if (!Array.isArray(rawDependencies)) {
            throw new Error(`${fieldName}.dependencies.${reviewId} must be an array.`);
        }
        const normalizedDependencies = rawDependencies.map((entry, index) => (
            assertReviewId(entry, `${fieldName}.dependencies.${reviewId}[${index}]`)
        ));
        assertUniqueIds(normalizedDependencies, `${fieldName}.dependencies.${reviewId}`);
        for (const dependency of normalizedDependencies) {
            if (dependency === reviewId) {
                throw new Error(`${fieldName} contains a self-edge for review lane '${reviewId}'.`);
            }
            if (!declaredNodes.has(dependency)) {
                throw new Error(
                    `${fieldName}.dependencies.${reviewId} references '${dependency}', which is missing from preparation_order.`
                );
            }
        }
        edgeCount += normalizedDependencies.length;
        dependencies[reviewId] = Object.freeze([...normalizedDependencies]);
    }
    if (edgeCount > REVIEW_DEPENDENCY_GRAPH_MAX_EDGES) {
        throw new Error(`${fieldName} exceeds the ${REVIEW_DEPENDENCY_GRAPH_MAX_EDGES}-edge limit.`);
    }

    const normalized = {
        preparation_order: Object.freeze([...preparationOrder]),
        dependencies: Object.freeze(dependencies)
    } satisfies ReviewDependencyGraphDeclaration;
    assertNoCycle(normalized);

    const rank = new Map(preparationOrder.map((reviewId, index) => [reviewId, index]));
    for (const [reviewId, reviewDependencies] of Object.entries(dependencies)) {
        for (const dependency of reviewDependencies) {
            if ((rank.get(dependency) ?? -1) >= (rank.get(reviewId) ?? -1)) {
                throw new Error(
                    `${fieldName}.preparation_order is ambiguous or contradicts dependency '${dependency}' -> '${reviewId}'.`
                );
            }
        }
    }
    return normalized;
}

export function buildPreparationBatches(
    preparationOrder: readonly string[],
    dependencies: Readonly<Record<string, readonly string[]>>
): string[][] {
    const remaining = new Set(preparationOrder);
    const batches: string[][] = [];
    while (remaining.size > 0) {
        const batch = preparationOrder.filter((reviewId) => (
            remaining.has(reviewId)
            && (dependencies[reviewId] || []).every((dependency) => !remaining.has(dependency))
        ));
        if (batch.length === 0) {
            throw new Error('Compiled review dependency graph contains a cycle; no launchable preparation batch exists.');
        }
        batches.push(batch);
        for (const reviewId of batch) {
            remaining.delete(reviewId);
        }
    }
    return batches;
}

export function getCompiledReviewDependencyGraphViolations(value: unknown): string[] {
    if (!isPlainRecord(value)) {
        return ['Compiled review dependency graph must be a JSON object.'];
    }
    const violations: string[] = [];
    if (value.schema_version !== REVIEW_DEPENDENCY_GRAPH_SCHEMA_VERSION) {
        violations.push('Compiled review dependency graph schema_version must be 1.');
    }
    if (value.source !== 'compatibility_mode' && value.source !== 'profile') {
        violations.push('Compiled review dependency graph source must be compatibility_mode or profile.');
    }
    if (
        value.mode !== LEGACY_REVIEW_EXECUTION_POLICY_MODE
        && !REVIEW_EXECUTION_POLICY_MODES.includes(value.mode as never)
    ) {
        violations.push('Compiled review dependency graph mode is invalid.');
    }
    if (!Array.isArray(value.nodes) || !Array.isArray(value.preparation_order) || !isPlainRecord(value.dependencies)) {
        violations.push('Compiled review dependency graph nodes, preparation_order, and dependencies are required.');
    } else {
        try {
            const normalized = normalizeReviewDependencyGraphDeclaration({
                preparation_order: value.preparation_order,
                dependencies: value.dependencies
            }, 'compiled_review_dependency_graph');
            if (JSON.stringify(value.nodes) !== JSON.stringify(normalized.preparation_order)) {
                violations.push('Compiled review dependency graph nodes must match preparation_order exactly.');
            }
            const expectedBatches = buildPreparationBatches(normalized.preparation_order, normalized.dependencies);
            if (JSON.stringify(value.preparation_batches) !== JSON.stringify(expectedBatches)) {
                violations.push('Compiled review dependency graph preparation_batches do not match the dependency DAG.');
            }
        } catch (error) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
    }
    if (!isPlainRecord(value.full_suite_barrier) || typeof value.full_suite_barrier.enabled !== 'boolean' ||
        !FULL_SUITE_VALIDATION_PLACEMENTS.includes(value.full_suite_barrier.placement as FullSuiteValidationPlacement) ||
        !Array.isArray(value.full_suite_barrier.before_review_ids)) {
        violations.push('Compiled review dependency graph full_suite_barrier is invalid.');
    } else if ((value.full_suite_barrier.before_review_ids as unknown[]).includes('full-suite-validation')) {
        violations.push('Compiled review dependency graph cannot expose full-suite-validation as a review lane.');
    }
    if (!SHA256_PATTERN.test(String(value.graph_sha256 || ''))) {
        violations.push('Compiled review dependency graph graph_sha256 must be a SHA-256 hex string.');
    } else {
        const { graph_sha256: actualHash, ...body } = value;
        const expectedHash = sha256CanonicalJson(body);
        if (actualHash !== expectedHash) {
            violations.push(`Compiled review dependency graph hash mismatch. Expected ${expectedHash}, got ${actualHash}.`);
        }
    }
    return violations;
}
