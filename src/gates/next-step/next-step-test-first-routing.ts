import { readRecipeExpectedRedPreparation, readRetainedRecipeExpectedRedRejection } from '../test-first/expected-red-recipe-evidence';

import {
    fileSha256,
    normalizePath
} from '../shared/helpers';
import {
    hasTestFirstExpectedRedDeclaration,
    TEST_FIRST_EXPECTED_RED_MARKER
} from '../test-first/test-first-declaration';
import { inspectRecipeExpectedRedRoute } from '../project-validation/focused';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { resolveAuthoritativeReviewValidationObligations } from '../review-context/review-context-coverage';
import { resolveValidationSemanticReviewLanes, type EffectiveReviewSnapshot } from '../../policy/effective-review-snapshot';
import { buildCommand, buildGatePathCommandParts, quoteCommandValue } from './next-step-command-formatters';
import type { NextStepCommand } from './next-step';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { TaskQueueEntry } from './next-step-task-queue';
import { describeExpectedRedVerdict, ExpectedRedEvidenceError, EXPECTED_RED_RECOVERY, readExpectedRedPreparation, readExpectedRedVerdict, taskRequiresExpectedRed,
    type ExpectedRedRun, type ExpectedRedVerdict } from '../test-first/expected-red-evidence';
import { readCoherentRedCheckpoint, readCoherentRedCompletionReadiness } from '../../cli/commands/gate-flows/recovery/recovery-flow-validation-checkpoint';
import { buildRecordedTaskCommand, EXACT_RECORDED_COMMAND_GUIDANCE, resolveCoherentRecoveryAuthorityRoute,
    resolveUsedUpRecipeRoute, type RecordedTaskInvocation, type ValidationPreflightRefresh } from './next-step-validation-routes';
import { validationDigest } from '../../core/project-validation-identity';
import { readValidationEventSnapshot } from '../project-validation/attempt-evidence';
import { readValidationRecipeRuns } from '../project-validation/recipe-runs';
import { latestFilterResults, omitsNamedCase } from '../review/native-case-command-filter';
import { intermediateSourcePathKey, isIntermediateSelection } from '../../core/intermediate-selected-cases';


export interface NextStepTestFirstExpectedFailureRoute {
    nextGate: 'test-first-expected-failure' | 'implementation' | 'restart-coherent-cycle' | 'compile-gate'
        | 'project-validation-evidence' | 'classify-change';
    title: string;
    reason: string;
    commands: NextStepCommand[];
    /** Set only for a marked operator decision (a typed authority rejection of the prepared recovery). */
    decision?: 'operator';
}

export interface TestFirstExpectedFailureRouteOptions {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    taskEntry: TaskQueueEntry | null;
    preflight: Record<string, unknown> | null;
    preflightPath: string;
    preflightCommandPath: string;
    rulePackCommandPath?: string | null;
    cliPrefix: string;
    workspaceReady: boolean;
    currentChangedFiles?: readonly string[] | null;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
    /** The navigator's same-path preflight refresh; a coherent recovery binds an audited readmission through it. */
    refreshPreflight?: ValidationPreflightRefresh;
}

function normalizeFileList(values: readonly unknown[]): string[] {
    return [...new Set(
        values
            .map((entry) => normalizePath(String(entry || '').trim()).replace(/^\.\/?/u, ''))
            .filter(Boolean)
    )].sort();
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

type CaseRef = { source: string; case_id: string };

const recordedByGate = (event: object): boolean => (event as { actor?: unknown }).actor === 'gate';

function coversCases(invocation: RecordedTaskInvocation, cases: readonly CaseRef[]): boolean {
    return cases.every(required => invocation.cases.some(claim => claim.case_id === required.case_id
        && intermediateSourcePathKey(claim.source) === intermediateSourcePathKey(required.source)));
}

function invocationOf(red: ExpectedRedRun): RecordedTaskInvocation {
    const reports = red.execution.report_evidence?.declarations;
    return { command: red.command, commandSource: red.commandSource, cases: red.cases, ...(reports ? { reports } : {}) };
}

function readVerdict(repoRoot: string, taskId: string, preflightPath: string): ExpectedRedVerdict | null {
    try { return readExpectedRedVerdict({ repoRoot, taskId, preflightPath, preflightSha256: fileSha256(preflightPath) }); }
    catch { return null; } // Unreadable evidence keeps the placeholder and the existing gate routes.
}

/** The exact --command, --command-source and --selected-case claims of every RED the verdict retains. */
export function readRetainedRedInvocations(repoRoot: string, taskId: string, preflightPath: string): RecordedTaskInvocation[] | null {
    const verdict = readVerdict(repoRoot, taskId, preflightPath);
    const reds = !verdict || verdict.state === 'missing' ? [] : verdict.state === 'stale' ? [verdict.red] : verdict.reds;
    return reds.length ? reds.map(invocationOf) : null;
}

/**
 * The recorded invocation for selected checklist cases: the retained RED when a GREEN is pending and one RED covers
 * them (its GREEN must repeat that command), otherwise the latest gate-recorded attempt of this task-mode cycle whose own
 * claims cover every case. Null when none does, or the timeline cannot be read: the placeholder route stays.
 */
export function readRecordedCaseInvocation(repoRoot: string, taskId: string, preflightPath: string,
    cases: readonly CaseRef[]): RecordedTaskInvocation | null {
    if (!cases.length) return null;
    try {
        if (taskRequiresExpectedRed(repoRoot, taskId)) {
            const verdict = readVerdict(repoRoot, taskId, preflightPath);
            if (verdict?.state === 'needs-green') {
                const red = verdict.reds.map(invocationOf).find(item => coversCases(item, cases));
                if (red) return red;
            }
        }
        const events = readValidationEventSnapshot(repoRoot, taskId).events;
        const entry = events.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
        const cycle = events.slice(entry + 1);
        const results = latestFilterResults(repoRoot, cycle);
        for (const event of cycle.reverse()) {
            const details = event.details;
            const selection = details?.selected_case_selection;
            if (event.event_type !== 'INTERMEDIATE_COMMAND_STARTED' || !recordedByGate(event) || details?.command_source === 'typecheck'
                || typeof details?.command !== 'string' || typeof details.command_source !== 'string'
                || !isIntermediateSelection(selection)) continue;
            const invocation = { command: details.command, commandSource: details.command_source, cases: selection.cases };
            if (!coversCases(invocation, cases)) continue;
            const titles = results(details.command);
            if (titles && cases.some(item => omitsNamedCase(selection, details.command, item.source, item.case_id, selection.cases, titles))) continue;
            return invocation;
        }
        return null;
    } catch { return null; }
}

function greenCommands(reds: readonly ExpectedRedRun[], cliPrefix: string, taskId: string, preflightCommandPath: string,
    label: string): NextStepCommand[] {
    return reds.map(red => buildCommand(label, buildRecordedTaskCommand(cliPrefix, taskId, preflightCommandPath, invocationOf(red))));
}

/**
 * The ready-to-run GREEN of every RED still waiting for one: its exact command, source and selected cases, with no
 * --expect-failure. Null when the verdict cannot be read or no RED waits for GREEN, so the caller keeps its placeholder.
 */
export function buildRetainedRedGreenCommands(repoRoot: string, taskId: string, preflightPath: string, cliPrefix: string,
    preflightCommandPath: string, label: string): NextStepCommand[] | null {
    const verdict = readVerdict(repoRoot, taskId, preflightPath);
    return verdict?.state === 'needs-green' ? greenCommands(verdict.reds, cliPrefix, taskId, preflightCommandPath, label) : null;
}

/** The fresh RED of a RED whose test bytes changed: the same exact command, with --expect-failure. */
function buildFreshRedCommand(red: ExpectedRedRun, cliPrefix: string, taskId: string, preflightCommandPath: string): NextStepCommand {
    return buildCommand('Record a fresh RED with the same command', buildRecordedTaskCommand(cliPrefix, taskId, preflightCommandPath,
        invocationOf(red)).replace(/ --repo-root "\."$/u, ' --expect-failure --repo-root "."'));
}

/** The fresh RED command when the RED test bytes changed; empty otherwise. */
export function buildStaleRedCommands(repoRoot: string, taskId: string, preflightPath: string, cliPrefix: string,
    preflightCommandPath: string): NextStepCommand[] {
    const verdict = readVerdict(repoRoot, taskId, preflightPath);
    return verdict?.state === 'stale' ? [buildFreshRedCommand(verdict.red, cliPrefix, taskId, preflightCommandPath)] : [];
}

/** A retained RED that a review of the current changes would reject: the GREEN it still needs, or a fresh RED. */
export function resolveRetainedRedReviewRoute(context: NextStepResolutionContext): NextStepDecisionRoutePayload | null {
    const { repoRoot, taskId, cliPrefix, preflight, preflightPath, preflightCommandPath, taskModePath } = context;
    if (!preflight || !taskRequiresExpectedRed(repoRoot, taskId)) return null;
    try {
        // Lane resolution can throw too (no capable code/test lane); like other non-RED
        // errors it must reach the existing gate routes instead of crashing the navigator.
        const semanticLane = resolveValidationSemanticReviewLanes(
            preflight.effective_review_snapshot as EffectiveReviewSnapshot)[0];
        if (semanticLane) {
            resolveAuthoritativeReviewValidationObligations({ repoRoot, preflight, preflightPath,
                taskModePath, reviewType: semanticLane });
        }
    } catch (error) {
        // Non-RED validation errors retain their existing gate recovery routes.
        if (!(error instanceof ExpectedRedEvidenceError)) return null;
        const green = error.needsGreen ? buildRetainedRedGreenCommands(repoRoot, taskId, preflightPath, cliPrefix,
            preflightCommandPath, 'Record current task GREEN') : null;
        return {
            status: 'BLOCKED', nextGate: error.needsGreen ? 'run-intermediate-command' : 'test-first-expected-red-stale',
            title: error.needsGreen ? 'Record current GREEN before reviewing the retained RED.'
                : 'Retained expected-RED cannot support review; choose how to continue.',
            reason: error.message + (green ? ` ${EXACT_RECORDED_COMMAND_GUIDANCE}` : ''),
            commands: green ?? (error.needsGreen ? [buildCommand('Record current task GREEN',
                `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(taskId)}`
                + ' --command-source targeted-test --command "<task-test-command>"'
                + ` --preflight-path ${quoteCommandValue(preflightCommandPath)} --repo-root "."`)] : buildStaleRedCommands(repoRoot, taskId, preflightPath, cliPrefix, preflightCommandPath))
        };
    }
    return null;
}

function hasCurrentRecipeRed(options: TestFirstExpectedFailureRouteOptions): boolean {
    try { return readRecipeExpectedRedPreparation(options).length > 0; }
    catch { return false; } // Unreadable recipe evidence proves no RED; the routes below ask for one.
}

/** The step a prepared coherent transition needs next, or null when only a missing RED can still hold it back. */
function resolvePendingCoherentRoute(
    options: TestFirstExpectedFailureRouteOptions,
    pending: NonNullable<ReturnType<typeof readCoherentRedCheckpoint>>
): NextStepTestFirstExpectedFailureRoute | null {
    const readiness = readCoherentRedCompletionReadiness(options.repoRoot, options.taskId, pending,
        options.workspaceSnapshotRequest);
    if (!readiness.ready && readiness.authorityIssue) {
        const route = resolveCoherentRecoveryAuthorityRoute({ reason: readiness.reason,
            authorityIssue: readiness.authorityIssue, implementationStarted: readiness.implementationStarted === true,
            cliPrefix: options.cliPrefix, refreshPreflight: options.refreshPreflight });
        return { nextGate: route.nextGate,
            title: route.title, reason: route.reason, commands: route.commands ?? [],
            ...(route.decision === 'operator' ? { decision: 'operator' as const } : {}) };
    }
    if (readiness.ready) return { nextGate: 'restart-coherent-cycle', title: 'Finalize the prepared coherent transition.',
        reason: readiness.reason + ' Resume the existing checkpoint; do not enter another task mode.',
        commands: [buildCommand('Finalize prepared coherent recovery', `${options.cliPrefix} gate restart-coherent-cycle`
            + ` --task-id ${quoteCommandValue(options.taskId)}`
            + (pending.record.request.plannedChangedFiles ? ` --resume-pending-scope ${quoteCommandValue(validationDigest(pending.record.request))}`
            : (typeof pending.record.request.taskModePath === 'string'
                ? ` --task-mode-path ${quoteCommandValue(pending.record.request.taskModePath)}` : '')
            + (typeof pending.record.request.preflightPath === 'string'
                ? ` --preflight-path ${quoteCommandValue(pending.record.request.preflightPath)}` : '')
            + (typeof pending.record.request.preflightOutputPath === 'string'
                ? ` --preflight-output-path ${quoteCommandValue(pending.record.request.preflightOutputPath)}` : ''))
            + ' --repo-root "."')] };
    if (readiness.compileRequired) return { nextGate: 'compile-gate',
        title: 'Compile the prepared transition with its retained output filters.', reason: readiness.reason,
        commands: [buildCommand('Run retained coherent compile', `${options.cliPrefix} gate compile-gate`
            + ` --task-id ${quoteCommandValue(options.taskId)}`
            + ` ${buildGatePathCommandParts({ task_mode_path: pending.record.task_mode_path,
                preflight_path: options.preflightCommandPath, rule_pack_path: options.rulePackCommandPath }).join(' ')}`
            + ` --output-filters-path ${quoteCommandValue(readiness.compileRequired.outputFiltersPath)}`
            + ' --repo-root "."')] };
    return null;
}

/** The stop for a declared RED that a prepared coherent transition does not have. */
function resolveMissingCoherentRedStop(
    options: TestFirstExpectedFailureRouteOptions
): NextStepTestFirstExpectedFailureRoute | null {
    if (!hasTestFirstExpectedRedDeclaration(options.taskEntry)) return null;
    const red = readExpectedRedPreparation({ repoRoot: options.repoRoot, taskId: options.taskId,
        preflightPath: options.preflightPath, preflightSha256: fileSha256(options.preflightPath) });
    return red ? null : { nextGate: 'test-first-expected-failure', title: 'Record RED before coherent compile.',
        reason: `${readRetainedRecipeExpectedRedRejection(options) ?? EXPECTED_RED_RECOVERY} Coherent recovery has no `
            + 'recorded RED for the current classified scope; refresh the preflight for the current changes, then rerun the Navigator.',
        commands: [] };
}

export function buildTestFirstExpectedFailureRoute(
    options: TestFirstExpectedFailureRouteOptions
): NextStepTestFirstExpectedFailureRoute | null {
    let coherentStop: NextStepTestFirstExpectedFailureRoute | null = null;
    if (options.preflight && options.workspaceReady) {
        try {
            const pending = readCoherentRedCheckpoint(options.repoRoot, options.taskId);
            if (pending && !pending.completedArtifactPath) {
                const route = resolvePendingCoherentRoute(options, pending);
                if (route) return route;
                // The ordinary RED route below names the exact RED to record; this stop applies when it has none.
                coherentStop = resolveMissingCoherentRedStop(options);
            }
        } catch (error) {
            return { nextGate: 'test-first-expected-failure', title: 'Resolve coherent recovery checkpoint rejection.',
                reason: String(error), commands: [] };
        }
    }
    const route = resolveExpectedRedRoute(options);
    return coherentStop ? route ?? coherentStop : route;
}

function resolveExpectedRedRoute(options: TestFirstExpectedFailureRouteOptions): NextStepTestFirstExpectedFailureRoute | null {
    if (
        !options.preflight
        || !hasTestFirstExpectedRedDeclaration(options.taskEntry)
        || String(options.preflight.task_id || '').trim() !== options.taskId
        || !options.workspaceReady
    ) {
        return null;
    }
    const preflightChangedFiles = normalizeFileList(
        Array.isArray(options.preflight.changed_files) ? options.preflight.changed_files : []
    );
    const currentChangedFiles = normalizeFileList(options.currentChangedFiles || preflightChangedFiles);
    if (!sameStringList(preflightChangedFiles, currentChangedFiles)) {
        return null;
    }
    // Evidence that cannot be read proves no RED: the generic route asks for one.
    const verdict: ExpectedRedVerdict = readVerdict(options.repoRoot, options.taskId, options.preflightPath) ?? { state: 'missing' };
    if (verdict.state === 'complete') return null;
    if (verdict.state === 'stale') return { nextGate: 'test-first-expected-failure',
        title: 'The RED test changed after RED; record a fresh RED.', reason: describeExpectedRedVerdict(verdict),
        commands: [buildFreshRedCommand(verdict.red, options.cliPrefix, options.taskId, options.preflightCommandPath)] };
    if (verdict.state === 'needs-green') {
        const preflightSha256 = fileSha256(options.preflightPath);
        if (verdict.reds.every(red => red.preflightSha256 === preflightSha256)) return { nextGate: 'implementation',
            title: 'Implement the behavior after retaining the failing test execution.',
            reason: 'Native evidence retains the exact source, selected cases and actual nonzero execution. Implement the fix without '
                + 'changing those test bytes, then run GREEN: the same command without --expect-failure. Assertion semantics remain '
                + 'pending the ordinary independent review after implementation.',
            commands: [] };
        return { nextGate: 'test-first-expected-failure', title: 'Record current GREEN for the retained RED command.',
            reason: `${describeExpectedRedVerdict(verdict)} ${EXACT_RECORDED_COMMAND_GUIDANCE}`,
            commands: greenCommands(verdict.reds, options.cliPrefix, options.taskId, options.preflightCommandPath, 'Record current GREEN') };
    }
    const recipeRoute = inspectRecipeExpectedRedRoute({ repoRoot: options.repoRoot, taskId: options.taskId,
        preflight: options.preflight, preflightSha256: fileSha256(options.preflightPath) });
    // An admitted recipe RED of this task-mode cycle answers the contract as review reads it, also after implementation
    // made the scope mixed and the recipe no longer applies to a new run.
    if (recipeRoute?.violation && hasCurrentRecipeRed(options)) return null;
    const genericCommands = [buildCommand('Record the declared task command expected RED',
        `${options.cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(options.taskId)}`
        + ' --command-source targeted-test --command "<task-test-command>" --expect-failure'
        + ` --preflight-path ${quoteCommandValue(options.preflightCommandPath)} --repo-root "."`)];
    if (recipeRoute && recipeRoute.recipeIds.length > 0 && !recipeRoute.violation) {
        if (!recipeRoute.expectedFailure) {
            const recipeIds = [recipeRoute.nextRecipeId ?? recipeRoute.recipeIds[0]];
            const usedUp = resolveUsedUpRecipeRoute(options.cliPrefix, readValidationRecipeRuns({ repoRoot: options.repoRoot,
                taskId: options.taskId, recipeIds, expectedFailure: true }), recipeIds);
            if (usedUp) return { ...usedUp, decision: 'operator' };
            const rejection = readRetainedRecipeExpectedRedRejection(options);
            if (rejection) return { nextGate: 'test-first-expected-failure',
                title: 'Record fresh current recipe RED after resolving the retained evidence rejection.',
                reason: `${rejection} Fresh RED requires the current test-only setup.`,
                commands: recipeRoute.recipeIds.length ? [buildCommand('Record fresh declared recipe RED',
                    `${options.cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(options.taskId)}`
                    + ` --recipe-id ${quoteCommandValue(recipeRoute.recipeIds[0])} --expect-failure --repo-root "."`)] : genericCommands };
        }
        return {
            nextGate: recipeRoute.expectedFailure ? 'implementation' : 'test-first-expected-failure',
            title: recipeRoute.expectedFailure ? 'Implement the behavior after retaining the declared recipe failure.'
                : 'Record genuine expected-red evidence from the admitted recipe.',
            reason: recipeRoute.expectedFailure
                ? 'Native evidence retains the declared targets and complete nonzero execution. The ordinary post-implementation review must verify assertion semantics alongside current GREEN.'
                : 'TASK.md declares expected red. Run the current admitted recipe; unexpected pass, interrupted execution and superseded evidence cannot advance implementation.',
            commands: recipeRoute.expectedFailure ? [] : [buildCommand(
                'Record declared recipe expected-red failure', `${options.cliPrefix} gate run-intermediate-command`
                + ` --task-id ${quoteCommandValue(options.taskId)} --recipe-id ${quoteCommandValue(recipeRoute.nextRecipeId ?? recipeRoute.recipeIds[0])}`
                + ' --expect-failure --repo-root "."')]
        };
    }
    // Source names do not establish a runnable command or its result reporter.
    if (preflightChangedFiles.length === 0) {
        return {
            nextGate: 'test-first-expected-failure',
            title: 'A runnable changed test is required for expected-red evidence.',
            reason:
                `TASK.md declares ${TEST_FIRST_EXPECTED_RED_MARKER}, but the current preflight has no concrete changed source. `
                + 'Materialize and classify the intended test; compile and task test remain fail-closed.',
            commands: [buildCommand('Classify the materialized task tests', `${options.cliPrefix} gate classify-change`
                + ` --task-id ${quoteCommandValue(options.taskId)} --changed-files "<task-test-source>"`
                + ` ${buildGatePathCommandParts({ output_path: options.preflightCommandPath,
                    rule_pack_path: options.rulePackCommandPath }).join(' ')} --repo-root "."`)]
        };
    }
    return {
        nextGate: 'test-first-expected-failure',
        title: 'Declare the actual task test command and targets.',
        reason:
            (recipeRoute?.violation ? `Optional recipe cannot apply: ${recipeRoute.violation} ` : '')
            + `TASK.md declares ${TEST_FIRST_EXPECTED_RED_MARKER}. Choose the actual changed test even if classified as code. `
            + 'Use gate run-intermediate-command with --command-source targeted-test, the actual project --command, '
            + '--expect-failure and the current --preflight-path while the test fails before the fix. Name its path in the command or bind its selector with --selected-case; '
            + 'the ordinary independent review verifies assertion semantics. GREEN is the same command after the fix. A build, compile or dependency failure is not a RED. '
            + 'Alternatively, declare the actual project command, target association and supported result format through an admitted recipe. '
            + `${EXPECTED_RED_RECOVERY}`,
        commands: genericCommands
    };
}
