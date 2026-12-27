import * as childProcess from 'node:child_process';
import * as path from 'node:path';
import { getWindowsNativeEnvironment, getWindowsSystemDirectory, WINDOWS_NATIVE_POWERSHELL_BOOTSTRAP } from '../windows-native-environment';
import { settleWithShutdownConcurrency, SUBPROCESS_TERMINATION_TIMEOUT_MS } from './shutdown-cleanup';
import type { ChildProcess } from 'node:child_process';

/** A root child that this process still owns, with the window in which its PID was created. */
export interface WindowsProcessTreeRoot {
    child: ChildProcess;
    creationWindowStartUtcMs: number;
    creationWindowEndUtcMs: number;
    released: boolean;
}

const WINDOWS_PROCESS_TREE_COMMAND_TIMEOUT_MS = 2_500;
const WINDOWS_PROCESS_TREE_MAX_ATTEMPTS = 2;
const WINDOWS_PROCESS_TREE_ASYNC_COMMAND_TIMEOUT_MS = WINDOWS_PROCESS_TREE_COMMAND_TIMEOUT_MS * WINDOWS_PROCESS_TREE_MAX_ATTEMPTS;
export const WINDOWS_PROCESS_TREE_TARGET_BATCH_MAX_CHARS = 12_000;
export const WINDOWS_SYSTEM32_ROOT = process.platform === 'win32'
    ? getWindowsSystemDirectory()
    : '';
const WINDOWS_PROCESS_TREE_TYPE = `
Microsoft.PowerShell.Utility\\Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
public static class GardaProcessTree {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(
        IntPtr process,
        out FILETIME creation,
        out FILETIME exit,
        out FILETIME kernel,
        out FILETIME user
    );
    [DllImport("kernel32.dll")]
    private static extern void GetSystemTimePreciseAsFileTime(out FILETIME systemTimeAsFileTime);
    private sealed class ProcessSnapshot {
        public readonly List<Tuple<uint, uint>> Pairs = new List<Tuple<uint, uint>>();
        public ulong ExistingBeforeFileTime;
    }
    private static ulong ToFileTimeTicks(FILETIME value) {
        return ((ulong)value.dwHighDateTime << 32) | value.dwLowDateTime;
    }
    private static ProcessSnapshot SnapshotPairs(bool requireComplete = false) {
        var result = new ProcessSnapshot();
        FILETIME snapshotBoundary;
        GetSystemTimePreciseAsFileTime(out snapshotBoundary);
        result.ExistingBeforeFileTime = ToFileTimeTicks(snapshotBoundary);
        IntPtr snapshot = CreateToolhelp32Snapshot(0x00000002, 0);
        if (snapshot == new IntPtr(-1)) {
            if (requireComplete) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            return result;
        }
        try {
            var entry = new PROCESSENTRY32();
            entry.dwSize = (uint)Marshal.SizeOf(entry);
            if (Process32First(snapshot, ref entry)) {
                do { result.Pairs.Add(Tuple.Create(entry.th32ProcessID, entry.th32ParentProcessID)); }
                while (Process32Next(snapshot, ref entry));
                int error = Marshal.GetLastWin32Error();
                if (requireComplete && error != 18) throw new System.ComponentModel.Win32Exception(error);
            } else if (requireComplete) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            return result;
        } finally { CloseHandle(snapshot); }
    }
    public sealed class ProcessRow {
        public uint ProcessId { get; set; }
        public uint ParentProcessId { get; set; }
    }
    public static ProcessRow[] ReadParentTable() {
        var rows = new List<ProcessRow>();
        foreach (var pair in SnapshotPairs(true).Pairs) {
            rows.Add(new ProcessRow { ProcessId = pair.Item1, ParentProcessId = pair.Item2 });
        }
        return rows.ToArray();
    }
    private static double ToUnixMilliseconds(FILETIME value) {
        ulong fileTime = ToFileTimeTicks(value);
        return (fileTime / 10000.0) - 11644473600000.0;
    }
    private static bool MatchesExpectedCreationWindow(IntPtr process, double earliestUtcMs, double latestUtcMs) {
        FILETIME creation;
        FILETIME exit;
        FILETIME kernel;
        FILETIME user;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return false;
        double creationUtcMs = ToUnixMilliseconds(creation);
        return creationUtcMs >= earliestUtcMs - 1.0 && creationUtcMs <= latestUtcMs;
    }
    private static bool MatchesExpectedDescendantInstance(
        IntPtr process,
        double earliestUtcMs,
        ulong existingBeforeFileTime
    ) {
        FILETIME creation;
        FILETIME exit;
        FILETIME kernel;
        FILETIME user;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) return false;
        return ToUnixMilliseconds(creation) >= earliestUtcMs - 1.0
            && ToFileTimeTicks(creation) <= existingBeforeFileTime;
    }
    private sealed class TerminationTarget {
        public uint RootPid;
        public double EarliestUtcMs;
        public double LatestUtcMs;
    }
    private static List<TerminationTarget> TargetsFromEnvironment() {
        var targets = new List<TerminationTarget>();
        string rawTargets = Environment.GetEnvironmentVariable("GARDA_PROCESS_TREE_TARGETS");
        if (String.IsNullOrWhiteSpace(rawTargets)) return targets;
        foreach (string rawTarget in rawTargets.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)) {
            string[] fields = rawTarget.Split(',');
            uint rootPid;
            double earliestUtcMs;
            double latestUtcMs;
            if (fields.Length != 3
                || !uint.TryParse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture, out rootPid)
                || !double.TryParse(fields[1], NumberStyles.Float, CultureInfo.InvariantCulture, out earliestUtcMs)
                || !double.TryParse(fields[2], NumberStyles.Float, CultureInfo.InvariantCulture, out latestUtcMs)
                || rootPid == 0
                || double.IsNaN(earliestUtcMs)
                || double.IsInfinity(earliestUtcMs)
                || double.IsNaN(latestUtcMs)
                || double.IsInfinity(latestUtcMs)
                || earliestUtcMs > latestUtcMs) {
                continue;
            }
            targets.Add(new TerminationTarget {
                RootPid = rootPid,
                EarliestUtcMs = earliestUtcMs,
                LatestUtcMs = latestUtcMs
            });
        }
        return targets;
    }
    public static int TerminateFromEnvironment() {
        const uint PROCESS_TERMINATE = 0x0001;
        const uint SYNCHRONIZE = 0x00100000;
        const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        var targets = TargetsFromEnvironment();
        if (targets.Count == 0) return 0;
        var earliestByPid = new Dictionary<uint, double>();
        var handles = new Dictionary<uint, IntPtr>();
        var initialSnapshot = SnapshotPairs();
        foreach (var target in targets) {
            if (handles.ContainsKey(target.RootPid)) continue;
            IntPtr rootHandle = OpenProcess(
                PROCESS_TERMINATE | SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                target.RootPid
            );
            if (rootHandle == IntPtr.Zero) continue;
            if (!MatchesExpectedCreationWindow(rootHandle, target.EarliestUtcMs, target.LatestUtcMs)) {
                CloseHandle(rootHandle);
                continue;
            }
            handles.Add(target.RootPid, rootHandle);
            earliestByPid.Add(target.RootPid, target.EarliestUtcMs);
        }
        if (handles.Count == 0) return 0;
        int quietPasses = 0;
        try {
            for (int pass = 0; pass < 8 && quietPasses < 2; pass++) {
                bool discovered = false;
                var processSnapshot = pass == 0 ? initialSnapshot : SnapshotPairs();
                var pairs = processSnapshot.Pairs;
                bool expanded;
                do {
                    expanded = false;
                    foreach (var pair in pairs) {
                        uint processId = pair.Item1;
                        uint parentId = pair.Item2;
                        double earliestUtcMs;
                        if (!earliestByPid.TryGetValue(parentId, out earliestUtcMs)
                            || earliestByPid.ContainsKey(processId)) continue;
                        IntPtr handle = OpenProcess(
                            PROCESS_TERMINATE | SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                            false,
                            processId
                        );
                        if (handle == IntPtr.Zero) continue;
                        if (!MatchesExpectedDescendantInstance(
                            handle,
                            earliestUtcMs,
                            processSnapshot.ExistingBeforeFileTime
                        )) {
                            CloseHandle(handle);
                            continue;
                        }
                        earliestByPid.Add(processId, earliestUtcMs);
                        handles[processId] = handle;
                        discovered = true;
                        expanded = true;
                    }
                } while (expanded);
                foreach (var handle in handles.Values) TerminateProcess(handle, 1);
                quietPasses = discovered ? 0 : quietPasses + 1;
                Thread.Sleep(25);
            }
            return handles.Count;
        } finally {
            foreach (var handle in handles.Values) CloseHandle(handle);
        }
    }
}
'@
`;
const WINDOWS_PROCESS_TREE_FALLBACK_SCRIPT = WINDOWS_NATIVE_POWERSHELL_BOOTSTRAP + WINDOWS_PROCESS_TREE_TYPE + `
[GardaProcessTree]::TerminateFromEnvironment()
`;

export function readWindowsProcessTableJson(timeout: number): string {
    const script = WINDOWS_NATIVE_POWERSHELL_BOOTSTRAP + `
try {
    $cim = [IO.Path]::Combine($PSHOME, 'Modules', 'CimCmdlets', 'CimCmdlets.psd1')
    Microsoft.PowerShell.Core\\Import-Module -Name $cim -ErrorAction Stop
    $rows = @(CimCmdlets\\Get-CimInstance Win32_Process -ErrorAction Stop | Microsoft.PowerShell.Utility\\Select-Object ProcessId,ParentProcessId,CommandLine)
    if ($rows.Length -eq 0) { throw 'The process table is empty.' }
} catch {
${WINDOWS_PROCESS_TREE_TYPE}
    $rows = [GardaProcessTree]::ReadParentTable()
}
Microsoft.PowerShell.Utility\\ConvertTo-Json -InputObject @($rows) -Compress
`;
    return childProcess.execFileSync(path.join(WINDOWS_SYSTEM32_ROOT, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { encoding: 'utf8', windowsHide: true, timeout, env: getWindowsNativeEnvironment() });
}

function runExecFile(
    command: string,
    args: readonly string[],
    options: childProcess.ExecFileOptionsWithStringEncoding
): Promise<{ error: childProcess.ExecFileException | null; stdout: string }> {
    return new Promise(function (resolve) {
        childProcess.execFile(command, [...args], options, function (error, stdout) {
            resolve({
                error,
                stdout
            });
        });
    });
}

function windowsProcessTreeTargetBatches(entries: readonly WindowsProcessTreeRoot[]): string[] {
    const batches: string[] = [];
    let currentTargets: string[] = [];
    let currentLength = 0;
    for (const entry of entries) {
        if (!entry.child.pid) continue;
        const target = [
            entry.child.pid,
            entry.creationWindowStartUtcMs,
            entry.creationWindowEndUtcMs
        ].join(',');
        if (target.length > WINDOWS_PROCESS_TREE_TARGET_BATCH_MAX_CHARS) continue;
        const separatorLength = currentTargets.length > 0 ? 1 : 0;
        if (currentLength + separatorLength + target.length > WINDOWS_PROCESS_TREE_TARGET_BATCH_MAX_CHARS) {
            batches.push(currentTargets.join(';'));
            currentTargets = [];
            currentLength = 0;
        }
        currentTargets.push(target);
        currentLength += (currentTargets.length > 1 ? 1 : 0) + target.length;
    }
    if (currentTargets.length > 0) batches.push(currentTargets.join(';'));
    return batches;
}

function windowsProcessTreeEnvironment(targets: string): NodeJS.ProcessEnv {
    return { ...getWindowsNativeEnvironment(), GARDA_PROCESS_TREE_TARGETS: targets };
}

export async function terminateWindowsProcessTrees(entries: readonly WindowsProcessTreeRoot[]): Promise<boolean> {
    const targetBatches = windowsProcessTreeTargetBatches(entries);
    if (targetBatches.length === 0) return false;
    const powershellPath = path.join(
        WINDOWS_SYSTEM32_ROOT,
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
    );
    let terminatedAny = false;
    const deadline = performance.now() + SUBPROCESS_TERMINATION_TIMEOUT_MS;
    await settleWithShutdownConcurrency(targetBatches, async function (targets) {
        const environment = windowsProcessTreeEnvironment(targets);
        for (let attempt = 0; attempt < WINDOWS_PROCESS_TREE_MAX_ATTEMPTS; attempt += 1) {
            const remainingMs = Math.floor(deadline - performance.now());
            if (remainingMs <= 0) return;
            const result = await runExecFile(powershellPath, [
                '-NoLogo',
                '-NoProfile',
                '-NonInteractive',
                '-EncodedCommand',
                Buffer.from(WINDOWS_PROCESS_TREE_FALLBACK_SCRIPT, 'utf16le').toString('base64')
            ], {
                encoding: 'utf8',
                env: environment,
                windowsHide: true,
                timeout: Math.min(WINDOWS_PROCESS_TREE_ASYNC_COMMAND_TIMEOUT_MS, remainingMs),
                maxBuffer: 1024 * 1024
            });
            if (!result.error) {
                const terminatedCount = Number(result.stdout.trim());
                if (Number.isInteger(terminatedCount) && terminatedCount > 0) terminatedAny = true;
                return;
            }
            // A cold native compiler can exhaust one command budget. Keep the
            // same authenticated targets and the existing total shutdown bound.
            if (!result.error.killed || result.error.code != null) return;
        }
    });
    return terminatedAny;
}

function terminateWindowsProcessTreesSync(
    entries: readonly WindowsProcessTreeRoot[],
    timeoutMs: number
): boolean {
    const targetBatches = windowsProcessTreeTargetBatches(entries);
    if (targetBatches.length === 0 || timeoutMs <= 0) return false;
    const powershellPath = path.join(
        WINDOWS_SYSTEM32_ROOT,
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
    );
    const deadline = Date.now() + timeoutMs;
    let terminatedAny = false;
    for (const targets of targetBatches) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        try {
            const output = childProcess.execFileSync(powershellPath, [
                '-NoLogo',
                '-NoProfile',
                '-NonInteractive',
                '-EncodedCommand',
                Buffer.from(WINDOWS_PROCESS_TREE_FALLBACK_SCRIPT, 'utf16le').toString('base64')
            ], {
                encoding: 'utf8',
                env: windowsProcessTreeEnvironment(targets),
                stdio: ['ignore', 'pipe', 'ignore'],
                windowsHide: true,
                timeout: Math.min(remainingMs, WINDOWS_PROCESS_TREE_COMMAND_TIMEOUT_MS),
                maxBuffer: 1024 * 1024
            });
            const terminatedCount = Number(output.trim());
            if (Number.isInteger(terminatedCount) && terminatedCount > 0) terminatedAny = true;
        } catch (_error) {
            // Continue while budget remains so one failed chunk does not starve later identities.
        }
    }
    return terminatedAny;
}

// The tree helper is best-effort (PowerShell can be cold, blocked or missing).
// Node's own handle still terminates the root child, so a failed helper never
// leaves a timed-out or cancelled command running to completion.
const WINDOWS_FALLBACK_TREE_KILL_TIMEOUT_MS = 2_000;
// Total budget for System32 tree kills after a failed helper run, shared by the whole batch.
export const WINDOWS_FALLBACK_TREE_KILL_BUDGET_MS = 3_000;

export function killUnsettledWindowsRootChildren(entries: readonly WindowsProcessTreeRoot[], treeKillBudgetMs: number): void {
    const deadline = Date.now() + treeKillBudgetMs;
    for (const entry of entries) {
        const child = entry.child;
        if (entry.released || child.exitCode !== null || child.signalCode !== null) continue;
        // The root is still running and Node holds its handle, so its PID cannot be reused yet;
        // the System32 taskkill (never PATH) also stops descendants that inherited the output pipes.
        const remainingMs = deadline - Date.now();
        if (remainingMs > 0 && child.pid && WINDOWS_SYSTEM32_ROOT) {
            try {
                childProcess.execFileSync(path.join(WINDOWS_SYSTEM32_ROOT, 'taskkill.exe'),
                    ['/PID', String(child.pid), '/T', '/F'],
                    { stdio: 'ignore', windowsHide: true, timeout: Math.min(WINDOWS_FALLBACK_TREE_KILL_TIMEOUT_MS, remainingMs) });
            } catch (_error) { /* Fall through to the direct handle kill. */ }
        }
        try { child.kill(); } catch (_error) { /* Already exited. */ }
    }
}

export function killWindowsProcessTreesOnExit(entries: readonly WindowsProcessTreeRoot[], timeoutMs: number): void {
    if (timeoutMs > 0) {
        terminateWindowsProcessTreesSync(entries, timeoutMs);
    }
    // The exit path already spent its bounded budget; only the direct handle kill remains.
    killUnsettledWindowsRootChildren(entries, 0);
}
