import { inspectCompletionGateFinalizationLock } from '../locks/finalization-lock';
import type { ProjectMemoryImpactLifecycleEvidence } from '../project-memory-impact';
import type { FinalReportContract, GateOutcome } from './task-audit-summary-collectors';
import type { CommitPresentation } from './task-audit-summary-commit-presentation';
import type { ProjectMemoryObligation } from './task-audit-summary-cycle-obligations';
import { buildPointInTimeSnapshot } from './task-audit-summary-point-in-time';
import type { TaskAuditSummaryResult } from './task-audit-summary-types';
import { collectVerdictFacts, describeFinalReportBlocker, resolveProjectMemoryBlocker, settleAuditStatus,
    type AuditVerdictFacts } from './task-audit-summary-verdict';

/** Adds the integrity blocker and the state of a running completion to the evidence the status is settled from. */
export function readVerdictFacts(options: Omit<Parameters<typeof collectVerdictFacts>[0], 'pointInTimeSnapshot'> & {
    reviewsRoot: string; taskId: string; integrityStatus: string; ignoreFinalizationLock?: boolean;
}): AuditVerdictFacts {
    const { integrityStatus } = options;
    const pointInTimeSnapshot = buildPointInTimeSnapshot(options.ignoreFinalizationLock
        ? null
        : inspectCompletionGateFinalizationLock(options.reviewsRoot, options.taskId));
    if (integrityStatus === 'FAILED') {
        options.blockers.push({ gate: 'integrity', reason: `Task event timeline integrity check returned ${integrityStatus}` });
    }
    return collectVerdictFacts({ ...options, pointInTimeSnapshot });
}

/** Settles the status. A due project-memory assessment is read only now, but its blocker keeps the given place in the list. */
export function settleStatusWithProjectMemory(verdict: AuditVerdictFacts, options: {
    repoRoot: string; projectMemory: ProjectMemoryObligation; readProjectMemory: () => ProjectMemoryImpactLifecycleEvidence;
    projectMemoryBlockerIndex: number; lazyReports: boolean; gates: readonly GateOutcome[]; integrityStatus: string;
    pendingGroupedLanes: readonly string[];
}): TaskAuditSummaryResult['status'] {
    const { projectMemory, gates } = options;
    const projectMemoryBlocker = projectMemory.requiredForCycle ? resolveProjectMemoryBlocker({
        repoRoot: options.repoRoot, artifactPath: projectMemory.artifact.artifact_path, readEvidence: options.readProjectMemory,
        observedAbsenceSuffices: options.lazyReports && !projectMemory.completionPassRecorded
            && gates.find(gate => gate.gate === 'project-memory-impact')?.status === 'MISSING'
    }) : null;
    if (projectMemoryBlocker) verdict.blockers.splice(options.projectMemoryBlockerIndex, 0, projectMemoryBlocker);
    return settleAuditStatus(verdict, { gates, integrityFailed: options.integrityStatus === 'FAILED',
        pendingGroupedLanes: options.pendingGroupedLanes });
}

/** Getters keep the audit status and the commit guidance unread until a report needs them. */
export function createFinalReportContract(
    getAuditStatus: () => TaskAuditSummaryResult['status'],
    getCommitPresentation: () => CommitPresentation,
    verdict: AuditVerdictFacts,
    implementationSummaryRequirements: string[]
): FinalReportContract {
    return {
        get status() { return getAuditStatus() === 'PASS' ? 'READY' : 'NOT_READY'; },
        get blocker() { return describeFinalReportBlocker(getAuditStatus(), verdict); },
        get required_order() { return [
            'verbatim Garda final user report',
            'short agent-authored summary of what changed',
            ...(getCommitPresentation().commitStagingCommand ? [getCommitPresentation().commitStagingCommand as string] : []),
            ...(getCommitPresentation().commitQuestionText === 'Do you want me to commit now? (yes/no)'
                ? ['Do you want me to commit now? (yes/no)'] : [])
        ]; },
        implementation_summary_requirements: implementationSummaryRequirements,
        get commit_command_template() { return getCommitPresentation().commitCommandTemplate; },
        get commit_command_suggestion() { return getCommitPresentation().commitCommandSuggestion; },
        get commit_question() { return getCommitPresentation().commitQuestionText; },
        get local_commit_enabled() { return getCommitPresentation().localCommitEnabled || undefined; }
    };
}
