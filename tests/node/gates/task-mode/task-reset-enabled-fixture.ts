import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { buildDefaultWorkflowConfig } from '../../../../src/core/workflow-config';
import { computeProtectedSnapshotDigest } from '../../../../src/gates/protected-control-plane/protected-control-plane';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Enables confirmed task-reset mutations in a temporary repository the way the audited `workflow set` command
 * leaves it: the enabled config, its audit record, the enablement receipt and the protected manifest entry.
 */
export function enableTaskResetForTest(repoRoot: string): void {
    const bundleDir = path.join(repoRoot, 'garda-agent-orchestrator');
    const configDir = path.join(bundleDir, 'live', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(path.join(bundleDir, 'runtime'), { recursive: true });
    const configPath = path.join(configDir, 'workflow-config.json');
    const workflowConfig = buildDefaultWorkflowConfig();
    workflowConfig.task_reset.enabled = true;
    const configText = JSON.stringify(workflowConfig, null, 2) + '\n';
    fs.writeFileSync(configPath, configText, 'utf8');
    const auditRecord = {
        schema_version: 1, event_source: 'workflow-config-set', timestamp_utc: '2026-05-13T00:00:00.000Z',
        actor: 'operator_command', command: 'workflow set', config_path: configPath.replace(/\\/gu, '/'),
        changed_fields: ['task_reset.enabled'], before_sha256: sha256('before'), after_sha256: sha256(configText)
    };
    const auditLine = JSON.stringify(auditRecord);
    fs.appendFileSync(path.join(bundleDir, 'runtime', 'workflow-config-audit.jsonl'), auditLine + '\n', 'utf8');
    const receiptPayload = {
        event_source: 'task-reset-enablement-receipt', command: 'workflow set', config_path: auditRecord.config_path,
        changed_fields: ['task_reset.enabled'], after_sha256: auditRecord.after_sha256, audit_record_sha256: sha256(auditLine)
    };
    const receiptText = `${JSON.stringify({
        schema_version: 1, ...receiptPayload, timestamp_utc: '2026-05-13T00:00:00.000Z', actor: 'operator_command',
        receipt_sha256: sha256(JSON.stringify(receiptPayload))
    }, null, 2)}\n`;
    fs.writeFileSync(path.join(configDir, 'task-reset-enablement-receipt.json'), receiptText, 'utf8');
    const protectedSnapshot = { 'garda-agent-orchestrator/live/config/task-reset-enablement-receipt.json': sha256(receiptText) };
    fs.writeFileSync(path.join(bundleDir, 'runtime', 'protected-control-plane-manifest.json'), `${JSON.stringify({
        schema_version: 1, event_source: 'refresh-protected-control-plane-manifest', timestamp_utc: '2026-05-13T00:00:00.000Z',
        workspace_root: repoRoot.replace(/\\/gu, '/'), orchestrator_root: bundleDir.replace(/\\/gu, '/'),
        protected_roots: ['garda-agent-orchestrator/live/config/task-reset-enablement-receipt.json'],
        protected_snapshot: protectedSnapshot, protected_snapshot_sha256: computeProtectedSnapshotDigest(protectedSnapshot),
        is_source_checkout: false
    }, null, 2)}\n`, 'utf8');
}
