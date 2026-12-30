import * as childProcess from 'node:child_process';

import { readWindowsProcessTableJson } from '../../core/process/subprocess';

export interface FullSuiteValidationProcessCandidate {
    pid: number;
    parentPid: number | null;
    processGroupId?: number | null;
    commandLine: string;
}

export interface FullSuiteValidationProcessTableSnapshot {
    entries: FullSuiteValidationProcessCandidate[];
    warning: string | null;
    ancestry?: 'windows-parent-pids';
}

export function isProcessAlive(pid: number | null | undefined): boolean | null {
    if (!Number.isInteger(pid) || Number(pid) <= 0) {
        return false;
    }
    try {
        process.kill(Number(pid), 0);
        return true;
    } catch (error: unknown) {
        const code = error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code || '').toUpperCase()
            : '';
        return code === 'ESRCH' ? false : null;
    }
}

export function findDescendantProcessCandidates(
    rootPid: number | null | undefined,
    processTableSnapshot?: FullSuiteValidationProcessTableSnapshot
): {
    candidates: FullSuiteValidationProcessCandidate[];
    warning: string | null;
    windowsAncestryUnverified?: boolean;
} {
    if (!Number.isInteger(rootPid) || Number(rootPid) <= 0) {
        return { candidates: [], warning: null };
    }
    const table = processTableSnapshot || readProcessTable();
    if (table.warning) {
        return { candidates: [], warning: table.warning };
    }
    const byParent = new Map<number, FullSuiteValidationProcessCandidate[]>();
    for (const entry of table.entries) {
        if (entry.parentPid == null) {
            continue;
        }
        const siblings = byParent.get(entry.parentPid) || [];
        siblings.push(entry);
        byParent.set(entry.parentPid, siblings);
    }

    const seen = new Set<number>();
    const candidates: FullSuiteValidationProcessCandidate[] = [];
    const pending = [Number(rootPid)];
    // spawnStreamed creates the full-suite child as a detached POSIX process-group
    // leader. Group membership survives PPID reparenting when that leader exits.
    for (const entry of table.entries) {
        if (entry.pid !== Number(rootPid) && entry.processGroupId === Number(rootPid)) {
            seen.add(entry.pid);
            candidates.push(entry);
            pending.push(entry.pid);
        }
    }
    while (pending.length > 0) {
        const parentPid = pending.shift()!;
        for (const child of byParent.get(parentPid) || []) {
            if (seen.has(child.pid)) {
                continue;
            }
            seen.add(child.pid);
            candidates.push(child);
            pending.push(child.pid);
        }
    }
    // A live Windows table loses edges when an intermediate exits, even when CIM succeeds.
    return { candidates, warning: null, windowsAncestryUnverified: table.ancestry === 'windows-parent-pids' };
}

function readProcessTable(): FullSuiteValidationProcessTableSnapshot {
    try {
        return process.platform === 'win32'
            ? readWindowsProcessTable()
            : readPosixProcessTable();
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            entries: [],
            warning: `Unable to scan live process descendants: ${message}`
        };
    }
}

function readWindowsProcessTable(): FullSuiteValidationProcessTableSnapshot {
    const parsed = JSON.parse(readWindowsProcessTableJson(5000)) as unknown;
    const entries = parseWindowsProcessRows(parsed);
    if (!entries.length) throw new Error('Windows did not provide a verifiable process table.');
    return {
        entries,
        warning: null,
        ancestry: 'windows-parent-pids'
    };
}

export function parseWindowsProcessRows(rowsValue: unknown): FullSuiteValidationProcessCandidate[] {
    const rows = Array.isArray(rowsValue) ? rowsValue : [rowsValue];
    return rows
        .map(parseWindowsProcessRow)
        .filter((entry): entry is FullSuiteValidationProcessCandidate => entry !== null);
}

function parseWindowsProcessRow(row: unknown): FullSuiteValidationProcessCandidate | null {
    if (!row || typeof row !== 'object') {
        return null;
    }
    const record = row as Record<string, unknown>;
    const pid = Number(record.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) {
        return null;
    }
    const parentPid = Number(record.ParentProcessId);
    return {
        pid,
        parentPid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : null,
        commandLine: String(record.CommandLine || '').trim()
    };
}

function readPosixProcessTable(): {
    entries: FullSuiteValidationProcessCandidate[];
    warning: string | null;
} {
    const output = childProcess.execFileSync('ps', ['-eo', 'pid=,ppid=,pgid=,args='], {
        encoding: 'utf8',
        timeout: 5000
    });
    return { entries: parsePosixProcessRows(output), warning: null };
}

export function parsePosixProcessRows(output: string): FullSuiteValidationProcessCandidate[] {
    return output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .map(parsePosixProcessLine)
        .filter((entry): entry is FullSuiteValidationProcessCandidate => entry !== null);
}

function parsePosixProcessLine(line: string): FullSuiteValidationProcessCandidate | null {
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (!match) {
        return null;
    }
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const processGroupId = Number(match[3]);
    if (!Number.isInteger(pid) || pid <= 0) {
        return null;
    }
    return {
        pid,
        parentPid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : null,
        processGroupId: Number.isInteger(processGroupId) && processGroupId > 0 ? processGroupId : null,
        commandLine: match[4].trim()
    };
}
