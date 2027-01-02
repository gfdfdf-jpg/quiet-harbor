import * as path from 'node:path';
import { readDependencyTimelineEvents } from '../../cli/commands/gate-review-handlers/result/review-dependency-timeline';
import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { getReviewLifecycleGuard } from '../review/review-lifecycle-guard';
import { describePreparedReviewerLaunch, formatReviewerLaunchDemand } from '../review/reviewer-launch-handoff';
import { submittedOutputDigest } from '../review/review-output-copy';
import { assertReviewTreeStateFresh } from '../review/review-tree-state';
import { attachNextStepCommandExecution, attachReturnedReviewOperation } from './next-step-command-execution';
import { buildCommand, toRepoDisplayPath } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { attachReviewContextExecution, buildReviewContextCommand } from './next-step-lifecycle-command-builders';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import {
    buildCompleteReviewerLaunchCommand,
    buildRecordReviewerInvocationCommand,
    buildRecordReviewerLaunchFailedCommand,
    buildRecordReviewResultCommand,
    resolveReviewedTreeUpstreamReadiness,
    reviewedFilesUnchanged
} from './next-step-review-command-builders';
import { finalizeReviewEvidenceOnlyRestartRoute } from './next-step-review-evidence-only-restart';
import {
    resolveDelegatedReadinessLifecycleRoute,
    resolveReviewerHandoffInputAttemptRecoveryLifecycleRoute,
    resolveReviewerHandoffInputRebuildLifecycleRoute
} from './next-step-review-lifecycle-routes';
import {
    findRecordedReviewerHandoffInputRefusal,
    REVIEWER_HANDOFF_INPUT_ATTEMPT_GATES
} from './next-step-reviewer-handoff-inputs';
import { bindReviewerLaunchCommandExecution, buildReturnedReviewOperation } from './next-step-reviewer-launch-command-binding';
import {
    describeOwnReviewerProvider,
    getCurrentReviewerLaunchArtifactEvidenceForInvocation,
    timelineHasDelegatedReviewInvocationForCurrentContext,
    type CurrentReviewerLaunchArtifactEvidence
} from './next-step-reviewer-launch-evidence';
import { LOST_REVIEW_OUTPUT_ORPHANED_REASON, requireOperatorBeforeAnotherLaunch } from './next-step-reviewer-launch-failures';
import type { NextStepStartupRoute } from './next-step-startup-routing';
import {
    buildEvidenceOnlyRestartCommand,
    prepareReviewerReadiness,
    type ReviewerLaunchLane,
    type ReviewerLaunchRouteOptions
} from './next-step-reviewer-readiness';

export type { ReviewerLaunchLane, ReviewerLaunchRouteOptions } from './next-step-reviewer-readiness';

/** Routes a lane with a current review context through reviewer routing, launch, invocation and result recording. */
export function resolveReviewerLaunchRoute(
    context: NextStepResolutionContext,
    lane: ReviewerLaunchLane,
    options: ReviewerLaunchRouteOptions
): NextStepDecisionRoutePayload | null {
    const { repoRoot, eventsRoot, taskId, preflight, preflightPath, taskModePath } = context;
    const { state, launch } = lane;
    const { reviewType } = state;
    const { attempt, recoverFailedLaunch, readiness } = prepareReviewerReadiness(context, lane, options);
    let route: NextStepDecisionRoutePayload | null = resolveDelegatedReadinessLifecycleRoute(readiness);
    // Never name a launch gate that refused this context's reviewer handoff inputs and would refuse again.
    const routedGate = route?.nextGate || '';
    const refusal = findRecordedReviewerHandoffInputRefusal({
        repoRoot, eventsRoot, taskId, reviewType, contextPath: state.contextPath, gateName: routedGate,
        dependencyOptions: preflight ? { preflightPath, preflightPayload: preflight, taskModePath } : undefined
    });
    if (refusal) {
        return resolveRefusedHandoffInputsRoute(context, lane, options, { gate: routedGate, refusal, recoverFailedLaunch });
    }
    let submitted = false;
    if (launch.reviewOutputPath && ((routedGate === 'record-reviewer-delegation-started'
        && (launch.state === 'prepared' || launch.state === 'delegation_start_recovery'))
        || (routedGate === 'complete-reviewer-launch' && launch.state === 'delegation_started'))) {
        try {
            submitted = Boolean(submittedOutputDigest(repoRoot, launch.reviewOutputPath));
        } catch {
            // A prepared launch cannot record a provider failure. Recover its evidence without inventing a start.
            route = {
                status: 'BLOCKED', nextGate: 'restart-review-cycle',
                title: `Recover the submitted '${reviewType}' review.`,
                reason: 'The submitted report is missing, changed or unreadable. Do not reconstruct it or complete this launch. '
                    + 'If access is temporarily unavailable, restore access and rerun next-step. Otherwise use the recovery command.',
                commands: [recoverFailedLaunch]
            };
        }
    }
    if (route) {
        bindReviewerLaunchCommandExecution({
            route,
            reviewerProvider: describeOwnReviewerProvider(),
            lane: {
                task_id: taskId, preflight_path: context.preflightCommandPath, task_mode_path: taskModePath, review_type: reviewType
            },
            ...attempt
        });
    }
    const finalRoute = requireOperatorBeforeAnotherLaunch(
        finalizeReviewEvidenceOnlyRestartRoute<NextStepDecisionRoutePayload>(
            route, () => options.buildEvidenceOnlyRestartOptions(reviewType)
        ), reviewType, () => readDependencyTimelineEvents(context.taskEventsPath, { fromSnapshot: true })
    );
    // Marked last: the ordinary restart may have replaced the command.
    if (finalRoute?.decision === 'operator') {
        finalRoute.commands.forEach(command => attachNextStepCommandExecution(command, 'operator'));
    }
    if (submitted && finalRoute?.nextGate === 'record-reviewer-delegation-started' && finalRoute.decision !== 'operator') {
        const recovery = { ...recoverFailedLaunch, label: 'Only if the reviewer retracted the report or the original identity is lost' };
        attachNextStepCommandExecution(recovery, 'agent');
        if (launch.state === 'delegation_start_recovery') {
            return { ...finalRoute, commands: [...finalRoute.commands, recovery],
                reason: finalRoute.reason + ' If the report was retracted, use --review-evidence-only instead of restoring the start.' };
        }
        return { ...finalRoute, commands: [...finalRoute.commands, recovery],
            title: `Register the original '${reviewType}' reviewer that submitted this report. Do not launch another reviewer.`,
            reason: 'Use only the identity and invocation from the launch that returned REVIEW_SUBMITTED AWAITING_START. '
                + 'Garda will record the saved report. If retracted or the identity is lost, skip registration and use --review-evidence-only.' };
    }
    return finalRoute && leadWithReviewerLaunch(finalRoute, reviewType, launch, repoRoot);
}

/** A step on the way to a new reviewer says so first, so nobody waits for a decision that is not needed. */
function leadWithReviewerLaunch(
    route: NextStepDecisionRoutePayload, reviewType: string, launch: CurrentReviewerLaunchArtifactEvidence, repoRoot: string
): NextStepDecisionRoutePayload {
    const gate = route.nextGate ?? '';
    if (gate === 'restart-review-cycle' && launch.orphanedReason === LOST_REVIEW_OUTPUT_ORPHANED_REASON) {
        return { ...route, title: `Recover the missing report of the '${reviewType}' reviewer first: pipe the exact original JSON reply to `
            + 'record-review-result with --review-output-stdin instead of --review-output-path, then rerun next-step.' };
    }
    const prepared = gate === 'record-reviewer-delegation-started' && launch.state === 'prepared'
        && launch.path && launch.launchInputArtifactPath
        ? describePreparedReviewerLaunch({
            repoRoot, reviewType, launchArtifactPath: launch.path, launchInputArtifactPath: launch.launchInputArtifactPath
        }) : null;
    if (prepared && route.decision !== 'operator' && route.commands.length) route.commands[0].reviewer_launch = prepared;
    const start = prepared
        ? `Hand it exactly this line: ${prepared.handoff_line} Then run the command below.`
        : ['record-review-routing', 'prepare-reviewer-launch', 'restart-review-cycle'].includes(gate)
            ? 'Run the command below first.' : null;
    return route.decision === 'operator' || !start ? route : {
        ...route, title: `${formatReviewerLaunchDemand(reviewType)} ${start} ${route.title}`
    };
}

interface StartedReview {
    state: ReviewArtifactState;
    launch: CurrentReviewerLaunchArtifactEvidence;
}

interface StartedReviewFinish {
    gate: 'complete-reviewer-launch' | 'record-review-invocation' | 'record-review-result';
    commands: NextStepDecisionRoutePayload['commands'];
}

/** Reviews of the current contexts whose reviewer started and whose result is not recorded yet. */
function findStartedReviews(
    { repoRoot, eventsRoot, taskId }: NextStepResolutionContext, reviewStates: readonly ReviewArtifactState[]
): StartedReview[] {
    return reviewStates.filter(state => state.contextCurrent && !state.reviewFindingsValidationRejected)
        .map(state => ({ state, launch: getCurrentReviewerLaunchArtifactEvidenceForInvocation(repoRoot, eventsRoot, taskId, state,
            launch => completedLaunchHasRecordedResult({ eventsRoot, taskId, reviewType: state.reviewType, launch })) }))
        .filter(({ state, launch }) => launch.path && launch.reviewerIdentity && (
            launch.state === 'delegation_started' || launch.state === 'completion_recovery'
            || (launch.state === 'launched'
                && !completedLaunchHasRecordedResult({ eventsRoot, taskId, reviewType: state.reviewType, launch }))
        ));
}

/** The next step of a started review on its frozen context, or null when a gate would refuse it. */
function resolveStartedReviewFinish(
    context: NextStepResolutionContext, { state, launch }: StartedReview
): StartedReviewFinish | null {
    const { repoRoot, eventsRoot, taskId, cliPrefix, preflight, preflightPath, preflightCommandPath, taskModePath } = context;
    if (!preflight || !launch.path || !launch.reviewerIdentity) return null;
    let gate: StartedReviewFinish['gate'];
    let command: string;
    if ((launch.state === 'delegation_started' || launch.state === 'completion_recovery') && launch.launchInputMode) {
        gate = 'complete-reviewer-launch';
        command = buildCompleteReviewerLaunchCommand({
            cliPrefix, taskId, reviewType: state.reviewType, reviewerIdentity: launch.reviewerIdentity,
            launchArtifactPath: launch.path, launchInputMode: launch.launchInputMode,
            launchInputArtifactPath: launch.launchInputArtifactPath, launchInputSha256: launch.launchInputSha256,
            providerInvocationId: launch.providerInvocationId, controllerInvocationId: launch.controllerInvocationId,
            attestationSource: launch.attestationSource, recordInvocation: true,
            recoverPublicationSha256: launch.state === 'completion_recovery' ? launch.sha256 : null
        });
    } else if (launch.state === 'launched'
        && !completedLaunchHasRecordedResult({ eventsRoot, taskId, reviewType: state.reviewType, launch })) {
        if (!timelineHasDelegatedReviewInvocationForCurrentContext(repoRoot, eventsRoot, taskId, state)) {
            gate = 'record-review-invocation';
            command = buildRecordReviewerInvocationCommand(repoRoot, cliPrefix, taskId, state.reviewType,
                launch.reviewerIdentity, launch.path, taskModePath);
        } else {
            if (!launch.reviewOutputPath || !resolveReviewedTreeUpstreamReadiness({
                repoRoot, taskId, reviewType: state.reviewType,
                reviewContextSha256: readReviewArtifactFileSha256(state.contextPath) || '',
                preflightPath, preflightPayload: preflight, taskModePath
            }).ready) return null;
            gate = 'record-review-result';
            command = buildRecordReviewResultCommand(repoRoot, cliPrefix, taskId, state.reviewType,
                launch.reviewerIdentity, preflightCommandPath, taskModePath, launch.reviewOutputPath);
        }
    } else return null;
    if (getReviewLifecycleGuard(repoRoot, taskId, gate, 'review_phase').status !== 'ALLOW'
        || findRecordedReviewerHandoffInputRefusal({ repoRoot, eventsRoot, taskId, reviewType: state.reviewType,
            contextPath: state.contextPath, gateName: gate,
            dependencyOptions: { preflightPath, preflightPayload: preflight, taskModePath } })) return null;
    try {
        const reviewContext = JSON.parse(readInvocationTextFile(state.contextPath)) as Record<string, unknown>;
        assertReviewTreeStateFresh({ repoRoot, reviewContext, contextPath: state.contextPath, gateName: gate });
    } catch { return null; }
    return {
        gate,
        commands: [
            attachReturnedReviewOperation({ label: 'Finish the started review', command },
                launch.state === 'completion_recovery' ? null : buildReturnedReviewOperation(gate, {
                    lane: { task_id: taskId, preflight_path: preflightCommandPath, task_mode_path: taskModePath, review_type: state.reviewType },
                    launchArtifactPath: toRepoDisplayPath(repoRoot, launch.path), reviewerIdentity: launch.reviewerIdentity, launch
                })),
            ...(launch.state === 'delegation_started' ? [{
                label: 'If the reviewer retracted its report or returned none, record the failed launch',
                command: buildRecordReviewerLaunchFailedCommand({
                    cliPrefix, taskId, reviewType: state.reviewType, reviewerIdentity: launch.reviewerIdentity,
                    launchArtifactPath: launch.path, providerInvocationId: launch.providerInvocationId,
                    controllerInvocationId: launch.controllerInvocationId
                })
            }] : [])
        ]
    };
}

/** Finishes a review that was already running when the review policy changed, before adoption is considered. */
export function resolvePendingPolicyReviewRoute(
    context: NextStepResolutionContext,
    reviewStates: readonly ReviewArtifactState[],
    isPolicyAdoptable: () => boolean
): NextStepStartupRoute | null {
    if (!context.preflight) return null;
    const started = findStartedReviews(context, reviewStates);
    if (!started.length) return null;
    try {
        if (!isPolicyAdoptable()) return null;
    } catch { return null; }
    for (const review of started) {
        const step = resolveStartedReviewFinish(context, review);
        if (!step) continue;
        const finish = {
            title: `Finish the started '${review.state.reviewType}' review.`,
            reason: 'Review policy inputs changed while this reviewer was already working. Finish and record the '
                + 'authenticated result against its unchanged frozen context before asking the operator about adoption. '
                + 'After the result is recorded, the policy change still requires approval or reversion.',
            commands: step.commands
        };
        // Literal gates keep the route visible to the navigator's source route inventory.
        if (step.gate === 'complete-reviewer-launch') return { status: 'BLOCKED', nextGate: 'complete-reviewer-launch', ...finish };
        if (step.gate === 'record-review-invocation') return { status: 'BLOCKED', nextGate: 'record-review-invocation', ...finish };
        return { status: 'BLOCKED', nextGate: 'record-review-result', ...finish };
    }
    return null;
}

/**
 * A review whose reviewer is still working after files outside its scope were added. It qualifies only while every file
 * it was given is unchanged and its own gates still accept its context, so the report cannot rest on changed content.
 */
export function findUnaffectedStartedReview(
    context: NextStepResolutionContext, reviewStates: readonly ReviewArtifactState[]
): (StartedReviewFinish & { reviewType: string }) | null {
    for (const review of findStartedReviews(context, reviewStates)) {
        if (!reviewedFilesUnchanged(context.repoRoot, review.state.contextPath)) continue;
        const step = resolveStartedReviewFinish(context, review);
        if (step) return { ...step, reviewType: review.state.reviewType };
    }
    return null;
}

/** A consumed launch must not be sent back to record-review-result merely because the workspace changed. */
export function completedLaunchHasRecordedResult(options: {
    eventsRoot: string; taskId: string; reviewType: string;
    launch: Pick<CurrentReviewerLaunchArtifactEvidence,
        'state' | 'sha256' | 'reviewContextSha256' | 'reviewerIdentity'>;
}): boolean {
    const { eventsRoot, taskId, reviewType, launch } = options;
    if (launch.state !== 'launched' || !launch.sha256 || !launch.reviewContextSha256 || !launch.reviewerIdentity) return false;
    const invocations = new Map<string, { sequence: number; tree: string }>();
    let recorded = false;
    const inspection = inspectTaskEventFile(path.join(eventsRoot, `${taskId}.jsonl`), taskId, {
        onIntegrityEvent: event => {
            const details = isPlainRecord(event.details) ? event.details : null;
            const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
            const sequence = Number(integrity?.task_sequence);
            const hash = String(integrity?.event_sha256 || '');
            if (event.task_id !== taskId || details?.task_id !== taskId || details.review_type !== reviewType
                || details.reviewer_identity !== launch.reviewerIdentity
                || details.review_context_sha256 !== launch.reviewContextSha256
                || !Number.isInteger(sequence) || !/^[a-f0-9]{64}$/u.test(hash)) return;
            if (event.event_type === 'REVIEWER_INVOCATION_ATTESTED' && event.actor === 'orchestrator'
                && event.outcome === 'INFO' && details.reviewer_launch_artifact_sha256 === launch.sha256
                && /^[a-f0-9]{64}$/u.test(String(details.review_tree_state_sha256 || ''))) {
                invocations.set(hash, { sequence, tree: String(details.review_tree_state_sha256) });
            } else if (event.event_type === 'REVIEW_RECORDED' && event.actor === 'gate' && event.outcome === 'PASS') {
                const provenance = isPlainRecord(details.reviewer_provenance) ? details.reviewer_provenance : null;
                const invocation = invocations.get(String(provenance?.event_sha256 || ''));
                if (invocation && provenance?.task_sequence === invocation.sequence && sequence > invocation.sequence
                    && details.review_tree_state_sha256 === invocation.tree
                    && /^[a-f0-9]{64}$/u.test(String(details.receipt_sha256 || ''))) recorded = true;
            }
        }
    });
    return ['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspection.status) && recorded;
}

/**
 * Replaces a launch gate that would refuse the same handoff inputs again: lost upstream evidence repeats that
 * upstream review, an existing attempt is closed as a failed launch, and an unstarted lane rebuilds its context.
 */
function resolveRefusedHandoffInputsRoute(
    context: NextStepResolutionContext,
    lane: ReviewerLaunchLane,
    options: ReviewerLaunchRouteOptions,
    refused: {
        gate: string;
        refusal: NonNullable<ReturnType<typeof findRecordedReviewerHandoffInputRefusal>>;
        recoverFailedLaunch: ReturnType<typeof buildCommand>;
    }
): NextStepDecisionRoutePayload | null {
    const { refusal } = refused;
    const { reviewType } = lane.state;
    if (typeof refusal !== 'string') {
        const { upstreamReviewType } = refusal;
        return finalizeReviewEvidenceOnlyRestartRoute<NextStepDecisionRoutePayload>({
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: `Recover lost '${upstreamReviewType}' reviewer evidence.`,
            reason: `${refusal.refusal} The upstream launch validator still refuses this evidence. `
                + `Repeat only the '${upstreamReviewType}' review whose evidence was lost.`,
            commands: [buildEvidenceOnlyRestartCommand(
                context, options.taskIntent, upstreamReviewType, 'Recover upstream review evidence'
            )]
        }, () => options.buildEvidenceOnlyRestartOptions(upstreamReviewType));
    }
    const refusedInputs = { reviewType, refusedGate: refused.gate, refusal, reviewerReadinessChain: lane.reviewerReadinessChain };
    return finalizeReviewEvidenceOnlyRestartRoute(
        REVIEWER_HANDOFF_INPUT_ATTEMPT_GATES.includes(refused.gate)
            ? resolveReviewerHandoffInputAttemptRecoveryLifecycleRoute({
                ...refusedInputs,
                recoverFailedLaunchCommand: refused.recoverFailedLaunch
            })
            : resolveReviewerHandoffInputRebuildLifecycleRoute({
                ...refusedInputs,
                buildReviewContextCommand: attachReviewContextExecution(context, reviewType, lane.reviewDepth, buildCommand('Rebuild review context', buildReviewContextCommand(
                    context.repoRoot, context.cliPrefix, context.taskId, reviewType, lane.reviewDepth,
                    context.preflightCommandPath, context.taskModePath
                )))
            }),
        () => options.buildEvidenceOnlyRestartOptions(reviewType)
    );
}
