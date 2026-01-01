import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { filterBuildOutputScopePaths } from '../../../../core/build-output-paths';
import { validationDigest } from '../../../../core/project-validation-identity';
import { isPlainRecord } from '../../../../core/records';
import { readTaskQueueEntries } from '../../../../core/task-queue-read';
import { validationPathKey } from '../../../../core/validation-relative-path';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { buildScopeContentFingerprint, getPreflightContext } from '../../../../gates/compile/compile-gate';
import { buildCoherentCycleRestartCommand } from '../../../../gates/completion/completion-reporting';
import { resolveFullSuiteValidationRunMarkerPath } from '../../../../gates/full-suite/full-suite-validation-run-marker';
import { resolveAuthenticatedGroupedReviewFollowUpScope } from '../../../../gates/next-step/next-step-review-artifact-readers';
import { checkGroupedPublicationRegistry } from '../../../../gates/review/review-follow-up-lineage';
import { readGitIgnoredCandidates } from '../../../../gates/review-remediation/ignored-remediation-targets';
import { isOrchestratorSourceCheckout } from '../../../../gates/shared/helpers';
import type { TaskModeEvidenceResult } from '../../../../gates/task-mode/task-mode-contracts';
import { findFilesOfOtherTasks, findRequestedFileConflicts } from '../../../../gates/workspace/active-implementation-ownership';
import { getTaskOwnedReplayChangedFiles } from '../recovery/recovery-flow-replay-scope';
import { readNavigatorRoute } from '../support/out-of-order-gate-guard';
import { probeWorkspace, readCandidateHashes, readRepairPathRoles, refuseScopeExpansion,
    type RepairPathRoles } from './task-mode-agent-scope-candidates';
import { intermediateFailureShowsChecks, isDiagnosticText, readMandatoryTestFailure,
    type CitedCheck } from './task-mode-agent-scope-test-failure';
import type { CoherentScopeApproval } from './task-mode-coherent-scope-approval';
import { coherentEventHash, coversApprovedPlanDrift, readCoherentScopeTimeline,
    readLatestCoherentTaskEntry } from './task-mode-coherent-scope-timeline';
import { resolveTaskModeEntryScope } from './task-mode-entry-scope';

type PreflightContext = ReturnType<typeof getPreflightContext>;

interface AgentScopeExpansionInput {
    repoRoot: string; taskId: string; preflightPath: string; taskMode: TaskModeEvidenceResult;
    addedFiles: string[]; reason: string; admittedReviewType?: string; admittedFollowUpSha256?: string; publishing?: boolean;
}

const GIT_CONFIGURATION_PATH = /(?:^|\/)\.git(?:attributes|config|ignore|modules)$/iu;
const SOURCE_SET_SEGMENT = /(?:^|\/)(?:src|tests?|__tests__|spec)\//iu;
/** Also common names of a directory that holds several modules, so an explicit source set below it wins. */
const SOURCE_ROOT_SEGMENT = /(?:^|\/)(?:lib|app)\//iu;

/** The directory that holds a file's source set, or the file's own directory when no source set is named. */
function moduleRoot(file: string): string {
    const sourceSet = SOURCE_SET_SEGMENT.exec(file) ?? SOURCE_ROOT_SEGMENT.exec(file);
    const directory = sourceSet ? file.slice(0, sourceSet.index) : path.posix.dirname(file);
    return directory === '.' ? '' : validationPathKey(directory);
}

export function authorizedReplayFiles(preflight: PreflightContext): string[] {
    const authorized = new Set(preflight.authorized_files.map(validationPathKey));
    return getTaskOwnedReplayChangedFiles(preflight).filter(file => authorized.has(validationPathKey(file)));
}

function operatorRoute({ repoRoot, taskId, preflightPath, addedFiles }: AgentScopeExpansionInput): string {
    return ' Ask the operator to approve these exact files together, then run: '
        + buildCoherentCycleRestartCommand(repoRoot, taskId, path.relative(repoRoot, preflightPath).replace(/\\/gu, '/'), null, null, null,
            { requiresOperatorConfirmation: true, changedFiles: [], preservePreflightScope: true, plannedScopeExpansion: addedFiles });
}

interface AgentScopeDiagnosis {
    /** Canonical JSON of the agent's claims, one per added path. */
    text: string;
    /** The preflight SHA-256 every claim cites, or null when the claims cite test failures instead. */
    citedPreflight: string | null;
    citedChecks: CitedCheck[];
}

function parseAgentDiagnosis(input: AgentScopeExpansionInput, sourceWork: boolean): AgentScopeDiagnosis {
    const { addedFiles, reason } = input;
    const diagnosisError = sourceWork
        ? 'give the current preflight SHA-256, reason and proposed change for each path as JSON { "src/example.ts": { "preflight": "...", "reason": "...", "change": "..." } }.'
        : 'give one agent diagnosis per exact added path with reason and change. Include the current preflight SHA-256, or test and observed for a failed test.';
    if (!addedFiles.length || reason.length > 2000 * addedFiles.length) return refuseScopeExpansion(diagnosisError);
    let diagnosis: unknown;
    try { diagnosis = JSON.parse(reason); } catch { return refuseScopeExpansion(diagnosisError); }
    if (!isPlainRecord(diagnosis) || Object.keys(diagnosis).length !== addedFiles.length) return refuseScopeExpansion(diagnosisError);
    const first = diagnosis[addedFiles[0]];
    const byPreflight = sourceWork || (isPlainRecord(first) && Object.hasOwn(first, 'preflight'));
    const currentPreflight = byPreflight ? fileSha256(input.preflightPath) : null;
    const citedChecks: CitedCheck[] = [];
    for (const file of addedFiles) {
        const claim = diagnosis[file];
        if (!Object.hasOwn(diagnosis, file) || !isPlainRecord(claim) || !isDiagnosticText(claim.reason) || !isDiagnosticText(claim.change))
            return refuseScopeExpansion(diagnosisError);
        if (byPreflight) {
            if (Object.keys(claim).length !== 3 || !currentPreflight || claim.preflight !== currentPreflight) return refuseScopeExpansion(diagnosisError);
            continue;
        }
        if (Object.keys(claim).length !== 4 || typeof claim.test !== 'string' || typeof claim.observed !== 'string')
            return refuseScopeExpansion(diagnosisError);
        citedChecks.push({ test: claim.test, observed: claim.observed });
    }
    return { text: JSON.stringify(diagnosis), citedPreflight: currentPreflight, citedChecks };
}

/** Refuse paths an agent may never add by itself, before the workspace is inspected. */
function readEligiblePathRoles(input: AgentScopeExpansionInput, sourceWork: boolean): RepairPathRoles {
    const { repoRoot, taskMode, addedFiles } = input;
    const scope = resolveTaskModeEntryScope(repoRoot, addedFiles);
    if (scope.workflowConfigPlannedFiles.length || taskMode.workflow_config_work
        || (!sourceWork && (scope.protectedPlannedFiles.length || taskMode.orchestrator_work)))
        return refuseScopeExpansion('protected files and protected work require the existing operator path.');
    const roles = readRepairPathRoles(repoRoot);
    const [conflict] = findRequestedFileConflicts(repoRoot, input.taskId, scope.plannedChangedFiles);
    if (conflict) {
        return refuseScopeExpansion(`unfinished task ${conflict.taskId} holds ${conflict.files.join(', ')}. Continue with it first `
            + `(next-step "${conflict.taskId}"), or leave these files out. Sharing them now requires the existing operator path.`);
    }
    if (!isDeepStrictEqual(scope.plannedChangedFiles, addedFiles))
        return refuseScopeExpansion('request only exact, canonical added paths.');
    const gitConfiguration = addedFiles.filter(file => GIT_CONFIGURATION_PATH.test(file));
    if (gitConfiguration.length)
        return refuseScopeExpansion('Git configuration always needs operator approval: ' + gitConfiguration.join(', ') + '.' + operatorRoute(input));
    return roles;
}

/** Refuse a workspace that holds anything but the task's classified edits and untouched added paths. */
function assertTaskOwnsWorkspace(input: AgentScopeExpansionInput, preflight: PreflightContext, sourceWork: boolean, byPreflight: boolean) {
    const { repoRoot, taskMode, addedFiles } = input;
    const inherited = new Set(taskMode.dirty_workspace_baseline?.changed_files.map(validationPathKey));
    const allowed = new Set(preflight.changed_files.map(validationPathKey));
    const initiallyPlanned = new Set(taskMode.planned_changed_files.map(validationPathKey));
    const { gitRead, index, currentPaths } = probeWorkspace(repoRoot, addedFiles,
        byPreflight && preflight.detection_source === 'git_staged_only');
    // Entry declarations may be empty even with an approved plan. Replay only the task's authorized edits.
    const owned = new Set([...initiallyPlanned, ...(taskMode.plan?.scope_files ?? []).map(validationPathKey)]);
    if (preflight.detection_source !== 'git_auto' || (byPreflight && !sourceWork)) {
        for (const file of authorizedReplayFiles(preflight)) owned.add(validationPathKey(file));
    }
    const unowned = currentPaths.filter(file => !inherited.has(validationPathKey(file))
        && (!allowed.has(validationPathKey(file)) || !owned.has(validationPathKey(file))));
    const foreign = new Set(findFilesOfOtherTasks(repoRoot, input.taskId, unowned));
    const outside = unowned.find(file => !foreign.has(file));
    if (outside) return refuseScopeExpansion('the workspace contains changes outside the current task: ' + outside);
    const overlap = addedFiles.find(file => inherited.has(validationPathKey(file)) || allowed.has(validationPathKey(file))
        || initiallyPlanned.has(validationPathKey(file)));
    if (overlap) return refuseScopeExpansion('add only unchanged paths outside the existing plan and workspace baseline: ' + overlap);
    if (!['git_auto', 'explicit_changed_files', ...(byPreflight ? ['git_staged_only'] : [])].includes(preflight.detection_source)
        || !preflight.scope_content_sha256 || preflight.scope_content_sha256
            !== buildScopeContentFingerprint(repoRoot, preflight.detection_source, preflight.changed_files))
        return refuseScopeExpansion('current workspace bytes differ from the classified scope.');
    return {
        gitRead,
        isTaskOrTrackedFile: (file: string): boolean => owned.has(validationPathKey(file)) && allowed.has(validationPathKey(file))
            || !inherited.has(validationPathKey(file)) && index.some(row => /^H 100/u.test(row) && row.endsWith('\t' + file))
    };
}

/** Read the events since the current task entry, once that entry and its plan are proven current. */
function readTaskEntryCycle(input: AgentScopeExpansionInput, preflight: PreflightContext) {
    const { repoRoot, taskId, taskMode } = input;
    const events = readCoherentScopeTimeline(repoRoot, taskId);
    const entry = events.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
    const modeRecord = readLatestCoherentTaskEntry(repoRoot, taskId);
    if (!modeRecord?.record || !coherentEventHash(modeRecord.record)
        || coherentEventHash(modeRecord.record) !== coherentEventHash(events[entry])
        || modeRecord.record?.outcome !== 'PASS' || !taskMode.evidence_hash
        || taskMode.evidence_hash !== fileSha256(taskMode.evidence_path ?? ''))
        return refuseScopeExpansion('requires current native task-mode event and artifact bindings.');
    // A one-off compile override cannot be replayed by a sealed automatic restart.
    if (taskMode.plan) {
        const planned = new Set(taskMode.plan.scope_files);
        const ownedFiles = getTaskOwnedReplayChangedFiles(preflight);
        const replayFiles = preflight.detection_source === 'git_auto' && !ownedFiles.length ? preflight.changed_files : ownedFiles;
        const extra = replayFiles.filter(file => !planned.has(file));
        if (extra.length && !coversApprovedPlanDrift(repoRoot, taskId, taskMode, extra, events))
            return refuseScopeExpansion('resolve existing plan drift before expanding scope or use the approved restart with --allow-plan-drift: ' + extra.join(', '));
    }
    return { eventsInCycle: events.slice(entry + 1), entryLine: modeRecord.rawLine.trim() };
}

// The parent publication binds its lane reports and the child row by hash. It is read without the review read
// barrier, so publication can repeat this check while it holds the review lock.
function readFollowUpPublicationSha256(repoRoot: string, taskId: string): string | null {
    const publication = checkGroupedPublicationRegistry(repoRoot, taskId.replace(/-F[1-9][0-9]*$/u, ''))?.get(taskId);
    return publication ? validationDigest(publication) : null;
}

function followUpEditRoute(input: AgentScopeExpansionInput, preflight: PreflightContext, roles: RepairPathRoles): string {
    if (input.taskMode.plan || preflight.detection_source === 'git_staged_only' || input.addedFiles.some(roles.isRestricted)
        || filterBuildOutputScopePaths(input.repoRoot, input.addedFiles).length !== input.addedFiles.length
        || (preflight.preflight.include_untracked === false && input.addedFiles.some(file => !fs.existsSync(path.resolve(input.repoRoot, file))))
        || [...readGitIgnoredCandidates(input.repoRoot, input.addedFiles).values()].some(result => result.ignored || result.error))
        return operatorRoute(input);
    return ' No expansion is needed for ordinary files. Make the edit and run next-step again. The next classification takes it into this task.';
}

function admitFollowUpBaseline(input: AgentScopeExpansionInput, preflight: PreflightContext, roles: RepairPathRoles): string | undefined {
    const { repoRoot, taskId, addedFiles } = input;
    const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, readTaskQueueEntries(repoRoot).get(taskId) ?? null);
    if (scope.status === 'not_applicable') return undefined;
    const publicationSha256 = scope.status === 'valid' ? readFollowUpPublicationSha256(repoRoot, taskId) : null;
    if (!publicationSha256)
        return refuseScopeExpansion('a baseline diagnosis requires a confirmed grouped review follow-up.'
            + (scope.status === 'valid' ? followUpEditRoute(input, preflight, roles) : operatorRoute(input)));
    const modules = new Set(scope.files.map(moduleRoot));
    const foreign = addedFiles.filter(file => {
        const root = moduleRoot(file);
        return !modules.has(root) && !scope.files.some(source => validationPathKey(source).startsWith(root + '/'));
    });
    if (foreign.length)
        return refuseScopeExpansion('a follow-up test must belong to a module its findings name: ' + foreign.join(', ') + '.'
            + followUpEditRoute(input, preflight, roles));
    return publicationSha256;
}

function assertFollowUpBaseline(input: AgentScopeExpansionInput, preflight: PreflightContext, roles: RepairPathRoles, followUpSha256: string): void {
    const { repoRoot, taskId } = input;
    const guard: unknown = preflight.preflight.zero_diff_guard;
    if (readFollowUpPublicationSha256(repoRoot, taskId) !== followUpSha256 || preflight.changed_files.length || !isPlainRecord(guard)
        || guard.zero_diff_detected !== true || guard.completion_requires_audited_no_op !== true)
        return refuseScopeExpansion('the confirmed review follow-up or its unchanged baseline no longer matches.');
    const ineligible = input.addedFiles.filter(file => !roles.isTest(file) || roles.isTestResource(file) || roles.isRestricted(file)
        || fs.existsSync(path.resolve(repoRoot, file)));
    if (ineligible.length)
        return refuseScopeExpansion('a follow-up baseline admits only new ordinary test files: ' + ineligible.join(', ') + '.'
            + followUpEditRoute(input, preflight, roles));
}

/** Admit paths diagnosed against the current preflight, bound to the failed review or follow-up that asked for them. */
function admitPreflightDiagnosis(
    input: AgentScopeExpansionInput, sourceWork: boolean, preflight: PreflightContext, roles: RepairPathRoles,
    eventsInCycle: readonly Readonly<Record<string, unknown>>[], citedPreflight: string | null
): { review_type?: string; follow_up_publication_sha256?: string } {
    const { repoRoot, taskId, addedFiles } = input;
    if (eventsInCycle.filter(event => ['PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_FAILED', 'COMPILE_GATE_PASSED']
        .includes(String(event.event_type))).at(-1)?.event_type === 'COMPILE_GATE_FAILED')
        return refuseScopeExpansion('refresh classification for the current edits before restarting a failed build.');
    const closed = eventsInCycle.some(event => ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE', 'COMPLETION_GATE_PASSED',
        'TASK_DONE', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type)));
    if (closed || addedFiles.some(file => sourceWork ? !/^(?:src|tests)\//u.test(file)
        : !roles.isRuntimeSource(file) && !roles.isTest(file))) {
        // A staged-only task does not classify an unstaged edit, an approved plan stops the build on an extra file,
        // and restricted files keep their own rules.
        const editable = !closed && !input.taskMode.plan && preflight.detection_source !== 'git_staged_only' && !addedFiles.some(roles.isRestricted);
        return refuseScopeExpansion('only source and test files in the current open implementation or review are eligible.'
            + (editable ? ' No expansion is needed to change a README or an ordinary settings file: edit it and run next-step again, '
                + 'the next classification takes it into this task. Protected files still need the operator.' : ''));
    }
    // Publication holds the review lock and has already checked the exact timeline head.
    // Recheck the admitted review bytes there, without invoking the navigator under its own lock.
    let reviewType = input.admittedReviewType;
    let followUpSha256 = input.admittedFollowUpSha256;
    if (!sourceWork && !input.publishing) {
        const route = readNavigatorRoute(repoRoot, taskId);
        if (route?.nextGate === 'materialize-planned-scope' && !preflight.changed_files.length) {
            followUpSha256 = admitFollowUpBaseline(input, preflight, roles);
        } else if (route?.nextGate === 'implementation' && route.failedReviewType) {
            reviewType = route.failedReviewType;
        }
    }
    if (followUpSha256) assertFollowUpBaseline(input, preflight, roles, followUpSha256);
    if (reviewType) {
        const review = eventsInCycle.filter(e => e.event_type === 'REVIEW_RECORDED' && e.actor === 'gate'
            && isPlainRecord(e.details) && e.details.review_type === reviewType).at(-1)?.details;
        if (!isPlainRecord(review) || review.preflight_sha256 !== citedPreflight || !review.review_artifact_sha256
            || review.review_artifact_sha256 !== fileSha256(String(review.review_artifact_path)))
            return refuseScopeExpansion('the recorded review no longer matches the current task.');
    }
    return { ...(reviewType ? { review_type: reviewType } : {}),
        ...(followUpSha256 ? { follow_up_publication_sha256: followUpSha256 } : {}) };
}

export function readAgentScopeExpansion(
    input: AgentScopeExpansionInput
): Pick<CoherentScopeApproval, 'agent_task_test_repair' | 'agent_scope_expansion'> {
    const { repoRoot, taskId, preflightPath, taskMode, addedFiles } = input;
    const sourceWork = taskMode.orchestrator_work === true && isOrchestratorSourceCheckout(repoRoot);
    const diagnosis = parseAgentDiagnosis(input, sourceWork);
    const byPreflight = diagnosis.citedPreflight !== null;
    const roles = readEligiblePathRoles(input, sourceWork);
    const preflight = getPreflightContext(preflightPath, taskId);
    const { gitRead, isTaskOrTrackedFile } = assertTaskOwnsWorkspace(input, preflight, sourceWork, byPreflight);
    if (fs.existsSync(resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId)))
        return refuseScopeExpansion('a task-test execution is active or interrupted; recover it first.');
    const { eventsInCycle, entryLine } = readTaskEntryCycle(input, preflight);
    const candidateHashes = () => readCandidateHashes({ repoRoot, addedFiles, allowAbsent: byPreflight, gitRead, roles });
    if (byPreflight) {
        const admitted = admitPreflightDiagnosis(input, sourceWork, preflight, roles, eventsInCycle, diagnosis.citedPreflight);
        return { agent_scope_expansion: { reason: diagnosis.text, candidate_content_sha256: candidateHashes(), ...admitted } };
    }
    const { citedChecks } = diagnosis;
    if (intermediateFailureShowsChecks({ repoRoot, preflightPath, scopeContentSha256: preflight.scope_content_sha256, eventsInCycle,
        addedFiles, citedChecks, roles, isTaskOrTrackedFile }))
        return { agent_scope_expansion: { reason: diagnosis.text, candidate_content_sha256: candidateHashes() } };
    const failure = readMandatoryTestFailure({ repoRoot, taskId, preflightPath, eventsInCycle, entryLine, addedFiles, citedChecks, roles });
    return { agent_task_test_repair: { authority: 'agent_task_test_repair', reason: diagnosis.text, ...failure,
        candidate_content_sha256: candidateHashes() } };
}
