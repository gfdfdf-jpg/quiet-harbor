import * as path from 'node:path';
import { InvocationGitObservationError } from '../../core/invocation-git-observation';

import { ValidationInspectionRaceError } from '../../core/project-validation-errors';
import { LEGACY_REVIEW_EXECUTION_POLICY_MODE } from '../../core/review-execution-policy';
import { retrySnapshotRead, isSnapshotContention } from '../../gate-runtime/review/concurrent-review-publication-error';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import type { NextStepResult } from './next-step';
import { buildCommand, quoteCommandValue } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { createNextStepEffectPlanner, type NextStepEffectController, type NextStepEffectPlan } from './next-step-effects';
import { inspectInReadSnapshots, type RejectedObservation } from './next-step-invocation';
import { readInspectionFailureFacts } from './next-step-quality-checklist-readiness';
import type { NextStepOptions } from './next-step-resolution-context';
import { buildResult } from './next-step-result-builder';
import { resolveValidationInspectionRefusalRoute, VALIDATION_INSPECTION_RETRY_GATE } from './next-step-validation-routes';
import { resolveBundleRootForNextStep } from './next-step-workflow-guard-config';

function buildObservationRetryRoute(error: Error, kind: RejectedObservation['kind'], command: string): NextStepDecisionRoutePayload {
    return {
        status: 'BLOCKED', nextGate: 'git-observation',
        title: kind === 'git' ? 'Retry the Git observation before continuing.' : 'Retry the workspace observation before continuing.',
        reason: `${error.message} Workspace authority and planned effects were not accepted. `
            + (kind === 'git' ? 'Resolve the reported Git problem or wait for repository inputs to stabilize, then retry next-step.'
                : 'Wait for repository inputs to stabilize, then retry next-step with a fresh inspection.'),
        commands: [buildCommand('Retry next-step', command)]
    };
}

/** Retry only the read plan. Each attempt owns new snapshots and a fresh planner. */
export function inspectNextStepPlan(
    options: NextStepOptions, resolver: (effects: NextStepEffectController) => Parameters<typeof inspectInReadSnapshots>[1]
): { result: NextStepResult; plan: NextStepEffectPlan | null; refused: boolean } {
    let rejected: RejectedObservation;
    try {
        const plan = retrySnapshotRead(() => {
            const effects = createNextStepEffectPlanner();
            let inspected = inspectInReadSnapshots(options, resolver(effects));
            // A neighbour may have completed a commit mid-read. Never publish effects of a rejected plan.
            if ('rejected' in inspected && inspected.rejected.error instanceof InvocationGitObservationError
                && inspected.rejected.error.reason !== 'native-unavailable') {
                const fresh = createNextStepEffectPlanner();
                inspected = inspectInReadSnapshots(options, resolver(fresh));
                return 'rejected' in inspected ? inspected : { result: inspected.result, plan: fresh.pendingPlan(), refused: false };
            }
            return 'rejected' in inspected ? inspected : { result: inspected.result, plan: effects.pendingPlan(), refused: false };
        });
        if (!('rejected' in plan)) return plan;
        rejected = plan.rejected;
    } catch (error) {
        if (!isSnapshotContention(error) || error.message.startsWith('Task timeline snapshot is unavailable: ')) throw error;
        rejected = { error, kind: 'invocation' };
    }
    return { result: buildObservationRefusal(options, rejected), plan: null, refused: true };
}

/** The answer to an invocation whose observations were rejected: it names a retry and states no task fact. */
function buildObservationRefusal(
    options: NextStepOptions,
    { error, kind, inspection }: RejectedObservation
): NextStepResult {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const taskId = assertValidTaskId(options.taskId);
    const display = (value: string): string => value.replace(/\\/gu, '/');
    const cli = display(path.join(resolveBundleRootForNextStep(repoRoot), 'bin', 'garda.js'));
    const command = `node ${quoteCommandValue(cli)} next-step ${quoteCommandValue(taskId)} --repo-root ${quoteCommandValue(display(repoRoot))}`
        + (options.eventsRoot ? ` --events-root ${quoteCommandValue(display(options.eventsRoot))}` : '')
        + (options.reviewsRoot ? ` --reviews-root ${quoteCommandValue(display(options.reviewsRoot))}` : '');
    const subject = kind === 'git' ? 'Git' : 'invocation';
    const unavailable = `Unavailable until ${subject} observations are authenticated.`;
    // This guard has already rejected the invocation. No planned action survives it, even when a fresh read is suggested.
    const route: NextStepDecisionRoutePayload = inspection ? resolveValidationInspectionRefusalRoute({
        taskId, preflightPath: inspection.preflightPath, navigatorCommand: command,
        rejection: error.message + ' Workspace authority and planned effects were not accepted.',
        facts: readInspectionFailureFacts(new ValidationInspectionRaceError(error.message, 'identities', null, inspection.recipeIds),
            repoRoot, taskId, inspection.preflightPath, options.inspectionRetry)
    }) : buildObservationRetryRoute(error, kind, command);
    const result = buildResult({
        taskId, navigatorCommand: command, status: 'BLOCKED', nextGate: route.nextGate,
        title: route.title,
        reason: route.reason,
        commands: route.commands,
        decision: route.decision,
        missingArtifacts: [], presentArtifacts: [],
        fullSuite: { enabled: null, command: null, placement: null, config_path: null,
            config_source: 'unavailable_workflow_config', note: unavailable },
        review: {
            required_reviews: [], review_execution_policy_mode: LEGACY_REVIEW_EXECUTION_POLICY_MODE,
            review_execution_policy_source: 'workflow_config_fallback', review_finding_policy_id: 'unavailable',
            review_finding_policy_source: kind === 'git' ? 'unavailable_git_observation' : 'unavailable_invocation_observation',
            review_finding_policy_actions: { critical: 'unavailable', high: 'unavailable', medium: 'unavailable',
                low: 'unavailable', residual_risk: 'unavailable' },
            launchable_review_types: [], blocked_review_lanes: [], failed_review_type: null,
            next_review_type: null, blocked_review_dependencies: [], ordinary_doc_review_skips: [],
            trust: null, trust_note: unavailable
        },
        auditStatus: 'INCOMPLETE', profile: null, warnings: [unavailable]
    });
    return (inspection ? result.next_gate === VALIDATION_INSPECTION_RETRY_GATE : kind === 'invocation')
        ? { ...result, retryable: true } : result;
}
