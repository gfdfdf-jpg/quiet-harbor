import * as fs from 'node:fs';
import * as path from 'node:path';

import { endsProtectedTaskContinuation } from '../../core/auth/protected-task-continuation';
import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification';
import { isPlainRecord } from '../../core/records';
import { keepWorkspacePlannedFiles } from '../../core/workspace-planned-files';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { preflightSnapshotPath } from '../preflight/preflight-restoration';
import { getClassificationConfig } from '../preflight/classify-change-config';
import { isSafeOrdinaryDocumentationPath } from '../preflight/classify-change-doc-safety';
import { fileSha256, joinOrchestratorPath, resolvePathInsideRepo } from '../shared/helpers';
import { getTaskModeEvidence } from '../task-mode/task-mode';
import { getTaskOwnedPreflightScopeFromPreflight, type DirtyWorkspaceBaseline } from './dirty-worktree-protection';
import { normalizeWorkspaceRelativePaths } from './workspace-relative-paths';

export function readImplementationTaskMode(repoRoot: string, taskId: string, artifactPath = '') {
    const mode = getTaskModeEvidence(repoRoot, taskId, artifactPath);
    return !artifactPath && mode.evidence_status !== 'PASS' && mode.timeline_artifact_path
        ? getTaskModeEvidence(repoRoot, taskId, mode.timeline_artifact_path)
        : mode;
}

/** The same for another task, which must not make its planned files the visible ones of this invocation. */
export function readNeighbourTaskMode(repoRoot: string, taskId: string) {
    return keepWorkspacePlannedFiles(repoRoot, () => readImplementationTaskMode(repoRoot, taskId));
}

/** One file or folder a task answers for. */
export interface FileClaim {
    path: string;
    /** Declared at task-mode entry, or only found among the changes a later classification recorded. */
    kind: 'declared' | 'classified';
    since: string;
    /** False when the evidence is damaged: it still keeps other tasks from taking the file, but grants no right to it. */
    proven: boolean;
    /** The folder of a glob, which the task may never touch as a whole. */
    wide?: boolean;
}

/** What the evidence of one unfinished task tells about its files. */
export interface TaskFileClaims {
    taskId: string;
    /** Null when the entry evidence is missing or invalid. */
    taskModeSha256: string | null;
    planned: string[];
    claims: FileClaim[];
    baseline: DirtyWorkspaceBaseline | null;
    /** The first entry of the current run; later entries keep its baseline. */
    enteredAtUtc: string;
    /** Files of other tasks that the operator let this one share, by task, with the entry of that task they were approved for. */
    sharedFiles: Record<string, { files: string[]; ownerSha256: string | null }>;
}

interface PathIdentity {
    path: string;
    fileIdentity: string | null;
}

function readScopePathIdentity(repoRoot: string, scopePath: string): PathIdentity {
    const resolved = resolvePathInsideRepo(scopePath, repoRoot, { allowMissing: true });
    if (!resolved) throw new Error(`Invalid planned scope path: ${scopePath}`);
    let existing = resolved;
    while (!fs.existsSync(existing)) {
        const parent = path.dirname(existing);
        if (parent === existing) throw new Error(`Cannot resolve planned scope path: ${scopePath}`);
        existing = parent;
    }
    const physicalPath = path.join(fs.realpathSync.native(existing), path.relative(existing, resolved)).replace(/\\/gu, '/');
    const stat = existing === resolved ? fs.statSync(existing, { bigint: true }) : null;
    return {
        path: process.platform === 'win32' ? physicalPath.toLowerCase() : physicalPath,
        fileIdentity: stat?.isFile() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : null
    };
}

/** Compares paths as the file system sees them, reading each one once. */
export class ScopePaths {
    readonly #repoRoot: string;
    readonly #identities = new Map<string, PathIdentity>();

    constructor(repoRoot: string) {
        this.#repoRoot = repoRoot;
    }

    #identify(scopePath: string): PathIdentity {
        let identity = this.#identities.get(scopePath);
        if (!identity) this.#identities.set(scopePath, identity = readScopePathIdentity(this.#repoRoot, scopePath));
        return identity;
    }

    /** The outer path is the inner one or a folder above it. */
    covers(outer: string, inner: string): boolean {
        const [folder, file] = [this.#identify(outer), this.#identify(inner)];
        return folder.path === file.path || file.path.startsWith(`${folder.path}/`)
            || (!!file.fileIdentity && file.fileIdentity === folder.fileIdentity);
    }

    /** The narrower of two paths that meet, so a folder never stands for more than the file in question. */
    meet(left: string, right: string): string | null {
        if (this.covers(right, left)) return left;
        return this.covers(left, right) ? right : null;
    }
}

export function findScopeOverlap(repoRoot: string, receivingScope: readonly string[], ownerScope: readonly string[]): string[] {
    if (ownerScope.length === 0) return [];
    const paths = new ScopePaths(repoRoot);
    return receivingScope.filter(scopePath => ownerScope.some(owner => paths.meet(scopePath, owner) !== null));
}

const GLOB_METACHARACTER = /[*?[{]/u;

/** Planned files and the paths an attached plan names; a glob names none. */
export function listDeclaredPaths(planned: readonly string[], planScope: readonly string[] = []): string[] {
    return [...new Set([...planned, ...planScope.filter(file => !GLOB_METACHARACTER.test(file))])];
}

/** A task without any named file may change everything its globs could match. */
function listGlobFolders(planScope: readonly string[]): string[] {
    return [...new Set(planScope.filter(file => GLOB_METACHARACTER.test(file)).map(file =>
        file.slice(0, file.search(GLOB_METACHARACTER)).replace(/[^/\\]*$/u, '').replace(/[/\\]+$/u, '') || '.'))];
}

type TimelineRecord = Readonly<Record<string, unknown>>;

/** The latest run of a task, also when it has ended. */
interface TaskRun {
    enteredAtUtc: string;
    progress: number;
    builds: number;
    /** The entry that counts now, and the classification made after it. */
    entry: TimelineRecord | null;
    classification: TimelineRecord | null;
    docImpact?: TimelineRecord | null;
    ended?: boolean;
    reservedPlan?: Map<string, string>;
    /** The history is complete and unchanged; a damaged one still gives what it shows. */
    authentic: boolean;
}

function timelinePath(repoRoot: string, taskId: string): string {
    return joinOrchestratorPath(repoRoot, `runtime/task-events/${taskId}.jsonl`);
}

function readReservedPlan(repoRoot: string, run: TaskRun, record: TimelineRecord): void {
    if (record.actor !== 'gate' || record.outcome !== 'PASS' || !isPlainRecord(record.details)
        || !isPlainRecord(run.entry?.details) || !record.details.task_mode_sha256
        || record.details.task_mode_sha256 !== run.entry.details.artifact_sha256) return;
    const plan = run.reservedPlan ??= new Map();
    for (const file of normalizeWorkspaceRelativePaths(repoRoot, record.details.planned_changed_files)) {
        if (!plan.has(file)) plan.set(file, readClaimTime(record, file));
    }
}

export function readCurrentRun(repoRoot: string, taskId: string): TaskRun {
    const run: TaskRun = { enteredAtUtc: '', entry: null, classification: null, authentic: false, progress: 0, builds: 0 };
    let ended = false;
    try {
        for (const { record } of readTaskTimelineJsonlEntries(timelinePath(repoRoot, taskId))) {
            if (!record) continue;
            if (endsProtectedTaskContinuation(String(record.event_type), record.details)) {
                ended = true;
                run.reservedPlan = undefined;
            }
            if (record.event_type === 'TASK_MODE_ENTERED') {
                if (ended || !run.enteredAtUtc) run.enteredAtUtc = String(record.timestamp_utc ?? '');
                ended = false;
                Object.assign(run, { entry: record, classification: null, docImpact: null, progress: 0, builds: 0 });
            }
            if (!ended && record.event_type === 'SUPPORTING_DOCS_RESERVED') readReservedPlan(repoRoot, run, record);
            if (record.event_type === 'PREFLIGHT_CLASSIFIED') { run.classification = record; run.docImpact = null; run.progress = 1; }
            if (record.event_type === 'DOC_IMPACT_ASSESSED') run.docImpact = record;
            if (record.event_type === 'DOC_IMPACT_ASSESSMENT_FAILED' || ended) run.docImpact = null;
            if (record.event_type === 'IMPLEMENTATION_STARTED') run.progress = 2;
            if (record.event_type === 'COMPILE_GATE_PASSED' && record.outcome === 'PASS') {
                run.progress = 3;
                run.builds++;
            }
            if (record.event_type === 'REVIEW_PHASE_STARTED') run.progress = 4;
            if (record.event_type === 'REVIEW_GATE_PASSED') run.progress = 5;
        }
        run.authentic = isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timelinePath(repoRoot, taskId), taskId).status);
    } catch {
        // An unreadable history proves nothing; what was read so far still warns other tasks.
    }
    run.ended = ended;
    return run;
}

function resolveInsideRepo(repoRoot: string, file: string): string | null {
    try { return resolvePathInsideRepo(file, repoRoot, { allowMissing: true }); } catch { return null; }
}

function readPreflightFiles(repoRoot: string, preflightPath: string): string[] {
    try {
        const preflight: unknown = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
        if (!isPlainRecord(preflight)) return [];
        const scope = getTaskOwnedPreflightScopeFromPreflight(repoRoot, preflight);
        // A file named for the classification belongs to the task before its first change as well.
        const named = normalizeWorkspaceRelativePaths(repoRoot, preflight.authorized_files)
            .filter(file => !scope.excluded_untouched_baseline_files.includes(file));
        const files = new Set([...scope.changed_files, ...named]);
        for (const change of normalizeGitChangeClassificationEvidence(preflight.git_change_classification)?.file_classifications ?? []) {
            if (change.previous_path && files.has(change.path)) files.add(change.previous_path);
        }
        return [...files];
    } catch {
        return [];
    }
}

/**
 * The files of the classification that the event binds by path and digest. When those exact bytes are gone, whatever is
 * readable is returned as unproven.
 */
function readClassifiedFiles(repoRoot: string, taskId: string, classification: TimelineRecord | null): { files: string[]; bound: boolean } {
    const details = isPlainRecord(classification?.details) ? classification.details : {};
    const candidates = [...new Set([String(details.output_path || ''), joinOrchestratorPath(repoRoot, `runtime/reviews/${taskId}-preflight.json`)]
        .flatMap(file => file && resolveInsideRepo(repoRoot, file) || [])
        .flatMap(file => [file, preflightSnapshotPath(file)]))];
    const bound = details.output_sha256 ? candidates.find(file => fileSha256(file) === details.output_sha256) : undefined;
    return bound ? { files: readPreflightFiles(repoRoot, bound), bound: true }
        : { files: [...new Set(candidates.flatMap(file => readPreflightFiles(repoRoot, file)))], bound: false };
}

/** An event that repeats a claim names the time of the first one, see readEarlierClaimTimes. */
function readClaimTime(event: TimelineRecord | null, file: string): string {
    const details = isPlainRecord(event?.details) ? event.details : {};
    const times = isPlainRecord(details.claimed_since) ? details.claimed_since : {};
    return String(Object.hasOwn(times, file) ? times[file] : event?.timestamp_utc ?? '');
}

function readSharedFiles(entry: TimelineRecord | null, taskModeSha256: string | null): TaskFileClaims['sharedFiles'] {
    const details = isPlainRecord(entry?.details) ? entry.details : {};
    const approval = isPlainRecord(details.active_task_approval) ? details.active_task_approval : {};
    const owners = approval.task_mode_sha256 === taskModeSha256 && isPlainRecord(approval.owners) ? approval.owners : {};
    return isPlainRecord(approval.shared_files) ? Object.fromEntries(Object.entries(approval.shared_files)
        .map(([owner, files]) => [owner, { files: Array.isArray(files) ? files.map(String) : [],
            ownerSha256: typeof owners[owner] === 'string' ? owners[owner] : null }])) : {};
}

/** A document can first be named after review. Only the bound current gate can claim it for a neighbour. */
function reviewedDocuments(repoRoot: string, run: TaskRun): string[] {
    const event = run.docImpact;
    if (event?.actor !== 'gate' || event.outcome !== 'PASS' || !isPlainRecord(event.details)
        || event.details.decision !== 'DOCS_UPDATED' || !isPlainRecord(run.classification?.details)
        || !run.classification.details.output_sha256
        || event.details.preflight_hash_sha256 !== run.classification.details.output_sha256) return [];
    const config = getClassificationConfig(repoRoot);
    return normalizeWorkspaceRelativePaths(repoRoot, event.details.docs_updated)
        .filter(file => isSafeOrdinaryDocumentationPath(file, config));
}

export function readTaskFileClaims(repoRoot: string, taskId: string, run = readCurrentRun(repoRoot, taskId)): TaskFileClaims {
    const mode = readNeighbourTaskMode(repoRoot, taskId);
    const valid = mode.evidence_status === 'PASS' && !!mode.evidence_hash;
    const proven = valid && run.authentic;
    const planScope = mode.plan?.scope_files ?? [];
    const planned = [...new Set([...mode.planned_changed_files, ...(run.reservedPlan?.keys() ?? [])])];
    const declared = listDeclaredPaths(planned, planScope);
    const classified = run.classification || !valid ? readClassifiedFiles(repoRoot, taskId, run.classification) : { files: [], bound: false };
    const claims: FileClaim[] = [
        ...declared.map(file => ({ path: file, kind: 'declared' as const, proven,
            since: run.reservedPlan?.get(file) ?? readClaimTime(run.entry, file) })),
        ...(declared.length === 0 ? listGlobFolders(planScope) : [])
            .map(file => ({ path: file, kind: 'declared' as const, since: readClaimTime(run.entry, file), proven, wide: true })),
        ...classified.files.filter(file => !declared.includes(file)).map(file => ({
            path: file, kind: 'classified' as const, since: readClaimTime(run.classification, file), proven: proven && classified.bound })),
        ...(proven && classified.bound ? reviewedDocuments(repoRoot, run) : [])
            .filter(file => !declared.includes(file) && !classified.files.includes(file))
            .map(file => ({ path: file, kind: 'classified' as const, since: String(run.docImpact?.timestamp_utc), proven: true }))
    ];
    return {
        taskId,
        taskModeSha256: valid ? mode.evidence_hash : null,
        planned: proven ? planned : mode.planned_changed_files,
        // An unusable path in the damaged artifact of another task is no reason to stop this one.
        claims: claims.filter(claim => resolveInsideRepo(repoRoot, claim.path) !== null),
        baseline: valid ? mode.dirty_workspace_baseline : null,
        enteredAtUtc: run.enteredAtUtc,
        sharedFiles: proven ? readSharedFiles(run.entry, mode.evidence_hash) : {}
    };
}

/** The times of the claims this task already has, for the event that is about to repeat them. */
export function readEarlierClaimTimes(
    repoRoot: string, taskId: string, kind: FileClaim['kind'], files: readonly string[] | null
): Record<string, string> {
    const repeated = files && new Set(files);
    return Object.fromEntries(readTaskFileClaims(repoRoot, taskId).claims
        .filter(claim => claim.proven && claim.kind === kind && claim.since && (!repeated || repeated.has(claim.path)))
        .map(claim => [claim.path, claim.since]));
}

function comesFirst(left: FileClaim, right: FileClaim): boolean {
    return left.kind !== right.kind ? left.kind === 'declared' : left.since < right.since;
}

/** The strongest claim on a path: a declared file wins over a classified one, and of two equal claims the earlier one. */
export function findStrongestClaim(paths: ScopePaths, claims: readonly FileClaim[], file: string): FileClaim | null {
    return claims.filter(claim => paths.covers(claim.path, file))
        .reduce<FileClaim | null>((best, claim) => !best || comesFirst(claim, best) ? claim : best, null);
}

/** Decides one file between two tasks. Exactly one of them gets a true answer when both claims are proven. */
export function winsFile(
    theirs: { claim: FileClaim; taskId: string }, mine: { claim: FileClaim | null; taskId: string }
): boolean {
    if (!mine.claim) return true;
    if (!theirs.claim.proven || !mine.claim.proven) return theirs.claim.proven;
    return comesFirst(theirs.claim, mine.claim)
        || (!comesFirst(mine.claim, theirs.claim) && theirs.taskId < mine.taskId);
}
