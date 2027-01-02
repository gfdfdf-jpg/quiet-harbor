import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveGateExecutionPath } from '../../../../gates/isolation/isolation-sandbox';
import {
    buildScopedDiff,
    resolveMetadataPath as resolveScopedDiffMetadataPath,
    resolveOutputPath as resolveScopedDiffOutputPath
} from '../../../../gates/preflight/build-scoped-diff';
import { buildReviewContextPreflightDiffExpectations } from '../../../../gates/review-context/review-context-contract';
import { resolveAuthoritativeReviewValidationObligations } from '../../../../gates/review-context/review-context-coverage';
import { type TokenEconomyConfig } from '../../../../gates/review-context/review-context-token-economy';
import {
    resolveAuthoritativeReviewRemediationDecision,
    type AuthoritativeReviewRemediationDecision,
    type ReviewRemediationLaneDecision,
    type ReviewRemediationReusableReceipt
} from '../../../../gates/review-remediation/review-remediation-recovery-routing';
import { resolveRuntimeReviewerIdentity } from '../../../../gates/review/reviewer-routing';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    readTimelineEventsSummary,
    runBuildReviewContextCommand,
    type BuildReviewContextCommandOptions,
    type BuildReviewContextCommandResult
} from '../../gate-build-handlers';
import {
    bindAuthoritativeRemediationDecisionToPreflight,
    buildAuthenticatedRemediationReviewExecution
} from '../review-context/review-context-flow';
import type { RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import { requireReadyAuthoritativeDecision } from './recovery-flow-runtime-decision';
import { getDependencyBlockReason, isExecutionPrerequisite, isTrustBoundaryPrerequisiteBlock } from './review-cycle-dependency-block';
import type { RestartPreflight, ReviewRestartDecision } from './review-cycle-refreshed-preflight';

interface ReviewLanePreparationInput {
    cycle: RecoveryFlowPreflightPipelineOutput;
    refreshed: RestartPreflight;
    decision: ReviewRestartDecision;
    useStaged: boolean | undefined;
}

/** The context command options every lane of this restart shares, including the rule caches. */
type SharedContextOptions = BuildReviewContextCommandOptions & { repoRoot: string; taskModePath: string | undefined };

interface PreparedReviewLanes {
    preparedResults: BuildReviewContextCommandResult[];
    reusableReceipts: ReviewRemediationReusableReceipt[];
    launchRequiredReviewTypes: string[];
    pendingReviewTypes: string[];
    pendingReason: string | null;
    pendingExecution: boolean;
}

export interface ReviewRestartLanes {
    authoritativeDecision: ReturnType<typeof bindAuthoritativeRemediationDecisionToPreflight>;
    preparedResults: BuildReviewContextCommandResult[];
    launchRequiredReviewTypes: string[];
    pendingReviewTypes: string[];
    pendingReason: string | null;
    contextsRefreshStatus: string;
}

/**
 * The preliminary decision marks a passed, unaffected lane FULL until build-review-context proves its reuse.
 * Only that placeholder may attempt reuse; invalidated, satisfied or otherwise fail-closed lanes stay blocked.
 */
export function isPendingPreservedReuseLane(lane: {
    mode: string; reuse_eligible?: boolean; invalidated?: boolean; satisfied?: boolean; reason_code?: string;
}): boolean {
    return lane.mode === 'FULL' && lane.reuse_eligible === true && lane.invalidated === false
        && lane.satisfied === false && lane.reason_code === 'authoritative_reuse_pending';
}

function readSharedContextOptions({ cycle, refreshed }: ReviewLanePreparationInput): SharedContextOptions {
    const { repoRoot, previousTaskMode } = cycle;
    const tokenEconomyConfigPath = resolveGateExecutionPath(repoRoot, path.join('live', 'config', 'token-economy.json'));
    const tokenEconomyConfigData = fs.existsSync(tokenEconomyConfigPath) && fs.statSync(tokenEconomyConfigPath).isFile()
        ? JSON.parse(fs.readFileSync(tokenEconomyConfigPath, 'utf8')) as TokenEconomyConfig
        : null;
    return {
        repoRoot,
        depth: String(refreshed.effectiveDepth),
        preflightPath: refreshed.path,
        preflightPayload: refreshed.context.preflight,
        taskModePath: String(previousTaskMode.evidence_path || '').trim() || undefined,
        taskModeEvidence: previousTaskMode,
        runtimeReviewerIdentity: resolveRuntimeReviewerIdentity({
            repoRoot,
            taskId: cycle.resolvedTaskId,
            taskModePath: cycle.resolvedTaskModePath,
            taskModeEvidence: previousTaskMode
        }),
        tokenEconomyConfigPath,
        tokenEconomyConfigData,
        ruleContextSectionsCache: new Map(),
        ruleFileContentCache: new Map<string, string>()
    };
}

function readRestartTimeline(cycle: RecoveryFlowPreflightPipelineOutput) {
    return readTimelineEventsSummary(
        gateHelpers.joinOrchestratorPath(cycle.repoRoot, path.join('runtime', 'task-events', `${cycle.resolvedTaskId}.jsonl`))
    );
}

/** The lane's scoped diff metadata, or an empty path when the preflight expects no scoped diff for that review. */
function resolveLaneScopedDiffMetadataPath(repoRoot: string, refreshed: RestartPreflight, reviewType: string): string {
    return buildReviewContextPreflightDiffExpectations(refreshed.context.preflight, reviewType).expectedScopedDiff
        ? resolveScopedDiffMetadataPath('', refreshed.path, reviewType, repoRoot)
        : '';
}

function buildLaneExecution(
    { cycle, decision }: ReviewLanePreparationInput,
    reviewType: string,
    authoritativeDecision: AuthoritativeReviewRemediationDecision
) {
    return buildAuthenticatedRemediationReviewExecution({
        taskId: cycle.resolvedTaskId,
        reviewType,
        preflightSha256: decision.preflightSha256,
        fullReviewScope: decision.fullReviewScope,
        authoritativeDecision,
        authoritativeClassification: decision.decisionOptions.classification,
        persistedDecisionSha256: authoritativeDecision.decision_sha256
    });
}

/** Builds a lane's context, or proves its reuse, under the decision made before any reuse was proven. */
async function prepareReviewLane(
    input: ReviewLanePreparationInput,
    sharedOptions: SharedContextOptions,
    reviewType: string,
    laneDecision: ReviewRemediationLaneDecision | undefined,
    timelineEventsSummary: ReturnType<typeof readTimelineEventsSummary>
): Promise<BuildReviewContextCommandResult> {
    const { refreshed, decision } = input;
    const { repoRoot, taskModePath } = sharedOptions;
    if (!laneDecision) {
        throw new Error(`Authoritative remediation decision is missing required lane '${reviewType}'.`);
    }
    // Fresh contexts would immediately become stale when the pending
    // selected-case execution changes. Preserve reuse probes, but defer
    // new preparation until the shared semantic owner has current GREEN.
    if (!laneDecision.reuse_eligible) {
        for (const semanticLane of decision.requiredReviewBatches.flat()) {
            resolveAuthoritativeReviewValidationObligations({
                repoRoot, reviewType: semanticLane,
                preflight: refreshed.context.preflight,
                preflightPath: refreshed.path,
                taskModePath
            });
        }
    }
    const scopedDiffMetadataPath = resolveLaneScopedDiffMetadataPath(repoRoot, refreshed, reviewType);
    if (scopedDiffMetadataPath) {
        buildScopedDiff({
            reviewType,
            preflightPath: refreshed.path,
            pathsConfigPath: resolveGateExecutionPath(repoRoot, path.join('live', 'config', 'paths.json')),
            outputPath: resolveScopedDiffOutputPath('', refreshed.path, reviewType, repoRoot),
            metadataPath: scopedDiffMetadataPath,
            repoRoot,
            useStaged: input.useStaged
        });
    }
    return runBuildReviewContextCommand({
        ...sharedOptions,
        reviewType,
        scopedDiffMetadataPath,
        timelineEventsSummary,
        reviewReuseAuthority: buildLaneExecution(input, reviewType, decision.preliminaryDecision),
        // A preserved lane still awaiting its reuse proof (the 1.4.4 fail-closed FULL placeholder)
        // must reach build-review-context's reuse validation; every other non-REUSE lane stays blocked.
        reviewReuseBlockedReason: laneDecision.mode === 'REUSE' || isPendingPreservedReuseLane(laneDecision)
            ? undefined : laneDecision.reason
    });
}

function describeLaneReuse(reviewType: string, prepared: BuildReviewContextCommandResult): ReviewRemediationReusableReceipt {
    if (prepared.acceptedReviewEvidenceKind) {
        return {
            review_type: reviewType,
            reuse_status: 'ACCEPTED',
            findings_satisfied: true,
            evidence_kind: prepared.acceptedReviewEvidenceKind,
            reason: prepared.acceptedReviewEvidenceKind === 'REUSED'
                ? 'build-review-context accepted authenticated current-cycle reuse evidence'
                : 'build-review-context accepted fresh authenticated current-cycle review evidence'
        };
    }
    return {
        review_type: reviewType,
        reuse_status: 'REJECTED',
        findings_satisfied: false,
        reason: prepared.outputLines.find((line) => line.startsWith('ReviewReuseReason:'))
            ?.slice('ReviewReuseReason:'.length).trim()
            || 'build-review-context did not accept authenticated satisfied reuse evidence'
    };
}

/** Prepares the dependency batches in order and stops at the first batch an unfinished prerequisite blocks. */
async function prepareReviewBatches(
    input: ReviewLanePreparationInput,
    sharedOptions: SharedContextOptions,
    laneDecisions: ReadonlyMap<string, ReviewRemediationLaneDecision>
): Promise<PreparedReviewLanes> {
    const { requiredReviewBatches } = input.decision;
    const lanes: PreparedReviewLanes = { preparedResults: [], reusableReceipts: [], launchRequiredReviewTypes: [],
        pendingReviewTypes: [], pendingReason: null, pendingExecution: false };
    for (const reviewBatch of requiredReviewBatches) {
        const batchTimeline = readRestartTimeline(input.cycle);
        const batchResults = await Promise.all(reviewBatch.map(async (reviewType) => {
            try {
                const prepared = await prepareReviewLane(input, sharedOptions, reviewType, laneDecisions.get(reviewType), batchTimeline);
                return { reviewType, prepared, dependencyBlockReason: null, error: null };
            } catch (error: unknown) {
                return { reviewType, prepared: null, dependencyBlockReason: getDependencyBlockReason(error, reviewType), error };
            }
        }));
        const unexpectedFailure = batchResults.find((result) => result.error && !result.dependencyBlockReason);
        if (unexpectedFailure) {
            throw unexpectedFailure.error;
        }
        for (const { reviewType, prepared } of batchResults) {
            if (!prepared) continue;
            lanes.preparedResults.push(prepared);
            const receipt = describeLaneReuse(reviewType, prepared);
            lanes.reusableReceipts.push(receipt);
            if (receipt.reuse_status === 'REJECTED') lanes.launchRequiredReviewTypes.push(reviewType);
        }
        const dependencyBlockedResult = batchResults.find((result) => result.dependencyBlockReason);
        if (dependencyBlockedResult) {
            const requiredReviewTypes = requiredReviewBatches.flat();
            lanes.pendingReviewTypes = requiredReviewTypes.slice(requiredReviewTypes.indexOf(dependencyBlockedResult.reviewType));
            lanes.pendingReason = dependencyBlockedResult.dependencyBlockReason;
            lanes.pendingExecution = isExecutionPrerequisite(dependencyBlockedResult.error);
            break;
        }
    }
    return lanes;
}

/** Rebuilds a context that needs a reviewer launch under the final FULL or DELTA contract. */
function rebuildLaunchContext(
    input: ReviewLanePreparationInput,
    sharedOptions: SharedContextOptions,
    reviewType: string,
    authoritativeDecision: AuthoritativeReviewRemediationDecision
): Promise<BuildReviewContextCommandResult> {
    const laneDecision = authoritativeDecision.lane_decisions.find((decision) => decision.review_type === reviewType);
    if (!laneDecision || laneDecision.mode === 'REUSE') {
        throw new Error(
            `Final authoritative remediation decision has no executable FULL/DELTA lane `
            + `'${reviewType}'.`
        );
    }
    const reviewExecution = buildLaneExecution(input, reviewType, authoritativeDecision);
    return runBuildReviewContextCommand({
        ...sharedOptions,
        reviewType,
        scopedDiffMetadataPath: resolveLaneScopedDiffMetadataPath(sharedOptions.repoRoot, input.refreshed, reviewType),
        timelineEventsSummary: readRestartTimeline(input.cycle),
        reviewReuseBlockedReason: laneDecision.reason,
        reviewExecutionContract: reviewExecution.contract,
        reviewExecutionValidationAuthority: reviewExecution.validationAuthority
    });
}

function describeContextsRefreshStatus({ pendingReviewTypes, pendingReason, pendingExecution }: PreparedReviewLanes): string {
    if (pendingReviewTypes.length === 0) return 'prepared_or_reused';
    return isTrustBoundaryPrerequisiteBlock(pendingReason) || pendingExecution
        ? 'partially_prepared_prerequisite_blocked'
        : 'partially_prepared_dependency_blocked';
}

export async function prepareReviewRestartLanes(input: ReviewLanePreparationInput): Promise<ReviewRestartLanes> {
    const { decision } = input;
    const sharedOptions = readSharedContextOptions(input);
    const lanes = await prepareReviewBatches(input, sharedOptions, new Map(
        decision.preliminaryDecision.lane_decisions.map((laneDecision) => [laneDecision.review_type, laneDecision])
    ));
    const authoritativeDecision = bindAuthoritativeRemediationDecisionToPreflight(
        requireReadyAuthoritativeDecision(resolveAuthoritativeReviewRemediationDecision({
            ...decision.decisionOptions,
            reusableReceipts: lanes.reusableReceipts
        })),
        decision.preflightSha256
    );
    const { preparedResults, launchRequiredReviewTypes, pendingReviewTypes, pendingReason } = lanes;
    for (let index = 0; index < preparedResults.length; index += 1) {
        const { reviewType } = preparedResults[index];
        if (!launchRequiredReviewTypes.includes(reviewType)) {
            continue;
        }
        preparedResults[index] = await rebuildLaunchContext(input, sharedOptions, reviewType, authoritativeDecision);
    }
    return { authoritativeDecision, preparedResults, launchRequiredReviewTypes, pendingReviewTypes, pendingReason,
        contextsRefreshStatus: describeContextsRefreshStatus(lanes) };
}
