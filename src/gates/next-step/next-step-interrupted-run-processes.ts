import { redactSecretText } from '../../core/redaction';
import type { InterruptedFullSuiteValidationRunRouteInput } from './next-step-full-suite-routing';

type InterruptedRunProcesses = Pick<InterruptedFullSuiteValidationRunRouteInput, 'childPid' | 'childProcessAlive'
    | 'descendantProcessCandidates' | 'processScanWarning' | 'processCheckWarning' | 'windowsAncestryUnverified'>;

/** What the test processes of a run whose owner has exited still do, as far as the marker and the process scan show. */
export function describeInterruptedRunProcesses(run: InterruptedRunProcesses): {
    childState: string;
    descendantState: string;
    /** A live, unverifiable or unrecorded child: the marker must stay until its processes are known to have exited. */
    mayHaveLiveProcesses: boolean;
} {
    const descendantCandidates = run.descendantProcessCandidates || [];
    return {
        childState: run.childPid == null
            ? 'no child PID was recorded'
            : run.childProcessAlive
                ? `child pid ${run.childPid} is still alive`
                : `child pid ${run.childPid} is no longer alive`,
        descendantState: descendantCandidates.length > 0
            ? ` Live descendant candidates from the recorded child process: ${formatProcessCandidates(descendantCandidates)}.`
            : run.processScanWarning || run.processCheckWarning
                ? ` No descendant process candidates were listed because process verification failed: ${redactSecretText(run.processScanWarning || run.processCheckWarning || '')}.`
                : run.windowsAncestryUnverified
                    ? ' Windows parent PIDs cannot prove that all descendants exited. Ask the operator to verify that no task-owned processes survive and confirm marker cleanup.'
                    : ' No live descendant process candidates were discovered from the recorded child pid; do not kill generic node.exe or IDE/Codex Node processes without separate task-owned command-line or working-directory evidence.',
        mayHaveLiveProcesses: run.childPid == null
            || run.childProcessAlive === true
            || run.childProcessAlive === null
            || descendantCandidates.length > 0
            || !!run.processScanWarning
            || !!run.processCheckWarning
    };
}

function formatProcessCandidates(candidates: Array<{
    pid: number;
    parentPid: number | null;
    commandLine: string;
}>): string {
    return candidates.slice(0, 5).map((candidate) => {
        const parent = candidate.parentPid == null ? 'unknown' : String(candidate.parentPid);
        const redactedCommandLine = redactSecretText(candidate.commandLine);
        const commandLine = redactedCommandLine.length > 160
            ? `${redactedCommandLine.slice(0, 157)}...`
            : redactedCommandLine;
        return `pid=${candidate.pid}, ppid=${parent}, command=${commandLine || '<unavailable>'}`;
    }).join('; ');
}
