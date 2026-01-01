import * as summary from './task-audit-summary-reader';
import { parentAuditReads } from '../parent-audit/parent-audit-state';
import type { TaskAuditSummaryOptions, TaskAuditSummaryResult } from './task-audit-summary-types';

// Keep the public functions as direct CommonJS bindings, independent of closeout publication.
export const { readFinalCloseoutCheckResults } = summary;

export function buildTaskAuditSummary(options: TaskAuditSummaryOptions): TaskAuditSummaryResult {
    return summary.buildTaskAuditSummary(options, parentAuditReads);
}

/** Navigator projection only; explicit audit and completion always use buildTaskAuditSummary. */
export function buildNavigationTaskAuditSummary(options: TaskAuditSummaryOptions): TaskAuditSummaryResult {
    return summary.buildNavigationTaskAuditSummary(options, parentAuditReads);
}

export { formatFinalCloseoutMarkdown, formatTaskAuditSummaryText } from './task-audit-summary-renderers';
export { formatFinalUserReport } from './task-audit-summary-final-report';
export { synchronizeFinalCloseoutArtifacts } from './task-audit-summary-closeout-sync';
export type {
    FinalCloseoutArtifact,
    FinalCloseoutFullSuiteTimeoutSummary,
    FinalCloseoutProjectMemorySummary,
    FinalCloseoutReviewTimingAuditEntry,
    FinalCloseoutReviewTimingAuditSummary,
    FinalCloseoutTaskCycleDiagnostics,
    FinalCloseoutWorkflowConfigAuditSummary,
    PointInTimeSnapshot,
    TaskAuditSummaryOptions,
    TaskAuditSummaryResult
} from './task-audit-summary-types';
export type {
    FinalCloseoutOrchestratorDefectCaptureSummary,
    OrchestratorDefectCaptureRecord
} from './task-audit-summary-orchestrator-defects';
export type {
    ReviewFindingsAuditItem,
    ReviewFindingsAuditLane,
    ReviewFindingsAuditSummary,
    ReviewFindingsRemediationCycleAudit,
    ReviewFindingsValidationFailureAudit
} from './task-audit-summary-review-findings';
