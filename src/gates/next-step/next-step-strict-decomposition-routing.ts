import * as path from 'node:path';

import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import {
    getStrictDecompositionDecisionEvidence,
    type StrictDecompositionDecisionEvidenceResult
} from '../task-mode/strict-decomposition-decision';
import { transitionStrictDecompositionParentToDecomposed } from './next-step-task-queue-transitions';
import {
    formatStrictDecompositionSplitRoutingViolations,
    hasExplicitLinkedChildTasks,
    resolveStrictDecompositionSplitRoutingState,
    type TaskQueueEntry
} from './next-step-task-queue';
import { resolveStrictDecompositionSplitTerminalRoute } from './next-step-terminal-status-routing';
import {
    buildCommand,
    formatNextStepInlineList,
    formatNextStepInlineValue,
    quoteCommandValue,
    toRepoDisplayPath
} from './next-step-command-formatters';
import { readReviewCycleGuardEvaluation } from './next-step-review-cycle-guard-evaluation';
import { buildClassifyChangeInvocation } from './next-step-lifecycle-command-builders';
import {
    inspectStrictDecompositionWipState,
    suspendStrictDecompositionWipIfRequired
} from './next-step-strict-decomposition-wip';
import {
    createNextStepEffectPlanner,
    type NextStepEffectController
} from './next-step-effects';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import type { NextStepArtifactState, NextStepCommand, NextStepRouteStatus } from './next-step';
import { isTaskQueueDecomposedStatus } from '../../core/task-queue/active-task-state';
import {
    assessStrictDecompositionRecheck,
    readStrictDecompositionPreflightChangedFilesCount,
    type StrictDecompositionFailedReviewState,
    type StrictDecompositionRecheckTrigger
} from '../task-mode/strict-decomposition-recheck';
import { STRICT_DECOMPOSITION_REVIEW_TYPES } from '../task-mode/strict-decomposition-work-package-contract';
import { readSplitWorkspaceWait, waitForSplitOwners } from './next-step-split-workspace';
import { buildAtomicCandidate, type AtomicCandidate } from './next-step-strict-decomposition-atomic-candidate';
import type { StrictDecompositionDecisionRequirement } from './next-step-strict-decomposition-requirement';

export {
    buildStrictDecompositionDecisionRequirement,
    type StrictDecompositionDecisionRequirement
} from './next-step-strict-decomposition-requirement';

export interface NextStepStrictDecompositionRoute {
    status: NextStepRouteStatus;
    nextGate: string | null;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    missingArtifacts?: NextStepArtifactState[];
    presentArtifacts?: NextStepArtifactState[];
    finalReport?: null;
}

interface StrictDecompositionNavigationInputs {
    preflightPath: string;
    eventsRoot: string;
    defaultPreflightPath: boolean;
    defaultEventsRoot: boolean;
}

function toRepoRelativePath(repoRoot: string, absolutePath: string): string {
    return normalizePath(path.relative(path.resolve(repoRoot), path.resolve(repoRoot, absolutePath)));
}

/** Repo-relative preflight path and events root of this navigation, and whether they are the defaults. */
function resolveStrictDecompositionNavigationInputs(repoRoot: string, taskId: string, eventsRoot: string,
    preflightPath: string | null | undefined): StrictDecompositionNavigationInputs {
    const defaultPreflight = toRepoRelativePath(repoRoot, joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-preflight.json`)));
    const defaultEvents = toRepoRelativePath(repoRoot, joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')));
    const preflight = preflightPath ? toRepoRelativePath(repoRoot, preflightPath) : defaultPreflight;
    const events = toRepoRelativePath(repoRoot, eventsRoot);
    const same = (left: string, right: string) => (process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right);
    return { preflightPath: preflight, eventsRoot: events, defaultPreflightPath: same(preflight, defaultPreflight), defaultEventsRoot: same(events, defaultEvents) };
}

function buildStrictDecompositionDecisionCommand(params: {
    cliPrefix: string;
    taskId: string;
    taskProfile: string;
    taskSummary: string;
    riskSignals: string[];
    requiredReviewTypes: string[];
    estimatedChangedFiles?: string;
    inputPaths?: StrictDecompositionNavigationInputs | null;
    candidate?: AtomicCandidate | null;
}): string {
    const parts = [
        `${params.cliPrefix} gate record-strict-decomposition-decision`,
        `--task-id ${quoteCommandValue(params.taskId)}`,
        `--decision ${quoteCommandValue(params.candidate ? 'atomic' : '<atomic|single-cycle|split-required>')}`,
        `--task-profile ${quoteCommandValue(params.taskProfile)}`,
        `--task-summary ${quoteCommandValue(params.taskSummary)}`,
        `--reason ${quoteCommandValue(params.candidate?.reason ?? '<why this decomposition-enabled task is atomic, single-cycle, or must split>')}`,
        `--scope-risk ${quoteCommandValue(`Guarded decomposition prompt required by next-step risk signals: ${params.riskSignals.join(', ')}.`)}`
    ];
    // The gate accepts only the built-in review types; a custom lane stays in review routing, and the recheck
    // compares only built-in types, so naming it here would make the printed command fail.
    const builtInReviewTypes = params.requiredReviewTypes.filter((reviewType) =>
        (STRICT_DECOMPOSITION_REVIEW_TYPES as readonly string[]).includes(reviewType.trim().toLowerCase()));
    const expectedReviewTypes = builtInReviewTypes.length > 0 ? builtInReviewTypes : ['none'];
    for (const reviewType of expectedReviewTypes) {
        parts.push(`--expected-review-type ${quoteCommandValue(reviewType)}`);
    }
    parts.push(`--atomicity-constraint ${quoteCommandValue(params.candidate?.constraint ?? '<constraint or none>')}`);
    const estimatedChangedFiles = params.candidate ? String(params.candidate.fileCount) : params.estimatedChangedFiles;
    parts.push(`--estimated-changed-files ${quoteCommandValue(estimatedChangedFiles ?? '<planned changed-file count>')}`);
    // The decision reads its baseline from the same preflight and timeline as this navigation.
    if (params.inputPaths && !params.inputPaths.defaultPreflightPath) parts.push(`--preflight-path ${quoteCommandValue(params.inputPaths.preflightPath)}`);
    if (params.inputPaths && !params.inputPaths.defaultEventsRoot) parts.push(`--events-root ${quoteCommandValue(params.inputPaths.eventsRoot)}`);
    // The split-only --work-package-contract-path flag is explained in the reason: a bracketed optional
    // tail inside the command made a verbatim run fail with an unexpected positional argument.
    parts.push('--repo-root "."');
    return parts.join(' ');
}

function buildStrictDecompositionEvidenceArtifactState(
    repoRoot: string,
    evidence: StrictDecompositionDecisionEvidenceResult
): NextStepArtifactState {
    return {
        key: 'strict-decomposition-decision',
        path: evidence.evidence_path ? toRepoDisplayPath(repoRoot, evidence.evidence_path) : '<unknown>',
        exists: evidence.evidence_status !== 'EVIDENCE_FILE_MISSING'
    };
}

/**
 * An authenticated split suspends the parent's own lifecycle: its quality checklist is not generated again, so the
 * answers captured with the parent WIP are not replaced and the suspension stays verifiable.
 */
export function hasAuthenticatedStrictSplitDecision(repoRoot: string, taskId: string): boolean {
    const evidence = getStrictDecompositionDecisionEvidence(repoRoot, taskId);
    return evidence.evidence_status === 'PASS' && evidence.decision === 'split-required';
}

/** The failed-review counts of a review-cycle guard read, so next-step reuses the read it already made. */
export function toStrictDecompositionFailedReviewState(
    guardRead: Pick<ReturnType<typeof readReviewCycleGuardEvaluation>, 'evaluation'> | null
): StrictDecompositionFailedReviewState | null {
    return guardRead ? {
        failedNonTestReviewCount: guardRead.evaluation.failed_non_test_review_count,
        maxFailedNonTestReviews: guardRead.evaluation.max_failed_non_test_reviews
    } : null;
}

export function readStrictDecompositionFailedReviewState(
    repoRoot: string,
    eventsRoot: string,
    taskId: string
): StrictDecompositionFailedReviewState {
    return toStrictDecompositionFailedReviewState(readReviewCycleGuardEvaluation(repoRoot, eventsRoot, taskId))!;
}

function buildStrictDecompositionRedecisionRoute(
    params: {
        repoRoot: string;
        taskId: string;
        cliPrefix: string;
        requirement: StrictDecompositionDecisionRequirement;
        requiredReviewTypes: string[];
        baseMissingArtifacts: NextStepArtifactState[];
        basePresentArtifacts: NextStepArtifactState[];
        inputPaths: StrictDecompositionNavigationInputs;
    },
    evidence: StrictDecompositionDecisionEvidenceResult,
    artifactState: NextStepArtifactState,
    recheck: StrictDecompositionRecheckTrigger
): NextStepStrictDecompositionRoute {
    const command = buildStrictDecompositionDecisionCommand({
        cliPrefix: params.cliPrefix,
        taskId: params.taskId,
        taskProfile: params.requirement.taskProfile,
        taskSummary: params.requirement.taskSummary,
        riskSignals: [`recheck:${recheck.kind}`, ...params.requirement.riskSignals],
        requiredReviewTypes: params.requiredReviewTypes,
        estimatedChangedFiles: recheck.currentChangedFiles === null ? undefined : String(recheck.currentChangedFiles),
        inputPaths: params.inputPaths
    });
    return {
        status: 'BLOCKED',
        nextGate: 'record-strict-decomposition-decision',
        title: 'Re-decide decomposition: the recorded decision no longer matches the work.',
        reason:
            `The recorded ${formatNextStepInlineValue(evidence.decision || 'unknown')} decomposition decision no longer holds. ${recheck.detail} `
            + 'Record the decision again before continuing. Choose split-required with --work-package-contract-path when the work no longer fits one review cycle; '
            + 'otherwise record atomic or single-cycle with an --estimated-changed-files that covers the current scope. '
            + 'A file cap from the task card or TASK.md notes still applies: a scope above a soft cap needs --plan-cap-revision with the justification, and a scope above a hard cap can only split.',
        commands: [attachNextStepCommandExecution(buildCommand('Re-record strict decomposition decision', command), 'agent', null)],
        missingArtifacts: params.baseMissingArtifacts,
        presentArtifacts: [...params.basePresentArtifacts, artifactState]
    };
}

export interface StrictDecompositionContinuationOptions {
    repoRoot: string;
    eventsRoot: string;
    taskEntries: Map<string, TaskQueueEntry>;
    taskId: string;
    cliPrefix: string;
    requirement: StrictDecompositionDecisionRequirement;
    requiredReviewTypes: string[];
    baseMissingArtifacts: NextStepArtifactState[];
    basePresentArtifacts: NextStepArtifactState[];
    effects?: NextStepEffectController;
    preflight?: Record<string, unknown> | null;
    currentCandidatePreflight?: Record<string, unknown> | null;
    plannedFiles?: string[];
    preflightPath?: string | null;
    readFailedReviews?: () => StrictDecompositionFailedReviewState | null;
    buildWipPreflightRefresh?: (outputPath: string) => ReturnType<typeof buildClassifyChangeInvocation>;
}

function buildDecisionRequiredRoute(
    params: StrictDecompositionContinuationOptions,
    evidence: StrictDecompositionDecisionEvidenceResult,
    artifactState: NextStepArtifactState,
    inputPaths: StrictDecompositionNavigationInputs
): NextStepStrictDecompositionRoute {
    const candidate = evidence.evidence_status === 'EVIDENCE_FILE_MISSING'
        && !hasExplicitLinkedChildTasks(params.taskEntries, params.taskId)
        ? buildAtomicCandidate(params.currentCandidatePreflight, params.requirement, params.requiredReviewTypes,
            params.plannedFiles ?? [])
        : null;
    return {
        status: 'BLOCKED',
        nextGate: 'record-strict-decomposition-decision',
        title: 'Record guarded decomposition decision before implementation.',
        reason:
            'This task has frozen guarded decomposition enabled and is risky or umbrella-shaped, so next-step requires a current decomposition decision before ordinary classify, compile, review, task test validation, completion, or implementation continuation. ' +
            `Capability provenance: ${formatNextStepInlineValue(params.requirement.taskDecompositionProvenance)}. ` +
            `Evidence status: ${formatNextStepInlineValue(evidence.evidence_status)}. ` +
            `Risk signals: ${formatNextStepInlineList(params.requirement.riskSignals)}. ` +
            (candidate ? 'Run the candidate to accept it, or edit the reason, constraint, or decision. ' : '') +
            'Choose --decision atomic, --decision single-cycle, or --decision split-required explicitly; when choosing split-required, add --work-package-contract-path with the root-cause contract artifact. ' +
            'Atomic and single-cycle are not review waivers, and later scope-budget or review-cycle split latches still override the decision.',
        commands: [
            attachNextStepCommandExecution(buildCommand(
                candidate ? 'Record atomic candidate' : 'Record strict decomposition decision',
                buildStrictDecompositionDecisionCommand({
                    cliPrefix: params.cliPrefix,
                    taskId: params.taskId,
                    taskProfile: params.requirement.taskProfile,
                    taskSummary: params.requirement.taskSummary,
                    riskSignals: params.requirement.riskSignals,
                    requiredReviewTypes: params.requiredReviewTypes,
                    inputPaths,
                    candidate
                })
            ), 'agent', null)
        ],
        missingArtifacts: artifactState.exists
            ? params.baseMissingArtifacts
            : [...params.baseMissingArtifacts, artifactState],
        presentArtifacts: artifactState.exists
            ? [...params.basePresentArtifacts, artifactState]
            : params.basePresentArtifacts
    };
}

function buildWipPreflightRefreshRoute(
    params: StrictDecompositionContinuationOptions,
    artifactState: NextStepArtifactState,
    preflightPath: string
): NextStepStrictDecompositionRoute {
    const outputPath = toRepoDisplayPath(params.repoRoot, preflightPath);
    const refresh = params.buildWipPreflightRefresh?.(outputPath) ?? buildClassifyChangeInvocation({
        repoRoot: params.repoRoot, cliPrefix: params.cliPrefix, taskId: params.taskId,
        taskMode: null, taskModePath: null, taskIntent: params.requirement.taskSummary,
        preflightCommandPath: outputPath, includePlannedScope: false
    });
    const command = buildCommand('Refresh the parent preflight', refresh.command);
    return {
        status: 'BLOCKED',
        nextGate: 'classify-change',
        title: 'Refresh the parent preflight before strict WIP suspension.',
        reason: 'The split requires a readable parent preflight to verify the scope before child links can be added.',
        commands: [refresh.arguments ? attachNextStepCommandExecution(command, 'mechanical', {
            operation_id: 'classify-change', arguments: refresh.arguments
        }) : command],
        presentArtifacts: [...params.basePresentArtifacts, artifactState]
    };
}

type StrictDecompositionWipSuspension = ReturnType<typeof suspendStrictDecompositionWipIfRequired>;

/** Captures parent WIP that is not suspended yet; planned only, unless the effects are being executed. */
function suspendParentWip(
    params: StrictDecompositionContinuationOptions,
    evidence: StrictDecompositionDecisionEvidenceResult,
    wip: Exclude<ReturnType<typeof inspectStrictDecompositionWipState>, { state: 'refresh-preflight' }> | null,
    effects: NextStepEffectController
): StrictDecompositionWipSuspension {
    if (!wip || wip.state === 'none' || wip.state === 'suspended') {
        return { status: 'NOT_REQUIRED', manifest_path: null, manifest_sha256: null, tracked_files: [], untracked_files: [], violations: [] };
    }
    const recapture = wip.state === 'recapture';
    return effects.run<StrictDecompositionWipSuspension>({
        kind: recapture ? 'recapture-strict-decomposition-wip' : 'suspend-strict-decomposition-wip',
        summary: recapture
            ? `Capture and suspend ${params.taskId} parent edits made after its suspended capture, keeping that capture`
            : `Capture and suspend ${params.taskId} strict-decomposition parent WIP`,
        input: {
            task_id: params.taskId,
            preflight_path: toRepoDisplayPath(params.repoRoot, wip.preflightPath),
            decision_evidence_hash: evidence.evidence_hash,
            work_package_contract_sha256: evidence.work_package_contract_sha256,
            proposed_child_task_ids: evidence.proposed_child_task_ids
        },
        preview: () => ({
            status: 'CAPTURED',
            manifest_path: '<planned>',
            manifest_sha256: null,
            tracked_files: [],
            untracked_files: [],
            violations: []
        }),
        execute: () => suspendStrictDecompositionWipIfRequired({
            repoRoot: params.repoRoot,
            taskId: params.taskId,
            evidence,
            preflightPath: wip.preflightPath,
            recapture
        })
    });
}

function buildBlockedWipRoute(
    params: StrictDecompositionContinuationOptions,
    artifactState: NextStepArtifactState,
    wipArtifactState: NextStepArtifactState | null,
    violations: StrictDecompositionWipSuspension['violations']
): NextStepStrictDecompositionRoute {
    return {
        status: 'BLOCKED',
        nextGate: 'strict-decomposition-wip-capture',
        title: 'Suspend parent WIP before strict child execution.',
        reason:
            'A current strict decomposition decision says split-required after parent implementation began, but the parent WIP could not be captured and suspended safely. ' +
            `Capture violations: ${formatNextStepInlineList(violations)}. ` +
            'Do not enter a child task while parent implementation remains in the worktree; repair the reported scope or repository condition and rerun next-step.',
        commands: [],
        missingArtifacts: wipArtifactState
            ? params.baseMissingArtifacts
            : [
                ...params.baseMissingArtifacts,
                { key: 'strict-decomposition-wip', path: '<not-created>', exists: false }
            ],
        presentArtifacts: wipArtifactState
            ? [...params.basePresentArtifacts, artifactState, wipArtifactState]
            : [...params.basePresentArtifacts, artifactState],
        finalReport: null
    };
}

function buildChildRoutingRoute(
    params: StrictDecompositionContinuationOptions,
    evidence: StrictDecompositionDecisionEvidenceResult,
    splitRoutingState: ReturnType<typeof resolveStrictDecompositionSplitRoutingState>,
    presentArtifacts: NextStepArtifactState[]
): NextStepStrictDecompositionRoute {
    const riskSignals = params.requirement.riskSignals.length > 0
        ? formatNextStepInlineList(params.requirement.riskSignals)
        : 'none (the authenticated split-required decision remains authoritative)';
    // Only an untouched queue is materialized; partial hand edits keep their listed violations to repair.
    const materializeCommand = splitRoutingState.linkedChildTaskIds.length === 0
        && splitRoutingState.missingChildTaskIds.length === evidence.proposed_child_task_ids.length
        ? buildCommand('Materialize decomposition child rows',
            `${params.cliPrefix} gate materialize-decomposition-children --task-id ${quoteCommandValue(params.taskId)} --repo-root "."`)
        : null;
    return {
        status: 'BLOCKED',
        nextGate: 'strict-decomposition-split-routing',
        title: 'Strict decomposition split decision is active.',
        reason:
            'A current strict decomposition decision says split-required, so ordinary classify, compile, review, task test validation, completion, and implementation continuation are suppressed. ' +
            `Risk signals: ${riskSignals}. ` +
            `Proposed child tasks: ${formatNextStepInlineList(evidence.proposed_child_task_ids)}. ` +
            `Root-cause work packages: ${formatNextStepInlineList(evidence.work_package_root_cause_areas)}. ` +
            `Preserved finding obligations: ${formatNextStepInlineList(evidence.finding_obligation_ids)}. ` +
            `Linked child tasks: ${formatNextStepInlineList(splitRoutingState.linkedChildTaskIds)}. ` +
            `Child routing is not ready: ${formatStrictDecompositionSplitRoutingViolations(splitRoutingState)}. ` +
            `Create and link parent-derived ${evidence.child_task_profile || 'strict'} child task rows that match the decision artifact before continuing; later scope-budget or review-cycle split latches remain authoritative.` +
            (materializeCommand ? ' The materialize command adds them and the parent provenance note from the decision\'s work-package contract.' : ''),
        commands: materializeCommand ? [materializeCommand] : [],
        missingArtifacts: [],
        presentArtifacts,
        finalReport: null
    };
}

type ParentTransition = ReturnType<typeof transitionStrictDecompositionParentToDecomposed>;

function transitionParentToDecomposed(
    params: StrictDecompositionContinuationOptions,
    evidence: StrictDecompositionDecisionEvidenceResult,
    effects: NextStepEffectController
): ParentTransition {
    return effects.run({
        kind: 'transition-strict-decomposition-parent-to-decomposed',
        summary: `Transition ${params.taskId} to DECOMPOSED after strict WIP suspension`,
        input: {
            task_id: params.taskId,
            decision_evidence_hash: evidence.evidence_hash,
            proposed_child_task_ids: evidence.proposed_child_task_ids,
            child_task_profile: evidence.child_task_profile
        },
        preview: () => ({
            outcome: 'updated',
            error_message: null
        } as ParentTransition),
        execute: () => transitionStrictDecompositionParentToDecomposed({
            repoRoot: params.repoRoot,
            eventsRoot: params.eventsRoot,
            taskId: params.taskId,
            proposedChildTaskIds: evidence.proposed_child_task_ids,
            expectedChildProfile: evidence.child_task_profile || 'strict'
        })
    });
}

/** The recorded split: suspend the parent WIP, require the linked child rows, then hand over to the child. */
function resolveSplitRequiredRoute(
    params: StrictDecompositionContinuationOptions,
    evidence: StrictDecompositionDecisionEvidenceResult,
    artifactState: NextStepArtifactState,
    effects: NextStepEffectController
): NextStepStrictDecompositionRoute {
    // Explicit child links protect child WIP regardless of an edited or legacy parent status.
    const parentHasLinkedChildren = hasExplicitLinkedChildTasks(params.taskEntries, params.taskId);
    const parentDecomposed = isTaskQueueDecomposedStatus(params.taskEntries.get(params.taskId)?.status ?? null);
    // Inspection plans a capture only while the parent may hold unsuspended WIP, so a split decided before
    // implementation or a verified suspended parent reaches its split route (and its materialize command) directly.
    // Parent edits made after a suspended capture get a guarded recapture that keeps the previous capture.
    const wip = parentHasLinkedChildren ? null : inspectStrictDecompositionWipState({
        repoRoot: params.repoRoot, taskId: params.taskId, evidence, preflightPath: params.preflightPath });
    if (wip?.state === 'refresh-preflight') {
        return buildWipPreflightRefreshRoute(params, artifactState, wip.preflightPath);
    }
    if (wip?.state === 'capture' || wip?.state === 'recapture') {
        const wait = readSplitWorkspaceWait({ repoRoot: params.repoRoot, taskId: params.taskId, preflightPath: wip.preflightPath });
        if (wait) return wait;
    }
    const wipSuspension = suspendParentWip(params, evidence, wip, effects);
    const wipArtifactState = wipSuspension.manifest_path
        ? {
            key: 'strict-decomposition-wip',
            path: toRepoDisplayPath(params.repoRoot, wipSuspension.manifest_path),
            exists: true
        }
        : null;
    if (wipSuspension.status === 'BLOCKED') {
        const wait = waitForSplitOwners(params, wipSuspension.outside_files);
        if (wait) return wait;
        return buildBlockedWipRoute(params, artifactState, wipArtifactState, wipSuspension.violations);
    }

    const splitRoutingState = resolveStrictDecompositionSplitRoutingState(
        params.taskEntries,
        params.taskId,
        evidence.proposed_child_task_ids,
        evidence.child_task_profile || 'strict'
    );
    const presentArtifacts = [
        ...params.basePresentArtifacts,
        artifactState,
        ...(wipArtifactState ? [wipArtifactState] : [])
    ];
    if (!splitRoutingState.ready) return buildChildRoutingRoute(params, evidence, splitRoutingState, presentArtifacts);

    const syncResult = parentDecomposed ? {
        outcome: 'already_synced', error_message: null
    } as ParentTransition : transitionParentToDecomposed(params, evidence, effects);
    const strictSplitRoute = resolveStrictDecompositionSplitTerminalRoute({
        taskId: params.taskId,
        childProfile: evidence.child_task_profile || 'strict',
        transitionResult: {
            outcome: syncResult.outcome,
            errorMessage: syncResult.error_message
        },
        childRoute: splitRoutingState.childRoute,
        continueChildCommand: splitRoutingState.childRoute
            ? buildCommand(
                'Continue child task',
                `${params.cliPrefix} next-step "${splitRoutingState.childRoute.taskId}" --repo-root "."`
            )
            : null
    });
    return {
        status: strictSplitRoute.status,
        nextGate: strictSplitRoute.nextGate,
        title: strictSplitRoute.title,
        reason: strictSplitRoute.reason,
        commands: strictSplitRoute.commands,
        missingArtifacts: [],
        presentArtifacts,
        finalReport: null
    };
}

export function resolveStrictDecompositionContinuationRoute(
    params: StrictDecompositionContinuationOptions
): NextStepStrictDecompositionRoute | null {
    const inputPaths = resolveStrictDecompositionNavigationInputs(params.repoRoot, params.taskId, params.eventsRoot, params.preflightPath);
    const effects = params.effects ?? createNextStepEffectPlanner();
    const evidence = getStrictDecompositionDecisionEvidence(
        params.repoRoot,
        params.taskId,
        '',
        params.requirement.taskSummary,
        params.requirement.taskProfile,
        params.requirement.splitTaskSummary
    );
    const artifactState = buildStrictDecompositionEvidenceArtifactState(params.repoRoot, evidence);
    const recheck = evidence.evidence_status === 'PASS' && evidence.decision !== 'split-required'
        && params.requirement.decompositionEnabled === true
        ? assessStrictDecompositionRecheck({
            estimatedChangedFiles: evidence.estimated_changed_files,
            planFileCap: evidence.plan_file_cap,
            baseline: evidence.recheck_baseline,
            currentChangedFiles: readStrictDecompositionPreflightChangedFilesCount(params.preflight ?? null),
            readFailedReviews: params.readFailedReviews
                ?? (() => readStrictDecompositionFailedReviewState(params.repoRoot, params.eventsRoot, params.taskId)),
            recordedReviewTypes: evidence.expected_review_types,
            requiredReviewTypes: params.requiredReviewTypes,
            navigationInputs: inputPaths
        })
        : null;
    if (recheck) {
        return buildStrictDecompositionRedecisionRoute({ ...params, inputPaths }, evidence, artifactState, recheck);
    }
    if (!params.requirement.required && (
        evidence.evidence_status !== 'PASS'
        || evidence.decision !== 'split-required'
    )) {
        return null;
    }
    if (evidence.evidence_status !== 'PASS') {
        return buildDecisionRequiredRoute(params, evidence, artifactState, inputPaths);
    }
    return evidence.decision === 'split-required'
        ? resolveSplitRequiredRoute(params, evidence, artifactState, effects)
        : null;
}
