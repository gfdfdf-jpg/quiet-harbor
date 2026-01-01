import * as path from 'node:path';

import { ValidationInspectionRaceError } from '../../core/project-validation-errors';
import { LEGACY_REVIEW_EXECUTION_POLICY_MODE } from '../../core/review-execution-policy';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import type { NextStepResult } from './next-step';
import { quoteCommandValue } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { RejectedObservation } from './next-step-invocation';
import { readInspectionFailureFacts } from './next-step-quality-checklist-readiness';
import type { NextStepOptions } from './next-step-resolution-context';
import { buildResult } from './next-step-result-builder';
import { resolveValidationInspectionRefusalRoute, VALIDATION_INSPECTION_RETRY_GATE } from './next-step-validation-routes';
import { resolveBundleRootForNextStep } from './next-step-workflow-guard-config';

/** The answer to an invocation whose observations were rejected: it names a retry and states no task fact. */
export function buildObservationRefusal(
    options: NextStepOptions,
    { error, kind, inspection }: RejectedObservation,
    buildRetryRoute: (error: Error, kind: RejectedObservation['kind'], command: string) => NextStepDecisionRoutePayload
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
    }) : buildRetryRoute(error, kind, command);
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
