import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../../../core/filesystem';
import { resolveActiveTaskIds } from '../../../core/task-queue/active-task-state';
import {
    assertOpenedFileUnchanged,
    ensureRealDirectoryInsideBundle,
    normalizeOutputPath
} from './review-catalog-bundle-files';
import { sha256Text } from './review-catalog-state';
import type { ReviewCatalogManagementPlan } from './review-catalog-types';

export interface ReviewCatalogTransaction {
    transactionId: string;
    auditPath: string;
    backupPath: string | null;
    activeTaskIds: readonly string[];
}

export function appendAuditRecord(
    bundleRoot: string,
    auditPath: string,
    record: Record<string, unknown>
): void {
    ensureRealDirectoryInsideBundle(bundleRoot, path.dirname(auditPath), 'Review catalog audit directory');
    const existed = fs.existsSync(auditPath);
    if (existed) {
        const identity = fs.lstatSync(auditPath);
        if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) {
            throw new Error('Review catalog management audit must be a unique regular file.');
        }
    }
    const createFlags = existed ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL;
    const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(
        auditPath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | createFlags | noFollowFlag,
        0o600
    );
    try {
        assertOpenedFileUnchanged(fd, auditPath,
            'Review catalog management audit identity changed while opening.');
        fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

function createBackup(
    bundleRoot: string,
    transactionId: string,
    plan: ReviewCatalogManagementPlan
): string {
    const backupsRoot = path.join(bundleRoot, 'runtime', 'review-catalog-management-backups');
    ensureRealDirectoryInsideBundle(bundleRoot, backupsRoot, 'Review catalog backup root');
    const timestamp = new Date().toISOString().replace(/[:.]/gu, '-');
    const backupPath = path.join(backupsRoot, `${timestamp}-${transactionId}`);
    fs.mkdirSync(backupPath, { recursive: false });
    const entries = plan.changes.map((change) => {
        if (change.before_text !== null) {
            writeFileAtomically(path.join(backupPath, path.basename(change.path)), change.before_text, { encoding: 'utf8' });
        }
        return {
            config_path: change.relative_path,
            existed: change.before_text !== null,
            before_sha256: change.before_text === null ? null : sha256Text(change.before_text),
            after_sha256: sha256Text(change.after_text)
        };
    });
    writeFileAtomically(path.join(backupPath, 'manifest.json'), `${JSON.stringify({
        schema_version: 1,
        event_source: 'review-catalog-management-backup',
        timestamp_utc: new Date().toISOString(),
        transaction_id: transactionId,
        plan_sha256: plan.plan_sha256,
        entries
    }, null, 2)}\n`, { encoding: 'utf8' });
    return backupPath;
}

function resolveActiveTaskAudit(repoRoot: string, bundleRoot: string): string[] {
    try {
        return [...resolveActiveTaskIds(repoRoot, bundleRoot, [], {
            includeAmbiguousRuntimeTasks: false,
            includeStaleRuntimeActiveTasks: false
        })].sort((left, right) => left.localeCompare(right));
    } catch {
        return [];
    }
}

export function buildAuditRecord(
    transaction: ReviewCatalogTransaction,
    transactionState: 'PREPARED' | 'COMMITTED' | 'ROLLED_BACK',
    plan: ReviewCatalogManagementPlan,
    error?: unknown
): Record<string, unknown> {
    return {
        schema_version: 1,
        event_source: 'review-catalog-management',
        timestamp_utc: new Date().toISOString(),
        transaction_id: transaction.transactionId,
        transaction_state: transactionState,
        actor: 'operator_command',
        command: `review-catalog ${plan.operation} --apply`,
        operation: plan.operation,
        review_id: plan.review_id ?? null,
        plan_sha256: plan.plan_sha256,
        before_state_sha256: plan.before_state_sha256,
        after_state_sha256: plan.after_state_sha256,
        changed_files: plan.changes.map(({ relative_path }) => relative_path),
        backup_path: transaction.backupPath ? normalizeOutputPath(transaction.backupPath) : null,
        active_task_ids: transaction.activeTaskIds,
        affects_active_task_snapshots: false,
        affects_future_tasks_only: true,
        ...(error ? { error: (error instanceof Error ? error.message : String(error)).slice(0, 512) } : {})
    };
}

/** Backs up the current files of a changing plan and records the PREPARED state before any file is replaced. */
export function beginReviewCatalogTransaction(
    repoRoot: string,
    bundleRoot: string,
    plan: ReviewCatalogManagementPlan
): ReviewCatalogTransaction {
    const transactionId = randomUUID();
    const auditPath = path.join(bundleRoot, 'runtime', 'review-catalog-management-audit.jsonl');
    const activeTaskIds = resolveActiveTaskAudit(repoRoot, bundleRoot);
    const backupPath = plan.changed ? createBackup(bundleRoot, transactionId, plan) : null;
    const transaction = { transactionId, auditPath, backupPath, activeTaskIds };
    appendAuditRecord(bundleRoot, auditPath, buildAuditRecord(transaction, 'PREPARED', plan));
    return transaction;
}
