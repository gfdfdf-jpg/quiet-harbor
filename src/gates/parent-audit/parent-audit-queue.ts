import * as path from 'node:path';
import { readTransactionBytes } from '../../core/file-transaction-journal';
import { resolveCanonicalTaskPlanPath } from '../../core/task-plan-read';
import { parseTaskQueueEntriesFromContent } from '../../core/task-queue-read';
import type { TaskPlan } from '../../schemas/task-plan';
import { readParentAuditProofBytes } from '../task-audit/task-audit-summary-decomposed-parent-proofs';
import { readParentRecord } from './parent-audit-auth';
import type { ParentRecord } from './parent-audit-types';

export interface ParentAuditFollowUp extends ParentRecord {
    kind: 'follow-up';
    observation_sha256: string;
    follow_up_task_id: string;
    profile: string;
    title: string;
    notes: string;
    plan: TaskPlan;
    plan_bytes_sha256: string;
    status: 'PREPARED' | 'MATERIALIZED';
}

export function readParentQueue(root: string) {
    const bytes = readTransactionBytes(root, path.join(root, 'TASK.md'));
    if (!bytes) throw new Error('Canonical TASK.md is missing.');
    return { bytes, entries: parseTaskQueueEntriesFromContent(bytes.toString('utf8')) };
}

export function readParentAuditFollowUp(root: string, taskId: string): ParentAuditFollowUp | null {
    const record = readParentRecord<ParentAuditFollowUp>(root, taskId, 'follow-up');
    if (!record) return null;
    const entry = readParentQueue(root).entries.get(record.follow_up_task_id);
    if (record.status !== 'MATERIALIZED' || !entry || entry.title !== record.title || entry.profile !== record.profile
        || !entry.notes?.includes(record.notes)) throw new Error('Grouped correction was not natively materialized or its acceptance binding changed.');
    readParentAuditProofBytes(root, resolveCanonicalTaskPlanPath(root, record.follow_up_task_id), record.plan_bytes_sha256);
    return record;
}

export function isParentAuditFollowUp(root: string, taskId: string): boolean {
    const parentId = taskId.replace(/-F[1-9][0-9]*$/u, '');
    return parentId !== taskId && readParentAuditFollowUp(root, parentId)?.follow_up_task_id === taskId;
}
