import { assertNoStagedInstalledBundle, INSTALLED_BUNDLE_GUIDANCE, installedBundleScopePaths } from '../../../../gates/protected-control-plane/installed-bundle-guard';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
    EXIT_GENERAL_FAILURE
} from '../../../exit-codes';
import {
    DEFAULT_GIT_TIMEOUT_MS,
    spawnSyncWithTimeout,
    spawnStreamed
} from '../../../../core/subprocess';
import { createGitPathSelector, GIT_PATH_LISTING_MAX_BUFFER_BYTES } from '../../../../core/git-helpers';
import {
    OPERATOR_CONFIRMATION_MAX_FUTURE_SKEW_MS,
    parseOperatorConfirmationYes,
    validateFreshOperatorConfirmation
} from '../../../../core/operator-confirmation';
import {
    appendMandatoryTaskEvent,
    appendTaskEvent,
    assertValidTaskId
} from '../../../../gate-runtime/task-events';
import { auditCommandCompactness } from '../../../../gates/task-events-summary/task-events-summary';
import {
    buildOrchestratorDefectCaptureSummary,
    ORCHESTRATOR_DEFECT_ACKNOWLEDGED_EVENT
} from '../../../../gates/task-audit/task-audit-summary-orchestrator-defects';
import type { CommandCompactnessAudit } from '../../../../gates/task-events-summary/task-events-summary';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    cleanupTerminalCompileLogs,
    cleanupTerminalReviewTempOutputs,
    resolvePathForWrite,
    type TerminalLogCleanupResult
} from '../../../gate-cli/gates-artifacts';
import {
    toCommandPolicyAuditSummary
} from '../../../gate-cli/gates-formatter';
import {
    parseJsonOption
} from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import { assertGenericTaskEventAdmission } from '../../../../gate-runtime/timeline/task-event-generic-admission';
import { fsyncDirectoryBestEffort } from '../../../../core/filesystem';
import { assertContainedDestination, bindContainedDestination, ensureContainedDirectory } from '../../../../core/contained-filesystem';
import { authenticateLocalCommitWorkflowAudit, resolveLocalCommitAvailability } from '../../../../core/auth/local-commit-availability';
import { buildTaskAuditSummary, synchronizeFinalCloseoutArtifacts } from '../../../../gates/task-audit/task-audit-summary';
import { ignoredTaskCommitWarning } from '../../../../gates/task-audit/task-audit-summary-drift';
import { verifyGroupedCloseoutBeforeCommit } from '../../../../gates/task-audit/task-audit-summary-closeout-sync';
import { resolveArtifactPathForRead } from '../../../../gates/task-events-summary/task-events-summary-artifacts';
import { normalizeGitChangeClassificationEvidence } from '../../../../core/git-change-classification';
import {
    resolveOrchestratorRoot,
    isPlainObject
} from '../compile/gate-flow-helpers';

type CommandPolicyAudit = CommandCompactnessAudit;
const MAX_SOURCE_ACCEPTANCE_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SOURCE_ACCEPTANCE_VOLUME_INSPECTION_TIMEOUT_MS = 3_000;
const MAX_SOURCE_ACCEPTANCE_VOLUME_OUTPUT_BYTES = 4_096;
type NativeSourceAcceptance = { commit: string; tree: string; audit: ReturnType<typeof buildTaskAuditSummary> };

export interface LogTaskEventCommandOptions {
    repoRoot?: string;
    eventsRoot?: string;
    taskId?: unknown;
    eventType?: unknown;
    outcome?: unknown;
    actor?: unknown;
    message?: unknown;
    detailsJson?: unknown;
}

export interface HumanCommitOptions {
    cwd?: string;
}

type OperatorCommitScope = { branch: string; head: string; tree: string; confirmedAtUtc: string };
type TaskCommitInvocation = CommonCommitInvocation & {
    taskId: string; operatorConfirmation: { confirmed: boolean; confirmedAtUtc: string | null } | null;
};
type CommonCommitInvocation = { commitArgs: string[]; cwd: string };
type OperatorCommitInvocation = CommonCommitInvocation & {
    operatorScope: OperatorCommitScope; approvalMonotonicDeadlineMs: number;
};
const OPERATOR_SCOPE_CONFIRMATION_MAX_AGE_MS = 5 * 60 * 1000;

function parseHumanCommitInvocation(
    gitArgs: unknown,
    options: HumanCommitOptions
): TaskCommitInvocation | OperatorCommitInvocation {
    const invocationCwd = options.cwd || process.cwd();
    let cwd = invocationCwd;
    let operatorConfirmed = false;
    let operatorConfirmedAtUtc: string | null = null;
    let taskId = '';
    let operatorScope: string | undefined;
    const commitArgs: string[] = [];
    const rawArgs = gateHelpers.toStringArray(gitArgs).filter(function (item: string) {
        return String(item || '').trim() !== '';
    });

    for (let index = 0; index < rawArgs.length; index += 1) {
        const argument = rawArgs[index];
        if (argument === '--operator-scope') {
            if (operatorScope !== undefined || !rawArgs[index + 1]) throw new Error('--operator-scope requires exactly one approved scope.');
            operatorScope = rawArgs[++index];
            continue;
        }
        if (argument === '--task-id') {
            if (taskId || !rawArgs[index + 1]) throw new Error('--task-id requires exactly one task identity.');
            taskId = assertValidTaskId(rawArgs[++index]);
            continue;
        }
        if (argument === '--') {
            commitArgs.push(...rawArgs.slice(index));
            break;
        }
        if (argument === '--repo-root') {
            const repoRoot = rawArgs[index + 1];
            if (!repoRoot) throw new Error('--repo-root requires a value.');
            cwd = path.resolve(invocationCwd, repoRoot);
            index += 1;
            continue;
        }
        if (argument.startsWith('--repo-root=')) {
            const repoRoot = argument.slice('--repo-root='.length);
            if (!repoRoot) throw new Error('--repo-root requires a value.');
            cwd = path.resolve(invocationCwd, repoRoot);
            continue;
        }
        if (argument === '--operator-confirmed') {
            const confirmation = rawArgs[index + 1];
            if (!confirmation) throw new Error('--operator-confirmed requires the exact value "yes".');
            operatorConfirmed = parseOperatorConfirmationYes(confirmation);
            index += 1;
            continue;
        }
        if (argument.startsWith('--operator-confirmed=')) {
            operatorConfirmed = parseOperatorConfirmationYes(argument.slice('--operator-confirmed='.length));
            continue;
        }
        if (argument === '--operator-confirmed-at-utc') {
            const confirmedAt = rawArgs[index + 1];
            if (!confirmedAt) throw new Error('--operator-confirmed-at-utc requires an ISO-8601 timestamp.');
            operatorConfirmedAtUtc = confirmedAt;
            index += 1;
            continue;
        }
        if (argument.startsWith('--operator-confirmed-at-utc=')) {
            operatorConfirmedAtUtc = argument.slice('--operator-confirmed-at-utc='.length);
            continue;
        }
        commitArgs.push(argument);
    }

    const messageOnly = commitArgs.length === 2 && ['-m', '--message'].includes(commitArgs[0])
        || commitArgs.length === 1 && /^--message=.+/u.test(commitArgs[0]);
    if (operatorScope !== undefined) {
        if (taskId) throw new Error('--operator-scope and --task-id are mutually exclusive.');
        const match = /^(refs\/heads\/[^:]+):([a-f0-9]{40}|[a-f0-9]{64}):([a-f0-9]{40}|[a-f0-9]{64})$/u.exec(operatorScope);
        if (!match || match[0] !== operatorScope || match[2].length !== match[3].length) {
            throw new Error('--operator-scope requires a full branch ref and full object IDs: refs/heads/<branch>:<HEAD commit>:<staged tree>.');
        }
        validateFreshOperatorConfirmation({
            actionLabel: 'operator-scope commit', confirmed: operatorConfirmed, confirmedAtUtc: operatorConfirmedAtUtc,
            requireConfirmedAtUtc: true, instruction: 'Show the exact staged changes and scope to the owner and obtain a fresh explicit yes.'
        });
        if (!messageOnly) throw new Error('Native local commits accept only --message; amend, pathspec, hooks and index overrides are forbidden.');
        const scope = { branch: match[1], head: match[2], tree: match[3],
            confirmedAtUtc: new Date(operatorConfirmedAtUtc!).toISOString() };
        const admittedAgeMs = Math.max(0, Date.now() - Date.parse(scope.confirmedAtUtc));
        const invocation = { commitArgs, cwd, operatorScope: scope,
            approvalMonotonicDeadlineMs: performance.now() + OPERATOR_SCOPE_CONFIRMATION_MAX_AGE_MS - admittedAgeMs };
        assertOperatorScopeConfirmationFresh(invocation);
        return invocation;
    }
    const permission = resolveLocalCommitAvailability(cwd);
    if (!permission.enabled || operatorConfirmed || operatorConfirmedAtUtc) validateFreshOperatorConfirmation({
        actionLabel: 'human-commit',
        confirmed: operatorConfirmed,
        confirmedAtUtc: operatorConfirmedAtUtc,
        requireConfirmedAtUtc: !permission.enabled,
        instruction: 'Ask the user "Do you want me to commit now? (yes/no)" and rerun only after a yes response with --operator-confirmed yes.'
    });

    if (commitArgs.length === 0) {
        throw new Error('Provide git commit arguments, for example: -m "feat: message"');
    }

    if (!taskId) throw new Error('Native local commits require --task-id for completed, audited task scope.');
    if (!messageOnly) throw new Error('Native local commits accept only --message; amend, pathspec, hooks and index overrides are forbidden.');
    return { commitArgs, cwd, taskId, operatorConfirmation: permission.enabled ? null
        : { confirmed: operatorConfirmed, confirmedAtUtc: operatorConfirmedAtUtc } };
}

function isNativeCommitAuthorizationCurrent(invocation: TaskCommitInvocation): boolean {
    if (!invocation.operatorConfirmation) return resolveLocalCommitAvailability(invocation.cwd).enabled;
    try {
        validateFreshOperatorConfirmation({ actionLabel: 'human-commit', ...invocation.operatorConfirmation,
            requireConfirmedAtUtc: true, instruction: 'Ask the operator for a fresh yes/no confirmation.' });
        return true;
    } catch { return false; }
}

interface CommandAuditPayload {
    command_text: string;
    mode: string;
    justification: string;
}

interface LogTaskEventCommandResult {
    status: string;
    task_id: string;
    event_type: string;
    outcome: string;
    actor: string;
    task_event_log_path: string;
    all_tasks_log_path: string;
    integrity?: NonNullable<ReturnType<typeof appendTaskEvent>>['integrity'];
    warnings?: string[];
    command_policy_audit?: CommandPolicyAudit;
    terminal_log_cleanup?: TerminalLogCleanupResult;
    terminal_review_temp_cleanup?: TerminalLogCleanupResult;
}

function toDetailsMap(detailsObject: unknown): Record<string, unknown> {
    if (detailsObject == null) {
        return {};
    }
    if (isPlainObject(detailsObject)) {
        return { ...detailsObject };
    }
    return {
        input_details: detailsObject
    };
}

function getCommandAuditPayload(detailsObject: unknown): CommandAuditPayload | null {
    if (!isPlainObject(detailsObject)) {
        return null;
    }

    let commandText = '';
    for (const candidateKey of ['command', 'command_text', 'shell_command']) {
        const value = detailsObject[candidateKey];
        if (typeof value === 'string' && value.trim()) {
            commandText = value.trim();
            break;
        }
    }
    if (!commandText) {
        return null;
    }

    return {
        command_text: commandText,
        mode: String(detailsObject.command_mode || detailsObject.mode || 'scan'),
        justification: String(detailsObject.command_justification || detailsObject.justification || '')
    };
}

export function runLogTaskEventCommand(options: LogTaskEventCommandOptions): { outputText: string; exitCode: number } {
    assertGenericTaskEventAdmission(options.eventType);
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const eventsRoot = options.eventsRoot
        ? requireResolvedPath(resolvePathForWrite(options.eventsRoot, repoRoot), 'EventsRoot')
        : gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const eventType = String(options.eventType || '').trim();
    const outcome = String(options.outcome || 'INFO').trim().toUpperCase();
    const actor = String(options.actor || 'orchestrator').trim() || 'orchestrator';
    const message = String(options.message || '');
    const details = parseJsonOption(options.detailsJson || '', 'DetailsJson');

    if (!['INFO', 'PASS', 'FAIL', 'BLOCKED'].includes(outcome)) {
        throw new Error(`Outcome must be one of INFO, PASS, FAIL, BLOCKED. Got '${outcome}'.`);
    }
    const normalizedEventType = eventType.toUpperCase();
    if (normalizedEventType === ORCHESTRATOR_DEFECT_ACKNOWLEDGED_EVENT) {
        const capture = buildOrchestratorDefectCaptureSummary({
            repoRoot,
            taskId,
            events: [{ task_id: taskId, event_type: normalizedEventType, details }]
        });
        if (capture.status !== 'CAPTURED') {
            throw new Error(`${ORCHESTRATOR_DEFECT_ACKNOWLEDGED_EVENT} admission rejected: `
                + (capture.violations.join('; ') || capture.visible_summary_line));
        }
    }

    fs.mkdirSync(eventsRoot, { recursive: true });

    let eventDetails: unknown = details;
    let terminalLogCleanup: TerminalLogCleanupResult = {
        triggered: false,
        attempted_paths: 0,
        discovered_paths: [],
        deleted_paths: [],
        stale_deleted_paths: [],
        missing_paths: [],
        retained_paths: [],
        errors: []
    };
    let terminalReviewTempCleanup: TerminalLogCleanupResult = {
        triggered: false,
        attempted_paths: 0,
        discovered_paths: [],
        deleted_paths: [],
        stale_deleted_paths: [],
        missing_paths: [],
        retained_paths: [],
        errors: []
    };
    const isTerminalEvent = eventType === 'TASK_DONE' || eventType === 'TASK_BLOCKED';
    if (isTerminalEvent) {
        terminalLogCleanup = cleanupTerminalCompileLogs(repoRoot, taskId);
        terminalReviewTempCleanup = cleanupTerminalReviewTempOutputs(repoRoot, taskId);
        const detailsMap = toDetailsMap(eventDetails);
        detailsMap.terminal_log_cleanup = terminalLogCleanup;
        detailsMap.terminal_review_temp_cleanup = terminalReviewTempCleanup;
        eventDetails = detailsMap;
    }

    let commandCompactnessAudit: CommandPolicyAudit | null = null;
    const auditPayload = getCommandAuditPayload(eventDetails);
    if (auditPayload) {
        commandCompactnessAudit = auditCommandCompactness(auditPayload.command_text, {
            mode: auditPayload.mode,
            justification: auditPayload.justification
        });
        const detailsMap = toDetailsMap(eventDetails);
        detailsMap.command_policy_audit = commandCompactnessAudit;
        eventDetails = detailsMap;
    }

    const appendResult = appendTaskEvent(
        orchestratorRoot,
        taskId,
        eventType,
        outcome,
        message,
        eventDetails,
        {
            actor,
            passThru: true,
            eventsRoot
        }
    );
    const result: LogTaskEventCommandResult = {
        status: 'TASK_EVENT_LOGGED',
        task_id: taskId,
        event_type: eventType,
        outcome,
        actor,
        task_event_log_path: gateHelpers.normalizePath(path.join(eventsRoot, `${taskId}.jsonl`)),
        all_tasks_log_path: gateHelpers.normalizePath(path.join(eventsRoot, 'all-tasks.jsonl'))
    };

    if (appendResult && isPlainObject(appendResult.integrity)) {
        result.integrity = appendResult.integrity;
    }
    if (appendResult && Array.isArray(appendResult.warnings) && appendResult.warnings.length > 0) {
        result.warnings = [...appendResult.warnings];
    }
    if (commandCompactnessAudit) {
        result.command_policy_audit = commandCompactnessAudit;
        const auditSummary = toCommandPolicyAuditSummary(commandCompactnessAudit);
        if (auditSummary.warning_count > 0) {
            result.warnings = [...(result.warnings || []), ...auditSummary.warnings];
        }
    }
    if (isTerminalEvent) {
        result.terminal_log_cleanup = terminalLogCleanup;
        result.terminal_review_temp_cleanup = terminalReviewTempCleanup;
    }

    const cleanupFailed = isTerminalEvent
        && (terminalLogCleanup.errors.length > 0 || terminalReviewTempCleanup.errors.length > 0);
    if (cleanupFailed) {
        result.status = 'TASK_EVENT_LOGGED_CLEANUP_FAILED';
    }

    return {
        outputText: `${JSON.stringify(result, null, 2)}\n`,
        exitCode: cleanupFailed ? EXIT_GENERAL_FAILURE : 0
    };
}

function prepareNativeCommit(cwd: string) {
    if (Object.entries(process.env).some(([key, value]) => value
        && /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|CONFIG(?:_.*)?|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES)$/iu.test(key))) {
        throw new Error('Native local commits reject inherited Git workspace, index and configuration overrides.');
    }
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
    const git = (args: string[], input?: Buffer, useCommitIndex = false, maxBuffer?: number) => {
        const result = spawnSyncWithTimeout('git', args, { cwd, input, encoding: 'utf8', timeoutMs: DEFAULT_GIT_TIMEOUT_MS, maxBuffer,
            env: useCommitIndex ? { ...environment, GIT_INDEX_FILE: commitIndex } : environment });
        if (result.status !== 0) throw new Error(`Native commit Git inspection failed: ${result.stderr}`);
        return result.stdout;
    };
    const readHead = () => {
        const result = spawnSyncWithTimeout('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd, encoding: 'utf8', timeoutMs: DEFAULT_GIT_TIMEOUT_MS, env: environment });
        if (result.status === 0) return result.stdout.trim();
        if (result.status === 1) return null;
        throw new Error(`Native commit HEAD inspection failed: ${result.stderr}`);
    };
    const head = readHead();
    for (const operation of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
        if (fs.existsSync(path.resolve(cwd, git(['rev-parse', '--git-path', operation]).trim()))) {
            throw new Error('Native local commits require an ordinary task commit outside an active merge, rebase or sequencer.');
        }
    }
    const indexPath = path.resolve(cwd, git(['rev-parse', '--git-path', 'index']).trim());
    const indexDirectory = path.join(resolveOrchestratorRoot(cwd), 'runtime', 'tmp');
    ensureContainedDirectory(cwd, indexDirectory);
    const commitIndex = path.join(indexDirectory, `local-commit-${process.pid}-${Date.now()}.index`);
    bindContainedDestination(cwd, commitIndex);
    fs.copyFileSync(indexPath, commitIndex, fs.constants.COPYFILE_EXCL);
    return { environment, git, readHead, head, indexPath, commitIndex };
}

function readNativeGitFileEntries(
    output: string, index: boolean, inScope: (file: string) => boolean
): Map<string, { mode: string; objectId: string }> {
    const pattern = index ? /^(\d{6}) ([a-f0-9]{40,64}) 0$/u : /^(\d{6}) \w+ ([a-f0-9]{40,64})$/u;
    const entries = new Map<string, { mode: string; objectId: string }>();
    for (let offset = 0; offset < output.length;) {
        const end = output.indexOf('\0', offset);
        if (end < 0) throw new Error('Native commit rejects incomplete Git file entries.');
        const record = output.slice(offset, end);
        offset = end + 1;
        const separator = record.indexOf('\t');
        if (separator >= 0 && !inScope(record.slice(separator + 1))) continue;
        const match = pattern.exec(record.slice(0, separator));
        if (!match || separator < 0) throw new Error('Native commit rejects unresolved or invalid Git file entries.');
        entries.set(record.slice(separator + 1), { mode: match[1], objectId: match[2] });
    }
    return entries;
}

function assertAcceptedWorkingBytes(cwd: string, files: readonly string[], expectedHash: string | null | undefined, snapshots?: Map<string, Buffer | null>): void {
    const frames = [...new Set(files)].sort().map((file) => {
        const destination = path.resolve(cwd, file);
        bindContainedDestination(cwd, destination);
        if (!fs.existsSync(destination)) {
            snapshots?.set(file, null);
            return `${file}:missing`;
        }
        if (!fs.lstatSync(destination).isFile()) throw new Error('Native working-tree commits require regular files; use native staged validation for other file types.');
        const bytes = fs.readFileSync(destination);
        snapshots?.set(file, bytes);
        // Native worktree scope framing binds the captured bytes, rather than a later filesystem read.
        return `${file}:worktree:file:${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`;
    });
    if (createHash('sha256').update(frames.join('\n')).digest('hex') !== expectedHash) {
        throw new Error('Native commit captured content differs from authenticated accepted task evidence.');
    }
}

function assertAcceptedNativeIndexContent(
    cwd: string, prepared: ReturnType<typeof prepareNativeCommit>, files: string[], audit: ReturnType<typeof buildTaskAuditSummary>
): void {
    const implementation = audit.final_closeout.implementation_summary;
    // Native task audit reconstructs original staged/untracked provenance and binds blob modes/OIDs.
    if (implementation.audited_scope_provenance?.use_staged === true) return;
    const snapshots = new Map<string, Buffer | null>();
    assertAcceptedWorkingBytes(cwd, implementation.changed_files ?? [], implementation.scope_content_sha256, snapshots);
    // Whole listings are filtered here, so a long accepted scope never reaches the command line.
    const inScope = createGitPathSelector(files);
    const index = readNativeGitFileEntries(prepared.git(['ls-files', '--stage', '-z'], undefined, false,
        GIT_PATH_LISTING_MAX_BUFFER_BYTES), true, inScope);
    const base = prepared.head ? readNativeGitFileEntries(prepared.git(['ls-tree', '-r', '-z', prepared.head], undefined, false,
        GIT_PATH_LISTING_MAX_BUFFER_BYTES), false, inScope) : new Map();
    const attestation = audit.final_closeout.review_integrity_attestation;
    const reviewedModes = attestation?.completion_review_attested ? attestation.reviewed_index_modes : undefined;
    for (const file of files) {
        const bytes = snapshots.get(file);
        const entry = index.get(file);
        if (bytes === null && !entry) continue;
        const acceptedMode = reviewedModes && Object.hasOwn(reviewedModes, file)
            ? reviewedModes[file] : base.get(file)?.mode ?? '100644';
        if (!entry || !bytes || !['100644', '100755'].includes(entry.mode) || entry.mode !== acceptedMode) {
            throw new Error('Native commit staged mode differs from accepted working-tree scope; use native staged validation for mode changes.');
        }
        const acceptedObjectId = prepared.git(['hash-object', `--path=${file}`, '--stdin'], bytes).trim();
        if (entry.objectId !== acceptedObjectId) throw new Error('Native commit staged content differs from authenticated accepted task evidence.');
    }
}

function readCommitPreflight(cwd: string, audit: ReturnType<typeof buildTaskAuditSummary>): Record<string, unknown> | null {
    const cycle = audit.final_closeout.cycle_binding;
    const preflightPath = resolveArtifactPathForRead(cycle?.preflight_path, cwd);
    if (!preflightPath || !cycle?.preflight_sha256 || !fs.existsSync(preflightPath)) return null;
    const bytes = fs.readFileSync(preflightPath);
    if (createHash('sha256').update(bytes).digest('hex') !== cycle.preflight_sha256.toLowerCase()) return null;
    return JSON.parse(bytes.toString('utf8'));
}

/** OP-066: `git mv` sources recorded by the audited preflight classification (`previous_path`) of an accepted destination. */
function readAcceptedRenameSources(preflight: Record<string, unknown> | null, acceptedFiles: ReadonlySet<string>): Map<string, string> {
    const sources = new Map<string, string>();
    for (const change of normalizeGitChangeClassificationEvidence(preflight?.git_change_classification)?.file_classifications ?? []) {
        // Only an index (staged) rename record: a worktree record can pair an unrelated staged deletion with a task file.
        if (change.change_kind === 'renamed' && change.layer === 'staged' && change.status.toUpperCase().startsWith('R')
            && change.previous_path && acceptedFiles.has(change.path)
            && !acceptedFiles.has(change.previous_path)) sources.set(change.previous_path, change.path);
    }
    return sources;
}

function isPureRenameSourceDeletion(
    prepared: ReturnType<typeof prepareNativeCommit>, sourceFiles: string[],
    renameSources: ReadonlyMap<string, string>, stagedFiles: ReadonlySet<string>
): boolean {
    if (sourceFiles.length === 0) return true;
    if (!prepared.head || sourceFiles.some((file) => !stagedFiles.has(renameSources.get(file) ?? ''))) return false;
    const inScope = createGitPathSelector(sourceFiles);
    const index = readNativeGitFileEntries(prepared.git(['ls-files', '--stage', '-z'], undefined, false,
        GIT_PATH_LISTING_MAX_BUFFER_BYTES), true, inScope);
    const base = readNativeGitFileEntries(prepared.git(['ls-tree', '-r', '-z', prepared.head], undefined, false,
        GIT_PATH_LISTING_MAX_BUFFER_BYTES), false, inScope);
    return sourceFiles.every((file) => !index.has(file) && base.has(file));
}

function assertNativeCommitReadiness(
    invocation: TaskCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>
) {
    const audit = buildTaskAuditSummary({ taskId: invocation.taskId, repoRoot: invocation.cwd, isolatedTaskCommit: true });
    if (audit.status !== 'PASS' || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(audit.integrity_status)) {
        throw new Error(`Native local commit requires completion and task audit PASS: ${audit.status}.`);
    }
    const acceptedFiles = new Set(audit.final_closeout.implementation_summary.changed_files ?? []);
    const diff = ['diff', '--cached', '--no-renames', '--name-only', '-z'];
    const staged = prepared.git(diff, undefined, true).split('\0').filter(Boolean);
    const preflight = readCommitPreflight(invocation.cwd, audit);
    const scope = audit.final_closeout.implementation_summary.audited_scope_provenance;
    const warning = ignoredTaskCommitWarning(invocation.cwd, preflight ?? {
        detection_source: scope?.detection_source, changed_files: scope?.changed_files ?? [...acceptedFiles]
    }, acceptedFiles, staged);
    if (warning) throw new Error(warning);
    const renameSources = readAcceptedRenameSources(preflight, acceptedFiles);
    const stagedFiles = staged.filter(file => acceptedFiles.has(file) || renameSources.has(file));
    const sourceFiles = stagedFiles.filter((file) => renameSources.has(file));
    if (stagedFiles.length === 0
        || !isPureRenameSourceDeletion(prepared, sourceFiles, renameSources, new Set(stagedFiles))) {
        throw new Error('Native local commit rejects empty or unrelated staged scope.');
    }
    assertAcceptedNativeIndexContent(invocation.cwd, prepared, stagedFiles.filter((file) => !renameSources.has(file)), audit);
    const indexBytes = fs.readFileSync(prepared.indexPath);
    if (!indexBytes.equals(fs.readFileSync(prepared.commitIndex))
        || prepared.readHead() !== prepared.head
        || !isNativeCommitAuthorizationCurrent(invocation)) throw new Error('Native commit readiness changed before Git launch.');
    if (invocation.operatorConfirmation && !authenticateLocalCommitWorkflowAudit(invocation.cwd, {}, false, true).local_commit_authentication) {
        throw new Error('Confirmed native commit requires workspace-native source authentication.');
    }
    if (staged.length !== stagedFiles.length) {
        const selected = new Set(stagedFiles);
        const renames = prepared.git(['diff', '--cached', '--find-renames', '--diff-filter=R', '--name-status', '-z'],
            undefined, true).split('\0');
        for (let i = 0; i + 2 < renames.length; i += 3) {
            if (selected.has(renames[i + 1]) !== selected.has(renames[i + 2]))
                throw new Error('Native local commit rejects a rename across unrelated staged scope.');
        }
        // Restore unrelated entries to HEAD only in the private index used by hooks and commit-tree.
        const extra = staged.filter(file => !selected.has(file));
        prepared.git(['--literal-pathspecs', 'reset', '-q', '--no-refresh', '--pathspec-from-file=-', '--pathspec-file-nul'],
            Buffer.from(extra.join('\0') + '\0'), true);
        if (prepared.git(diff, undefined, true) !== stagedFiles.join('\0') + '\0')
            throw new Error('Native commit could not isolate the accepted paths.');
    }
    return { audit, indexBytes, tree: prepared.git(['write-tree'], undefined, true).trim() };
}

function assertNativeCommitPublication(
    invocation: TaskCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>,
    accepted: ReturnType<typeof assertNativeCommitReadiness>
): void {
    bindContainedDestination(invocation.cwd, prepared.commitIndex);
    if (prepared.git(['write-tree'], undefined, true).trim() !== accepted.tree
        || !fs.readFileSync(prepared.indexPath).equals(accepted.indexBytes)
        || prepared.readHead() !== prepared.head
        || !isNativeCommitAuthorizationCurrent(invocation)) {
        throw new Error('Native commit readiness changed after Git hooks; accepted scope must be validated again.');
    }
    const implementation = accepted.audit.final_closeout.implementation_summary;
    if (implementation.audited_scope_provenance?.use_staged !== true) {
        assertAcceptedWorkingBytes(invocation.cwd, implementation.changed_files ?? [], implementation.scope_content_sha256);
    }
}

function assertOperatorScopeConfirmationFresh(invocation: OperatorCommitInvocation): void {
    const ageMs = Date.now() - Date.parse(invocation.operatorScope.confirmedAtUtc);
    if (ageMs < -OPERATOR_CONFIRMATION_MAX_FUTURE_SKEW_MS) {
        throw new Error('Operator-scope confirmation timestamp is in the future; obtain a fresh yes.');
    }
    // A wall-clock correction must not extend an in-flight approval's remaining duration.
    if (ageMs > OPERATOR_SCOPE_CONFIRMATION_MAX_AGE_MS || performance.now() > invocation.approvalMonotonicDeadlineMs) {
        throw new Error('Operator-scope confirmation expired; show the current scope and obtain a fresh yes.');
    }
}

function hasDirectOperatorCheckout(prepared: ReturnType<typeof prepareNativeCommit>, branch: string): boolean {
    // Recursing through another symbolic ref would leave part of the checkout identity unlocked.
    return prepared.git(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']).replace(/\r?\n$/u, '') === branch
        && prepared.git(['for-each-ref', '--format=%(symref)', '--', branch]).trim() === '';
}

function assertOperatorCommitReady(
    invocation: OperatorCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>
): void {
    const scope = invocation.operatorScope;
    assertOperatorScopeConfirmationFresh(invocation);
    prepared.git(['check-ref-format', scope.branch]);
    if ('refs/heads/' + prepared.git(['branch', '--show-current']).replace(/\r?\n$/u, '') !== scope.branch
        || !hasDirectOperatorCheckout(prepared, scope.branch)) {
        throw new Error('Operator-scope branch differs from the approved branch; review and confirm the current scope.');
    }
    if (prepared.head !== scope.head || prepared.readHead() !== scope.head) {
        throw new Error('Operator-scope parent differs from the approved HEAD; review and confirm the current scope.');
    }
    if (prepared.git(['rev-parse', 'HEAD^{tree}']).trim() === scope.tree) {
        throw new Error('Operator-scope commit requires nonempty staged changes.');
    }
    bindContainedDestination(invocation.cwd, prepared.commitIndex);
    if (prepared.git(['write-tree'], undefined, true).trim() !== scope.tree
        || prepared.git(['diff-index', '--cached', '--no-renames', '--ignore-submodules=none',
            '--name-only', '-z', scope.tree, '--'])) {
        throw new Error('Operator-scope staged changes differ from the approved tree; review and confirm the current scope.');
    }
    const protectedPaths = installedBundleScopePaths(invocation.cwd, prepared.git(['diff-tree', '--no-commit-id', '-r',
        '--no-renames', '--diff-filter=d', '--name-only', '-z', scope.head, scope.tree, '--']).split('\0').filter(Boolean));
    if (protectedPaths.length) {
        throw new Error('Installed Garda bundle cannot be committed: ' + protectedPaths.join(', ') + '. ' + INSTALLED_BUNDLE_GUIDANCE);
    }
}

function consumeOperatorCommitConfirmation(
    invocation: OperatorCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>
): void {
    const scope = invocation.operatorScope;
    const metadata = path.resolve(invocation.cwd, prepared.git(['rev-parse', '--git-common-dir']).replace(/\r?\n$/u, ''));
    // The local worktree's Git metadata owns consumption across all linked checkouts.
    const namespace = bindContainedDestination(path.parse(metadata).root, metadata);
    if (namespace.missingAt) throw new Error('Operator-scope common Git metadata is unavailable.');
    const directory = path.join(namespace.path, 'garda-consumed-operator-commits');
    ensureContainedDirectory(namespace.path, directory);
    fsyncDirectoryBestEffort(namespace.path);
    const receipt = path.join(directory, scope.confirmedAtUtc.replace(/[^0-9]/gu, '') + '.json');
    assertContainedDestination(bindContainedDestination(namespace.path, receipt));
    assertContainedDestination(namespace);
    // Reserve before hooks; ambiguous failures consume the approval instead of permitting replay.
    let fd: number;
    try { fd = fs.openSync(receipt, 'wx', 0o600); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error('Operator-scope confirmation was already used; obtain a new explicit yes.');
        }
        throw error;
    }
    try { fs.writeFileSync(fd, JSON.stringify(scope) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fsyncDirectoryBestEffort(directory);
}

async function runNativeCommitHook(
    invocation: CommonCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>,
    hook: string, args: string[] = []
): Promise<number> {
    const result = await spawnStreamed('git', ['hook', 'run', '--ignore-missing', hook, ...(args.length ? ['--', ...args] : [])], {
        cwd: invocation.cwd, inheritStdio: true, timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        env: { ...prepared.environment, GARDA_ALLOW_COMMIT: '1', GIT_INDEX_FILE: prepared.commitIndex, GIT_EDITOR: ':' }, envMode: 'replace'
    });
    return result.exitCode || (result.timedOut || result.cancelled || result.sinkError ? EXIT_GENERAL_FAILURE : 0);
}

function readNativeCommitSetting(prepared: ReturnType<typeof prepareNativeCommit>, cwd: string, key: string, boolean = false): string | null {
    const result = spawnSyncWithTimeout('git', ['config', ...(boolean ? ['--type=bool'] : []), '--get', key], {
        cwd, encoding: 'utf8', timeoutMs: DEFAULT_GIT_TIMEOUT_MS, env: prepared.environment
    });
    if (result.status === 1) return null;
    if (result.status !== 0) throw new Error(`Native commit configuration inspection failed: ${result.stderr}`);
    return result.stdout.trim();
}

function createAcceptedNativeCommit(
    invocation: CommonCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>, tree: string
): string {
    const messagePath = `${prepared.commitIndex}.message`;
    bindContainedDestination(invocation.cwd, messagePath);
    let message = fs.readFileSync(messagePath);
    const cleanup = readNativeCommitSetting(prepared, invocation.cwd, 'commit.cleanup') ?? 'default';
    if (!['default', 'whitespace', 'verbatim', 'strip', 'scissors'].includes(cleanup)) throw new Error(`Unsupported Git commit.cleanup: ${cleanup}.`);
    if (cleanup !== 'verbatim') message = Buffer.from(prepared.git(['stripspace', ...(cleanup === 'strip' ? ['--strip-comments'] : [])], message));
    if (!message.toString('utf8').trim()) throw new Error('Native commits require a nonempty commit message after hooks and cleanup.');
    const signing = readNativeCommitSetting(prepared, invocation.cwd, 'commit.gpgSign', true) === 'true' ? ['-S'] : [];
    // Publishing a pinned object prevents hook/background index writes from changing the accepted tree.
    return prepared.git(['commit-tree', tree, ...(prepared.head ? ['-p', prepared.head] : []), ...signing, '-F', '-'], message).trim();
}

function assertPublishedNativeCommitIdentity(
    prepared: ReturnType<typeof prepareNativeCommit>,
    acceptedTree: string | undefined, publishedCommit: string | undefined, ref = 'HEAD'
): void {
    const currentCommit = ref === 'HEAD' ? prepared.readHead() : prepared.git(['rev-parse', '--verify', ref]).trim();
    if (!acceptedTree || !publishedCommit || currentCommit !== publishedCommit
        || prepared.git(['rev-parse', ref + '^{tree}']).trim() !== acceptedTree) {
        throw new Error('Local commit identity or tree changed; post-commit acceptance is blocked. Preserve the commit for diagnosis.');
    }
    const parentMatches = prepared.head === null
        ? prepared.git(['rev-list', '--parents', '-n', '1', ref]).trim().split(/\s+/u).length === 1
        : prepared.git(['rev-parse', ref + '^']).trim() === prepared.head;
    if (!parentMatches) throw new Error('Local commit parent changed; post-commit acceptance is blocked.');
}

function publishOperatorRef(
    prepared: ReturnType<typeof prepareNativeCommit>, invocation: OperatorCommitInvocation, commit: string, reflog: string
): void {
    // Check after all final Git inspections, immediately before dispatching publication.
    assertOperatorScopeConfirmationFresh(invocation);
    const scope = invocation.operatorScope;
    // Even if checkout changes after the last inspection, never publish through moving HEAD.
    try { prepared.git(['update-ref', '--no-deref', '-m', reflog, scope.branch, commit, scope.head]); }
    catch (updateError) {
        let observed: string;
        try { observed = prepared.git(['rev-parse', '--verify', scope.branch]).trim(); }
        catch (inspectionError) {
            throw new Error('Git did not report the operator ref update and the approved branch could not be inspected. '
                + 'Inspect the branch before attempting another approval.', { cause: new AggregateError([updateError, inspectionError]) });
        }
        if (observed === scope.head) throw updateError;
        if (observed !== commit) {
            throw new Error('Git did not report the operator ref update and the branch moved to an unexpected commit. '
                + 'Inspect branch history before retrying.', { cause: updateError });
        }
        assertPublishedNativeCommitIdentity(prepared, scope.tree, commit, scope.branch);
        process.stderr.write('Git did not report the ref update result; verified the intended operator commit and will run the post-commit hook.\n');
    }
}

async function runOperatorPostCommitHook(
    invocation: OperatorCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>, commit: string
): Promise<number> {
    const { branch } = invocation.operatorScope;
    const locks: Array<{ parent: ReturnType<typeof bindContainedDestination>; lockPath: string; fd: number }> = [];
    const errors: unknown[] = [];
    let result: number | undefined;
    // Git reads remain available to the hook; cooperating Git writers cannot move either ref under it.
    try {
        try {
            for (const ref of ['HEAD', branch]) {
                const refPath = prepared.git(['rev-parse', '--path-format=absolute', '--git-path', ref]).replace(/\r?\n$/u, '');
                if (!path.isAbsolute(refPath)) throw new Error('Git did not identify an absolute operator commit ref path.');
                const parent = bindContainedDestination(path.parse(refPath).root, path.dirname(refPath));
                assertContainedDestination(parent);
                const lockPath = refPath + '.lock';
                locks.push({ parent, lockPath, fd: fs.openSync(lockPath, 'wx', 0o600) });
            }
            if (!hasDirectOperatorCheckout(prepared, branch) || prepared.readHead() !== commit) {
                throw new Error('The active checkout no longer matches the approved commit.');
            }
        } catch (error) {
            throw new Error('Cannot run the post-commit hook in the approved checkout. Preserve the published commit for diagnosis.',
                { cause: error });
        }
        result = await runNativeCommitHook(invocation, prepared, 'post-commit');
    } catch (error) {
        errors.push(error);
    } finally {
        for (const { parent, lockPath, fd } of locks.reverse()) {
            try {
                let owned: fs.BigIntStats;
                try { owned = fs.fstatSync(fd, { bigint: true }); }
                finally { fs.closeSync(fd); }
                assertContainedDestination(parent);
                const current = fs.lstatSync(lockPath, { bigint: true });
                if (owned.dev !== current.dev || owned.ino !== current.ino) errors.push(new Error('Git ref lock changed: ' + lockPath));
                else fs.unlinkSync(lockPath);
            } catch (error) { errors.push(error); }
        }
    }
    if (result === undefined && errors.length === 1) throw errors[0];
    if (errors.length || result === undefined) throw new AggregateError(errors, 'Could not finish operator post-commit cleanup; inspect the published commit.');
    return result;
}

function finalizeNativeCommit(
    invocation: TaskCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>,
    acceptedTree: string | undefined, publishedCommit: string | undefined
) {
    const audit = buildTaskAuditSummary({ taskId: invocation.taskId, repoRoot: invocation.cwd, isolatedTaskCommit: true });
    synchronizeFinalCloseoutArtifacts(audit);
    if (audit.status !== 'PASS') throw new Error(`Post-commit task audit failed: ${audit.status}. Preserve the commit for diagnosis.`);
    assertPublishedNativeCommitIdentity(prepared, acceptedTree, publishedCommit);
    return audit;
}

function buildNativeSourceAcceptanceSnapshot(
    invocation: TaskCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>,
    accepted: NativeSourceAcceptance
) {
    if (accepted.audit.task_id !== invocation.taskId || accepted.audit.point_in_time_snapshot?.status !== 'STABLE'
        || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(accepted.audit.integrity_status)) {
        throw new Error('Source acceptance requires a stable, task-qualified authenticated post-commit audit.');
    }
    const root = fs.realpathSync.native(invocation.cwd), orchestratorRoot = resolveOrchestratorRoot(root);
    const artifactPath = path.join(orchestratorRoot, 'runtime', 'reviews', invocation.taskId+'-source-acceptance-'+accepted.commit+'.json');
    const proof = authenticateLocalCommitWorkflowAudit(root, {
        schema_version: 1, event_source: 'native-source-acceptance', task_id: invocation.taskId,
        repo_root: root, accepted_at_utc: new Date().toISOString(), commit_sha: accepted.commit,
        tree_sha: accepted.tree, parent_commit_sha: prepared.head,
        post_commit_audit_sha256: createHash('sha256').update(JSON.stringify(accepted.audit)).digest('hex'),
        post_commit_audit: accepted.audit
    }, false);
    if (!proof.local_commit_authentication) throw new Error('Source acceptance requires workspace-native authentication.');
    const bytes = Buffer.from(JSON.stringify(proof, null, 2)+'\n');
    if (bytes.length > MAX_SOURCE_ACCEPTANCE_SNAPSHOT_BYTES) throw new Error('Source acceptance snapshot exceeds its 8 MiB budget.');
    return { root, orchestratorRoot, artifactPath, proof, bytes };
}

function bindWindowsSourceAcceptanceVolume(binding: ReturnType<typeof bindContainedDestination>) {
    if (process.platform !== 'win32') return undefined;
    const volumeRoot = path.parse(binding.root).root;
    if (!/^[A-Za-z]:[\\/]$/u.test(volumeRoot)) {
        throw new Error('Source acceptance requires a verified local NTFS volume on Windows.');
    }
    const volume = bindContainedDestination(volumeRoot, binding.path);
    const volumeDevice = volume.existing[0].dev;
    if (volume.existing.some(identity => identity.dev !== volumeDevice)) {
        throw new Error('Source acceptance namespace crosses an unverified Windows volume.');
    }
    const drive = volumeRoot.slice(0, 2).toUpperCase();
    const report = JSON.stringify({ Name: `${drive}\\`, Format: 'NTFS', Type: 'Fixed', Ready: true });
    const systemRoot = fs.realpathSync.native('\\\\?\\GLOBALROOT\\SystemRoot');
    const inspector = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const result = spawnSyncWithTimeout(inspector, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='Stop'; $drive=[System.IO.DriveInfo]::new('${drive}\\'); `
        + `if ($drive.IsReady -and $drive.DriveType -eq [System.IO.DriveType]::Fixed `
        + `-and $drive.DriveFormat -ceq 'NTFS' -and $drive.Name -eq '${drive}\\') `
        + `{ [Console]::Out.Write('${report}'); } else { exit 1; }`
    ], {
        encoding: 'utf8', windowsHide: true, timeoutMs: SOURCE_ACCEPTANCE_VOLUME_INSPECTION_TIMEOUT_MS,
        maxBuffer: MAX_SOURCE_ACCEPTANCE_VOLUME_OUTPUT_BYTES,
        cwd: systemRoot, env: { SystemRoot: systemRoot, WINDIR: systemRoot }
    });
    if (result.error || result.timedOut || result.status !== 0) {
        throw new Error('Source acceptance NTFS volume inspection is unavailable.');
    }
    let assessment: unknown;
    try { assessment = JSON.parse(result.stdout); }
    catch { throw new Error('Source acceptance NTFS volume inspection is invalid.'); }
    if (!isPlainObject(assessment) || assessment.Ready !== true || assessment.Type !== 'Fixed'
        || assessment.Format !== 'NTFS' || typeof assessment.Name !== 'string'
        || path.win32.normalize(assessment.Name).toUpperCase() !== path.win32.normalize(volumeRoot).toUpperCase()) {
        throw new Error('Source acceptance requires a verified local NTFS volume on Windows.');
    }
    assertContainedDestination(volume);
    assertContainedDestination(binding);
    return volume;
}

function flushSourceAcceptanceDirectories(binding: ReturnType<typeof bindContainedDestination>): void {
    const windowsVolume = bindWindowsSourceAcceptanceVolume(binding);
    const access = process.platform === 'win32' ? fs.constants.O_RDWR : fs.constants.O_RDONLY;
    const flags = access | (fs.constants.O_DIRECTORY ?? 0)
        | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    for (const identity of binding.existing.slice(0, -1).reverse()) {
        assertContainedDestination(binding);
        if (windowsVolume) assertContainedDestination(windowsVolume);
        const descriptor = fs.openSync(identity.path, flags);
        try {
            const stat = fs.fstatSync(descriptor, { bigint: true });
            if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino
                || stat.birthtimeNs !== identity.birthtimeNs || stat.mode !== identity.mode) {
                throw new Error('Source acceptance directory identity changed before its durability barrier.');
            }
            assertContainedDestination(binding);
            fs.fsyncSync(descriptor);
            assertContainedDestination(binding);
            if (windowsVolume) assertContainedDestination(windowsVolume);
        } finally { fs.closeSync(descriptor); }
    }
}

function publishNativeSourceAcceptance(
    invocation: TaskCommitInvocation, prepared: ReturnType<typeof prepareNativeCommit>,
    accepted: NativeSourceAcceptance
): void {
    const { root, orchestratorRoot, artifactPath, proof, bytes } = buildNativeSourceAcceptanceSnapshot(invocation, prepared, accepted);
    ensureContainedDirectory(root, path.dirname(artifactPath));
    const destination = bindContainedDestination(root, artifactPath); assertContainedDestination(destination);
    const descriptor = fs.openSync(artifactPath, 'wx+', 0o600);
    try {
        fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor);
        const binding = bindContainedDestination(root, artifactPath);
        const fileIdentity = binding.existing.at(-1);
        if (binding.missingAt || fileIdentity?.path !== artifactPath) throw new Error('Source acceptance snapshot path disappeared.');
        const validate = () => {
            assertContainedDestination(binding);
            const stat = fs.fstatSync(descriptor, { bigint: true }), observed = Buffer.alloc(bytes.length);
            if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(bytes.length)
                || stat.dev !== fileIdentity.dev || stat.ino !== fileIdentity.ino
                || stat.birthtimeNs !== fileIdentity.birthtimeNs || stat.mode !== fileIdentity.mode) {
                throw new Error('Source acceptance snapshot changed before publication.');
            }
            for (let offset = 0; offset < observed.length;) {
                const count = fs.readSync(descriptor, observed, offset, observed.length-offset, offset);
                if (count === 0) throw new Error('Source acceptance snapshot was truncated.');
                offset += count;
            }
            if (!observed.equals(bytes)) throw new Error('Source acceptance snapshot content changed before publication.');
            assertContainedDestination(binding);
            assertPublishedNativeCommitIdentity(prepared, accepted.tree, accepted.commit);
            const unsignedProof = { ...proof };
            delete unsignedProof.local_commit_authentication;
            const authentication = isNativeCommitAuthorizationCurrent(invocation)
                ? authenticateLocalCommitWorkflowAudit(root, unsignedProof, false).local_commit_authentication : undefined;
            if (!authentication || authentication.workspace_identity_sha256 !== proof.local_commit_authentication?.workspace_identity_sha256
                || authentication.hmac_sha256 !== proof.local_commit_authentication?.hmac_sha256) {
                throw new Error('Source acceptance workspace authority changed before publication.');
            }
        };
        validate();
        flushSourceAcceptanceDirectories(binding);
        validate();
        appendMandatoryTaskEvent(orchestratorRoot, invocation.taskId, 'TASK_SOURCE_COMMIT_ACCEPTED', 'PASS',
            'Native source commit accepted after post-commit validation.', {
                repo_root: root, commit_sha: accepted.commit, tree_sha: accepted.tree, parent_commit_sha: prepared.head,
                artifact_path: gateHelpers.normalizePath(path.relative(root, artifactPath)),
                artifact_sha256: createHash('sha256').update(bytes).digest('hex')
            }, { validateBeforeCanonicalAppend: validate });
    } finally { fs.closeSync(descriptor); }
}

export async function runHumanCommitCommand(gitArgs: unknown, options: HumanCommitOptions = {}): Promise<number> {
    const invocation = parseHumanCommitInvocation(gitArgs, options);
    if ('taskId' in invocation) assertNoStagedInstalledBundle(invocation.cwd);
    const prepared = prepareNativeCommit(invocation.cwd);
    let accepted: ReturnType<typeof assertNativeCommitReadiness> | undefined;
    let publicationAttempted = false;
    let publishedCommit: string | undefined;
    let postCommitHookSucceeded = false;
    try {
        const operator = 'operatorScope' in invocation ? invocation : null;
        if (operator) {
            assertOperatorCommitReady(operator, prepared);
            // Other storage backends need a Git-owned cross-ref lock mechanism of their own.
            const refStorage = readNativeCommitSetting(prepared, operator.cwd, 'extensions.refStorage');
            if (refStorage && refStorage !== 'files') {
                throw new Error('Operator-scope commits require Git file refs to bind hook execution to the approved checkout.');
            }
            consumeOperatorCommitConfirmation(operator, prepared);
        } else if ('taskId' in invocation) accepted = assertNativeCommitReadiness(invocation, prepared);
        const assertReady = () => {
            if (operator) assertOperatorCommitReady(operator, prepared);
            else if ('taskId' in invocation && accepted) assertNativeCommitPublication(invocation, prepared, accepted);
        };
        const tree = operator?.operatorScope.tree ?? accepted!.tree;
        const messagePath = `${prepared.commitIndex}.message`;
        const message = invocation.commitArgs.length === 1 ? invocation.commitArgs[0].slice('--message='.length) : invocation.commitArgs[1];
        bindContainedDestination(invocation.cwd, messagePath);
        fs.writeFileSync(messagePath, `${message}\n`, { flag: 'wx', mode: 0o600 });
        for (const [hook, args] of [['pre-commit', []], ['prepare-commit-msg', [messagePath, 'message']], ['commit-msg', [messagePath]]] as const) {
            const exitCode = await runNativeCommitHook(invocation, prepared, hook, [...args]);
            if (exitCode !== 0) return exitCode;
        }
        assertReady();
        const commit = createAcceptedNativeCommit(invocation, prepared, tree);
        if ('taskId' in invocation) verifyGroupedCloseoutBeforeCommit(invocation.cwd, invocation.taskId);
        assertReady();
        publicationAttempted = true;
        const reflog = 'commit: ' + message.split('\n')[0];
        if (operator) {
            publishOperatorRef(prepared, operator, commit, reflog);
        } else {
            prepared.git(['update-ref', '-m', reflog, 'HEAD', commit, prepared.head ?? '0'.repeat(commit.length)]);
        }
        publishedCommit = commit;
        const hookExit = operator
            ? await runOperatorPostCommitHook(operator, prepared, commit)
            : await runNativeCommitHook(invocation, prepared, 'post-commit');
        postCommitHookSucceeded = hookExit === 0;
        return hookExit;
    } finally {
        try {
            if (publicationAttempted || prepared.readHead() !== prepared.head) {
                if ('operatorScope' in invocation) {
                    // Even a lost Git response is reconciled before the normal post-commit flow.
                    if (publishedCommit) {
                        const { branch, tree } = invocation.operatorScope;
                        assertPublishedNativeCommitIdentity(prepared, tree, publishedCommit, branch);
                        if (postCommitHookSucceeded) process.stdout.write('Operator local commit verified: ' + publishedCommit + '. No task acceptance was recorded.\n');
                    }
                } else {
                    const audit = finalizeNativeCommit(invocation, prepared, accepted?.tree, publishedCommit);
                    if (postCommitHookSucceeded && accepted && publishedCommit) {
                        publishNativeSourceAcceptance(invocation, prepared, { commit: publishedCommit, tree: accepted.tree, audit });
                    }
                }
            }
        } finally {
            for (const suffix of ['', '.lock', '.message']) {
                bindContainedDestination(invocation.cwd, `${prepared.commitIndex}${suffix}`);
                fs.rmSync(`${prepared.commitIndex}${suffix}`, { force: true });
            }
        }
    }
}
