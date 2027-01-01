import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createTaskTestScopeMatcher, isTestScopePath } from '../../../core/file-role-bindings';
import { resolveGardaCliPrefix } from '../../../core/garda-cli-prefix';
import { joinOrchestratorPath } from '../../../core/orchestrator-paths';
import { appendMandatoryTaskEvent, assertValidTaskId, readTaskTimelineJsonlEntries, signedTaskHistoryEntries } from '../../../gate-runtime/task-events';
import { matchesRecordedFailureRecheck } from '../../../gates/full-suite/recorded-out-of-scope-follow-ups';
import { buildTaskTestSelectionCommand } from '../../../gates/next-step/next-step-task-test-selection-command';
import { getClassificationConfig } from '../../../gates/preflight/classify-change-config';
import { computeSnapshotFingerprint } from '../../../gates/workspace/workspace-snapshot-cache';
import { validateFullSuiteCommandContract } from '../gate-flows/full-suite/full-suite-command-contract';
import type { ParsedOptionsRecord, WorkflowCommandRoots, WorkflowFileConfigData } from './workflow-command-types';
import { describePlanProblem, describeReasonProblem, describeUnmappedCheckFiles, readTaskTestPlan, validateTargets } from './workflow-command-test-selection-declaration';
import { carryUnresolvedFailures, failCarriedTargets, readCarriedTargets } from './workflow-command-test-selection-failures';
import type { TaskTestSelectionAuthority } from './workflow-command-test-selection-reader';
import { readCurrentPreflight, readCurrentTask } from './workflow-command-test-selection-scope';
import { canonicalTarget, changedPath, fail, readCommandInputs, readTarget, testBasenameConflict } from './workflow-command-test-selection-targets';

export {
    readDeclaredTaskTestSelection, readReviewedTaskTestSelection, readTaskTestSelection,
    type CurrentTaskTestSelection, type TaskTestSelectionAuthority
} from './workflow-command-test-selection-reader';

interface SelectionRequest {
    root: string;
    taskId: string;
    reason: string;
    focusedPaths: string[];
}

/** Admit the option combination, the current worktree and the enabled test gate; null without a selection option. */
function readSelectionRequest(
    options: ParsedOptionsRecord, roots: WorkflowCommandRoots,
    current: WorkflowFileConfigData, next: WorkflowFileConfigData, requestedFields: readonly string[]
): SelectionRequest | null {
    const selectionRequested = ['taskId', 'taskTestSelectionReason', 'focusedRequiredTestPath', 'taskTestPlan']
        .some(key => options[key] !== undefined);
    if (!selectionRequested) return null;
    if (typeof options.taskId !== 'string' || typeof options.taskTestSelectionReason !== 'string'
        || (options.focusedRequiredTestPath !== undefined && !Array.isArray(options.focusedRequiredTestPath))) {
        fail('--task-id and --reason are required; declare task targets with --focused-required-test-path or --task-test-plan.');
    }
    if (requestedFields.length !== 1 || requestedFields[0] !== 'full_suite_validation.command'
        || options.mutationSource && options.mutationSource !== 'cli') {
        fail('only full_suite_validation.command may be requested through the CLI selector, including no-op setting requests.');
    }
    const root = fs.realpathSync.native(roots.targetRoot);
    if (root !== fs.realpathSync.native(process.cwd())
        || fs.realpathSync.native(roots.bundleRoot) !== fs.realpathSync.native(joinOrchestratorPath(root, ''))) {
        fail('target and bundle roots must be the current canonical worktree.');
    }
    if (current.full_suite_validation.enabled !== true || next.full_suite_validation.enabled !== true) {
        fail('the enabled test gate must be preserved.');
    }
    return { root, taskId: assertValidTaskId(options.taskId), reason: options.taskTestSelectionReason.trim(),
        focusedPaths: options.focusedRequiredTestPath ?? [] };
}

export function resolveTaskTestSelectionAuthority(
    options: ParsedOptionsRecord, roots: WorkflowCommandRoots,
    current: WorkflowFileConfigData, next: WorkflowFileConfigData, requestedFields: readonly string[]
): TaskTestSelectionAuthority | null {
    const request = readSelectionRequest(options, roots, current, next, requestedFields);
    if (!request) return null;
    const { root, taskId, reason, focusedPaths } = request;
    const bracketed = new Set<string>();
    const { declaration, input: declarationInput } = readTaskTestPlan(root, options.taskTestPlan, bracketed);
    const explicitTargets = focusedPaths.map(file => canonicalTarget(file, bracketed));
    if (new Set(explicitTargets).size !== explicitTargets.length) fail('duplicate test targets are not allowed.');
    const targets = [...new Set([...explicitTargets, ...(declaration.targets ?? []).map(target => target.path)])];
    const bound = readCurrentTask(roots, taskId);
    for (const target of targets) if (!bracketed.has(target)) readTarget(root, target);
    const preflight = readCurrentPreflight(roots, taskId, bound.entryHash);
    const classification = getClassificationConfig(root);
    const changedPaths = preflight.changedFiles.map(changedPath);
    const recheck = preflight.recordedFailureRecheck;
    for (const file of bracketed) {
        if (!recheck?.targets.includes(file) && (!changedPaths.includes(file)
            || !isTestScopePath(file, classification.test_trigger_regexes, classification.file_roles)))
            fail('test targets must be explicit repository-relative files without traversal or globs.');
        readTarget(root, file);
    }
    const command = next.full_suite_validation.command;
    if (recheck && (command !== recheck.command
        || recheck.targets.some(target => !targets.includes(target)))) {
        fail('select the original authenticated failure command and all recorded test targets.');
    }
    const reasonProblem = describeReasonProblem(taskId, reason, targets,
        [...new Set([...bound.plannedFiles, ...preflight.changedFiles, ...(recheck?.targets ?? [])])], declaration);
    const supportPaths = (declaration.support ?? []).map(item => canonicalTarget(item.path));
    const isTaskTest = createTaskTestScopeMatcher(classification.test_trigger_regexes, classification.file_roles, targets, supportPaths);
    const changedTests = changedPaths.filter(target => isTaskTest(target) && fs.existsSync(path.join(root, target))).sort();
    const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(path.join(roots.bundleRoot, 'runtime/task-events', `${taskId}.jsonl`)));
    const { requiredTargets, retargeted, selectedIdentity } = readCarriedTargets(entries, command);
    const allTargets = [...new Set([...targets, ...changedTests, ...requiredTargets])];
    for (const target of allTargets) readTarget(root, target);
    const taskPaths = new Set([...bound.plannedFiles, ...changedPaths]);
    const checkFiles = describeUnmappedCheckFiles(command, targets, allTargets, declaration, taskPaths, classification);
    if (reasonProblem || checkFiles) {
        const plan = checkFiles?.declaration ?? declaration;
        const planPaths = [...new Set([...allTargets, ...(plan.targets ?? []).map(target => target.path), ...supportPaths])];
        const planProblem = [checkFiles?.open, describePlanProblem(command, planPaths, root, plan)].filter(Boolean).join(' ');
        const givenPlan = options.taskTestPlan === undefined ? undefined : String(options.taskTestPlan);
        // A plan kept in a file stays there: the selection binds that file.
        const planFile = givenPlan?.startsWith('@') ? givenPlan : undefined;
        const planArgument = checkFiles && !planFile ? JSON.stringify(plan) : givenPlan;
        const savePlan = checkFiles && planFile ? `First save this plan in ${planFile.slice(1)}: ${JSON.stringify(plan)} ` : '';
        const corrected = buildTaskTestSelectionCommand(resolveGardaCliPrefix(root), taskId, focusedPaths,
            current.task_test_selection?.require_operator_confirmation === true, undefined,
            { command, reason: reasonProblem?.correctedReason ?? reason }, planArgument === undefined ? undefined : plan, planArgument);
        fail(`${[checkFiles?.message, reasonProblem?.message].filter(Boolean).join(' ')} ${savePlan}${planProblem ? `${planProblem} Corrected command, still without that change` : 'Corrected command'}: ${corrected}`);
    }
    for (const target of supportPaths) readTarget(root, target);
    const planWith = (carried: readonly string[]) =>
        validateTargets(command, [...new Set([...allTargets, ...carried, ...supportPaths])], root, declaration);
    try { if (retargeted) planWith([]); }
    catch (error) { failCarriedTargets(error); }
    const recordedFailures = carryUnresolvedFailures(root, taskId, bound.entryHash, entries, command, planWith);
    const direct = validateFullSuiteCommandContract(command);
    if (!direct.supported) fail(direct.violation || 'unsupported direct argv command.');
    const commandInputs = new Map<string, string>();
    if (declarationInput) commandInputs.set(declarationInput.path, declarationInput.sha256);
    if (!allTargets.length) fail('declare at least one --focused-required-test-path or a target in --task-test-plan for this task.');
    const validationPlan = planWith([]);
    const conflict = testBasenameConflict(root, validationPlan, Boolean(recheck));
    if (conflict) fail(conflict);
    if (recheck && !matchesRecordedFailureRecheck(validationPlan, recheck))
        fail('keep the authenticated target and support mappings of the recorded failure command.');
    for (const input of [...readCommandInputs(root, command), ...validationPlan.support]) commandInputs.set(input.path, input.sha256);
    validationPlan.inputs = [...commandInputs].map(([path, sha256]) => ({ path, sha256 }));
    const workspace = computeSnapshotFingerprint(root, 'explicit_changed_files', true, allTargets);
    if (!workspace.headSha) fail('a real Git worktree is required.');
    const decisionUtc = new Date().toISOString();
    validationPlan.binding = { task_id: taskId, workspace_root: root, task_mode_entry_sha256: bound.entryHash,
        preflight_sha256: preflight.hash, ...preflight.scope, selected_at: decisionUtc };
    return { schema_version: 1, origin: 'task_scoped_test_selection', decision_utc: decisionUtc,
        task_id: taskId, workspace_root: root, workspace_fingerprint: workspace.fingerprint,
        head_sha: workspace.headSha, task_paths: [...taskPaths].sort(),
        task_mode_entry_sha256: bound.entryHash, task_mode_artifact_sha256: bound.artifactHash,
        preflight_sha256: preflight.hash, preflight_scope: preflight.scope, changed_tests: changedTests, command,
        require_operator_confirmation: current.task_test_selection?.require_operator_confirmation === true,
        reason, targets: allTargets.map(target => readTarget(root, target)), validation_plan: validationPlan,
        ...(selectedIdentity ? { previous_selection_sha256: selectedIdentity } : {}),
        ...(commandInputs.size > 0
            ? { command_inputs: [...commandInputs].map(([path, sha256]) => ({ path, sha256 })) } : {}),
        ...(recordedFailures.length ? { recorded_out_of_scope_failures: recordedFailures } : {}) };
}

export function assertTaskTestSelectionCurrent(roots: WorkflowCommandRoots, authority: TaskTestSelectionAuthority): void {
    const current = readCurrentTask(roots, authority.task_id);
    const preflight = readCurrentPreflight(roots, authority.task_id, current.entryHash);
    const workspace = computeSnapshotFingerprint(roots.targetRoot, 'explicit_changed_files', true, authority.targets.map(target => target.path));
    if (current.entryHash !== authority.task_mode_entry_sha256 || current.artifactHash !== authority.task_mode_artifact_sha256
        || preflight.hash !== authority.preflight_sha256
        || workspace.fingerprint !== authority.workspace_fingerprint || workspace.headSha !== authority.head_sha
        || (authority.command_inputs && !isDeepStrictEqual(authority.command_inputs.map(input => readTarget(roots.targetRoot, input.path)), authority.command_inputs))
        || !isDeepStrictEqual(authority.targets.map(target => readTarget(roots.targetRoot, target.path)), authority.targets)) {
        fail('task cycle, worktree or test target content changed before publication.');
    }
}

/** The integrity-protected task event is both the audit record and the stored decision. */
export function publishTaskTestSelection(roots: WorkflowCommandRoots, authority: TaskTestSelectionAuthority,
    checkSettings?: () => void): string {
    const timeline = path.join(roots.bundleRoot, 'runtime/task-events', `${authority.task_id}.jsonl`);
    assertTaskTestSelectionCurrent(roots, authority);
    appendMandatoryTaskEvent(roots.bundleRoot, authority.task_id, 'TASK_TEST_SELECTION_RECORDED', 'PASS',
        'Task test command selected.', { task_test_selection_authority: authority },
        { actor: 'task-selection-command', validateBeforeCanonicalAppend: () => {
            assertTaskTestSelectionCurrent(roots, authority);
            // Recheck the decision under this task's append lock, without serializing unrelated tasks.
            const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(timeline));
            const latest = readCarriedTargets(entries, authority.command);
            if (latest.selectedIdentity !== (authority.previous_selection_sha256 ?? null)
                || latest.requiredTargets.some(file => !authority.targets.some(target => target.path === file))) {
                fail('the test selection changed before publication. Repeat the selection with the current targets.');
            }
            checkSettings?.();
        } });
    return timeline;
}
