import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import {
    resolveCompiledReviewDependencyGraphFromPreflight,
    type CompiledReviewDependencyGraph
} from '../../core/review-dependency-graph';
import {
    LEGACY_REVIEW_EXECUTION_POLICY_MODE,
    resolveEffectiveReviewExecutionPolicyConfigFromWorkflowConfig,
    resolveReviewExecutionPolicyModeFromPreflight,
    type EffectiveReviewExecutionPolicyMode,
    type ResolvedReviewExecutionPolicyConfig
} from '../../core/review-execution-policy';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { selectVerifiedEvents } from '../../gate-runtime/timeline/task-verified-event-index';
import {
    assertEffectiveReviewSnapshotExecutionPolicyBinding,
    getEffectiveReviewSnapshotViolations,
    hasCurrentReviewDependencyGraphContract,
    type EffectiveReviewSnapshot,
    type FrozenReviewExecutionPolicyBinding
} from '../../policy/effective-review-snapshot';
import { readLostPreflightSnapshot } from '../preflight/preflight-restoration';
import { readImmutableOrderedTaskEvents } from '../task-audit/task-audit-summary-lifecycle';
import type { NextStepResolutionContext } from './next-step-resolution-context';

export type ReviewExecutionPolicySource = 'preflight' | 'task_profile' | 'workflow_config' | 'workflow_config_fallback';

interface NextStepReviewPolicy {
    mode: EffectiveReviewExecutionPolicyMode;
    source: ReviewExecutionPolicySource;
}

export function resolveReviewExecutionPolicyForNextStep(
    workflowConfig: Record<string, unknown> | null
): ResolvedReviewExecutionPolicyConfig {
    return resolveEffectiveReviewExecutionPolicyConfigFromWorkflowConfig(
        workflowConfig,
        LEGACY_REVIEW_EXECUTION_POLICY_MODE
    );
}

/** The review policy of this cycle and the dependency graph its preflight, frozen profile and timeline agree on. */
export function resolveNextStepReviewPolicy(
    context: NextStepResolutionContext,
    workflowPolicy: ResolvedReviewExecutionPolicyConfig
): { reviewPolicy: NextStepReviewPolicy; reviewDependencyGraph: CompiledReviewDependencyGraph | null } {
    const { preflight } = context;
    const frozenPolicy = resolveFrozenReviewExecutionPolicyBinding(context.taskMode);
    const reviewPolicy = resolveReviewPolicy(preflight, workflowPolicy, frozenPolicy);
    const frozenGraph = frozenPolicy && preflight?.effective_review_snapshot
        ? assertEffectiveReviewSnapshotExecutionPolicyBinding(
            preflight.effective_review_snapshot as EffectiveReviewSnapshot,
            frozenPolicy
        )
        : null;
    const timelineBoundGraph = resolveTimelineBoundReviewDependencyGraph(context);
    const reviewDependencyGraph = resolveCompiledReviewDependencyGraphFromPreflight(
        preflight,
        reviewPolicy.mode,
        timelineBoundGraph ?? frozenGraph,
        !!frozenPolicy && hasCurrentReviewDependencyGraphContract(frozenPolicy)
    );
    return { reviewPolicy, reviewDependencyGraph };
}

function hasPreflightReviewPolicyMode(preflight: Record<string, unknown> | null): boolean {
    return !!preflight
        && isPlainRecord(preflight.review_execution_policy)
        && Object.prototype.hasOwnProperty.call(preflight.review_execution_policy, 'mode');
}

function resolveReviewPolicy(
    preflight: Record<string, unknown> | null,
    workflowPolicy: ResolvedReviewExecutionPolicyConfig,
    frozenPolicy: FrozenReviewExecutionPolicyBinding | null
): NextStepReviewPolicy {
    const frozenCurrentContract = !!frozenPolicy && (
        Object.prototype.hasOwnProperty.call(frozenPolicy, 'review_dependency_graph')
        || Object.prototype.hasOwnProperty.call(frozenPolicy, 'full_suite_validation')
    );
    if (hasPreflightReviewPolicyMode(preflight)) {
        const mode = resolveReviewExecutionPolicyModeFromPreflight(preflight);
        if (frozenCurrentContract && mode !== frozenPolicy.mode) {
            throw new Error(
                `Preflight review execution policy mode '${mode}' does not match frozen task profile mode '${frozenPolicy.mode}'.`
            );
        }
        return {
            mode,
            source: 'preflight'
        };
    }
    if (!preflight && frozenCurrentContract) {
        return {
            mode: frozenPolicy.mode,
            source: 'task_profile'
        };
    }
    if (frozenCurrentContract) {
        throw new Error(
            'Preflight review execution policy is required by the frozen task profile; refusing live workflow fallback.'
        );
    }
    return {
        mode: workflowPolicy.mode,
        source: workflowPolicy.configured ? 'workflow_config' : 'workflow_config_fallback'
    };
}

function resolveFrozenReviewExecutionPolicyBinding(
    taskMode: Record<string, unknown> | null
): FrozenReviewExecutionPolicyBinding | null {
    const profileSnapshot = isPlainRecord(taskMode?.profile_policy_snapshot)
        ? taskMode.profile_policy_snapshot
        : null;
    return profileSnapshot && isPlainRecord(profileSnapshot.review_execution_policy)
        ? profileSnapshot.review_execution_policy as unknown as FrozenReviewExecutionPolicyBinding
        : null;
}

function resolveTimelineBoundReviewDependencyGraph(
    context: NextStepResolutionContext
): EffectiveReviewSnapshot['review_dependency_graph'] | undefined {
    const { taskId, preflight } = context;
    if (!preflight?.effective_review_snapshot) {
        return undefined;
    }
    const timelinePath = path.join(context.eventsRoot, `${taskId}.jsonl`);
    const indexed = readInvocationVerifiedEventIndex(timelinePath, taskId);
    const timeline = indexed ? selectVerifiedEvents(indexed, ['PREFLIGHT_CLASSIFIED'], { normalized: true, ordered: true })
        : readImmutableOrderedTaskEvents(timelinePath).events;
    let latestPreflightEvent: (typeof timeline)[number] | undefined;
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step:event:1286');
        const event = timeline[index];
        if (String(event.event_type || '').trim().toUpperCase() === 'PREFLIGHT_CLASSIFIED') {
            latestPreflightEvent = event;
            break;
        }
    }
    // The classification wrote its file and was interrupted before its event: no cycle is bound yet, so it runs again.
    if (!latestPreflightEvent) return undefined;
    const eventDetails = isPlainRecord(latestPreflightEvent.details)
        ? latestPreflightEvent.details
        : null;
    const eventSnapshot = eventDetails?.effective_review_snapshot;
    if (!eventSnapshot) {
        throw new Error(
            'Latest PREFLIGHT_CLASSIFIED timeline event is missing the effective review snapshot binding.'
        );
    }
    const preflightSnapshot = preflight.effective_review_snapshot;
    const eventViolations = getEffectiveReviewSnapshotViolations(eventSnapshot);
    const preflightViolations = getEffectiveReviewSnapshotViolations(preflightSnapshot);
    if (eventViolations.length > 0 || preflightViolations.length > 0) {
        throw new Error(
            `Current-cycle effective review snapshot binding is invalid: ${[
                ...eventViolations,
                ...preflightViolations
            ].join('; ')}`
        );
    }
    const eventSnapshotRecord = eventSnapshot as EffectiveReviewSnapshot;
    const preflightSnapshotRecord = preflightSnapshot as EffectiveReviewSnapshot;
    if (eventSnapshotRecord.snapshot_sha256 !== preflightSnapshotRecord.snapshot_sha256) {
        // A real older copy has a valid snapshot hash but not the classified bytes. It is never current: leave the
        // binding unresolved so the lost-preflight recovery (retained snapshot) takes over instead of a dead end.
        // readLostPreflightSnapshot is non-null only when the current bytes differ from the authenticated
        // output_sha256 of the latest PREFLIGHT_CLASSIFIED event and a retained snapshot proves the classification.
        if (readLostPreflightSnapshot(context.repoRoot, taskId, context.preflightPath)) {
            return undefined;
        }
        throw new Error(
            'Preflight effective review snapshot does not match the latest PREFLIGHT_CLASSIFIED timeline binding.'
        );
    }
    return eventSnapshotRecord.review_dependency_graph;
}
