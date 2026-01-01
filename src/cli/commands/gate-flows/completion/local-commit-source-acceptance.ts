import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSyncWithTimeout } from '../../../../core/subprocess';
import { appendMandatoryTaskEvent } from '../../../../gate-runtime/task-events';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { assertContainedDestination, bindContainedDestination, ensureContainedDirectory } from '../../../../core/contained-filesystem';
import { authenticateLocalCommitWorkflowAudit } from '../../../../core/auth/local-commit-availability';
import { buildTaskAuditSummary, synchronizeFinalCloseoutArtifacts } from '../../../../gates/task-audit/task-audit-summary';
import { verifyGroupedCloseoutBeforeCommit } from '../../../../gates/task-audit/task-audit-summary-closeout-sync';
import {
    resolveOrchestratorRoot,
    isPlainObject
} from '../compile/gate-flow-helpers';
import { assertPublishedNativeCommitIdentity, runNativeCommitHook, type PreparedNativeCommit } from './local-commit-git';
import { isNativeCommitAuthorizationCurrent, type TaskCommitInvocation } from './local-commit-invocation';
import type { findUnacceptedTaskCommit } from './local-commit-task-scope';

const MAX_SOURCE_ACCEPTANCE_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SOURCE_ACCEPTANCE_VOLUME_INSPECTION_TIMEOUT_MS = 3_000;
const MAX_SOURCE_ACCEPTANCE_VOLUME_OUTPUT_BYTES = 4_096;
type NativeSourceAcceptance = { commit: string; tree: string; audit: ReturnType<typeof buildTaskAuditSummary> };

function finalizeNativeCommit(
    invocation: TaskCommitInvocation, prepared: PreparedNativeCommit,
    acceptedTree: string | undefined, publishedCommit: string | undefined
) {
    const audit = buildTaskAuditSummary({ taskId: invocation.taskId, repoRoot: invocation.cwd, isolatedTaskCommit: true });
    synchronizeFinalCloseoutArtifacts(audit);
    if (audit.status !== 'PASS') throw new Error(`Post-commit task audit failed: ${audit.status}. Preserve the commit for diagnosis.`);
    assertPublishedNativeCommitIdentity(prepared, acceptedTree, publishedCommit);
    return audit;
}

function nativeSourceAcceptancePaths(invocation: TaskCommitInvocation, commit: string) {
    const root = fs.realpathSync.native(invocation.cwd), orchestratorRoot = resolveOrchestratorRoot(root);
    return { root, orchestratorRoot,
        artifactPath: path.join(orchestratorRoot, 'runtime', 'reviews', invocation.taskId+'-source-acceptance-'+commit+'.json') };
}

function buildNativeSourceAcceptanceSnapshot(
    invocation: TaskCommitInvocation, prepared: PreparedNativeCommit,
    accepted: NativeSourceAcceptance
) {
    if (accepted.audit.task_id !== invocation.taskId || accepted.audit.point_in_time_snapshot?.status !== 'STABLE'
        || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(accepted.audit.integrity_status)) {
        throw new Error('Source acceptance requires a stable, task-qualified authenticated post-commit audit.');
    }
    const { root, orchestratorRoot, artifactPath } = nativeSourceAcceptancePaths(invocation, accepted.commit);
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
    invocation: TaskCommitInvocation, prepared: PreparedNativeCommit,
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

/** The commit and its acceptance are already recorded, so facts that cannot be read shorten the line and never fail the command. */
export function describeCreatedCommit(commit: string, git: (args: string[]) => string): string {
    try {
        const files = parseInt(git(['diff-tree', '--root', '--no-commit-id', '-r', '-M', '--shortstat', commit]), 10) || 0;
        return `Commit created: ${git(['rev-parse', '--short', commit]).trim()}, files: ${files}.\n`;
    } catch {
        return `Commit created: ${commit}.\n`;
    }
}

/**
 * Audits the task whenever HEAD may have moved, but records acceptance, and reports the commit, only for a published
 * commit with a successful hook.
 */
export function acceptTaskCommit(
    invocation: TaskCommitInvocation, prepared: PreparedNativeCommit,
    acceptedTree: string | undefined, publishedCommit: string | undefined, postCommitHookSucceeded: boolean
): void {
    const audit = finalizeNativeCommit(invocation, prepared, acceptedTree, publishedCommit);
    if (postCommitHookSucceeded && acceptedTree !== undefined && publishedCommit) {
        publishNativeSourceAcceptance(invocation, prepared, { commit: publishedCommit, tree: acceptedTree, audit });
        process.stdout.write(describeCreatedCommit(publishedCommit, prepared.git));
    }
}

/** Repeats only what follows the publication of a commit: the hook, the audit and the authenticated acceptance. */
export async function acceptExistingTaskCommit(
    invocation: TaskCommitInvocation, existing: NonNullable<ReturnType<typeof findUnacceptedTaskCommit>>
): Promise<number> {
    const { commit, tree, prepared } = existing;
    verifyGroupedCloseoutBeforeCommit(invocation.cwd, invocation.taskId);
    process.stdout.write(`Commit ${commit} already holds the audited task scope; recording its acceptance.\n`);
    const hookExit = await runNativeCommitHook(invocation.cwd, prepared, 'post-commit');
    const audit = finalizeNativeCommit(invocation, prepared, tree, commit);
    if (hookExit === 0) {
        // No event binds the snapshot an interrupted run left behind, so it is no evidence yet.
        const { root, artifactPath } = nativeSourceAcceptancePaths(invocation, commit);
        assertContainedDestination(bindContainedDestination(root, artifactPath));
        fs.rmSync(artifactPath, { force: true });
        publishNativeSourceAcceptance(invocation, prepared, { commit, tree, audit });
    }
    return hookExit;
}
