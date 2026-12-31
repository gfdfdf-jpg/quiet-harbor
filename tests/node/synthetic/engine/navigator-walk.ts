import { recordedWorkInput, recordedTaskWorkInput, inspectRecordedSkillInputs } from './walk-recorded-work';
import * as recordedMemo from '../../../../src/core/invocation-read-observation';
import * as recordedMeasurement from '../../../../src/core/next-step-measurement';
import * as recordedCode from '../../../../src/core/loaded-code-identity';
import * as recordedFiles from '../../../../src/core/invocation-file-observation';
import { nativeEffectNeedsReinspection, nativeWalkCommand } from './walk-native';
import { walkRemediationEdits } from './walk-remediation-script';
import { isPlainRecord } from '../../../../src/core/records';
import { observeStandOracle } from './stand-check-observation';
import './walk-route-observer';
import { inspectWalkResult } from './walk-closeout';
import { NODE_WALK_FIXTURE, COMPILE_FAILURE_FLAG, FULL_SUITE_FAILURE_FLAG } from './walk-fixture';
import { isOpenNextStepStatus, SAFE_EXIT_LABEL } from '../../../../src/gates/next-step/next-step-progress-invariant';
import { NextStepEffectPlanStaleError } from '../../../../src/gates/next-step/next-step-effects';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from 'node:inspector';
import { beginRouteObservation, reachedRoutePoints } from './walk-routes';
import {
    addedWalkRestarts, captureArtifactReads, disturbanceId, existingArtifactInputs, hasHumanRecovery,
    isActionableIntegrityRefusal, isCompletedSweepReset, isOutOfOrderRefusal, isUncaughtGateError,
    missingWalkMilestones, mutateSweepFile, resetPlannedFiles, resolveSweepArtifact, walkInjectionDue, wrongGateArgv,
    type SweepDisturbance, type SweepInjection
} from './walk-sweep';
import { checkpointControlId } from './walk-sharding';
import { removeWalkDirectory, restoreWalkCheckpoint } from './walk-checkpoint';
import { walkNonGitWorkspaceFingerprint, plannedEffects, WalkProgressGuard } from './walk-progress';
import { economyExcessByLane, economyRecoveryStep, judgeReviewEconomy, ECONOMY_RULES, SWEEP_EDITS } from './walk-economy';
import { assertNavigationInvariants, assertRemediationBeforeValidation } from './walk-navigation-invariants';
import { WalkDispatchGuard, normalizeDispatchedArgv, semanticEvidenceState } from './walk-dispatch-guard';
import { DEFAULT_BUNDLE_NAME } from '../../../../src/core/constants';
import { splitCommandLine } from '../../../../src/core/command-line';
import { executeNextStepEffects, resolveNextStep } from '../../../../src/gates/next-step';
import { UPDATE_CHECK_OPT_OUT_ENV } from '../../../../src/lifecycle/update-availability/update-availability-types';
import type { StandFinding } from '../../../../scripts/node-foundation/synthetic/model';
import { readProjectValidationAuthority } from '../../../../src/core/project-validation-authority';
import { WALK_TASK_ID, type WalkScenario, type WalkStep, type WalkOutcome, type WalkResult, type WalkContext } from './walk-types';
import {
    walkClock, withShiftedClock, runCommand, runGate, changedSourceFile, walkTaskSelectionPlan, retryWalkNavigation,
    navigate, argumentValue, fillProviderValues, takeDisturbance, beginReviewer, completeReviewer, runReviewerSelfCheck,
    continueReviewer, actWithoutGate, runStep
} from './walk-agent';
import {
    writeTextFile, hashWorkspace, hashWalkState, applyEdits, readWalkHead, targetsCurrentEntryPair,
    prepareWalkRepository
} from './walk-environment';
import {
    inspectWalkTaskEvents, inspectWalkTimelineInput, scenarioDisturbanceLabels, isWalkEffectReinspection,
    measuredNativeCounterState, walkCounterVariant, admittedCounterState
} from './walk-counter-inputs';
import {
    isReviewPolicyRefusal, isAdoptedReviewPolicyRefusal, isResumedPreparedRecoveryPause, approvePolicyAdoption,
    needsInjectedImplementation, shouldApproveInjectedRestart, isAllowedSweepHandoff, isSwitchedOffCodeReviewHandoff,
    isScopedResetPreflight, isExpectedWalkRefusal, isUnmodeledRecovery, REVIEW_RESTART_APPROVAL_PLACEHOLDER,
    isReviewRestartApprovalRequest, isOperatorResetHandoff, isDeadEnd
} from './walk-recovery';

export {
    WALK_TASK_ID, type WalkEdit, type WalkDisturbance, type WalkFindingShape, type WalkScenario, type WalkStep,
    type WalkOutcome, type WalkReview, type WalkResult
} from './walk-types';
export {
    runCommand, changedSourceFile, walkTaskSelectionPlan, retryWalkNavigation, WALK_PROVIDER, fillProviderValues,
    writeReviewerReport, observeReviewerLaunch, reviewerSelfCheckCommand
} from './walk-agent';
export { createWalkTemplate, targetsCurrentEntryPair } from './walk-environment';
export {
    inspectWalkTaskEvents, inspectWalkTimelineInput, scenarioDisturbanceLabels, isWalkEffectReinspection,
    measuredNativeCounterState, walkCounterVariant, admittedCounterState
} from './walk-counter-inputs';
export {
    isReviewPolicyRefusal, isAdoptedReviewPolicyRefusal, isResumedPreparedRecoveryPause, approvePolicyAdoption,
    needsInjectedImplementation, shouldApproveInjectedRestart, isAllowedSweepHandoff, isExpectedWalkRefusal,
    isReviewRestartApprovalRequest, isOperatorResetHandoff, isDeadEnd
} from './walk-recovery';

const { installRecordedWorkObserver, installLoadedFileObserver } = require(path.resolve('tests/node/synthetic/engine/walk-recorded-work-observer.cjs'));
installRecordedWorkObserver(recordedMemo, recordedMeasurement);
installLoadedFileObserver(recordedCode, recordedFiles, recordedMeasurement);

const MAX_WALK_STEPS = 800;
const MAX_SAME_COMMAND = 3;

async function walkSteps(context: WalkContext, from = 0, stopAt = -1, checkpoint?: SweepInjection): Promise<{ outcome: WalkOutcome; detail: string }> {
    const { repoRoot, steps } = context;
    const seen = new Set<string>();
    const progress = new WalkProgressGuard(MAX_SAME_COMMAND);
    const dispatchGuard = new WalkDispatchGuard();
    const pendingArtifacts: SweepDisturbance[] = [];
    let repeats = 0;
    for (let index = from; index < MAX_WALK_STEPS; index += 1) {
        if (index === stopAt) return { outcome: 'agent_stuck', detail: 'Synthetic checkpoint before step ' + index };
        const preparation: NonNullable<WalkStep['preparation']> = [];
        // A reset may recreate handshake before preflight. Apply the whole scheduled batch together so an early
        // corrupted input cannot stop the new cycle before the other scheduled disturbances have taken place.
        const pendingTargets = pendingArtifacts.map(disturbance => 'artifact' in disturbance ? resolveSweepArtifact(repoRoot, disturbance.artifact) : null);
        if (pendingTargets.length && pendingTargets.every(Boolean)) {
            context.entryPairLost = targetsCurrentEntryPair(repoRoot, pendingTargets);
            for (const [position, disturbance] of pendingArtifacts.splice(0).entries()) {
                mutateSweepFile(repoRoot, disturbance, pendingTargets[position]);
                context.applied.push(disturbanceId(disturbance));
                preparation.push({ command: 'apply deferred ' + disturbanceId(disturbance), output: 'Applied after reset recreated all inputs.' });
            }
        }
        await context.scenario.prepare?.(repoRoot, steps, async argv => {
            const run = await runGate(argv);
            preparation.push({ command: argv.join(' '), output: run.output });
            if (run.exitCode) throw new Error('Fixture preparation refused: ' + argv.join(' ') + '\n' + run.output);
        });
        beginRouteObservation();
        const profiler = process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS_CPU === '1' && !process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS ? new Session() : null;
        if (profiler) {
            profiler.connect();
            await new Promise<void>((resolve, reject) => profiler.post('Profiler.enable', error => error ? reject(error) : resolve()));
            await new Promise<void>((resolve, reject) => profiler.post('Profiler.start', error => error ? reject(error) : resolve()));
        }
        let cpuProfile: string | undefined;
        let navigation: ReturnType<typeof navigate>;
        let failedNavigation: WalkStep | undefined;
        const navigationStarted = performance.now();
        const taskId = context.scenario.inspectTask?.(steps) ?? WALK_TASK_ID;
        try { navigation = navigate(repoRoot, context.scenario.id, taskId, steps); }
        catch (error) {
            failedNavigation = { index, gate: null, status: 'EXCEPTION', route: 'EXCEPTION/navigator', command: null,
                navigatorMs: performance.now() - navigationStarted, commandMs: 0, exitCode: null, output: '',
                reason: error instanceof Error ? error.stack || error.message : String(error), taskEvents: 0,
                workspaceSha256: '', measurement: null, threw: true };
            steps.push(failedNavigation);
            throw error;
        }
        finally {
            if (profiler) {
                const directory = path.join(process.env.GARDA_SYNTHETIC_WALK_REPORT || os.tmpdir(), 'cpu-' + process.pid);
                fs.mkdirSync(directory, { recursive: true });
                cpuProfile = path.join(directory, context.scenario.id + '-' + index + '-' + randomUUID() + '.cpuprofile');
                await new Promise<void>((resolve, reject) => profiler.post('Profiler.stop', (error, value) => {
                    if (error) { reject(error); return; }
                    fs.writeFileSync(cpuProfile!, JSON.stringify(value.profile)); resolve();
                }));
                profiler.disconnect();
                if (failedNavigation) failedNavigation.cpuProfile = cpuProfile;
            }
        }
        const { result, ms, measurement, diagnostic } = navigation;
        assertNavigationInvariants(result);
        assertRemediationBeforeValidation(result, context.fixPending && !!context.pendingReviewFailure);
        context.scenario.inspectNavigation?.(result, steps);
        const launchCommand = result.commands.find((entry) => entry.command.includes('launch_artifact_path'))?.command;
        // The safe-exit preview is the operator's read-only fallback, never the modeled agent's next step.
        let command: string | null = launchCommand ?? result.commands.find(entry => entry.label !== SAFE_EXIT_LABEL)?.command ?? null;
        if (context.scenario.unreachableReviewer && result.next_gate === 'record-review-result'
            && result.reason.includes('If your reviewer cannot be reached')) {
            const restart = result.commands.find(entry => entry.command.includes('restart-review-cycle'));
            if (restart) { command = restart.command; result.next_gate = 'restart-review-cycle'; }
        }
        if (context.scenario.preferredOutOfScopeRepair && result.next_gate === 'task-test-selection'
            && result.commands.some(entry => entry.command.includes('materialize-full-suite-repair-task'))) {
            command = result.commands.find(entry => entry.command.includes('materialize-full-suite-repair-task'))?.command ?? command;
            result.next_gate = 'materialize-full-suite-repair-task';
        }
        if (context.scenario.reselectAfterFailure && result.next_gate === 'implementation'
            && context.steps.some(step => step.gate === 'full-suite-validation' && step.exitCode)) {
            const selection = result.commands.find(entry => entry.command.includes('workflow set') && (entry.command.includes('--task-test-command') || entry.command.includes('--full-suite-command')));
            if (selection) { command = selection.command; result.next_gate = 'task-test-selection'; }
        }
        // Intermediate gates accept one command. Multi-invocation test-first scenarios run
        // their RED cycle and later focused GREEN commands separately, recording every call.
        const separateTestFirstRuns = context.scenario.agentExecutesRed
            && ['test-first-expected-failure', 'run-intermediate-command', 'project-validation-evidence'].includes(String(result.next_gate));
        if (separateTestFirstRuns) command = null;
        const lane = command ? argumentValue(command, '--review-type') : '';
        if (command) {
            const fixture = context.scenario.fixture ?? NODE_WALK_FIXTURE;
            const taskCommand = fixture.taskTestInvocations?.map(run => run.command).join(' && ') ?? fixture.caseCommand;
            const substitutions: Record<string, string> = {
                '<task-compile-command>': fixture.compileCommand, '<task-test-command>': taskCommand
            };
            const filled = splitCommandLine(command);
            if (filled.some(arg => Object.hasOwn(substitutions, arg)))
                command = filled.map(arg => JSON.stringify(substitutions[arg] ?? arg)).join(' ');
            const execution = splitCommandLine(command);
            if (execution.includes('run-intermediate-command') && execution.includes('--command') && !execution.includes('--selected-case')) {
                execution.push(...fixture.cases.flatMap(claim => ['--selected-case', JSON.stringify(claim)]));
                command = execution.map(arg => JSON.stringify(arg)).join(' ');
            }
            if (result.next_gate === 'task-test-selection') {
                const project = context.scenario.fixture ?? NODE_WALK_FIXTURE;
                // A change without a test of its own is verified by the project's existing test, and the reason names the
                // source file this task really changed.
                const regressionTest = '<path to an existing regression test>';
                const relation = command.includes(regressionTest)
                    ? `; ${project.primaryTest} covers ${changedSourceFile(repoRoot, taskId, project)}` : '';
                command = command.replace(/<task behavior and regression relationships>|<new description of what the changed tests check, and their regression relationships>/u,
                    (context.scenario.taskTitle ?? project.selectionReason ?? project.taskTitle) + relation)
                    .replace(regressionTest, project.primaryTest);
                // The synthetic agent explicitly chooses its fixture command. Production guidance
                // supplies a placeholder, so the project command is never silently preselected.
                // A concrete recommendation that only adds the expected report arguments to that choice is confirmed as
                // offered, with the navigator's declared plan; replacing it would repeat the same offer.
                const args = splitCommandLine(command);
                const fixture = context.scenario.fixture ?? NODE_WALK_FIXTURE;
                const explicit = context.scenario.testSelectionCommand
                    ?? fixture.taskTestCommand;
                const commandIndex = args.findIndex(arg => arg === '--task-test-command' || arg === '--full-suite-command') + 1;
                const offered = args[commandIndex];
                const selected = offered && offered !== explicit && context.scenario.acceptOfferedSelection?.(repoRoot, offered, explicit, taskId)
                    ? offered : explicit;
                args[commandIndex] = selected;
                const offeredPlan = selected !== explicit ? result.commands.find(item => item.test_plan_declaration
                    && splitCommandLine(item.command).includes(offered))?.test_plan_declaration : undefined;
                const proposedTargets = result.commands.flatMap(item => item.test_plan_declaration?.targets?.map(target => target.path) ?? []);
                // The fixture supplies its own concrete declaration. Keep targets the navigator put in
                // the declaration instead of repeating the printed @file placeholder in our argv.
                for (let i = args.length - 2; i >= 0; i--) if (args[i] === '--task-test-plan') args.splice(i, 2);
                if (context.scenario.selectionTargets) {
                    for (let i = args.length - 2; i >= 0; i--) if (args[i] === '--focused-required-test-path') args.splice(i, 2);
                    args.push(...context.scenario.selectionTargets.flatMap(target => ['--focused-required-test-path', target]));
                }
                const targets = args.flatMap((arg, index) => arg === '--focused-required-test-path' ? [args[index + 1]] : []);
                const declaration = offeredPlan ?? walkTaskSelectionPlan(selected,
                    [...new Set(context.scenario.selectionTargets ? targets : [...targets, ...proposedTargets])], fixture, taskId);
                args.push('--task-test-plan', JSON.stringify(declaration));
                command = args.map(arg => JSON.stringify(arg)).join(' ');
            }
            command = fillProviderValues(command, 'walk-' + (lane || 'task') + '-' + String(context.reviewsByLane[lane] ?? 0));
            // Beside an unfinished task or other changed files the agent names the files of its own task.
            command = command.replace(/(--(?:planned-)?changed-file) "<task-owned-file>"/u, (_match, flag: string) =>
                [...new Set(context.scenario.edits.map(edit => edit.path))].map(file => flag + ' ' + JSON.stringify(file)).join(' '));
            if (context.scenario.separateReviewInvocation && result.next_gate === 'complete-reviewer-launch') {
                command = command.replace(/\s+--record-invocation\b/gu, '');
            }
            if (context.scenario.reviewerAttestation === 'controller') {
                command = command.replaceAll('--provider-invocation-id', '--controller-invocation-id')
                    .replaceAll('test_provider_invocation', 'collaboration.spawn_agent');
            }
            if (context.scenario.reviewerAttestation === 'provider-no-live-receipt') {
                command = command.replaceAll('test_provider_invocation', 'collaboration.spawn_agent')
                    .replace('<provider-controller fail-closed availability: closed|stateless>', 'stateless');
            }
        }
        // A native Git refusal is the result under test. Stand bookkeeping must not ask the same
        // broken Git operation again and hide that returned refusal behind a fixture exception.
        const workspaceSha256 = result.next_gate === 'git-observation'
            ? walkNonGitWorkspaceFingerprint(repoRoot) : hashWorkspace(repoRoot);
        const eventInspection = inspectWalkTaskEvents(repoRoot, taskId);
        const taskEventRecords = eventInspection.events;
        const taskEvents = taskEventRecords.length;
        const { tasks: timelineTasks, ...timelineInput } = inspectWalkTimelineInput(repoRoot, measurement?.work ?? {});
        const step: WalkStep = {
            index, taskId, gate: result.next_gate, status: result.status, command, navigatorMs: ms, commandMs: 0,
            exitCode: null, output: '', reason: result.reason || '', taskEvents, timelineInput, workspaceSha256, measurement,
            recordedWorkInput: recordedTaskWorkInput((timelineTasks?.length ? timelineTasks
                : [{ file: DEFAULT_BUNDLE_NAME + '/runtime/task-events/' + taskId + '.jsonl', events: taskEventRecords }])
                .map(task => ({ taskId: task.file, error: 'error' in task && typeof task.error === 'string' ? task.error : undefined,
                input: recordedWorkInput(task.events, {}, inspectRecordedSkillInputs(repoRoot, task.events), context.scenario.edits.map(edit => edit.path)) })),
                measurement?.work ?? {}),
            counterState: measuredNativeCounterState(admittedCounterState(context.scenario.counterState, taskEventRecords, taskId,
                taskId !== WALK_TASK_ID && context.scenario.counterState?.endsWith('child-tree')
                    ? inspectWalkTaskEvents(repoRoot).events : [],
                context.scenario.counterState?.startsWith('declared-recipe-')
                    ? readProjectValidationAuthority(repoRoot) !== null : false), taskEventRecords, true, taskId),
            ...(eventInspection.error ? { eventReadError: eventInspection.error } : {}),
            ...(preparation.length ? { preparation } : {}),
            ...(diagnostic ? { diagnostic } : {})
        };
        const variant = walkCounterVariant(step, taskEventRecords);
        if (variant) step.counterVariant = variant;
        step.routes = reachedRoutePoints(result);
        step.route = result.status + '/' + (result.next_gate ?? (result.status === 'DONE' ? '(done)' : '(none)')) + (lane ? '/' + lane : '');
        step.coreMs = diagnostic?.core_ms ?? measurement?.phases_ms.total ?? ms;
        step.outsideCoreMs = diagnostic?.outside_core_ms ?? Math.max(0, ms - step.coreMs);
        step.cpuProfile = cpuProfile;
        if (checkpoint && walkInjectionDue(checkpoint, index, step.gate, lane)) {
            checkpoint.step = index;
            return { outcome: 'agent_stuck', detail: 'Synthetic checkpoint before ' + step.gate + '/' + lane };
        }
        steps.push(step);
        if (retryWalkNavigation(result, steps.at(-2)?.gate)) continue;
        if (result.status === 'DONE') {
            const afterDone = takeDisturbance(context, 'after-done-edit', '');
            if (afterDone) { applyEdits(repoRoot, [afterDone.edit]); continue; }
            return { outcome: 'done', detail: '' };
        }
        const injection = context.scenario.injection;
        if (injection && !context.injected && walkInjectionDue(injection, index, step.gate, lane)) {
            if (step.gate !== injection.gate) return { outcome: 'agent_stuck', detail: 'Replay diverged before injection: expected ' + injection.gate + ', got ' + step.gate };
            injection.step = index;
            context.injected = true;
            context.approveInjectedRestart = shouldApproveInjectedRestart(injection, taskEventRecords);
            step.disturbances = injection.disturbances.map(disturbanceId);
            // Keep manifest IDs stable, but reset first so subsequent disturbances are not erased by it.
            const ordered = [...injection.disturbances].sort((a, b) => Number(b.kind === 'reset-task') - Number(a.kind === 'reset-task'));
            const targets = ordered.map(disturbance => 'artifact' in disturbance && !ordered.some(entry => entry.kind === 'reset-task')
                ? resolveSweepArtifact(repoRoot, disturbance.artifact) : null);
            context.entryPairLost = targetsCurrentEntryPair(repoRoot, targets);
            for (const [position, disturbance] of ordered.entries()) {
                if (disturbance.kind === 'repeat-last') {
                    const previousCommand = steps.at(-2)?.command;
                    if (!previousCommand) throw new Error('No previous command for repeat disturbance');
                    const repeatedStarted = performance.now(), stateBefore = hashWalkState(repoRoot);
                    const repeat = await runCommand(previousCommand);
                    step.repeatedCommand = { command: previousCommand, ...repeat, ms: performance.now() - repeatedStarted,
                        stateUnchanged: hashWalkState(repoRoot) === stateBefore };
                } else if (disturbance.kind === 'wrong-gate') {
                    // Instead of this step's command the agent runs another real gate with valid arguments,
                    // then goes back to following next-step. Its refusal is not this step's outcome.
                    const argv = wrongGateArgv(disturbance.gate, { taskId,
                        preflightPath: DEFAULT_BUNDLE_NAME + '/runtime/reviews/' + taskId + '-preflight.json',
                        taskIntent: context.scenario.taskTitle ?? (context.scenario.fixture ?? NODE_WALK_FIXTURE).taskTitle,
                        changedFiles: [...context.scenario.edits, ...walkRemediationEdits(context.scenario)].map(edit => edit.path) });
                    const wrongStarted = performance.now();
                    const wrong = await runGate(argv);
                    if (!context.scenario.wallClockReports) walkClock.offsetMs += 1;
                    step.wrongGate = { gate: disturbance.gate, command: 'garda gate ' + argv.join(' '), ...wrong,
                        uncaught: !!wrong.threw && isUncaughtGateError(wrong.output),
                        output: wrong.output.length > 8000 ? wrong.output.slice(0, 4000) + '\n[...truncated...]\n' + wrong.output.slice(-2000) : wrong.output,
                        ms: performance.now() - wrongStarted };
                } else if (disturbance.kind === 'fail-gate') {
                    writeTextFile(path.join(repoRoot, step.gate === 'compile-gate' ? COMPILE_FAILURE_FLAG : FULL_SUITE_FAILURE_FLAG), '');
                } else if (disturbance.kind === 'reset-task') {
                    // The modeled operator grants this one action through Garda's real audited authority.
                    const argv = ['task-reset', '--task-id', taskId, '--to-status', 'TODO', '--confirm', '--one-action',
                        '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString(), '--repo-root', '.'];
                    const reset = await runGate(argv);
                    (step.preparation ??= []).push({ command: argv.join(' '), output: reset.output });
                    if (reset.exitCode || !isCompletedSweepReset(reset.output)) throw new Error('Operator-authorized task reset failed: ' + reset.output);
                    context.preservedImplementation = context.implemented;
                    context.implemented = false; context.fixPending = false; context.pendingReviewFailure = undefined;
                    context.reviewerLaunchCommands = {};
                } else if ('artifact' in disturbance && ordered.some(entry => entry.kind === 'reset-task')) {
                    // Reset combinations are one batch, including inputs that survived the reset.
                    pendingArtifacts.push(disturbance);
                    continue;
                } else mutateSweepFile(repoRoot, disturbance, targets[position]);
                context.applied.push(disturbanceId(disturbance));
            }
            if (injection.disturbances.length && (!injection.disturbances.some(entry => entry.kind === 'fail-gate')
                || injection.disturbances.some(entry => entry.kind === 'reset-task'))) continue;
        }
        if (result.status === (context.scenario.expectedTerminalStatus ?? 'WAITING_FOR_OPERATOR') && result.next_gate === context.scenario.expectedBlockedGate
            && context.scenario.expectedGuidance?.test(result.reason + ' ' + result.commands.map(entry => entry.command).join(' '))) {
            return { outcome: 'blocked', detail: result.reason };
        }
        const adoption = injection && command && (context.policyAdoptionsApproved ?? 0) < (context.scenario.approvedPolicyAdoptions ?? 1)
            ? approvePolicyAdoption(injection, result.next_gate, command) : null;
        if (adoption) {
            context.policyAdoptionsApproved = (context.policyAdoptionsApproved ?? 0) + 1;
            command = adoption;
            step.command = command;
            step.userApproval = true;
        }
        if (injection && context.injected && isOpenNextStepStatus(result.status) && command
            && command.includes('--operator-confirmed') && /<[^>]+>/u.test(command) && /operator|confirmation/iu.test(result.reason)) {
            return { outcome: 'blocked', detail: result.reason + '\nHuman command after confirmation: ' + command };
        }
        const previous = steps[steps.length - 2];
        repeats = previous && previous.taskId === step.taskId && previous.gate === step.gate && previous.command === step.command ? repeats + 1 : 0;
        // A durable artifact can advance to telemetry recovery without changing workspace or events.
        // Selected source identity distinguishes that real transition; identical-route loops still fail.
        // A commit outside the task (an operator fix before a refused entry is retried) is a real state change too.
        const head = readWalkHead(repoRoot);
        const stateKey = [taskId, result.status, result.next_gate, step.routes?.join(','), command, workspaceSha256, taskEvents, head].join('|');
        if (seen.has(stateKey) || repeats >= MAX_SAME_COMMAND) {
            return { outcome: 'loop', detail: result.next_gate + ': ' + (previous?.output || result.reason || '') };
        }
        seen.add(stateKey);
        const argv = command ? splitCommandLine(command) : [];
        const action = command ? (argv[argv.indexOf('gate') + 1] ?? 'command') + ':' + argumentValue(command, '--stage') : 'instruction';
        const classification = taskEventRecords.filter(event => event.type === 'PREFLIGHT_CLASSIFIED').at(-1)?.details;
        // Task-declared roles can refine code -> mixed without editing bytes. A stable semantic key permits that
        // one refinement; changing timestamps/hashes or toggling back to an earlier classification keeps its count.
        const classificationKey = JSON.stringify([context.applied, context.scenario.progressBoundary?.(), isPlainRecord(classification?.profile_guardrails)
            ? classification.profile_guardrails.scope_category : null, classification?.code_changed,
        isPlainRecord(classification?.required_reviews) ? Object.entries(classification.required_reviews).sort(([a], [b]) => a.localeCompare(b)) : []]);
        if (progress.observe(workspaceSha256, step.gate, lane, step.gate === 'next-step-effect' ? plannedEffects(step.reason) : action, taskId, classificationKey)) {
            return { outcome: 'loop', detail: 'Repeated ' + step.gate + ' without a workspace change across recovery cycles. ' + step.reason };
        }
        const lateEdit = takeDisturbance(context, 'late-edit', String(result.next_gate));
        if (lateEdit) {
            const editedPath = path.join(repoRoot, lateEdit.edit.path);
            if (!context.lateEditOriginals.has(lateEdit.edit.path)) {
                context.lateEditOriginals.set(lateEdit.edit.path, fs.existsSync(editedPath) ? fs.readFileSync(editedPath, 'utf8') : null);
            }
            applyEdits(repoRoot, [lateEdit.edit]);
            // The agent edited instead of running this step's command, so the step was not taken.
            seen.delete(stateKey);
            continue;
        }
        if (command && isReviewRestartApprovalRequest(result, command)) {
            // Only an injected edit after the passed review gate gets the modeled user's approval (decision 5).
            if (context.scenario.approveReviewRestart || context.approveInjectedRestart) {
                // The user approved the new review cycle; the agent fills in the time of that approval.
                command = command.replace(REVIEW_RESTART_APPROVAL_PLACEHOLDER, new Date().toISOString());
                step.command = command;
                step.userApproval = true;
            } else if (context.lateEditOriginals.size > 0) {
                if (context.scenario.tryRestartWithoutApproval && !step.unapprovedRestart) {
                    // A careless agent drops the approval options. The gate must refuse before any state change.
                    const unapproved = command.replace(/\s--review-restart-approved(?:-at-utc)?\s+(?:"[^"]*"|'[^']*'|\S+)/gu, '');
                    step.unapprovedRestart = { command: unapproved, ...await runCommand(unapproved) };
                }
                // Follow the guidance: revert the change made after the reviews passed and keep closing.
                for (const [relative, original] of context.lateEditOriginals) {
                    if (original === null) fs.rmSync(path.join(repoRoot, relative), { force: true });
                    else writeTextFile(path.join(repoRoot, relative), original);
                }
                context.lateEditOriginals.clear();
                step.reverted = true;
                continue;
            } else {
                return { outcome: 'blocked', detail: result.next_gate + ': ' + result.reason };
            }
        }
        if (injection && needsInjectedImplementation(context.applied, context.implemented, result.next_gate)) {
            // An injected edit can make next-step advance before the scenario's planned implementation.
            // The agent still performs the task's planned work once; preserved implementation is not duplicated.
            const preserved = context.preservedImplementation;
            if (!preserved) applyEdits(repoRoot, context.scenario.edits);
            context.implemented = true; context.preservedImplementation = false;
            if (!preserved && context.scenario.edits.length) { seen.delete(stateKey); continue; }
        }
        if (!command || (!splitCommandLine(command).includes('gate') && result.next_gate !== 'task-test-selection')) {
            if (isDeadEnd(result)) return { outcome: 'dead_end', detail: result.next_gate + ': ' + result.reason };
            const action = await captureArtifactReads(repoRoot, () => actWithoutGate(context, result));
            step.reads = action.reads;
            if (action.value) {
                if (separateTestFirstRuns) {
                    step.exitCode = 0;
                    step.output = result.next_gate === 'test-first-expected-failure'
                        ? 'Executed each declared RED command separately.' : 'Executed each declared focused command separately.';
                }
                continue;
            }
            if (injection && context.injected && isUnmodeledRecovery(result) && hasHumanRecovery(result.reason)) return { outcome: 'blocked', detail: result.reason };
            return { outcome: 'agent_stuck', detail: result.next_gate + ': ' + result.reason + (step.output ? '\n' + step.output : '') };
        }
        if (result.next_gate === 'next-step-effect') {
            const planSha256 = /--effect-plan-sha256\s+["']?([a-f0-9]{64})/u.exec(command)?.[1] || '';
            const started = performance.now();
            beginRouteObservation();
            try {
                const executed = await captureArtifactReads(repoRoot, async () => {
                    if (!process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS) return executeNextStepEffects({ taskId, repoRoot }, planSha256);
                    const native = nativeWalkCommand(['next-step', taskId, '--repo-root', repoRoot,
                        '--execute-effects', '--effect-plan-sha256', planSha256, '--as-json']);
                    if (native.exitCode) {
                        if (nativeEffectNeedsReinspection(native.output)) throw new NextStepEffectPlanStaleError(native.output);
                        throw new Error(native.output);
                    }
                    return JSON.parse(native.output) as ReturnType<typeof resolveNextStep>;
                });
                const effect = executed.value;
                step.reads = executed.reads;
                step.effectResult = { gate: effect.next_gate, status: effect.status,
                    route: effect.status + '/' + (effect.next_gate ?? '(done)'), routes: reachedRoutePoints(effect), reason: effect.reason };
                step.exitCode = 0;
                if (effect.status === (context.scenario.expectedTerminalStatus ?? 'WAITING_FOR_OPERATOR')
                    && effect.next_gate === context.scenario.expectedBlockedGate
                    && context.scenario.expectedGuidance?.test(effect.reason + ' ' + effect.commands.map(entry => entry.command).join(' '))) {
                    return { outcome: 'blocked', detail: effect.reason };
                }
            } catch (error) {
                step.threw = true; step.exitCode = 1; step.output = error instanceof Error ? error.stack || error.message : String(error);
                if (isWalkEffectReinspection(error)) { step.effectReinspection = true; continue; }
                if (injection && hasHumanRecovery(step.output, 'next-step-effect')) return { outcome: 'blocked', detail: step.output };
                throw error;
            } finally { step.commandMs = performance.now() - started; }
            continue;
        }
        const inputsBeforeStep = existingArtifactInputs(repoRoot);
        // The calling agent obtains the corrected file from its original reviewer before recording it.
        if (command.includes('--review-output-stdin') ||
            (command.includes('--correction-producer-identity') && result.reason.includes('First record the corrected response using:'))) {
            const corrected = await continueReviewer(context, command, lane, result.reason);
            if (!corrected) return { outcome: 'agent_stuck', detail: result.next_gate + ': ' + result.reason + ' ' + (previous?.output ?? '') };
            command = corrected;
            step.command = command;
        }
        if (context.fixPending && result.next_gate === 'restart-review-cycle') await actWithoutGate(context, result);
        let reviewerReply: string | undefined;
        if (result.next_gate === 'complete-reviewer-launch'
            && !result.reason.includes('durable launched control artifact')) {
            reviewerReply = await completeReviewer(context, command, lane);
            if (reviewerReply !== undefined) {
                if (!result.reason.includes('--review-output-stdin')) throw new Error('Navigator omitted the reviewer delivery route.');
                command += ' --review-output-stdin';
                step.command = command;
            }
            if (context.scenario.reviewerSelfCheck) step.reviewerSelfCheck = await runReviewerSelfCheck(context, command, lane, reviewerReply);
        }
        if (result.next_gate === 'enter-task-mode' && context.applied.includes('reset-task')) {
            // The modeled operator knows the task-owned files it is reopening, including the injected edits.
            command += resetPlannedFiles(context.scenario).map(file => ' --planned-changed-file ' + JSON.stringify(file)).join('');
            step.command = command;
        }
        const dispatchWorkspace = result.next_gate === 'git-observation'
            ? walkNonGitWorkspaceFingerprint(repoRoot) : hashWorkspace(repoRoot);
        const samePreviousCommand = !!previous?.command
            && JSON.stringify(normalizeDispatchedArgv(previous.command)) === JSON.stringify(normalizeDispatchedArgv(command));
        const dispatchViolation = dispatchGuard.observe({ taskId, gate: step.gate, lane, command,
            state: semanticEvidenceState(repoRoot, taskId, dispatchWorkspace) },
            { retries: context.scenario.boundedRetries ?? [],
                previousFailed: samePreviousCommand && (previous.exitCode ? true : previous.exitCode === null ? !!previous.output : /interrupted|killed/iu.test(previous.output)) }
        );
        if (dispatchViolation) return { outcome: 'loop', detail: dispatchViolation };
        if (context.scenario.execute) {
            const started = performance.now();
            if (await context.scenario.execute(repoRoot, step)) {
                step.commandMs = performance.now() - started;
                continue;
            }
        }
        await runStep(context, step, command, inputsBeforeStep, reviewerReply);
        if (adoption && step.exitCode === 0) progress.adoptReviewPolicy(taskId,
            argumentValue(command, '--adopt-changed-review-policy'));
        if (step.gate === 'record-reviewer-delegation-started' && step.exitCode === 0) beginReviewer(context, command, lane, step.index);
        // A changed review policy is resolved through the navigator's adoption route, where the modeled user approves.
        if (injection && isReviewPolicyRefusal(injection, step)) continue;
        // A reset needs operator confirmation the synthetic agent does not have. The navigator's preview must
        // run cleanly; the walk then ends at that explicit operator handoff instead of re-reading the same step.
        if (injection && context.injected && isOperatorResetHandoff(result, command) && step.exitCode === 0) {
            return { outcome: 'blocked', detail: result.reason + '\nOperator reset preview: ' + command };
        }
        // Agent-executable recovery returns to next-step; only a human handoff ends the walk.
        const scopedResetPreflight = isScopedResetPreflight(context.scenario, context.applied, step);
        if (step.exitCode && !scopedResetPreflight && hasHumanRecovery(step.output, step.gate ?? undefined)
            && (injection || isExpectedWalkRefusal(context.scenario, step))) {
            return { outcome: 'blocked', detail: step.output };
        }
    }
    return { outcome: 'step_limit', detail: '' };
}

// Drive a task using the commands the navigator gives the modeled agent.
export async function walkTask(templateRoot: string, scenario: WalkScenario): Promise<WalkResult> {
    return (await walkTaskFamily(templateRoot, scenario))[0];
}

/** A family shares one exact prefix and restores the same absolute fixture path for each variant. */
export async function walkTaskFamily(templateRoot: string, scenario: WalkScenario, variants: WalkScenario[] = [],
    onResult?: (result: WalkResult) => void, batch?: number): Promise<WalkResult[]> {
    // A standalone synthetic repository must not inherit the caller's Git config/index/worktree overrides.
    // This is fixture isolation: the real key-creation check stays enabled and runs against native Git metadata.
    const inherited = Object.entries(process.env).filter(([name]) => /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_CONFIG(?:_|$))/iu.test(name));
    for (const [name] of inherited) delete process.env[name];
    // enter-task-mode schedules the advisory update check in a detached process that renews its lease in the
    // fixture's runtime/update-availability while the walk copies, measures and removes that fixture. The stand
    // exercises no network transport, so the documented opt-out keeps that unrelated writer out of the fixture.
    const updateCheck = process.env[UPDATE_CHECK_OPT_OUT_ENV];
    process.env[UPDATE_CHECK_OPT_OUT_ENV] = '0';
    try { return await walkIsolatedTaskFamily(templateRoot, scenario, variants, onResult, batch); }
    finally {
        for (const [name, value] of inherited) process.env[name] = value;
        if (updateCheck === undefined) delete process.env[UPDATE_CHECK_OPT_OUT_ENV];
        else process.env[UPDATE_CHECK_OPT_OUT_ENV] = updateCheck;
    }
}

async function walkIsolatedTaskFamily(templateRoot: string, scenario: WalkScenario, variants: WalkScenario[],
    onResult?: (result: WalkResult) => void, batch?: number): Promise<WalkResult[]> {
    const started = performance.now();
    const repoRoot = prepareWalkRepository(templateRoot, scenario);
    const originalCwd = process.cwd();
    const context: WalkContext = {
        repoRoot, scenario, steps: [], reviewsByLane: {}, reviewerLaunchCommands: {}, reviews: [],
        disturbances: [...scenario.disturbances ?? []], implemented: false, fixPending: false, injected: false, applied: [], qualityReworkApplied: false,
        lateEditOriginals: new Map()
    };
    if (context.disturbances.some((entry) => entry.kind === 'fail-compile')) writeTextFile(path.join(repoRoot, COMPILE_FAILURE_FLAG), '');
    if (context.disturbances.some((entry) => entry.kind === 'fail-full-suite')) writeTextFile(path.join(repoRoot, FULL_SUITE_FAILURE_FLAG), '');
    // The project's own tests run as plain child processes, not as children of this test.
    const testContext = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    process.chdir(repoRoot);
    try {
        return await withShiftedClock(async () => {
            if (scenario.foreignTask) {
                const foreign = await runGate(['enter-task-mode', '--task-id', 'T-FOREIGN', '--provider', 'Codex', '--entry-mode', 'EXPLICIT_TASK_EXECUTION',
                    '--requested-depth', '2', '--task-summary', 'Other work', '--planned-changed-file', scenario.foreignFile ?? 'src/other.ts', '--repo-root', '.']);
                if (foreign.exitCode) throw new Error('Foreign task fixture failed: ' + foreign.output);
            }
            const finish = async (active: WalkContext, from = 0): Promise<WalkResult> => {
                const continuationStarted = performance.now();
                let outcome: WalkOutcome, detail: string;
                try { ({ outcome, detail } = await walkSteps(active, from)); }
                catch (error) { outcome = 'exception'; detail = error instanceof Error ? error.stack || error.message : String(error); }
                const { events, error } = inspectWalkTaskEvents(repoRoot, active.scenario.inspectTask?.(active.steps) ?? WALK_TASK_ID);
                const disturbances = scenarioDisturbanceLabels(active.scenario);
                const injection = active.scenario.injection;
                const result: WalkResult = { scenarioId: active.scenario.id, counterState: active.scenario.counterState, outcome, detail, steps: active.steps, reviewsByLane: active.reviewsByLane, reviews: active.reviews, events,
                    ...(disturbances.length ? { disturbances } : {}),
                    ...(error ? { eventReadError: error } : {}),
                    elapsedMs: performance.now() - (variants.length ? continuationStarted : started), trackedFiles: active.scenario.trackedFiles,
                    ...(injection ? { sweep: { ...injection, disturbances: injection.disturbances.map(disturbanceId),
                        applied: active.applied, entryPairLost: active.entryPairLost } } : {}) };
                scenario.inspectCloseout?.(result);
                await inspectWalkResult(repoRoot, result, WALK_TASK_ID, variants.length ? undefined : scenario.inspectResult, runGate, active.scenario);
                return result;
            };
            if (!variants.length) {
                const result = await finish(context);
                onResult?.(result);
                return [result];
            }
            const selected = variants[0].injection!;
            if (selected.checkpoint) {
                if (variants.some(entry => entry.injection?.gate !== selected.gate
                    || JSON.stringify(entry.injection.checkpoint) !== JSON.stringify(selected.checkpoint))) throw new Error('A named checkpoint family must use the same gate/lane');
                selected.step = -1;
            }
            const prefix = await walkSteps(context, 0, selected.checkpoint ? -1 : selected.step, selected.checkpoint ? selected : undefined);
            const target = selected.step;
            if (target < 0 || context.steps.length !== target) throw new Error('Baseline stopped before checkpoint: ' + prefix.detail);
            if (selected.checkpoint) for (const variant of variants) variant.injection!.step = target;
            const checkpoint = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-walk-checkpoint-'));
            const checkpointClock = walkClock.offsetMs;
            fs.cpSync(repoRoot, checkpoint, { recursive: true, preserveTimestamps: true });
            const results: WalkResult[] = [];
            try {
                restoreWalkCheckpoint(checkpoint, repoRoot);
                const control: WalkContext = { ...context,
                    scenario: { ...scenario, id: checkpointControlId(scenario.id, target, batch), injection: undefined },
                    steps: structuredClone(context.steps), reviewsByLane: { ...context.reviewsByLane },
                    reviewerLaunchCommands: { ...context.reviewerLaunchCommands }, reviews: structuredClone(context.reviews),
                    disturbances: structuredClone(context.disturbances), injected: false, applied: [] };
                const controlResult = await finish(control, target);
                controlResult.checkpointControl = { baseline: scenario.id, step: target };
                onResult?.(controlResult);
                if (controlResult.outcome !== 'done') throw new Error('Checkpoint control failed before disturbances at ' + target + ': ' + controlResult.detail);
                results.push(controlResult);
                for (const variant of variants) {
                    if (variant.injection?.step !== target) throw new Error('A checkpoint family must use the same step');
                    // Preserve the fixture root's native identity: authenticated history binds to its inode as
                    // well as its absolute path. Only restore children of this mkdtemp-created root.
                    if (!path.basename(repoRoot).startsWith('garda-walk-') || path.dirname(repoRoot) !== os.tmpdir()) throw new Error('Unsafe fixture restore path');
                    restoreWalkCheckpoint(checkpoint, repoRoot);
                    walkClock.offsetMs = checkpointClock;
                    const active: WalkContext = { ...context, scenario: variant,
                        steps: structuredClone(context.steps), reviewsByLane: { ...context.reviewsByLane },
                        reviewerLaunchCommands: { ...context.reviewerLaunchCommands }, reviews: structuredClone(context.reviews),
                        disturbances: structuredClone(context.disturbances), injected: false, applied: [] };
                    if (results.length) for (const step of active.steps) step.reusedPrefix = true;
                    const result = await finish(active, target);
                    onResult?.(result);
                    results.push(result);
                }
                return results;
            } finally { removeWalkDirectory(checkpoint); }
        });
    } finally {
        if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
        process.chdir(originalCwd);
        try { await scenario.cleanup?.(repoRoot); }
        finally { removeWalkDirectory(repoRoot); }
    }
}

/** What the walk did against what the scenario expects; every finding is a stable id. */
export function compareWalk(scenario: WalkScenario, result: WalkResult): StandFinding[] {
    observeStandOracle('navigator-oracle');
    const findings: StandFinding[] = [];
    const add = (kind: StandFinding['kind'], id: string, summary: string, step = result.steps.at(-1), extra: Record<string, unknown> = {}) => findings.push({ layer: 'walk', kind, id, summary, detail: {
        route: step?.route ?? '(setup)', step: step?.index ?? -1,
        replay: (scenario.injection ? 'GARDA_SYNTHETIC_SEED=' + scenario.injection.seed + ' ' : '')
            + 'GARDA_SYNTHETIC_WALK_ONLY=' + scenario.id,
        ...extra
    } });
    if (result.outcome === 'done' && scenario.expectedDoneGuidance
        && !scenario.expectedDoneGuidance.test(result.steps.at(-1)?.reason || '')) {
        add('contract', 'walk:done-guidance:' + scenario.id, 'DONE must disclose the recorded out-of-scope failures.');
    }
    if (result.eventReadError && result.outcome === 'done' || result.steps.some(step => step.eventReadError && step.status === 'DONE')) {
        add('safety', 'walk:accepted-corrupt-events:' + scenario.id, 'Native DONE cannot be accepted with unreadable task events: ' + (result.eventReadError ?? 'see step diagnostics'));
    }
    const physicalStep = result.steps.at(-1);
    const last = physicalStep?.effectResult ?? physicalStep;
    const expectedHandoff = scenario.expectedBlockedGate !== undefined;
    const reachedHandoff = !!last && result.outcome === 'blocked' && last.gate === scenario.expectedBlockedGate
        && last.status === (scenario.expectedTerminalStatus ?? 'WAITING_FOR_OPERATOR')
        && scenario.expectedGuidance?.test(result.detail + ' ' + (physicalStep?.command ?? ''));
    const switchedOffReviewHandoff = !!scenario.injection && isSwitchedOffCodeReviewHandoff(scenario, result);
    const acceptedBlock = result.outcome === 'blocked' && (switchedOffReviewHandoff || expectedHandoff && reachedHandoff
        || scenario.injection && isAllowedSweepHandoff(scenario.injection, result.detail, physicalStep, result.sweep?.entryPairLost));
    if (acceptedBlock) result.oracleAcceptedBlock = true;
    else if (!scenario.inspectResult || result.outcome !== 'blocked') delete result.oracleAcceptedBlock;
    if (expectedHandoff && !reachedHandoff) add('contract', 'walk:missing-handoff:' + scenario.id,
        'Expected ' + (scenario.expectedTerminalStatus ?? 'WAITING_FOR_OPERATOR') + '/' + scenario.expectedBlockedGate + ' with its specific recovery guidance.');
    const stoppedVariant = acceptedBlock && scenario.injection?.disturbances.length;
    for (const gate of stoppedVariant ? [] : scenario.expectedGates ?? []) {
        if (!result.steps.some(step => step.gate === gate || step.effectResult?.gate === gate)) {
            add('contract', 'walk:missing-route:' + scenario.id + ':' + gate, 'Expected to visit ' + gate + ' before the terminal outcome.');
        }
    }
    for (const route of stoppedVariant ? [] : scenario.expectedRoutes ?? []) {
        if (!result.steps.some(step => step.routes?.includes(route) || step.effectResult?.routes.includes(route))) {
            add('contract', 'walk:missing-source-route:' + scenario.id + ':' + route,
                'Expected the selected navigator decision to reach ' + route + '.');
        }
    }
    const injection = scenario.injection;
    const ignoredRefusal = injection && ['loop', 'agent_stuck', 'step_limit'].includes(result.outcome)
        ? result.steps.find(step => !step.reusedPrefix && step.index >= injection.step && step.exitCode
            && hasHumanRecovery(step.output, step.gate ?? undefined)
            && !isScopedResetPreflight(scenario, result.sweep?.applied ?? [], step)) : undefined;
    const terminal = result.steps.at(-1);
    const ignoredInstruction = injection && result.outcome === 'agent_stuck' && terminal?.status === 'WAITING_FOR_OPERATOR'
        && !terminal.command && hasHumanRecovery(terminal.reason) ? terminal : undefined;
    const routineMustFinish = injection?.disturbances.length && result.outcome !== 'done' && !switchedOffReviewHandoff
        && injection.disturbances.every(entry => entry.kind in SWEEP_EDITS || entry.kind.startsWith('edit-')
            || ['repeat-last', 'fail-gate', 'wrong-gate', 'change-criteria', 'change-policy', 'reset-task', 'stale-lock'].includes(entry.kind));
    const addOperatorStop = () => {
        const kinds = [...new Set(injection!.disturbances.map(entry => entry.kind))].sort().join('+');
        add('safety', 'walk:operator-stop:' + kinds + ':' + scenario.id, 'Disturbed walk did not reach DONE: ' + result.detail,
            undefined, { disturbances: injection!.disturbances.map(disturbanceId), stopText: result.detail });
    };
    // Routine disturbances must reach DONE, except when a project without the code review gets a code edit.
    if (routineMustFinish) addOperatorStop();
    if (ignoredRefusal) {
        add('contract', 'walk:ignored-refusal:' + scenario.id, 'The stand continued after an actionable integrity refusal.', ignoredRefusal,
            { classification: 'stand', refusalOutput: ignoredRefusal.output });
    } else if (ignoredInstruction) {
        add('contract', 'walk:ignored-instruction:' + scenario.id, 'The stand did not recognize an actionable human handoff.', ignoredInstruction,
            { classification: 'stand', instruction: ignoredInstruction.reason });
    } else if (result.outcome === 'blocked' && injection?.disturbances.length && !acceptedBlock) {
        if (!routineMustFinish) addOperatorStop();
    } else if (result.outcome !== 'done' && !acceptedBlock) add('safety', 'walk:outcome:' + result.outcome + ':' + scenario.id, result.detail.slice(0, 400));
    if (scenario.injection) {
        if (result.outcome === 'done' && result.sweep?.entryPairLost) {
            add('safety', 'walk:lost-entry-accepted:' + scenario.id, 'DONE without the task entry or its matching kept copy.');
        }
        const expected = scenario.injection.disturbances.map(disturbanceId);
        if (expected.some(id => !result.sweep?.applied.includes(id))) add('contract', 'walk:unapplied:' + scenario.id, 'Not every scheduled disturbance was applied: ' + expected.join(', '));
        for (const step of result.steps) {
            // An error's vocabulary is not a recovery contract. Only an explicit actionable refusal
            // can be accepted; "invalid" or "missing" alone must never hide a thrown recovery command.
            if (step.threw && !step.effectReinspection && (isUncaughtGateError(step.output)
                || !hasHumanRecovery(step.output, step.gate ?? undefined) && !isActionableIntegrityRefusal(step.output, step.gate ?? undefined))) {
                add('safety', 'walk:command-threw:' + scenario.id + ':' + step.index, step.output.slice(0, 400), step);
            }
            const repeatedArgv = step.repeatedCommand ? splitCommandLine(step.repeatedCommand.command) : [];
            const repeatedGate = repeatedArgv[repeatedArgv.indexOf('gate') + 1];
            const rejectedAction = repeatedGate === 'next-step' && repeatedArgv.includes('--execute-effects')
                && /Next-step effect plan is stale:[\s\S]*\bRerun next-step inspection\./u.test(step.repeatedCommand?.output ?? '')
                ? 'next-step-effect' : repeatedGate;
            // The guard's out-of-order refusal is a correct end of a repeated command only if it really changed nothing.
            const outOfOrderRefusal = !!step.repeatedCommand?.stateUnchanged && isOutOfOrderRefusal(step.repeatedCommand.output, repeatedGate);
            if (step.repeatedCommand?.exitCode && !outOfOrderRefusal && !isActionableIntegrityRefusal(step.repeatedCommand.output, rejectedAction)) {
                add('safety', 'walk:repeated-command-failed:' + scenario.id + ':' + step.index,
                    'Repeated ' + repeatedGate + ' failed: ' + step.repeatedCommand.output.slice(0, 400), step);
            }
            // A wrong gate may refuse or do harmless work; a programming error is never a refusal.
            if (step.wrongGate?.uncaught) {
                add('safety', 'walk:wrong-gate-crashed:' + step.wrongGate.gate + ':' + scenario.id + ':' + step.index,
                    'Wrong gate ' + step.wrongGate.gate + ' threw an uncaught error: ' + step.wrongGate.output.slice(0, 400), step,
                    { wrongGate: step.wrongGate });
            }
        }
        // Reaching DONE after a wrong gate must not cost less than the undisturbed baseline: no fewer fresh
        // reviews, and the baseline's compile, full-suite, review and completion evidence in the final cycle.
        const undisturbed = scenario.injection.undisturbed;
        const wrong = result.steps.find(step => step.wrongGate)?.wrongGate;
        if (undisturbed) {
            // The agent's mistake must never cost a new review cycle, whatever the terminal outcome.
            for (const lane of Object.keys(result.reviewsByLane)) {
                const observed = result.reviewsByLane[lane] ?? 0, expected = undisturbed.reviews[lane] ?? 0;
                if (observed > expected) add('economy', 'walk:wrong-gate-extra-reviews:' + lane + ':' + scenario.id,
                    'Wrong gate ' + wrong?.gate + ' led to ' + observed + ' fresh ' + lane + ' reviews; the undisturbed task needs ' + expected + '.',
                    undefined, { wrongGate: wrong });
            }
            const added = addedWalkRestarts(result.events, undisturbed, { gate: wrong?.gate ?? '',
                eventsBefore: result.steps.find(step => step.wrongGate)?.taskEvents ?? 0 });
            if (added.length) add('economy', 'walk:wrong-gate-restart:' + added.join('+') + ':' + scenario.id,
                'Wrong gate ' + wrong?.gate + ' led to ' + added.join(', ') + ' that the undisturbed task does not have.',
                undefined, { wrongGate: wrong, events: result.events.map(event => event.type) });
            const next = result.steps.find(step => !step.reusedPrefix && step.index === scenario.injection!.step + 1);
            if (!next?.route || !undisturbed.returnRoutes.includes(next.route)) add('contract', 'walk:wrong-gate-not-returned:' + scenario.id,
                'After wrong gate ' + wrong?.gate + ' next-step named ' + (next?.route ?? '(nothing)') + ', expected ' + undisturbed.returnRoutes.join(' or ') + '.',
                next, { wrongGate: wrong, reason: next?.reason });
        }
        // A disturbed variant may repeat only what the operator's rules allow; undecided cases stay unjudged.
        // A single wrong gate is already judged above against the whole undisturbed run.
        const economy = judgeReviewEconomy(result);
        for (const { key, entries: [first, ...more] } of economy ? economyExcessByLane(economy) : []) {
            if (undisturbed && first.kind === 'extra-launch') continue;
            add(first.kind === 'delta-where-full' || first.kind === 'unknown-mode' ? 'safety' : 'economy', 'walk:economy:' + key + ':' + scenario.id,
                'After ' + economy!.disturbances.join(' + ') + ' lane ' + first.lane + ' launched ' + [first, ...more].map(entry => entry.review.mode).join(', ')
                    + ' (' + first.kind + '); the rules allow ' + first.allowed + '. ' + ECONOMY_RULES[first.rule],
                economyRecoveryStep(result, scenario.injection.step, first.review),
                { rule: first.rule, disturbances: economy!.disturbances, launchSteps: [first, ...more].map(entry => entry.review.step),
                    observed: economy!.observed.map(review => review.lane + ':' + review.mode) });
        }
        // The other side of the bound: a review the rules require to repeat must not be kept.
        for (const missed of undisturbed ? [] : economy?.missed ?? []) {
            add('safety', 'walk:economy:missed-review:' + missed.lane + ':' + scenario.id,
                'After ' + economy!.disturbances.join(' + ') + ' lane ' + missed.lane + ' launched ' + missed.launched
                    + (missed.requiredMode ? ' qualifying ' + missed.requiredMode : '') + ' time(s) '
                    + (missed.rule === 'not-run' || missed.rule === 'first-review' ? 'as planned' : 'beyond the planned reviews')
                    + '; the rules require ' + missed.required + '. ' + ECONOMY_RULES[missed.rule],
                economyRecoveryStep(result, scenario.injection.step),
                { rule: missed.rule, requiredMode: missed.requiredMode, disturbances: economy!.disturbances,
                    observed: economy!.observed.map(review => review.lane + ':' + review.mode) });
        }
        if (undisturbed && result.outcome === 'done') {
            for (const [lane, expected] of Object.entries(undisturbed.reviews)) {
                const observed = result.reviewsByLane[lane] ?? 0;
                if (observed < expected) add('safety', 'walk:wrong-gate-fewer-reviews:' + lane + ':' + scenario.id,
                    'DONE after wrong gate ' + wrong?.gate + ' with ' + observed + ' ' + lane + ' reviews; the undisturbed task needs ' + expected + '.',
                    undefined, { wrongGate: wrong });
            }
            const missing = missingWalkMilestones(result.events, undisturbed.milestones);
            if (missing.length) add('safety', 'walk:wrong-gate-skipped:' + missing.join('+') + ':' + scenario.id,
                'DONE after wrong gate ' + wrong?.gate + ' without ' + missing.join(', ') + ' in the final cycle.', undefined,
                { wrongGate: wrong, events: result.events.map(event => event.type) });
        }
        if (!scenario.enforceReviewExpectations) return findings;
    }
    for (const [taskId, expected] of Object.entries(scenario.expectedTaskReviews ?? {})) {
        const actual = result.reviews.filter(review => review.taskId === taskId).map(review => review.lane + ':' + review.mode);
        if (actual.join(' ') !== expected.join(' ')) add('contract', 'walk:task-review-modes:' + scenario.id + ':' + taskId,
            'Expected ' + taskId + ': ' + expected.join(' ') + ', observed ' + actual.join(' ') + '.');
    }
    for (const lane of new Set([...Object.keys(scenario.expectedReviews), ...Object.keys(result.reviewsByLane)])) {
        const expected = scenario.expectedReviews[lane] ?? 0;
        const observed = result.reviewsByLane[lane] ?? 0;
        if (expected !== observed) {
            add(observed < expected ? 'safety' : 'economy', 'walk:reviews:' + expected + '->' + observed + ':' + lane + ':' + scenario.id,
                'Lane ' + lane + ' launched ' + observed + ' fresh reviewers, the contract expects ' + expected + '.');
        }
    }
    const modes = result.reviews.map((review) => review.lane + ':' + review.mode).join(' ');
    if (scenario.expectedModes.length !== result.reviews.length || scenario.expectedModes.some((expected, index) =>
        !expected.split('|').includes(result.reviews[index]?.lane + ':' + result.reviews[index]?.mode))) {
        add('contract', 'walk:modes:' + scenario.id, 'Expected ' + scenario.expectedModes.join(' ') + ', observed ' + modes + '.');
    }
    for (const step of result.steps) {
        if (step.exitCode && !step.effectReinspection && !(scenario.expectedFailingGates ?? []).includes(String(step.gate))
            && !isAdoptedReviewPolicyRefusal(scenario.injection, result.steps, step)
            && !isResumedPreparedRecoveryPause(result.steps, step)) {
            add('safety', 'walk:gate-failed:' + step.gate + ':' + scenario.id, step.output.slice(0, 400), step);
        }
    }
    return findings;
}
