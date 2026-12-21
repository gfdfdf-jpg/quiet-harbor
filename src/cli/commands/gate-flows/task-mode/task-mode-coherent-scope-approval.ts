import { isOrchestratorSourceCheckout } from '../../../../gates/shared/helpers';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { joinOrchestratorPath } from '../../../../core/orchestrator-paths';
import { inspectTaskEventFile, readTaskTimelineJsonlEntries, signedTaskHistoryEntries } from '../../../../gate-runtime/task-events';
import { parseOperatorConfirmationYes, validateFreshOperatorConfirmation } from '../../../../core/operator-confirmation';
import { taskIntentSha256 } from '../../../../gates/review-context/review-context-task-intent';
import type { TaskModeEvidenceResult } from '../../../../gates/task-mode/task-mode-contracts';
import { getPreflightContext, buildScopeContentFingerprint } from '../../../../gates/compile/compile-gate';
import { loadTaskFullSuiteConfig } from '../../../../gates/full-suite/task-full-suite-config';
import { CODE_EXTENSION_GROUP, DEFAULT_RUNTIME_ROOTS } from '../../../../policy/default-path-regexes';
import { getClassificationConfig } from '../../../../gates/preflight/classify-change-config';
import { resolveFullSuiteValidationRunMarkerPath } from '../../../../gates/full-suite/full-suite-validation-run-marker';
import * as fs from 'node:fs';
import { isTestScopePath } from '../../../../core/file-role-bindings';
import { readGitTreeEntriesForPaths, runGitBinary, splitNulList } from '../../../../core/git-helpers';
import { readValidationFile, validationDigest } from '../../../../core/project-validation-identity';
import { taskValidationProcessViolations } from '../../../../core/task-validation-plan';
import { validationPathKey } from '../../../../core/validation-relative-path';
import { findOtherActiveImplementationOwners } from '../../../../gates/workspace/active-implementation-ownership';
import { resolveTaskModeEntryScope } from './task-mode-entry-scope';
import { bindContainedDestination } from '../../../../core/contained-filesystem';
import { readNavigatorRoute } from '../support/out-of-order-gate-guard';

export interface CoherentScopeApproval {
    approved_at_utc?: string;
    agent_task_test_repair?: AgentTaskTestRepair;
    agent_scope_expansion?: Pick<AgentTaskTestRepair, 'reason' | 'candidate_content_sha256'> & { review_type?: string };
    added_files: string[];
    previous_task_mode_sha256: string;
    previous_task_mode_event_sha256: string;
    previous_preflight_path: string;
    previous_preflight_sha256: string;
    previous_preflight_event_sha256: string;
    previous_timeline_head_sha256: string;
    task_intent_sha256: string;
}

export function readCoherentScopeTimeline(repoRoot: string, taskId: string, allowLegacyOnly = false): Readonly<Record<string, unknown>>[] {
    const events: Readonly<Record<string, unknown>>[] = [];
    const result = inspectTaskEventFile(joinOrchestratorPath(repoRoot, 'runtime/task-events/' + taskId + '.jsonl'), taskId,
        { onIntegrityEvent: event => { events.push(event); } });
    if (result.status === 'PASS' || result.status === 'PASS_WITH_LEGACY_PREFIX') return events;
    if (allowLegacyOnly && result.status === 'LEGACY_ONLY') return [];
    throw new Error('Coherent scope expansion requires an authenticated task timeline.');
}

export function coherentEventHash(event?: Readonly<Record<string, unknown>>): string | null {
    return isPlainRecord(event?.integrity) && typeof event.integrity.event_sha256 === 'string' ? event.integrity.event_sha256 : null;
}

export function currentCoherentClassification(events: readonly Readonly<Record<string, unknown>>[]) {
    const classify = [...events].reverse().find(event => ['TASK_MODE_ENTERED', 'PREFLIGHT_STARTED', 'PREFLIGHT_CLASSIFIED', 'PREFLIGHT_FAILED',
        'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type)));
    return classify?.event_type === 'PREFLIGHT_CLASSIFIED' && classify.actor === 'gate'
        && isPlainRecord(classify.details) ? { event: classify, details: classify.details } : null;
}

export function readCoherentScopePredecessor(input: { repoRoot: string; taskId: string; taskMode: TaskModeEvidenceResult;
    taskModePath: string; preflightPath: string }) {
    const events = readCoherentScopeTimeline(input.repoRoot, input.taskId);
    const mode = events.filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1);
    const classify = currentCoherentClassification(events);
    const modeSha256 = fileSha256(input.taskModePath);
    const preflightSha256 = fileSha256(input.preflightPath);
    const modeEventSha256 = coherentEventHash(mode);
    const preflightEventSha256 = coherentEventHash(classify?.event);
    const timelineHeadSha256 = coherentEventHash(events.at(-1));
    if (mode?.actor !== 'gate' || mode.outcome !== 'PASS' || !modeEventSha256 || !preflightEventSha256 || !timelineHeadSha256
        || !isPlainRecord(mode.details) || path.resolve(String(mode.details.artifact_path)) !== path.resolve(input.taskModePath)
        || input.taskMode.evidence_status !== 'PASS' || !modeSha256 || modeSha256 !== input.taskMode.evidence_hash
        || !preflightSha256 || classify?.details.output_sha256 !== preflightSha256
        || path.resolve(String(classify.details.output_path)) !== path.resolve(input.preflightPath))
        throw new Error('Coherent scope expansion requires the current authenticated task-mode entry and preflight.');
    return {
        previous_task_mode_sha256: modeSha256, previous_task_mode_event_sha256: modeEventSha256,
        previous_preflight_path: path.resolve(input.preflightPath), previous_preflight_sha256: preflightSha256,
        previous_preflight_event_sha256: preflightEventSha256, previous_timeline_head_sha256: timelineHeadSha256
    };
}

export function confirmCoherentScopeExpansion(confirmed: unknown, approvedAtUtc: string): void {
    validateFreshOperatorConfirmation({
        actionLabel: 'restart-coherent-cycle with expanded planned scope',
        confirmed: parseOperatorConfirmationYes(confirmed), confirmedAtUtc: approvedAtUtc, requireConfirmedAtUtc: true,
        instruction: 'Ask the operator to approve the exact added files and the coherent-cycle restart together, then pass the confirmation and its timestamp.'
    });
}

export interface AgentTaskTestRepair {
    authority: 'agent_task_test_repair';
    reason: string;
    failure_event_sha256: string;
    failure_artifact_sha256: string;
    candidate_content_sha256: Record<string, string>;
}

const REPAIR_SOURCE_PATH = new RegExp('\\.' + CODE_EXTENSION_GROUP + '$', 'iu');
const REPAIR_SOURCE_ROOT = new RegExp('(?:^|/)(?:' + DEFAULT_RUNTIME_ROOTS.map(root => root.slice(0, -1)).join('|') + ')/', 'iu');

export function readAgentScopeExpansion(input: {
    repoRoot: string; taskId: string; preflightPath: string; taskMode: TaskModeEvidenceResult;
    addedFiles: string[]; reason: string; admittedReviewType?: string;
}): Pick<CoherentScopeApproval, 'agent_task_test_repair' | 'agent_scope_expansion'> {
    const { repoRoot, taskId, preflightPath, taskMode, addedFiles, reason } = input;
    const refusal = (problem: string): never => { throw new Error('Automatic scope expansion refused: ' + problem); };
    const sourceWork = taskMode.orchestrator_work === true && isOrchestratorSourceCheckout(repoRoot);
    const diagnosisError = sourceWork
        ? 'give the current preflight SHA-256, reason and proposed change for each path as JSON { "src/example.ts": { "preflight": "...", "reason": "...", "change": "..." } }.'
        : 'give one agent diagnosis per exact added path with reason and change. Include preflight for a failed review, or test and observed for a failed test.';
    if (!addedFiles.length || reason.length > 2000) return refusal(diagnosisError);
    let diagnosis: unknown;
    try { diagnosis = JSON.parse(reason); } catch { return refusal(diagnosisError); }
    if (!isPlainRecord(diagnosis) || Object.keys(diagnosis).length !== addedFiles.length) return refusal(diagnosisError);
    const first = diagnosis[addedFiles[0]];
    const byPreflight = sourceWork || (isPlainRecord(first) && Object.hasOwn(first, 'preflight'));
    const currentPreflight = byPreflight ? fileSha256(preflightPath) : null;
    const citedChecks: Array<{ test: string; observed: string }> = [];
    const diagnosticText = (value: unknown): value is string => typeof value === 'string'
        && /[\p{L}\p{N}]/u.test(value) && !/[\u0000-\u001f]/u.test(value);
    for (const file of addedFiles) {
        const claim = diagnosis[file];
        if (!Object.hasOwn(diagnosis, file) || !isPlainRecord(claim) || !diagnosticText(claim.reason) || !diagnosticText(claim.change))
            return refusal(diagnosisError);
        if (byPreflight) {
            if (Object.keys(claim).length !== 3 || !currentPreflight || claim.preflight !== currentPreflight) return refusal(diagnosisError);
            continue;
        }
        if (Object.keys(claim).length !== 4 || typeof claim.test !== 'string' || typeof claim.observed !== 'string')
            return refusal(diagnosisError);
        citedChecks.push({ test: claim.test, observed: claim.observed });
    }
    const scope = resolveTaskModeEntryScope(repoRoot, addedFiles);
    if (scope.workflowConfigPlannedFiles.length || taskMode.workflow_config_work
        || (!sourceWork && (scope.protectedPlannedFiles.length || taskMode.orchestrator_work)))
        return refusal('protected files and protected work require the existing operator path.');
    const inherited = new Set(taskMode.dirty_workspace_baseline?.changed_files.map(validationPathKey));
    if (taskMode.plan
        || findOtherActiveImplementationOwners(repoRoot, taskId).length)
        return refusal('a frozen plan or another workspace owner requires the existing operator path.');
    if (!isDeepStrictEqual(scope.plannedChangedFiles, addedFiles))
        return refusal('request only exact, canonical added paths.');

    const preflight = getPreflightContext(preflightPath, taskId);
    const allowed = new Set(preflight.changed_files.map(validationPathKey));
    const initiallyPlanned = new Set(taskMode.planned_changed_files.map(validationPathKey));
    // A worktree diff can convert stat-dirty paths. In this auto-scope probe, never hand bytes to configured drivers.
    const gitTimeout = { timeoutMs: 10000 };
    const drivers = splitNulList(runGitBinary(repoRoot,
        ['config', '--includes', '--null', '--name-only', '--get-regexp', '^filter[.].*[.](clean|process)$'],
        { ...gitTimeout, allowFailure: true, allowedFailureExitCodes: [1] }));
    if (drivers.some(key => !/^filter\.[\w.-]+\.(?:clean|process)$/u.test(key)))
        return refusal('cannot isolate custom Git conversions for the workspace probe.');
    const gitRead = ['--no-optional-locks', '-c', 'core.fsmonitor=false',
        ...[...new Set(drivers)].flatMap(key => ['-c', key + '='])];
    // Do not infer a complete ordinary worktree from a sparse/hidden index or a nested Git repository.
    const index = splitNulList(runGitBinary(repoRoot, [...gitRead, 'ls-files', '--no-recurse-submodules', '-v', '--stage', '-z'], gitTimeout));
    if (index.some(entry => !/^H (?:100644|100755|120000) [a-f0-9]+ 0\t/u.test(entry)))
        return refusal('hidden index flags, unresolved index entries or gitlinks require the existing operator path.');
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z'];
    const stagedOnly = byPreflight && preflight.detection_source === 'git_staged_only';
    const currentPaths = splitNulList(runGitBinary(repoRoot, [...gitRead, ...diff, '--cached'], gitTimeout));
    const additions = new Set(addedFiles.map(validationPathKey));
    const unstaged = splitNulList(runGitBinary(repoRoot, [...gitRead, ...diff], gitTimeout));
    currentPaths.push(...unstaged.filter(file => !stagedOnly || additions.has(validationPathKey(file))));
    currentPaths.push(...splitNulList(runGitBinary(repoRoot,
        [...gitRead, 'ls-files', '--others', '--exclude-standard', '-z'], gitTimeout))
        .filter(file => !stagedOnly || additions.has(validationPathKey(file))));
    if (currentPaths.some(file => !inherited.has(validationPathKey(file))
            && (!allowed.has(validationPathKey(file)) || !initiallyPlanned.has(validationPathKey(file))))
        || addedFiles.some(file => inherited.has(validationPathKey(file)) || allowed.has(validationPathKey(file))
            || initiallyPlanned.has(validationPathKey(file))))
        return refusal('the workspace contains changes outside the current task; add only unchanged paths.');
    if (!['git_auto', 'explicit_changed_files', ...(byPreflight ? ['git_staged_only'] : [])].includes(preflight.detection_source)
        || !preflight.scope_content_sha256 || preflight.scope_content_sha256
            !== buildScopeContentFingerprint(repoRoot, preflight.detection_source, preflight.changed_files))
        return refusal('current workspace bytes differ from the classified scope.');

    if (fs.existsSync(resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId)))
        return refusal('a task-test execution is active or interrupted; recover it first.');
    const events = readCoherentScopeTimeline(repoRoot, taskId);
    const entry = events.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
    const modeRecord = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(
        joinOrchestratorPath(repoRoot, 'runtime/task-events/' + taskId + '.jsonl')))
        .filter(item => item.record?.event_type === 'TASK_MODE_ENTERED').at(-1);
    if (!modeRecord?.record || !coherentEventHash(modeRecord.record)
        || coherentEventHash(modeRecord.record) !== coherentEventHash(events[entry])
        || modeRecord.record?.outcome !== 'PASS' || !taskMode.evidence_hash
        || taskMode.evidence_hash !== fileSha256(taskMode.evidence_path ?? ''))
        return refusal('requires current native task-mode event and artifact bindings.');
    function candidateHashes() {
        const entries = readGitTreeEntriesForPaths(repoRoot, 'HEAD', addedFiles);
        const candidateContent = addedFiles.map(file => {
            const entry = entries.get(file);
            // Bind absence just like file contents. Publication repeats this check under the append lock.
            if (!entry && byPreflight && REPAIR_SOURCE_PATH.test(file) && !file.split('/').some(part => part.startsWith('.'))) {
                const target = bindContainedDestination(repoRoot, path.resolve(repoRoot, file));
                if (target.missingAt && !runGitBinary(repoRoot, [...gitRead, 'check-ignore', '--', file],
                    { ...gitTimeout, allowFailure: true, allowedFailureExitCodes: [1] }).length)
                    return [file, 'absent'] as const;
            }
            if (!entry || !['100644', '100755'].includes(entry.mode) || entry.type !== 'blob' || !REPAIR_SOURCE_PATH.test(file))
                return refusal('candidate is not an unchanged ordinary tracked source: ' + file);
            const candidate = readValidationFile(repoRoot, file, 8 * 1024 * 1024);
            const base = runGitBinary(repoRoot, ['cat-file', 'blob', entry.objectId], { maxBuffer: 8 * 1024 * 1024 });
            if (!candidate.bytes.equals(base)) {
                // Respect built-in Git checkout normalization, without explicitly invoking a custom clean driver.
                const attrs = splitNulList(runGitBinary(repoRoot, [...gitRead, 'check-attr', '-z', '--all', '--', file], gitTimeout));
                // A direct attribute query's "unset" and "unspecified" text can also be literal driver names.
                if (attrs.length % 3 !== 0 || attrs.some((value, i) => i % 3 === 0 ? value !== file : i % 3 === 1 && value === 'filter')
                    || runGitBinary(repoRoot, [...gitRead, 'hash-object', '--path=' + file, '--stdin'],
                        { ...gitTimeout, input: candidate.bytes }).toString('utf8').trim() !== entry.objectId)
                    return refusal('candidate differs from its tracked baseline after safe Git normalization: ' + file);
            }
            return [file, candidate.identity.sha256] as const;
        });
        return Object.fromEntries(candidateContent);
    }
    const eventsInCycle = events.slice(entry + 1);
    const classification = getClassificationConfig(repoRoot);
    const intermediate = eventsInCycle.filter(event => event.event_type === 'INTERMEDIATE_COMMAND_RUN').at(-1);
    const validation = intermediate?.details;
    if (!byPreflight && intermediate?.actor === 'gate' && intermediate.outcome === 'FAILED'
        && isPlainRecord(validation) && validation.command_source === 'validation'
        && typeof validation.exit_code === 'number' && validation.exit_code !== 0 && validation.output_truncated === false
        && validation.preflight_sha256 === fileSha256(preflightPath)
        && validation.scope_content_sha256_before === preflight.scope_content_sha256
        && validation.scope_content_sha256_after === preflight.scope_content_sha256
        && typeof validation.output_artifact_path === 'string'
        && addedFiles.every(file => isTestScopePath(file, classification.test_trigger_regexes, classification.file_roles))) {
        const log = readValidationFile(repoRoot, path.relative(repoRoot, validation.output_artifact_path).replace(/\\/gu, '/'),
            8 * 1024 * 1024);
        const output = log.bytes.toString('utf8');
        if (validation.output_artifact_sha256 === log.identity.sha256 && citedChecks.every(check =>
            addedFiles.includes(check.test) && diagnosticText(check.observed) && output.includes(check.observed)
            && output.includes(path.parse(check.test).name))) {
            return { agent_scope_expansion: { reason: JSON.stringify(diagnosis), candidate_content_sha256: candidateHashes() } };
        }
    }
    if (byPreflight) {
        if (addedFiles.some(file => sourceWork ? !/^(?:src|tests)\//u.test(file)
            : !REPAIR_SOURCE_ROOT.test(file) && !isTestScopePath(file, classification.test_trigger_regexes, classification.file_roles))
            || eventsInCycle.some(event => ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE', 'COMPLETION_GATE_PASSED',
                'TASK_DONE', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type))))
            return refusal('only source and test files in the current open implementation or review are eligible.');
        // Publication holds the review lock and has already checked the exact timeline head.
        // Recheck the admitted review bytes there, without invoking the navigator under its own lock.
        let reviewType = input.admittedReviewType;
        if (!sourceWork && !reviewType) {
            const route = readNavigatorRoute(repoRoot, taskId);
            if (route?.nextGate !== 'implementation' || !route.failedReviewType)
                return refusal('a project preflight diagnosis requires a current failed review routed to implementation.');
            reviewType = route.failedReviewType;
        }
        if (reviewType) {
            const review = eventsInCycle.filter(e => e.event_type === 'REVIEW_RECORDED' && e.actor === 'gate'
                && isPlainRecord(e.details) && e.details.review_type === reviewType).at(-1)?.details;
            if (!isPlainRecord(review) || review.preflight_sha256 !== currentPreflight || !review.review_artifact_sha256
                || review.review_artifact_sha256 !== fileSha256(String(review.review_artifact_path)))
                return refusal('the recorded review no longer matches the current task.');
        }
        return { agent_scope_expansion: { reason: JSON.stringify(diagnosis), candidate_content_sha256: candidateHashes(),
            ...(reviewType ? { review_type: reviewType } : {}) } };
    }
    const compile = eventsInCycle.filter(event => ['COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED'].includes(String(event.event_type))).at(-1);
    const compileBoundary = compile ? eventsInCycle.indexOf(compile) : -1;
    const failure = eventsInCycle.filter(event => /^FULL_SUITE_VALIDATION_(?:PASSED|FAILED|WARNED|SKIPPED)$/u.test(String(event.event_type))).at(-1);
    const details = failure?.details;
    const failureEvent = coherentEventHash(failure);
    const selection = loadTaskFullSuiteConfig(repoRoot, taskId);
    const plan = selection.selection.plan;
    if (entry < 0 || !compile || compile.event_type !== 'COMPILE_GATE_PASSED'
        || compile.actor !== 'gate' || compile.outcome !== 'PASS'
        || eventsInCycle.slice(compileBoundary + 1).some(event => [
            'REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE', 'COMPLETION_GATE_PASSED',
            'TASK_DONE', 'TASK_RESET', 'TASK_DISCARDED'
        ].includes(String(event.event_type)))
        || !failure || eventsInCycle.indexOf(failure) <= compileBoundary || failure.event_type !== 'FULL_SUITE_VALIDATION_FAILED'
        || failure.actor !== 'gate' || failure.outcome !== 'FAIL' || !failureEvent || !isPlainRecord(details)
        || !selection.config.enabled || selection.selection.status !== 'current' || !plan?.binding || !plan.targets.length
        || plan.binding.preflight_sha256 !== fileSha256(preflightPath)
        || plan.binding.task_mode_entry_sha256 !== validationDigest(modeRecord.rawLine.trim())
        || !isPlainRecord(details.cycle_binding) || details.cycle_binding.task_id !== taskId
        || details.cycle_binding.preflight_sha256 !== plan.binding.preflight_sha256
        || details.cycle_binding.compile_gate_timestamp !== compile.timestamp_utc
        || !isPlainRecord(compile.details) || compile.details.preflight_hash_sha256 !== plan.binding.preflight_sha256)
        return refusal('requires a current authenticated failed mandatory task test and matching compile and selection.');
    const processScope = validationDigest([details.cycle_binding.scope_binding, plan]);
    const failurePath = joinOrchestratorPath(repoRoot, 'runtime/reviews/' + taskId + '-full-suite-validation.json');
    if (typeof details.artifact_path !== 'string' || path.resolve(details.artifact_path) !== path.resolve(failurePath))
        return refusal('requires the current native task-test failure artifact.');
    const retained = readValidationFile(repoRoot, path.relative(repoRoot, failurePath).replace(/\\/gu, '/'), 8 * 1024 * 1024);
    const artifact: unknown = JSON.parse(retained.bytes.toString('utf8'));
    if (!isPlainRecord(artifact) || details.artifact_sha256 !== retained.identity.sha256
        || artifact.status !== 'FAILED' || artifact.enabled !== true || artifact.required === false
        || artifact.command_executed === false || artifact.timed_out !== false
        || artifact.out_of_scope_failure_detected === true || artifact.harness_failure_detected === true
        || artifact.in_scope_failure_detected !== true || !isPlainRecord(artifact.failure_evidence)
        || artifact.failure_evidence.failure_kind !== 'assertion'
        || artifact.command !== selection.selection.command || details.command !== artifact.command
        || !isDeepStrictEqual(artifact.cycle_binding, details.cycle_binding)
        || !isDeepStrictEqual(artifact.task_test_validation_plan, plan)
        || taskValidationProcessViolations(plan, artifact.task_test_process_evidence, 'failure').length
        || !isPlainRecord(artifact.task_test_process_evidence)
        || !Array.isArray(artifact.task_test_process_evidence.invocations)
        || artifact.task_test_process_evidence.invocations.some(invocation => !isPlainRecord(invocation)
            || invocation.scope_before !== processScope))
        return refusal('requires an executed selected test failure with the current task and workspace binding.');
    const invocations = artifact.task_test_process_evidence.invocations;
    const failedTests = new Set(plan.targets.filter(target => invocations[target.invocation]?.exit_code)
        .map(target => target.path));
    const topFailures = artifact.failure_evidence.top_failures;
    if (!Array.isArray(topFailures) || citedChecks.some(check => !failedTests.has(check.test)
        || !topFailures.some(failure => isPlainRecord(failure) && failure.kind === 'assertion'
            && failure.source === 'main_output' && failure.test_name === check.observed
            && (typeof failure.file_path === 'string'
                ? validationPathKey(path.relative(repoRoot, path.resolve(repoRoot, failure.file_path))) === validationPathKey(check.test)
                : failedTests.size === 1))))
        return refusal('each diagnosis must cite an exact selected test target and an observed assertion failure attributable to it.');

    const testsAndSupport = new Set([...plan.targets, ...plan.support, ...plan.inputs].map(item => validationPathKey(item.path)));
    for (const file of addedFiles) {
        if (failedTests.has(file) && citedChecks.some(check => check.test === file)) continue;
        if (!REPAIR_SOURCE_ROOT.test(file) || isTestScopePath(file, classification.test_trigger_regexes, classification.file_roles)
            || testsAndSupport.has(validationPathKey(file)))
            return refusal('candidate is not an unchanged ordinary tracked source: ' + file);
    }
    return { agent_task_test_repair: { authority: 'agent_task_test_repair', reason: JSON.stringify(diagnosis), failure_event_sha256: failureEvent,
        failure_artifact_sha256: retained.identity.sha256, candidate_content_sha256: candidateHashes() } };
}

export function assertCoherentScopePublication(input: {
    repoRoot: string; taskId: string; taskModePath: string; previous: TaskModeEvidenceResult | null;
    plannedFiles: string[]; taskSummary: string; operatorConfirmed: unknown; operatorConfirmedAtUtc: unknown;
    approval: CoherentScopeApproval;
}): void {
    const { approval, previous } = input;
    if (!previous) throw new Error('Coherent scope approval has no current predecessor.');
    const predecessor = readCoherentScopePredecessor({ ...input, taskMode: previous, preflightPath: approval.previous_preflight_path });
    const addition = input.plannedFiles.filter(file => !previous.planned_changed_files.includes(file)).sort();
    if (!Object.entries(predecessor).every(([key, value]) => approval[key as keyof CoherentScopeApproval] === value)
        || !isDeepStrictEqual(addition, approval.added_files) || !addition.length
        || previous.planned_changed_files.some(file => !input.plannedFiles.includes(file))
        || approval.task_intent_sha256 !== taskIntentSha256(input.taskId, input.taskSummary))
        throw new Error('Coherent scope approval no longer matches the current task, preflight, planned files or intent.');
    const diagnosis = approval.agent_scope_expansion ?? approval.agent_task_test_repair;
    if (diagnosis) {
        const expected = approval.agent_scope_expansion ? { agent_scope_expansion: diagnosis } : { agent_task_test_repair: diagnosis };
        if (approval.approved_at_utc !== undefined || input.operatorConfirmed !== undefined || input.operatorConfirmedAtUtc !== undefined
            || (approval.agent_scope_expansion && approval.agent_task_test_repair)
            || !isDeepStrictEqual(expected, readAgentScopeExpansion({
                ...input, taskMode: previous, preflightPath: approval.previous_preflight_path, addedFiles: addition, reason: diagnosis.reason,
                admittedReviewType: approval.agent_scope_expansion?.review_type
            }))) throw new Error('Agent scope proof no longer matches the current task.');
    } else {
        const operatorTime = String(input.operatorConfirmedAtUtc ?? '').trim();
        if (operatorTime !== approval.approved_at_utc)
            throw new Error('Coherent scope operator confirmation no longer matches the approved time.');
        confirmCoherentScopeExpansion(input.operatorConfirmed, operatorTime);
    }
}
