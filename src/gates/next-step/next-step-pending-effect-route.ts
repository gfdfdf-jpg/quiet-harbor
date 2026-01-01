import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand, quoteCommandValue, toRepoDisplayPath } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import type { NextStepResolutionContext } from './next-step-resolution-context';

/** The route that executes the effects planned so far, or null when none is pending. */
export function buildPendingNextStepEffectRoute(
    { repoRoot, eventsRoot, reviewsRoot, taskId, cliPrefix }: NextStepResolutionContext,
    effects: NextStepEffectController
): NextStepDecisionRoutePayload | null {
    const plan = effects.pendingPlan();
    if (!plan) {
        return null;
    }
    const summaries = plan.effects.map((effect) => effect.summary);
    const command = [
        `${cliPrefix} gate next-step`,
        `--task-id ${quoteCommandValue(taskId)}`,
        '--execute-effects',
        `--effect-plan-sha256 ${quoteCommandValue(plan.plan_sha256)}`,
        `--events-root ${quoteCommandValue(toRepoDisplayPath(repoRoot, eventsRoot))}`,
        `--reviews-root ${quoteCommandValue(toRepoDisplayPath(repoRoot, reviewsRoot))}`,
        '--repo-root "."'
    ].join(' ');
    return {
        status: 'BLOCKED',
        nextGate: 'next-step-effect',
        title: 'Execute the guarded next-step effect plan.',
        reason:
            'Next-step inspection is side-effect free. The authenticated state requires explicit effect execution before routing can continue. ' +
            `Plan ${plan.plan_sha256} contains ${plan.effects.length} ordered effect(s): ${summaries.join('; ')}.`,
        commands: [attachNextStepCommandExecution(buildCommand('Execute next-step effects', command), 'mechanical', {
            operation_id: 'execute-next-step-effects',
            arguments: {
                task_id: taskId,
                plan_sha256: plan.plan_sha256,
                effect_kinds: plan.effects.map((effect) => effect.kind)
            }
        })]
    };
}
