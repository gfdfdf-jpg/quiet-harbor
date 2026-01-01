import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepCloseoutTimelineSnapshot } from './next-step-doc-closeout-readiness';
import { buildCompletionGateArguments, buildCompletionGateCommand } from './next-step-lifecycle-command-builders';
import {
    resolvePostReviewLifecycleDecisionRouteFromState,
    type PostReviewLifecycleStateOptions
} from './next-step-post-review-routes';
import {
    readDocImpactCloseoutState,
    readProjectMemoryCloseoutState,
    type NextStepProjectMemoryReader
} from './next-step-project-memory-closeout';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildTaskTestCloseoutState, type TaskTestState } from './next-step-task-test-routing';

/** Routes a cycle whose reviews need no further launch through review recovery and the closeout gates. */
export function resolveCloseoutPhaseRoute(
    context: NextStepResolutionContext,
    reviews: Pick<PostReviewLifecycleStateOptions,
        'reviewGateAlreadyPassed' | 'requiredReviewTypes' | 'requiredReviews' | 'reviewPolicyMode' | 'reviewStates'>,
    closeout: {
        taskTests: TaskTestState;
        docImpactGatePassed: boolean;
        completionGatePassed: boolean;
        acceptedDocsOnlyDeltaFiles: string[];
        projectMemory: NextStepProjectMemoryReader;
        timelineSnapshot: NextStepCloseoutTimelineSnapshot;
    }
): NextStepDecisionRoutePayload | null {
    const { repoRoot, cliPrefix, taskId, taskModePath, preflightCommandPath, rulePackCommandPath } = context;
    const { taskTests, projectMemory } = closeout;
    const timeline = {
        fullSuiteValidationEnabled: taskTests.settings.config.enabled && !taskTests.exemption.applies,
        timelineSnapshot: closeout.timelineSnapshot
    };
    const docImpactState = readDocImpactCloseoutState(context, projectMemory, closeout.acceptedDocsOnlyDeltaFiles, timeline);
    return resolvePostReviewLifecycleDecisionRouteFromState({
        ...context,
        ...reviews,
        correctedTestRunPending: taskTests.repair.correctedTestRunPending,
        closeoutState: {
            requiredReviewsGatePassed: reviews.reviewGateAlreadyPassed,
            zeroDiffNoReviewCloseout: taskTests.exemption.zeroDiff,
            docImpactGatePassed: closeout.docImpactGatePassed,
            ...docImpactState,
            ...buildTaskTestCloseoutState(context, taskTests),
            ...readProjectMemoryCloseoutState(context, projectMemory, timeline),
            completionGatePassed: closeout.completionGatePassed,
            completionCommand: buildCompletionGateCommand(repoRoot, cliPrefix, taskId, preflightCommandPath, taskModePath, rulePackCommandPath),
            completionArguments: buildCompletionGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath, rulePackCommandPath)
        }
    });
}
