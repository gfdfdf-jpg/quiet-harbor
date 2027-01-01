import { worktreeFileFrame } from '../../../../gates/workspace/worktree-path-state';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createGitPathSelector, GIT_PATH_LISTING_MAX_BUFFER_BYTES } from '../../../../core/git-helpers';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events';
import { bindContainedDestination } from '../../../../core/contained-filesystem';
import { authenticateLocalCommitWorkflowAudit } from '../../../../core/auth/local-commit-availability';
import { buildTaskAuditSummary } from '../../../../gates/task-audit/task-audit-summary';
import { ACCEPTED_CONTENT_GATE, ignoredTaskCommitWarning, isLocalControlPlaneCommitPath, resolveCommittableChangedFiles } from '../../../../gates/task-audit/task-audit-summary-drift';
import { resolveArtifactPathForRead } from '../../../../gates/task-events-summary/task-events-summary-artifacts';
import { normalizeGitChangeClassificationEvidence } from '../../../../core/git-change-classification';
import {
    resolveOrchestratorRoot,
    isPlainObject
} from '../compile/gate-flow-helpers';
import type { PreparedNativeCommit } from './local-commit-git';
import { isNativeCommitAuthorizationCurrent, type TaskCommitInvocation } from './local-commit-invocation';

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

/** Whole listings are filtered here, so a long accepted scope never reaches the command line. */
function readScopedGitFileEntries(prepared: PreparedNativeCommit, files: string[]) {
    const inScope = createGitPathSelector(files);
    const index = readNativeGitFileEntries(prepared.git(['ls-files', '--stage', '-z'], undefined, false,
        GIT_PATH_LISTING_MAX_BUFFER_BYTES), true, inScope);
    const base: typeof index = prepared.head ? readNativeGitFileEntries(prepared.git(['ls-tree', '-r', '-z', prepared.head], undefined, false,
        GIT_PATH_LISTING_MAX_BUFFER_BYTES), false, inScope) : new Map();
    return { index, base };
}

function assertAcceptedWorkingBytes(cwd: string, files: readonly string[], expectedHash: string | null | undefined, snapshots?: Map<string, { bytes: Buffer; mode: number } | null>): void {
    const frames = [...new Set(files)].sort().map((file) => {
        const destination = path.resolve(cwd, file);
        bindContainedDestination(cwd, destination);
        if (!fs.existsSync(destination)) {
            snapshots?.set(file, null);
            return `${file}:missing`;
        }
        const stat = fs.lstatSync(destination);
        if (!stat.isFile()) throw new Error('Native working-tree commits require regular files; use native staged validation for other file types.');
        const bytes = fs.readFileSync(destination);
        snapshots?.set(file, { bytes, mode: stat.mode });
        // Native worktree scope framing binds the captured bytes, rather than a later filesystem read.
        return `${file}:${worktreeFileFrame(stat.mode)}:${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`;
    });
    if (createHash('sha256').update(frames.join('\n')).digest('hex') !== expectedHash) {
        throw new Error('Native commit captured content differs from authenticated accepted task evidence.');
    }
}

function assertAcceptedNativeIndexContent(
    cwd: string, prepared: PreparedNativeCommit, files: string[], audit: ReturnType<typeof buildTaskAuditSummary>
): void {
    const implementation = audit.final_closeout.implementation_summary;
    // Native task audit reconstructs original staged/untracked provenance and binds blob modes/OIDs.
    if (implementation.audited_scope_provenance?.use_staged === true) return;
    const snapshots = new Map<string, { bytes: Buffer; mode: number } | null>();
    assertAcceptedWorkingBytes(cwd, implementation.changed_files ?? [], implementation.scope_content_sha256, snapshots);
    const { index, base } = readScopedGitFileEntries(prepared, files);
    const attestation = audit.final_closeout.review_integrity_attestation;
    const reviewedModes = attestation?.completion_review_attested ? attestation.reviewed_index_modes : undefined;
    const trustFileMode = process.platform !== 'win32'
        && prepared.git(['config', '--bool', '--default', 'true', '--get', 'core.filemode']).trim() === 'true';
    for (const file of files) {
        const snapshot = snapshots.get(file);
        const bytes = snapshot?.bytes;
        const entry = index.get(file);
        if (snapshot === null && !entry) continue;
        const acceptedMode = reviewedModes && Object.hasOwn(reviewedModes, file)
            ? reviewedModes[file] : !trustFileMode
                ? base.get(file)?.mode ?? '100644'
                : ((snapshot?.mode ?? 0) & 0o100) !== 0 ? '100755' : '100644';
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
    prepared: PreparedNativeCommit, sourceFiles: string[],
    renameSources: ReadonlyMap<string, string>, stagedFiles: ReadonlySet<string>
): boolean {
    if (sourceFiles.length === 0) return true;
    if (!prepared.head || sourceFiles.some((file) => !stagedFiles.has(renameSources.get(file) ?? ''))) return false;
    const { index, base } = readScopedGitFileEntries(prepared, sourceFiles);
    return sourceFiles.every((file) => !index.has(file) && base.has(file));
}

export function assertNativeCommitReadiness(
    invocation: TaskCommitInvocation, prepared: PreparedNativeCommit
) {
    const audit = buildTaskAuditSummary({ taskId: invocation.taskId, repoRoot: invocation.cwd, isolatedTaskCommit: true });
    if (audit.status !== 'PASS' || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(audit.integrity_status)) {
        const reason = audit.blockers?.find(blocker => blocker.gate === ACCEPTED_CONTENT_GATE)?.reason;
        throw new Error(`Native local commit requires completion and task audit PASS: ${audit.status}.` + (reason ? ' ' + reason : ''));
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
    const selected = new Set(stagedFiles);
    const emptyScope = 'Native local commit rejects empty or unrelated staged scope.';
    if (selected.size < acceptedFiles.size + renameSources.size) {
        const changes = resolveCommittableChangedFiles(invocation.cwd);
        if (!changes) throw new Error('Native local commit could not verify the changed task files.');
        const missing = changes.filter(file => !selected.has(file) && (acceptedFiles.has(file) || renameSources.has(file)));
        if (missing.length) throw new Error((selected.size ? '' : emptyScope + ' ')
            + 'Changed task files are not staged: ' + missing.join(', '));
    }
    const sourceFiles = stagedFiles.filter((file) => renameSources.has(file));
    if (stagedFiles.length === 0
        || !isPureRenameSourceDeletion(prepared, sourceFiles, renameSources, selected)) {
        const existing = stagedFiles.length === 0 ? findUnacceptedTaskCommit(invocation, prepared, audit, renameSources) : null;
        if (existing) return { audit, indexBytes: fs.readFileSync(prepared.commitIndex), tree: existing.tree, existing };
        throw new Error(emptyScope);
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
    return { audit, indexBytes, tree: prepared.git(['write-tree'], undefined, true).trim(), existing: null };
}

function isTaskCommitAcceptanceRecorded(invocation: TaskCommitInvocation, commit: string): boolean {
    const timeline = path.join(resolveOrchestratorRoot(invocation.cwd), 'runtime', 'task-events', `${invocation.taskId}.jsonl`);
    if (!fs.existsSync(timeline)) return false;
    let recorded = false;
    const { status } = inspectTaskEventFile(timeline, invocation.taskId, { onIntegrityEvent: event => {
        if (event.event_type === 'TASK_SOURCE_COMMIT_ACCEPTED' && isPlainObject(event.details)
            && event.details.commit_sha === commit) recorded = true;
    } });
    if (!['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(status)) throw new Error(`Native local commit requires an intact task timeline: ${status}.`);
    return recorded;
}

/**
 * HEAD when it is the commit of exactly the audited files and contents and its acceptance was never recorded: the state an
 * interrupted commit command leaves. Any difference returns null, so the command refuses as before.
 */
export function findUnacceptedTaskCommit(
    invocation: TaskCommitInvocation, prepared: PreparedNativeCommit,
    audit: ReturnType<typeof buildTaskAuditSummary>, renameSources: ReadonlyMap<string, string>
): { commit: string; tree: string; prepared: PreparedNativeCommit } | null {
    const commit = prepared.head;
    const audited = new Set(audit.final_closeout.implementation_summary.changed_files ?? []);
    const accepted = [...audited].filter(file => !isLocalControlPlaneCommitPath(file));
    if (!commit || accepted.length === 0) return null;
    const [, parent = null, ...otherParents] = prepared.git(['rev-list', '--parents', '-n', '1', commit]).trim().split(/\s+/u);
    if (otherParents.length) return null;
    const committed = new Set(prepared.git(['diff-tree', '--root', '--no-commit-id', '-r', '--no-renames', '--name-only', '-z', commit])
        .split('\0').filter(Boolean));
    if (accepted.some(file => !committed.has(file))
        || [...committed].some(file => !audited.has(file) && !renameSources.has(file))) return null;
    if (isTaskCommitAcceptanceRecorded(invocation, commit)) return null;
    // The private index holds the found commit from here on: the checks and the hook must not see changes staged later.
    const existing: typeof prepared = { ...prepared, head: parent,
        git: (args, input, _useCommitIndex, maxBuffer) => prepared.git(args, input, true, maxBuffer) };
    existing.git(['read-tree', commit]);
    if (!isPureRenameSourceDeletion(existing, [...committed].filter(file => !audited.has(file)), renameSources, committed)) return null;
    try { assertAcceptedNativeIndexContent(invocation.cwd, existing, accepted, audit); } catch { return null; }
    return { commit, tree: prepared.git(['rev-parse', `${commit}^{tree}`]).trim(), prepared: existing };
}

export function assertNativeCommitPublication(
    invocation: TaskCommitInvocation, prepared: PreparedNativeCommit,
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
