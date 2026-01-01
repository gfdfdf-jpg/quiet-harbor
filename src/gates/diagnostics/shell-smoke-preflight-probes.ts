import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CLI_ENTRYPOINT_CANDIDATES } from '../../core/constants';
import {
    buildGitChangeClassificationEvidence,
    classifyGitChanges,
    type GitChangeClassificationEvidence
} from '../../core/git-change-classification';
import { joinOrchestratorPath, toPosix } from '../shared/helpers';

export interface ShellSmokeProbe {
    check: string;
    status: 'ok' | 'warning' | 'error';
    detail: string;
    elapsed_ms?: number;
    attempts?: ShellSmokeLaunchAttempt[];
    retry_command?: string;
}

export interface ShellSmokeLaunchAttempt {
    attempt: number;
    timeout_ms: number;
    elapsed_ms: number;
    status: 'ok' | 'timeout' | 'error';
    detail: string;
}

const CLI_LAUNCH_MAX_ATTEMPTS = 3;

function runProbe(label: string, fn: () => string): ShellSmokeProbe {
    const start = Date.now();
    try {
        const detail = fn();
        return { check: label, status: 'ok', detail, elapsed_ms: Date.now() - start };
    } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return { check: label, status: 'error', detail: msg, elapsed_ms: Date.now() - start };
    }
}

function spawnProbe(command: string, args: string[], cwd: string, timeoutMs: number): string {
    const result = childProcess.spawnSync(command, args, {
        cwd,
        timeout: timeoutMs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
    });
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        const stderr = (result.stderr || '').trim();
        throw new Error(`Exit code ${result.status}${stderr ? `: ${stderr}` : ''}`);
    }
    return (result.stdout || '').trim();
}

function probeCwd(cwd: string): ShellSmokeProbe {
    return runProbe('cwd', () => {
        if (!fs.existsSync(cwd)) {
            throw new Error(`cwd does not exist: ${cwd}`);
        }
        const stat = fs.statSync(cwd);
        if (!stat.isDirectory()) {
            throw new Error(`cwd is not a directory: ${cwd}`);
        }
        return `cwd=${toPosix(cwd)}`;
    });
}

function probeNodeVersion(cwd: string, timeoutMs: number): ShellSmokeProbe {
    return runProbe('node_version', () => {
        const version = spawnProbe(process.execPath, ['--version'], cwd, timeoutMs);
        return `node=${version}`;
    });
}

function probeGitState(cwd: string, timeoutMs: number): {
    probe: ShellSmokeProbe;
    evidence: GitChangeClassificationEvidence | null;
} {
    let evidence: GitChangeClassificationEvidence | null = null;
    const probe = runProbe('git_state', () => {
        const deadlineMs = Date.now() + timeoutMs;
        const branch = spawnProbe('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd, timeoutMs);
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
            throw new Error(`Git-state probe exceeded its ${timeoutMs}ms timeout.`);
        }
        evidence = buildGitChangeClassificationEvidence(classifyGitChanges(cwd, {
            timeoutMs: remainingMs
        }));
        return (
            `branch=${branch}, changed_files=${evidence.effective_changed_files.length}, ` +
            `staged=${evidence.staged_files.length}, unstaged=${evidence.unstaged_files.length}, ` +
            `untracked=${evidence.untracked_files.length}, eol_only=${evidence.eol_only_files.length}; ` +
            `normalization=${evidence.normalization_rationale}`
        );
    });
    return { probe, evidence };
}

function probeFileRead(repoRoot: string, isSourceCheckout: boolean): ShellSmokeProbe {
    return runProbe('file_read', () => {
        const candidates = ['VERSION', 'MANIFEST.md', 'package.json'];
        const searchRoots = [repoRoot];
        if (!isSourceCheckout) {
            searchRoots.push(joinOrchestratorPath(repoRoot, ''));
        }
        for (const root of searchRoots) {
            for (const candidate of candidates) {
                const fullPath = path.join(root, candidate);
                if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
                    const content = fs.readFileSync(fullPath, 'utf8');
                    const lines = content.split('\n').length;
                    const relPath = path.relative(repoRoot, fullPath);
                    return `read=${toPosix(relPath)}, lines=${lines}`;
                }
            }
        }
        throw new Error('No readable probe file found (tried VERSION, MANIFEST.md, package.json)');
    });
}

function probeTempFileWriteDelete(repoRoot: string): ShellSmokeProbe {
    return runProbe('temp_file_write_delete', () => {
        const runtimeDir = joinOrchestratorPath(repoRoot, 'runtime');
        fs.mkdirSync(runtimeDir, { recursive: true });
        const tempFileName = `.shell-smoke-probe-${Date.now()}.tmp`;
        const tempFilePath = path.join(runtimeDir, tempFileName);
        const probeContent = `shell-smoke-probe ${new Date().toISOString()}`;

        fs.writeFileSync(tempFilePath, probeContent, 'utf8');

        if (!fs.existsSync(tempFilePath)) {
            throw new Error(`Temp file write failed: ${tempFileName} not found after write`);
        }
        const readBack = fs.readFileSync(tempFilePath, 'utf8');
        if (readBack !== probeContent) {
            fs.unlinkSync(tempFilePath);
            throw new Error('Temp file content mismatch after write');
        }

        fs.unlinkSync(tempFilePath);
        if (fs.existsSync(tempFilePath)) {
            throw new Error(`Temp file delete failed: ${tempFileName} still exists after unlink`);
        }
        return `write_delete=ok, dir=${toPosix(path.relative(repoRoot, runtimeDir))}`;
    });
}

function probeCliLaunchability(repoRoot: string, taskId: string, isSourceCheckout: boolean, timeoutMs: number, taskModePath?: string): ShellSmokeProbe {
    const attempts: ShellSmokeLaunchAttempt[] = [];
    let retryCommand: string | undefined;
    const probe = runProbe('cli_launchability', () => {
        const cliScriptCandidates = CLI_ENTRYPOINT_CANDIDATES.map((entrypoint) => (
            isSourceCheckout
                ? path.join(repoRoot, entrypoint)
                : joinOrchestratorPath(repoRoot, entrypoint)
        ));
        const cliScript = cliScriptCandidates.find(fs.existsSync) || cliScriptCandidates[0];

        if (!fs.existsSync(cliScript)) {
            throw new Error(`CLI script not found: ${toPosix(path.relative(repoRoot, cliScript))}`);
        }

        const quote = (value: string): string => process.platform === 'win32'
            ? `'${value.replace(/'/gu, "''")}'` : `'${value.replace(/'/gu, "'\\''")}'`;
        for (let attempt = 1; attempt <= CLI_LAUNCH_MAX_ATTEMPTS; attempt += 1) {
            const start = Date.now();
            try {
                const output = spawnProbe(process.execPath, [cliScript, '--version'], repoRoot, timeoutMs);
                if (!/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu.test(output)) {
                    throw new Error(`Unexpected CLI version output: ${JSON.stringify(output)}`);
                }
                const detail = `cli=ok, version=${output}`;
                attempts.push({ attempt, timeout_ms: timeoutMs, elapsed_ms: Date.now() - start, status: 'ok', detail });
                return detail;
            } catch (error: unknown) {
                const timedOut = error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT';
                const detail = error instanceof Error ? error.message : String(error);
                attempts.push({ attempt, timeout_ms: timeoutMs, elapsed_ms: Date.now() - start,
                    status: timedOut ? 'timeout' : 'error', detail });
                if (!timedOut) throw error;
                if (attempt === CLI_LAUNCH_MAX_ATTEMPTS) {
                    retryCommand = `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} `
                        + `${quote(cliScript)} gate shell-smoke-preflight --task-id ${quote(taskId)} --repo-root ${quote(repoRoot)}`;
                    if (taskModePath) retryCommand += ` --task-mode-path ${quote(path.resolve(repoRoot, taskModePath))}`;
                    throw new Error(`launch timed out ${attempt} times (${timeoutMs}ms per attempt): ${detail}`);
                }
            }
        }
        throw new Error('CLI launch attempts exhausted');
    });
    return { ...probe, attempts, ...(retryCommand ? { retry_command: retryCommand } : {}) };
}

/** Runs every probe in order. The git probe also yields the change classification the artifact records. */
export function runShellSmokeProbes(
    repoRoot: string,
    taskId: string,
    isSourceCheckout: boolean,
    timeoutMs: number,
    taskModePath?: string
): { probes: ShellSmokeProbe[]; gitChangeClassification: GitChangeClassificationEvidence | null } {
    const probes = [probeCwd(repoRoot), probeNodeVersion(repoRoot, timeoutMs)];
    const gitState = probeGitState(repoRoot, timeoutMs);
    probes.push(
        gitState.probe,
        probeFileRead(repoRoot, isSourceCheckout),
        probeTempFileWriteDelete(repoRoot),
        probeCliLaunchability(repoRoot, taskId, isSourceCheckout, timeoutMs, taskModePath)
    );
    return { probes, gitChangeClassification: gitState.evidence };
}
