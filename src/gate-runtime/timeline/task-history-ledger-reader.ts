import * as fs from 'node:fs';
import * as path from 'node:path';

export type TaskHistoryLedgerVerificationStatus = 'VERIFIED' | 'INCOMPLETE' | 'CONTRADICTORY';
export type TaskHistoryLedgerScanStatus = TaskHistoryLedgerVerificationStatus | 'MISSING' | 'INVALID';

export function resolveTaskHistoryLedgerRoot(bundleRoot: string): string {
    return path.join(bundleRoot, 'runtime', 'task-ledger');
}

export function resolveTaskHistoryLedgerPath(bundleRoot: string, taskId: string): string {
    return path.join(resolveTaskHistoryLedgerRoot(bundleRoot), `${taskId}.json`);
}

export function readTaskHistoryLedgerScanStatus(bundleRoot: string, taskId: string): TaskHistoryLedgerScanStatus {
    const ledgerPath = resolveTaskHistoryLedgerPath(bundleRoot, taskId);
    if (!fs.existsSync(ledgerPath) || !fs.statSync(ledgerPath).isFile()) {
        return 'MISSING';
    }

    try {
        const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
        if (parsed.schema_version !== 1 || parsed.event_source !== 'task-history-ledger' || parsed.task_id !== taskId) {
            return 'INVALID';
        }
        const verification = parsed.verification;
        if (!verification || typeof verification !== 'object' || Array.isArray(verification)) {
            return 'INVALID';
        }
        const status = String((verification as Record<string, unknown>).status || '').trim().toUpperCase();
        if (status === 'VERIFIED' || status === 'INCOMPLETE' || status === 'CONTRADICTORY') {
            return status as TaskHistoryLedgerScanStatus;
        }
        return 'INVALID';
    } catch {
        return 'INVALID';
    }
}

/**
 * Verification only checks the recorded artifacts, so a blocked audit can have a VERIFIED ledger too. Only a VERIFIED
 * ledger of a passed audit stands for a healthy DONE close once the task timeline is gone.
 */
export function isTaskHistoryLedgerVerifiedPass(bundleRoot: string, taskId: string): boolean {
    if (readTaskHistoryLedgerScanStatus(bundleRoot, taskId) !== 'VERIFIED') return false;
    try {
        const parsed = JSON.parse(fs.readFileSync(resolveTaskHistoryLedgerPath(bundleRoot, taskId), 'utf8')) as Record<string, unknown>;
        return parsed.audit_status === 'PASS';
    } catch {
        return false;
    }
}
