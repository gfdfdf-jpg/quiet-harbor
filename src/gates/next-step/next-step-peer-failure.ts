import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { classifyGitChanges, normalizeGitRepoRelativePath } from '../../core/git-change-classification';
import { isPlainRecord } from '../../core/records';
import { findOtherActiveImplementationOwners } from '../workspace/active-implementation-ownership';
import { findScopeOverlap, readTaskFileClaims } from '../workspace/task-file-claims';
import { formatNextStepInlineValue } from './next-step-command-formatters';
import type { FailedCompile } from './next-step-failed-compile-readiness';

/** Advice only. A location identifies a file, not necessarily the cause of the failure. */
export function peerFailureHint(repoRoot: string, taskId: string, references: unknown): string {
    if (!Array.isArray(references) || !references.length || references.some(file =>
        typeof file !== 'string' || normalizeGitRepoRelativePath(file) !== file || /[\r\n]/u.test(file))) return '';
    try {
        const files = [...new Set<string>(references)];
        const peers = findOtherActiveImplementationOwners(repoRoot, taskId);
        if (!peers.length) return '';
        const own = readTaskFileClaims(repoRoot, taskId);
        if (!own.taskModeSha256 || findScopeOverlap(repoRoot, files, own.claims.map(c => c.path)).length) return '';
        const matches = peers.map(id => readTaskFileClaims(repoRoot, id))
            .filter(peer => findScopeOverlap(repoRoot, files, peer.claims.map(c => c.path)).length);
        if (matches.length !== 1) return '';
        const [owner] = matches;
        if (!files.every(file => owner.claims.some(c => c.proven && !c.wide && c.path === file))) return '';
        const dirty = classifyGitChanges(repoRoot).effectiveChangedFiles;
        if (!files.every(file => dirty.includes(file))) return '';
        return `The reported path matches pending work in ${owner.taskId} (${formatNextStepInlineValue(files[0])}). `
            + `Verify the working directory and check with its owner. If related, pause ${taskId}, leave the files intact and retry this check after the fix. `
            + 'Do not reset or skip validation. Otherwise continue with normal diagnosis. ';
    } catch {
        return '';
    }
}

/** Use only the retained output of a single failed invocation. Never guess a path by basename. */
export function compilePeerHint({ repoRoot, taskId, evidence, preflightPath, expectedPreflightHash }: FailedCompile): string {
    const retention = evidence.compile_output_retention;
    const runs = evidence.invocation_executions;
    if (!expectedPreflightHash || evidence.preflight_hash_sha256 !== expectedPreflightHash
        || !isPlainRecord(retention) || retention.raw_output_retained !== true
        || !Array.isArray(runs) || runs.length !== 1 || !isPlainRecord(runs[0])) return '';
    const run = runs[0];
    if (!run.exit_code || run.cancelled || run.timed_out || run.execution_error || !Array.isArray(run.argv)) return '';
    try {
        const log = join(dirname(preflightPath), taskId + '-compile-output.log');
        const stat = lstatSync(log);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return '';
        const bytes = readFileSync(log);
        if (createHash('sha256').update(bytes).digest('hex') !== retention.raw_output_sha256) return '';
        const args = run.argv;
        const npm = /(?:^|[/\\])npm(?:\.cmd)?$/iu.test(String(run.executable));
        const prefix = npm && args[0] === '--prefix' ? normalizeGitRepoRelativePath(args[1]) : '';
        if (prefix === null || args.slice(prefix ? 2 : 0).some(arg =>
            /^--(?:prefix|workspaces?|cwd|dir|directory|filter|project-dir)(?:=|$)|^-[CwF]/iu.test(arg))) return '';
        const files: string[] = [];
        for (const line of bytes.toString('utf8').split(/\r?\n/u)) {
            if (npm && /^> .*(?:\b(?:cd|chdir|pushd)\s|\s(?:--(?:prefix|cwd|dir|workspaces?)\b|-C\b))/iu.test(line)) return '';
            if (!/\b(?:error|fatal|failed)\b/iu.test(line)) continue;
            const match = /^(.+?)(?:\(\d+,\d+\)|:\d+:\d+): (?:fatal )?error(?: [A-Z]+\d+)?:/u.exec(line);
            if (!match || /^(?:[A-Za-z]:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(match[1])) return '';
            const file = normalizeGitRepoRelativePath((prefix ? prefix + '/' : '') + match[1]);
            if (!file) return '';
            files.push(file);
        }
        return files.length === evidence.compile_output_error_lines ? peerFailureHint(repoRoot, taskId, files) : '';
    } catch {
        return '';
    }
}
