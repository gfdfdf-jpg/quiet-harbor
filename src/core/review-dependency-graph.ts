import { isPlainRecord } from './records';
import {
    REVIEW_DEPENDENCY_GRAPH_SCHEMA_VERSION,
    assertReviewId,
    assertUniqueIds,
    buildPreparationBatches,
    getCompiledReviewDependencyGraphViolations,
    normalizeReviewDependencyGraphDeclaration,
    sha256CanonicalJson,
    type CompiledReviewDependencyGraph,
    type ReviewDependencyGraphDeclaration,
    type ReviewDependencyGraphFullSuiteBarrier
} from './review-dependency-graph-contract';
import {
    getReviewExecutionDependencies,
    getReviewExecutionPreparationOrder,
    type EffectiveReviewExecutionPolicyMode
} from './review-execution-policy';
import {
    FULL_SUITE_VALIDATION_PLACEMENTS,
    type FullSuiteValidationPlacement
} from './workflow-config';

export {
    REVIEW_DEPENDENCY_GRAPH_MAX_EDGES,
    REVIEW_DEPENDENCY_GRAPH_MAX_NODES,
    REVIEW_DEPENDENCY_GRAPH_SCHEMA_VERSION,
    getCompiledReviewDependencyGraphViolations,
    normalizeReviewDependencyGraphDeclaration,
    type CompiledReviewDependencyGraph,
    type ReviewDependencyGraphDeclaration,
    type ReviewDependencyGraphFullSuiteBarrier
} from './review-dependency-graph-contract';
export {
    isAcceptedReviewTimelineRecord,
    type ReviewDependencyTimelineEventLike
} from './review-dependency-timeline-events';
export {
    getReviewDependencyTimelineOrderViolations,
    isDownstreamReviewPhaseOrderValid,
    type ReviewDependencyTimelineOrderViolation,
    type ReviewDependencyTimelineOrderViolationCode
} from './review-dependency-timeline-order';
export { isEvidenceOnlyPreservedReviewOrderValid } from './review-evidence-only-order-proofs';

export interface CompileReviewDependencyGraphOptions {
    catalogLaneIds: readonly string[];
    activeLaneIds: readonly string[];
    requiredReviewIds: readonly string[];
    mode: EffectiveReviewExecutionPolicyMode;
    declaration?: ReviewDependencyGraphDeclaration | null;
    fullSuiteValidation?: {
        enabled: boolean;
        placement: FullSuiteValidationPlacement;
    };
}

export interface ReviewDependencyReachability {
    seed_review_ids: readonly string[];
    affected_review_ids: readonly string[];
}

export function bindFullSuiteValidationBarrier<
    T extends { enabled: boolean; placement: FullSuiteValidationPlacement }
>(
    config: T,
    dependencyGraph?: CompiledReviewDependencyGraph | null
): T {
    if (!dependencyGraph) {
        return config;
    }
    return {
        ...config,
        enabled: dependencyGraph.full_suite_barrier.enabled,
        placement: dependencyGraph.full_suite_barrier.placement
    };
}

/**
 * Implied graphs say when reviews may start. Only a declared profile graph also
 * says which reviews depend on a re-opened review.
 */
export function reviewDependenciesInvalidateDownstream(dependencyGraph: CompiledReviewDependencyGraph): boolean {
    return dependencyGraph.source === 'profile';
}

/**
 * Expands changed review lanes through the immutable dependency DAG.
 * Dependencies point from a downstream lane to its direct upstream lanes, so
 * invalidation walks the reverse edge direction and returns graph-order output.
 */
export function resolveReviewDependencyDownstreamReachability(
    dependencyGraph: CompiledReviewDependencyGraph,
    seedReviewIds: readonly string[]
): ReviewDependencyReachability {
    const graphViolations = getCompiledReviewDependencyGraphViolations(dependencyGraph);
    if (graphViolations.length > 0) {
        throw new Error(`Cannot resolve review dependency reachability from an invalid graph: ${graphViolations.join('; ')}`);
    }
    const graphNodes = new Set(dependencyGraph.preparation_order);
    const normalizedSeeds = [...new Set(seedReviewIds.map((reviewId) => String(reviewId || '').trim().toLowerCase()))];
    const unknownSeeds = normalizedSeeds.filter((reviewId) => !graphNodes.has(reviewId));
    if (unknownSeeds.length > 0) {
        throw new Error(
            `Cannot resolve review dependency reachability for lanes missing from the frozen graph: ${unknownSeeds.join(', ')}.`
        );
    }

    const affected = new Set(normalizedSeeds);
    let changed = true;
    while (changed) {
        changed = false;
        for (const reviewId of dependencyGraph.preparation_order) {
            if (affected.has(reviewId)) {
                continue;
            }
            if ((dependencyGraph.dependencies[reviewId] || []).some((dependency) => affected.has(dependency))) {
                affected.add(reviewId);
                changed = true;
            }
        }
    }
    return Object.freeze({
        seed_review_ids: Object.freeze(dependencyGraph.preparation_order.filter((reviewId) => normalizedSeeds.includes(reviewId))),
        affected_review_ids: Object.freeze(dependencyGraph.preparation_order.filter((reviewId) => affected.has(reviewId)))
    });
}

function buildCompatibilityPreparationOrder(
    activeLaneIds: readonly string[],
    catalogLaneIds: readonly string[]
): string[] {
    const active = new Set(activeLaneIds);
    const ordered: string[] = [];
    for (const reviewId of getReviewExecutionPreparationOrder()) {
        if (active.has(reviewId)) {
            ordered.push(reviewId);
        }
    }
    for (const reviewId of catalogLaneIds) {
        if (active.has(reviewId) && !ordered.includes(reviewId)) {
            ordered.push(reviewId);
        }
    }
    return ordered;
}

function buildFullSuiteBarrier(
    requiredReviewIds: readonly string[],
    config: CompileReviewDependencyGraphOptions['fullSuiteValidation']
): ReviewDependencyGraphFullSuiteBarrier {
    const enabled = config?.enabled === true;
    const placement = config?.placement || 'after_compile_before_reviews';
    if (!FULL_SUITE_VALIDATION_PLACEMENTS.includes(placement)) {
        throw new Error(`full_suite_validation.placement '${String(placement)}' is not supported.`);
    }
    const beforeReviewIds = !enabled
        ? []
        : placement === 'after_compile_before_reviews'
            ? [...requiredReviewIds]
            : placement === 'before_test_review' && requiredReviewIds.includes('test')
                ? ['test']
                : [];
    return {
        enabled,
        placement,
        before_review_ids: Object.freeze(beforeReviewIds)
    };
}

function assertDeclaredOrderCoversLanes(
    activePreparationOrder: readonly string[],
    activeLaneIds: readonly string[],
    catalogSet: ReadonlySet<string>,
    activeSet: ReadonlySet<string>
): void {
    const orderSet = new Set(activePreparationOrder);
    for (const reviewId of activeLaneIds) {
        if (!orderSet.has(reviewId)) {
            throw new Error(`review_dependency_graph.preparation_order is missing active review lane '${reviewId}'.`);
        }
    }
    for (const reviewId of activePreparationOrder) {
        if (!catalogSet.has(reviewId)) {
            throw new Error(`review_dependency_graph references unknown review lane '${reviewId}'.`);
        }
        if (!activeSet.has(reviewId)) {
            throw new Error(`review_dependency_graph references disabled review lane '${reviewId}'.`);
        }
    }
}

export function compileReviewDependencyGraph(
    options: CompileReviewDependencyGraphOptions
): CompiledReviewDependencyGraph {
    const catalogLaneIds = options.catalogLaneIds.map((reviewId, index) => (
        assertReviewId(reviewId, `catalogLaneIds[${index}]`)
    ));
    const activeLaneIds = options.activeLaneIds.map((reviewId, index) => (
        assertReviewId(reviewId, `activeLaneIds[${index}]`)
    ));
    const requiredReviewIds = options.requiredReviewIds.map((reviewId, index) => (
        assertReviewId(reviewId, `requiredReviewIds[${index}]`)
    ));
    assertUniqueIds(catalogLaneIds, 'catalogLaneIds');
    assertUniqueIds(activeLaneIds, 'activeLaneIds');
    assertUniqueIds(requiredReviewIds, 'requiredReviewIds');
    const catalogSet = new Set(catalogLaneIds);
    const activeSet = new Set(activeLaneIds);
    for (const reviewId of activeLaneIds) {
        if (!catalogSet.has(reviewId)) {
            throw new Error(`Active review lane '${reviewId}' is missing from the catalog.`);
        }
    }
    for (const reviewId of requiredReviewIds) {
        if (!activeSet.has(reviewId)) {
            throw new Error(`Required review lane '${reviewId}' is missing or disabled in the active profile.`);
        }
    }

    const declaration = options.declaration == null
        ? null
        : normalizeReviewDependencyGraphDeclaration(options.declaration);
    const source = declaration ? 'profile' : 'compatibility_mode';
    const activePreparationOrder = declaration
        ? [...declaration.preparation_order]
        : buildCompatibilityPreparationOrder(activeLaneIds, catalogLaneIds);
    if (declaration) {
        assertDeclaredOrderCoversLanes(activePreparationOrder, activeLaneIds, catalogSet, activeSet);
    }

    const requiredSet = new Set(requiredReviewIds);
    const preparationOrder = activePreparationOrder.filter((reviewId) => requiredSet.has(reviewId));
    if (preparationOrder.length !== requiredReviewIds.length) {
        const missing = requiredReviewIds.filter((reviewId) => !preparationOrder.includes(reviewId));
        throw new Error(`Compiled review dependency graph is missing required review lanes: ${missing.join(', ')}.`);
    }
    const requiredReviewRecord = Object.fromEntries(catalogLaneIds.map((reviewId) => [reviewId, requiredSet.has(reviewId)]));
    const dependencies: Record<string, readonly string[]> = {};
    for (const reviewId of preparationOrder) {
        const configuredDependencies = declaration
            ? [...(declaration.dependencies[reviewId] || [])]
            : options.mode === 'strict_sequential'
                ? preparationOrder.slice(0, preparationOrder.indexOf(reviewId))
                : getReviewExecutionDependencies(reviewId, requiredReviewRecord, options.mode);
        const impossibleDependency = configuredDependencies.find((dependency) => !requiredSet.has(dependency));
        if (impossibleDependency) {
            throw new Error(
                `Required review lane '${reviewId}' depends on non-required lane '${impossibleDependency}', so the dependency cannot be satisfied.`
            );
        }
        dependencies[reviewId] = Object.freeze(configuredDependencies);
    }
    const preparationBatches = buildPreparationBatches(preparationOrder, dependencies);
    const body: Omit<CompiledReviewDependencyGraph, 'graph_sha256'> = {
        schema_version: REVIEW_DEPENDENCY_GRAPH_SCHEMA_VERSION,
        source,
        mode: options.mode,
        nodes: Object.freeze([...preparationOrder]),
        preparation_order: Object.freeze([...preparationOrder]),
        dependencies: Object.freeze(dependencies),
        preparation_batches: Object.freeze(preparationBatches.map((batch) => Object.freeze([...batch]))),
        full_suite_barrier: buildFullSuiteBarrier(preparationOrder, options.fullSuiteValidation)
    };
    return Object.freeze({ ...body, graph_sha256: sha256CanonicalJson(body) });
}

export function resolveCompiledReviewDependencyGraphFromPreflight(
    preflightPayload: unknown,
    expectedMode?: EffectiveReviewExecutionPolicyMode,
    expectedGraph?: CompiledReviewDependencyGraph | null,
    requireGraph = false
): CompiledReviewDependencyGraph | null {
    if (!isPlainRecord(preflightPayload)) {
        return null;
    }
    const reviewExecutionPolicy = preflightPayload.review_execution_policy;
    const effectiveReviewSnapshot = preflightPayload.effective_review_snapshot;
    const snapshotGraph = isPlainRecord(effectiveReviewSnapshot)
        ? effectiveReviewSnapshot.review_dependency_graph
        : undefined;
    const hasPreflightGraph = isPlainRecord(reviewExecutionPolicy)
        && Object.prototype.hasOwnProperty.call(reviewExecutionPolicy, 'dependency_graph');
    const hasSnapshotGraph = snapshotGraph !== undefined;
    if (hasPreflightGraph !== hasSnapshotGraph) {
        throw new Error(
            'Preflight review dependency graph must match the immutable effective review snapshot graph presence.'
        );
    }
    if (!hasPreflightGraph) {
        if (expectedGraph || requireGraph) {
            throw new Error('Preflight review dependency graph is required by the frozen task profile policy.');
        }
        return null;
    }
    const dependencyGraph = reviewExecutionPolicy.dependency_graph;
    const violations = getCompiledReviewDependencyGraphViolations(dependencyGraph);
    if (violations.length > 0) {
        throw new Error(`Preflight review dependency graph is invalid: ${violations.join('; ')}`);
    }
    const compiled = dependencyGraph as unknown as CompiledReviewDependencyGraph;
    if (expectedMode && compiled.mode !== expectedMode) {
        throw new Error(
            `Preflight review dependency graph mode '${compiled.mode}' does not match review execution policy mode '${expectedMode}'.`
        );
    }
    if (getCompiledReviewDependencyGraphViolations(snapshotGraph).length > 0 ||
        sha256CanonicalJson(snapshotGraph) !== sha256CanonicalJson(compiled)) {
        throw new Error(
            'Preflight review dependency graph does not match the immutable effective review snapshot graph.'
        );
    }
    if (expectedGraph && sha256CanonicalJson(compiled) !== sha256CanonicalJson(expectedGraph)) {
        throw new Error(
            'Preflight review dependency graph does not match the canonical frozen task profile graph.'
        );
    }
    return compiled;
}
