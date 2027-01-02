import * as fs from 'node:fs';
import * as path from 'node:path';

import { captureDirtyWorkspaceBaseline, type DirtyWorkspaceBaseline } from './dirty-worktree-protection';
import { findFilesOfFinishedTasks } from './finished-task-files';
import { verifyStagedBaselineTrust } from './staged-baseline-trust';
import {
    findStrongestClaim,
    readTaskFileClaims,
    ScopePaths,
    winsFile,
    type FileClaim,
    type TaskFileClaims
} from './task-file-claims';

export interface UnfinishedTaskConflict {
    taskId: string;
    files: string[];
}

function listRenames(workspace: DirtyWorkspaceBaseline): Array<{ path: string; previous: string }> {
    return (workspace.git_change_classification?.file_classifications ?? [])
        .flatMap(change => change.previous_path ? [{ path: change.path, previous: change.previous_path }] : []);
}

/** Changed paths of a workspace state, with the old name of every renamed file. */
function listDirtyPaths(workspace: DirtyWorkspaceBaseline): string[] {
    return [...new Set([...workspace.changed_files, ...listRenames(workspace).map(change => change.previous)])];
}

/** A renamed file belongs to its task under both names. */
function addRenameClaims(paths: ScopePaths, claims: readonly FileClaim[], workspace: DirtyWorkspaceBaseline): FileClaim[] {
    return [...claims, ...listRenames(workspace).flatMap(change => {
        const [current, previous] = [change.path, change.previous].map(file => findStrongestClaim(paths, claims, file));
        const claim = current ?? previous;
        return claim && !(current && previous)
            ? [{ ...claim, path: current ? change.previous : change.path, kind: 'classified' as const }] : [];
    })];
}

/** Whether the index holds something else for the file than when the baseline was taken. */
function hasNewStagedContent(repoRoot: string, baseline: DirtyWorkspaceBaseline, now: DirtyWorkspaceBaseline, file: string): boolean {
    const [before, current] = [baseline, now].map(state => (state.staged_files ?? []).includes(file));
    return (before || current)
        && !(before && current && verifyStagedBaselineTrust(repoRoot, baseline, [file]).status === 'PASS');
}

/** Whether the file on disk differs from what the task found when it entered. */
function changedOnDisk(task: TaskFileClaims, later: DirtyWorkspaceBaseline, file: string): boolean {
    const { baseline } = task;
    return !baseline || !listDirtyPaths(baseline).includes(file)
        || (baseline.file_hashes[file] ?? null) !== (later.file_hashes[file] ?? null);
}

/**
 * Whether a modified file changed after the task had entered. Nobody recorded who changed it, so without a claim of
 * another task it may be the work of this one.
 */
function changedSinceEntry(repoRoot: string, task: TaskFileClaims, now: DirtyWorkspaceBaseline, file: string): boolean {
    return changedOnDisk(task, now, file) || !task.baseline || hasNewStagedContent(repoRoot, task.baseline, now, file);
}

/** No files on a fresh writer is an unknown scope, not proof that its files are separate. */
export function ownerAwaitingScope(
    repoRoot: string, owners: readonly TaskFileClaims[], workspace?: DirtyWorkspaceBaseline
): string | undefined {
    const pending = owners.filter(owner => owner.taskModeSha256 && !owner.claims.some(claim => claim.proven && !claim.wide));
    if (!pending.length) return undefined;
    const now = workspace ?? captureDirtyWorkspaceBaseline(repoRoot);
    const paths = new ScopePaths(repoRoot);
    const unclaimed = listDirtyPaths(now).filter(file => !owners.some(owner => findStrongestClaim(paths, owner.claims, file)));
    return pending.find(owner => !unclaimed.some(file => changedSinceEntry(repoRoot, owner, now, file)))?.taskId;
}

export function waitForScopeMessage(owner: string): string {
    return `Wait for ${owner} to declare its files with --planned-changed-file or finish. `
        + 'Its scope is unknown. Ask its executor to reserve the files before editing, then retry next-step for your task.';
}

/** The claim this task may use for a file against one owner. */
type RightOnFile = (file: string) => FileClaim | null;

/** A claim counts unless the file is shared without a valid approval, or was only taken over from the entry baseline. */
function readRights(paths: ScopePaths, own: TaskFileClaims | null, withoutRight: readonly string[]): RightOnFile {
    return file => !own || withoutRight.some(other => paths.covers(other, file)) ? null : findStrongestClaim(paths, own.claims, file);
}

/** Files on which the recorded claims of the owner win over those of this task. */
function findClaimedFiles(
    paths: ScopePaths, taskId: string, rightOn: RightOnFile, files: readonly string[], owner: TaskFileClaims
): string[] {
    const contested = files.flatMap(file => owner.claims.flatMap(claim => paths.meet(file, claim.path) ?? []));
    return [...new Set(contested)].filter(file => winsFile(
        { claim: findStrongestClaim(paths, owner.claims, file)!, taskId: owner.taskId },
        { claim: rightOn(file), taskId }));
}

interface ConflictInput {
    entered: boolean;
    /** The scope an entry is about to declare; without it the files the entered task already has are compared. */
    requestedFiles?: readonly string[];
    /** The workspace as it is now, when the caller has already captured it. */
    workspace?: DirtyWorkspaceBaseline;
}

/** Modified files this task took from its own entry baseline without declaring them, although the owner may have changed them. */
function findInheritedChanges(
    paths: ScopePaths, own: TaskFileClaims, owner: TaskFileClaims, others: readonly TaskFileClaims[]
): string[] {
    const { baseline } = own;
    if (!baseline || own.enteredAtUtc <= owner.enteredAtUtc) return [];
    const dirty = new Set(listDirtyPaths(baseline));
    // The index of that moment is gone, so a staged file may always have been changed by the owner.
    const wasStaged = (file: string) => [baseline, owner.baseline].some(state => state?.staged_files?.includes(file));
    return own.claims.filter(claim => claim.kind === 'classified' && dirty.has(claim.path)
        && findStrongestClaim(paths, own.claims, claim.path)?.kind === 'classified'
        // Only a declaring task takes the file from its owner; a third task that merely classified it proves nothing.
        && !others.some(other => findStrongestClaim(paths, other.claims, claim.path)?.kind === 'declared')
        && (changedOnDisk(owner, baseline, claim.path) || wasStaged(claim.path))).map(claim => claim.path);
}

/**
 * Whether this task had begun to change the file before the owner entered. The owner found the change in its own baseline,
 * where the file is protected from it, so a later change of the same file is no work of the owner either. What was staged at
 * that moment cannot be compared any more, so only the file on disk proves this.
 */
function changedBeforeOwnerEntered(own: TaskFileClaims | null, owner: TaskFileClaims, file: string): boolean {
    return !!own?.baseline && !!owner.baseline && own.enteredAtUtc < owner.enteredAtUtc
        && listDirtyPaths(owner.baseline).includes(file) && changedOnDisk(own, owner.baseline, file);
}

/** Modified files below the requested paths that no task claims and that changed after the owner had entered. */
function findUnclaimedChanges(
    repoRoot: string, paths: ScopePaths, own: TaskFileClaims | null, rightOn: RightOnFile, requested: readonly string[],
    owner: TaskFileClaims, others: readonly TaskFileClaims[], workspace: DirtyWorkspaceBaseline
): string[] {
    const files = listDirtyPaths(workspace).filter(file => requested.some(scope => paths.covers(scope, file))
        && !rightOn(file)
        && !others.some(other => findStrongestClaim(paths, other.claims, file))
        && changedSinceEntry(repoRoot, owner, workspace, file)
        && !changedBeforeOwnerEntered(own, owner, file));
    const finished = findFilesOfFinishedTasks(repoRoot, owner.taskId, files);
    return files.filter(file => !finished.has(file));
}

/**
 * Files this task may not take because another unfinished task holds them, decided one by one.
 *
 * A file this task has no claim on is free only when no unfinished task declared, classified or renamed it, and when it
 * is not modified now, unless it is modified exactly as it was when every unfinished task entered: then it belongs to
 * none of them and the rules of a single task apply. A file that two tasks claim stays with the one that declared it,
 * else with the earlier claim. The operator's approval covers exactly the files it was given for, until their owner enters again.
 */
export function findUnfinishedTaskConflicts(
    repoRoot: string, taskId: string, ownerIds: readonly string[], input: ConflictInput
): UnfinishedTaskConflict[] {
    if (ownerIds.length === 0) return [];
    const paths = new ScopePaths(repoRoot);
    const { requestedFiles } = input;
    const own = input.entered ? readTaskFileClaims(repoRoot, taskId) : null;
    const workspace = requestedFiles ? input.workspace ?? captureDirtyWorkspaceBaseline(repoRoot) : null;
    const owners = ownerIds.map(owner => readTaskFileClaims(repoRoot, owner)).map(owner =>
        workspace ? { ...owner, claims: addRenameClaims(paths, owner.claims, workspace) } : owner);
    return owners.flatMap(owner => {
        const shared = own?.sharedFiles[owner.taskId];
        const approved = !!shared?.ownerSha256 && shared.ownerSha256 === owner.taskModeSha256;
        const others = owners.filter(other => other !== owner);
        const candidates = requestedFiles ?? own?.claims.map(claim => claim.path) ?? [];
        const withoutRight = [...(!approved && shared ? shared.files : []), ...(own ? findInheritedChanges(paths, own, owner, others) : [])];
        const rightOn = readRights(paths, own, withoutRight);
        const files = new Set([
            ...withoutRight.flatMap(file => candidates.flatMap(candidate => paths.meet(candidate, file) ?? [])),
            ...findClaimedFiles(paths, taskId, rightOn, candidates, owner),
            ...(workspace ? findUnclaimedChanges(repoRoot, paths, own, rightOn, candidates, owner, others, workspace) : [])
        ].filter(file => !(approved && shared.files.some(allowed => paths.covers(allowed, file)))));
        return files.size > 0 ? [{ taskId: owner.taskId, files: [...files].sort() }] : [];
    });
}

/**
 * The unfinished task each of the files belongs to. A file this task declared is its own, and a file nobody can prove a
 * claim on is not in the answer.
 */
export function findOwnersOfFiles(
    repoRoot: string, taskId: string, ownerIds: readonly string[], files: readonly string[]
): Map<string, string> {
    const found = new Map<string, string>();
    if (ownerIds.length === 0 || files.length === 0) return found;
    const paths = new ScopePaths(repoRoot);
    const provenClaims = (task: TaskFileClaims) => task.claims.filter(claim => claim.proven && !claim.wide);
    const own = provenClaims(readTaskFileClaims(repoRoot, taskId));
    let owners = ownerIds.map(owner => ({ taskId: owner, claims: provenClaims(readTaskFileClaims(repoRoot, owner)) }));
    const assign = () => {
        for (const file of files) {
            const mine = findStrongestClaim(paths, own, file);
            if (found.has(file) || mine?.kind === 'declared') continue;
            let holder = { claim: mine, taskId };
            for (const owner of owners) {
                const claim = findStrongestClaim(paths, owner.claims, file);
                if (claim && winsFile({ claim, taskId: owner.taskId }, holder)) holder = { claim, taskId: owner.taskId };
            }
            if (holder.taskId !== taskId) found.set(file, holder.taskId);
        }
    };
    assign();
    // Only a file that is gone can be the old name of a renamed one, so the workspace is read just for that.
    const isGone = (file: string) => !fs.existsSync(path.resolve(repoRoot, file));
    if (files.some(file => !found.has(file))
        && (files.some(isGone) || owners.some(owner => owner.claims.some(claim => isGone(claim.path))))) {
        const workspace = captureDirtyWorkspaceBaseline(repoRoot);
        owners = owners.map(owner => ({ ...owner, claims: addRenameClaims(paths, owner.claims, workspace) }));
        assign();
    }
    return found;
}
