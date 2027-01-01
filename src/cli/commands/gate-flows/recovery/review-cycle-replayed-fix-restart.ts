import * as path from 'node:path';
import { isPlainRecord } from '../../../../core/records';
import { resolvedRelatedIds } from '../../../../gates/review/review-related-findings';
import { resolveLockedReviewFindingPolicyFromPreflight } from '../../../../gates/review/review-finding-disposition';
import { getReviewRemediationFindingPaths } from '../../../../gates/review-remediation/review-remediation-finding-scope';
import { collectRemediationLaneHistory } from '../../../../gates/review-remediation/review-remediation-scope-review-types';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { iterateRemediationOriginEvidence, resolveRemediationOriginReviewType } from '../../../../gates/review-remediation/review-remediation-origin';
import { runCompileGateCommand, type CompileGateCommandOptions } from '../compile/compile-flow';
import type { RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import { collectRequiredRestartReviewTypes, ensureRestartStepPassed } from './recovery-flow-restart-evidence';
import type { ReviewRestartApproval } from './recovery-flow-review-restart-approval';
import type { ResolvedReplayScope, RestartReviewCycleCommandOptions } from './recovery-flow-types';
import { isPendingPreservedReuseLane, prepareReviewRestartLanes } from './review-cycle-lane-preparation';
import {
    classifyRestartPreflight,
    decideReviewRestart,
    ensureRestartPostPreflightRules,
    resolveRestartPreflight,
    type RestartFixMeasurement
} from './review-cycle-refreshed-preflight';
import {
    readPreflightSha256IfPresent,
    type ConfirmedRemediationScope,
    type DetectedRemediationScope
} from './review-cycle-remediation-scope';
import { publishReviewCycleRestart } from './review-cycle-restart-publication';

/** The task intent the restarted cycle is classified with. */
export interface ReviewRestartIntent {
    taskSummary: string;
    /** Null when the intent stays the one of the previous preflight. */
    update: Record<string, unknown> | null;
    legacyTaskCriteria: string;
}

interface ReplayedFixRestartInput {
    cycle: RecoveryFlowPreflightPipelineOutput;
    /** Empty in the published form of the command, which names no review. */
    reviewType: string;
    reviewTriggerPolicy: DetectedRemediationScope['reviewTriggerPolicy'];
    remediation: ConfirmedRemediationScope;
    replayScope: ResolvedReplayScope;
    intent: ReviewRestartIntent;
    reviewRestartApproval: ReviewRestartApproval;
    /** Where the refreshed preflight is written; by default it replaces the previous one. */
    preflightOutputPath: string;
    /** Binds the optional-skill decisions of the previous cycle to the refreshed preflight and reports what it bound. */
    rebindOptionalSkills: () => Promise<Record<string, unknown> | undefined>;
    compileOptions: Pick<RestartReviewCycleCommandOptions, 'allowPlanDrift' | 'allowPlanDriftReason'
        | 'commandsPath' | 'outputFiltersPath' | 'failTailLines' | 'emitMetrics'>;
    startedAt: number;
}

function resolveFixMeasurement(
    { cycle, reviewType, reviewTriggerPolicy, intent }: Pick<ReplayedFixRestartInput, 'cycle' | 'reviewType' | 'reviewTriggerPolicy' | 'intent'>,
    previousRequiredReviewTypes: string[]
): RestartFixMeasurement {
    const { repoRoot, resolvedTaskId: taskId, previousTaskMode } = cycle;
    return {
        repoRoot,
        taskId,
        // The published form has no --review-type: measure the fix against the review next-step names, the newest
        // failed review with an authenticated baseline, else the newest passed one; with neither every review runs FULL.
        remediationReviewType: reviewType || resolveRemediationOriginReviewType({
            repoRoot, taskId, requiredReviewTypes: previousRequiredReviewTypes
        }) || '',
        profilePolicySnapshot: previousTaskMode.profile_policy_snapshot,
        reviewTriggerPolicy,
        authenticatedTaskCriteria: previousTaskMode.task_summary,
        currentTaskCriteria: intent.legacyTaskCriteria,
        currentTaskIntent: intent.taskSummary
    };
}

/** No startup, preflight or evidence writes until the existing restart policy admits the trial. */
export function canRestartForFollowUpDelta(
    input: Pick<ReplayedFixRestartInput, 'cycle' | 'reviewType' | 'reviewTriggerPolicy' | 'intent' | 'remediation' | 'replayScope'>
): boolean {
    const { cycle, reviewType, remediation, replayScope } = input;
    const { repoRoot, resolvedTaskId: taskId, previousPreflight, resolvedPreflightPath } = cycle;
    const policy = resolveLockedReviewFindingPolicyFromPreflight(previousPreflight.preflight).policy;
    if (!reviewType || !policy.try_follow_up_delta || input.intent.update) return false;
    const { currentChangedFiles, previousChangedFiles } = remediation.scopeBoundary;
    const prior = new Set(previousChangedFiles);
    if (currentChangedFiles.length !== prior.size || currentChangedFiles.some(file => !prior.has(file))) return false;

    const required = collectRequiredRestartReviewTypes(previousPreflight.preflight.required_reviews as Record<string, boolean>);
    const history = collectRemediationLaneHistory({ repoRoot, taskId });
    const decision = decideReviewRestart(resolveFixMeasurement(input, required), remediation, replayScope,
        resolveRestartPreflight(resolvedPreflightPath, previousPreflight, cycle.previousTaskMode));
    const lanes = decision.preliminaryDecision.lane_decisions;
    // A first review can be FULL. An untouched review is provisionally FULL until its reuse is proven.
    if (lanes.some(lane => lane.mode === 'FULL' && history.lanes.has(lane.review_type)
        && !isPendingPreservedReuseLane(lane))) return false;
    const { classification } = decision.decisionOptions;
    if (classification.source !== 'delta' || !classification.delta.scope.membership_unchanged) return false;
    const parent = classification.delta;
    const covered = new Set<string>();
    // The finding belongs to its original receipt. The measured edit determines who reviews it.
    const sources = lanes.filter(lane => lane.mode === 'DELTA' || isPendingPreservedReuseLane(lane))
        .filter(lane => history.lanes.get(lane.review_type)?.details.preflight_sha256 === decision.preflightSha256)
        .map(lane => lane.review_type);
    for (const { baseline: artifact, failed, reviewType: source } of iterateRemediationOriginEvidence({
        repoRoot, taskId, requiredReviewTypes: sources
    })) {
        if (failed) return false;
        const details = history.lanes.get(source)?.details;
        const ref = details?.review_findings_disposition_artifact;
        const resolved = details?.reused_existing_review && isPlainRecord(ref) && typeof ref.artifact_sha256 === 'string'
            ? resolvedRelatedIds(repoRoot, path.dirname(resolvedPreflightPath), taskId, source, ref.artifact_sha256) : null;
        const targets = new Set((parent.lane_deltas?.[source] ?? parent).scope.required_delta_targets);
        for (const finding of artifact.accepted_findings) {
            if (policy.findings[finding.severity] !== 'create_follow_up' || resolved?.has(finding.id)) continue;
            const paths = getReviewRemediationFindingPaths(artifact, finding);
            if (paths && paths.every(file => targets.has(file))) paths.forEach(file => covered.add(file));
        }
    }
    return parent.changed_files.length > 0 && parent.changed_files.every(file => covered.has(file));
}

async function compileReplayedFix({ cycle, preflightOutputPath, compileOptions }: ReplayedFixRestartInput): Promise<void> {
    ensureRestartStepPassed('compile-gate', await runCompileGateCommand({
        allowPlanDrift: compileOptions.allowPlanDrift,
        allowPlanDriftReason: compileOptions.allowPlanDriftReason,
        repoRoot: cycle.repoRoot,
        taskId: cycle.resolvedTaskId,
        taskModePath: cycle.resolvedTaskModePath || undefined,
        preflightPath: preflightOutputPath,
        commandsPath: compileOptions.commandsPath,
        outputFiltersPath: compileOptions.outputFiltersPath,
        failTailLines: compileOptions.failTailLines,
        emitMetrics: compileOptions.emitMetrics
    } as CompileGateCommandOptions));
}

/** Replays preflight and compile for the fixed workspace, then prepares the reviews that fix must repeat. */
export async function runReplayedFixRestart(
    input: ReplayedFixRestartInput
): Promise<{ outputLines: string[]; exitCode: number }> {
    const { cycle, remediation, replayScope, intent, reviewRestartApproval, preflightOutputPath } = input;
    const { emitMetrics } = input.compileOptions;
    const previousRequiredReviewTypes = collectRequiredRestartReviewTypes(
        cycle.previousPreflight.preflight.required_reviews as Record<string, boolean>
    );
    const measurement = resolveFixMeasurement(input, previousRequiredReviewTypes);
    // Classification replaces the preflight at its default path.
    const previousPreflightSha256 = readPreflightSha256IfPresent(cycle.resolvedPreflightPath);
    const classified = classifyRestartPreflight({
        cycle, measurement, previousRequiredReviewTypes, remediation, replayScope,
        outputPath: preflightOutputPath, taskIntent: intent.taskSummary,
        mayBindOriginReview: !reviewRestartApproval.blockingEvent, emitMetrics
    });
    const refreshed = resolveRestartPreflight(preflightOutputPath,
        getPreflightContext(preflightOutputPath, cycle.resolvedTaskId), cycle.previousTaskMode);
    const rulePackReused = ensureRestartPostPreflightRules(cycle, refreshed, classified.boundRulePack, emitMetrics);
    const optionalSkillRebindDetails = await input.rebindOptionalSkills();
    await compileReplayedFix(input);

    const decision = decideReviewRestart(measurement, remediation, replayScope, refreshed);
    const lanes = await prepareReviewRestartLanes({ cycle, refreshed, decision, useStaged: replayScope.useStaged });
    return publishReviewCycleRestart({
        cycle,
        preflight: refreshed,
        previousPreflightSha256,
        currentPreflightSha256: readPreflightSha256IfPresent(preflightOutputPath),
        detectionSource: replayScope.detectionSource,
        scopeBoundary: remediation.scopeBoundary,
        fixClassification: decision.fixClassification,
        classification: decision.decisionOptions.classification,
        lanes,
        refreshPoints: {
            preflight: 'refreshed',
            postPreflightRulePack: rulePackReused ? 'reused_current' : 'reloaded',
            compile: 'rerun'
        },
        message: 'Review remediation cycle restarted after compile gate pass.',
        restartReason: 'failed_review_remediation_cycle',
        nextStep: 'Rerun next-step and follow the current required gate. Prepared review contexts do not authorize a reviewer launch before Navigator permits it.',
        startedAt: input.startedAt,
        replayedFix: {
            ignoredTargets: remediation.ignoredTargets,
            taskIntentUpdate: intent.update,
            reviewedFiles: decision.fullReviewScope,
            reviewTriggerPolicy: input.reviewTriggerPolicy,
            reviewRestartApproval,
            optionalSkillRebindDetails
        }
    });
}
