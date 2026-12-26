import { countNextStepWork, countNextStepArrayCopy } from '../../core/next-step-measurement';
import {
    getAuditedWorkflowConfigChangeProvenance,
    getCurrentWorkflowConfigChanges,
    normalizeWorkflowConfigFileHashes
} from '../workflow-config/workflow-config-work';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { FinalCloseoutWorkflowConfigAuditSummary } from './task-audit-summary-types';

export function buildWorkflowConfigAuditSummary(input: {
    repoRoot: string;
    taskId: string;
    taskMode: Record<string, unknown> | null;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}): FinalCloseoutWorkflowConfigAuditSummary {
    const workflowConfigBaseline = normalizeWorkflowConfigFileHashes(input.taskMode?.workflow_config_file_hashes);
    const changes = getCurrentWorkflowConfigChanges(input.repoRoot, workflowConfigBaseline, {
        allowProtectedManifestFallback: false,
        workspaceSnapshotRequest: input.workspaceSnapshotRequest
    });
    const provenance = getAuditedWorkflowConfigChangeProvenance({
        repoRoot: input.repoRoot,
        changedFiles: changes.changed_files,
        currentFileHashes: changes.current_file_hashes,
        baselineFileHashes: changes.baseline_file_hashes,
        taskId: input.taskId
    });
    const status = changes.changed_files.length === 0
        ? 'none'
        : provenance.accepted
            ? 'audited'
            : 'unaudited';
    const firstTimestamp = provenance.records[0]?.timestamp_utc || null;
    const sources = countNextStepArrayCopy('visit:task-audit-summary-closeout-artifact:copy:136', [...new Set(provenance.records.map((record) => (countNextStepWork('visit:task-audit-summary-closeout-artifact:event:136'), record.mutation_source)))]).sort();
    const fields = countNextStepArrayCopy('visit:task-audit-summary-closeout-artifact:copy:137', [...new Set(provenance.records.flatMap((record) => (countNextStepWork('visit:task-audit-summary-closeout-artifact:event:137'), record.changed_fields)))]).sort();
    return {
        status,
        changed_files: changes.changed_files,
        audited_files: provenance.audited_files,
        unaudited_files: provenance.unaudited_files,
        records: provenance.records.map((record) => (countNextStepWork('visit:task-audit-summary-closeout-artifact:event:143'), ({
            timestamp_utc: record.timestamp_utc,
            mutation_source: record.mutation_source,
            actor: record.actor,
            config_path: record.config_path,
            changed_fields: record.changed_fields,
            active_task_ids: record.active_task_ids,
            active_task_id: record.active_task_id,
            audit_path: record.audit_path
        }))),
        visible_summary_line: status === 'none'
            ? 'Workflow-config audit: no in-task workflow-config changes detected.'
            : status === 'audited'
                ? `Workflow-config audit warning: guarded workflow-config changed during this task; source=${sources.join(', ') || 'unknown'}; fields=${fields.join(', ') || 'unknown'}; files=${provenance.audited_files.join(', ')}; first_timestamp=${firstTimestamp || 'unknown'}; gates were refreshed against current config evidence.`
                : `Workflow-config audit warning: unaudited workflow-config drift detected; files=${provenance.unaudited_files.join(', ')}.`
    };
}
