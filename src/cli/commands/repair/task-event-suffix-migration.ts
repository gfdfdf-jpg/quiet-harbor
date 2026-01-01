import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { toTrimmedLowerCaseString } from '../../../gate-runtime/timeline/task-events-helpers';
import { MAX_TASK_TIMELINE_SNAPSHOT_BYTES } from '../../../gate-runtime/timeline/task-timeline-read-snapshot';
import { inspectTaskEventFile } from '../../../gate-runtime/timeline/task-events-integrity';
import { withFilesystemLock } from '../../../gate-runtime/timeline/task-events-locking';
import { reconcileTimelineSummaryForTask } from '../../../gate-runtime/timeline-summary';
import { assertCanonicalTaskId } from '../../../core/task-ids';
import {
    readAuthenticatedRepoFileSnapshot,
    replaceAuthenticatedRepoFile,
    writeExclusiveRepoFile,
    type AuthenticatedRepoFileSnapshot
} from '../../../gates/split-required/split-required-wip-restore-plan';
import { analyzeTimeline, SHA256_PATTERN } from './task-event-suffix-analysis';

const MIGRATION_OPERATION = 'task-event-legacy-suffix-migration';

type MigrationStatus = 'READY' | 'REJECTED' | 'ALREADY_CURRENT' | 'APPLIED';

export interface TaskEventSuffixMigrationResult {
    schema_version: 1;
    operation: typeof MIGRATION_OPERATION;
    task_id: string;
    source_path: string;
    status: MigrationStatus;
    dry_run: boolean;
    changed: boolean;
    reason_code: string;
    diagnostic: string;
    source_sha256: string | null;
    source_identity_sha256: string | null;
    migrated_sha256: string | null;
    plan_sha256: string | null;
    anchor_line: number | null;
    suffix_start_line: number | null;
    suffix_event_count: number;
    backup_path: string | null;
    backup_manifest_path: string | null;
    integrity_status: string | null;
    warnings: string[];
}

export interface ApplyTaskEventSuffixMigrationOptions {
    expectedPlanSha256: string;
    beforeReplace?: () => void;
    afterReplace?: () => void;
}

interface PreparedMigration {
    result: TaskEventSuffixMigrationResult;
    sourceSnapshot: AuthenticatedRepoFileSnapshot | null;
    migratedContent: Buffer | null;
    repoRelativeTimelinePath: string;
}

function sha256(content: string | Buffer): string {
    return createHash('sha256').update(content).digest('hex').toLowerCase();
}

function normalizedOutputPath(filePath: string): string {
    return path.resolve(filePath).replace(/\\/gu, '/');
}

function resolveRepoRelativePath(repoRoot: string, filePath: string): string {
    const relativePath = path.relative(path.resolve(repoRoot), path.resolve(filePath));
    if (
        relativePath === ''
        || relativePath.startsWith('..')
        || path.isAbsolute(relativePath)
    ) {
        throw new Error('Task timeline path must remain inside the repository root.');
    }
    return relativePath.replace(/\\/gu, '/');
}

function buildResult(
    taskId: string,
    timelinePath: string,
    overrides: Partial<TaskEventSuffixMigrationResult>
): TaskEventSuffixMigrationResult {
    return {
        schema_version: 1,
        operation: MIGRATION_OPERATION,
        task_id: taskId,
        source_path: normalizedOutputPath(timelinePath),
        status: 'REJECTED',
        dry_run: true,
        changed: false,
        reason_code: 'timeline_invalid',
        diagnostic: 'Task timeline is not eligible for suffix migration.',
        source_sha256: null,
        source_identity_sha256: null,
        migrated_sha256: null,
        plan_sha256: null,
        anchor_line: null,
        suffix_start_line: null,
        suffix_event_count: 0,
        backup_path: null,
        backup_manifest_path: null,
        integrity_status: null,
        warnings: [],
        ...overrides
    };
}

function identitySha256(identity: fs.Stats): string {
    return sha256(JSON.stringify({
        dev: identity.dev,
        ino: identity.ino,
        size: identity.size,
        mode: identity.mode,
        mtime_ms: identity.mtimeMs,
        ctime_ms: identity.ctimeMs,
        birthtime_ms: identity.birthtimeMs
    }));
}

function prepareMigration(repoRoot: string, bundleRoot: string, rawTaskId: string): PreparedMigration {
    const taskId = assertCanonicalTaskId(rawTaskId);
    const timelinePath = path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`);
    const repoRelativeTimelinePath = resolveRepoRelativePath(repoRoot, timelinePath);
    try {
        const sourceSnapshot = readAuthenticatedRepoFileSnapshot(
            repoRoot,
            repoRelativeTimelinePath,
            MAX_TASK_TIMELINE_SNAPSHOT_BYTES
        );
        if (!sourceSnapshot.exists) {
            return {
                result: buildResult(taskId, timelinePath, {
                    reason_code: 'timeline_missing',
                    diagnostic: 'Task timeline does not exist.'
                }),
                sourceSnapshot: null,
                migratedContent: null,
                repoRelativeTimelinePath
            };
        }
        if (!sourceSnapshot.content || !sourceSnapshot.identity) {
            throw new Error('Task timeline became unavailable while it was being authenticated.');
        }
        if (sourceSnapshot.identity.nlink !== 1) {
            throw new Error('Task timeline must be a uniquely linked regular file.');
        }
        const analysis = analyzeTimeline(taskId, sourceSnapshot.content);
        const sourceSha256 = sha256(sourceSnapshot.content);
        const sourceIdentitySha256 = identitySha256(sourceSnapshot.identity);
        const result = buildResult(taskId, timelinePath, {
            status: analysis.status,
            reason_code: analysis.reasonCode,
            diagnostic: analysis.diagnostic,
            source_sha256: sourceSha256,
            source_identity_sha256: sourceIdentitySha256,
            anchor_line: analysis.anchorLine,
            suffix_start_line: analysis.suffixStartLine,
            suffix_event_count: analysis.suffixEventCount
        });
        if (analysis.status !== 'READY' || !analysis.migratedContent) {
            return { result, sourceSnapshot, migratedContent: null, repoRelativeTimelinePath };
        }

        const migratedSha256 = sha256(analysis.migratedContent);
        const planBody = {
            schema_version: 1,
            operation: MIGRATION_OPERATION,
            task_id: taskId,
            source_path: repoRelativeTimelinePath,
            source_sha256: sourceSha256,
            source_identity_sha256: sourceIdentitySha256,
            migrated_sha256: migratedSha256,
            anchor_line: analysis.anchorLine,
            suffix_start_line: analysis.suffixStartLine,
            suffix_event_count: analysis.suffixEventCount
        };
        const planSha256 = sha256(JSON.stringify(planBody));
        return {
            result: { ...result, changed: true, migrated_sha256: migratedSha256, plan_sha256: planSha256 },
            sourceSnapshot,
            migratedContent: analysis.migratedContent,
            repoRelativeTimelinePath
        };
    } catch (error: unknown) {
        const diagnostic = error instanceof Error ? error.message : String(error);
        const reasonCode = diagnostic.includes('exceeds the') && diagnostic.includes('byte')
            ? 'timeline_oversized'
            : diagnostic.includes('JSON exceeds') || diagnostic.includes('line limit')
                ? 'timeline_oversized'
                : 'timeline_unsafe_or_changed';
        return {
            result: buildResult(taskId, timelinePath, {
                reason_code: reasonCode,
                diagnostic
            }),
            sourceSnapshot: null,
            migratedContent: null,
            repoRelativeTimelinePath
        };
    }
}

function assertExpectedPlanSha256(value: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (!SHA256_PATTERN.test(normalized)) {
        throw new Error('--expected-plan-sha256 must be a 64-character lowercase SHA-256 value.');
    }
    return normalized;
}

function verifyRepoFile(
    repoRoot: string,
    relativePath: string,
    expectedContent: Buffer,
    label: string
): AuthenticatedRepoFileSnapshot {
    const snapshot = readAuthenticatedRepoFileSnapshot(repoRoot, relativePath, expectedContent.length);
    if (
        !snapshot.exists
        || !snapshot.content
        || !snapshot.identity
        || snapshot.identity.nlink !== 1
        || !snapshot.content.equals(expectedContent)
    ) {
        throw new Error(`${label} could not be verified after write.`);
    }
    return snapshot;
}

function backupRelativePaths(
    repoRoot: string,
    bundleRoot: string,
    taskId: string,
    planSha256: string
): { backupRelativePath: string; manifestRelativePath: string } {
    const bundleRelativePath = resolveRepoRelativePath(repoRoot, bundleRoot);
    const backupRelativePath = path.posix.join(
        bundleRelativePath,
        'runtime',
        'task-event-migration-backups',
        taskId,
        `${planSha256}.jsonl`
    );
    return {
        backupRelativePath,
        manifestRelativePath: `${backupRelativePath}.manifest.json`
    };
}

function writeOrVerifyExclusiveBackup(
    repoRoot: string,
    bundleRoot: string,
    prepared: PreparedMigration
): { backupPath: string; manifestPath: string } {
    const { result, sourceSnapshot } = prepared;
    if (!sourceSnapshot?.content || !result.plan_sha256 || !result.source_sha256) {
        throw new Error('Task-event migration backup requires a complete current preview.');
    }
    const { backupRelativePath, manifestRelativePath } = backupRelativePaths(
        repoRoot,
        bundleRoot,
        result.task_id,
        result.plan_sha256
    );
    const manifestContent = Buffer.from(`${JSON.stringify({
        schema_version: 1,
        event_source: 'task-event-legacy-suffix-migration-backup',
        task_id: result.task_id,
        source_path: prepared.repoRelativeTimelinePath,
        source_sha256: result.source_sha256,
        source_identity_sha256: result.source_identity_sha256,
        migrated_sha256: result.migrated_sha256,
        plan_sha256: result.plan_sha256,
        bytes: sourceSnapshot.content.length
    }, null, 2)}\n`, 'utf8');

    const writeOrVerify = (relativePath: string, content: Buffer, label: string): void => {
        const existing = readAuthenticatedRepoFileSnapshot(repoRoot, relativePath, content.length);
        if (!existing.exists) {
            try {
                writeExclusiveRepoFile(repoRoot, relativePath, content, 0o600);
            } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                    throw error;
                }
            }
        }
        verifyRepoFile(repoRoot, relativePath, content, label);
    };

    writeOrVerify(backupRelativePath, sourceSnapshot.content, 'Task-event migration backup');
    writeOrVerify(manifestRelativePath, manifestContent, 'Task-event migration backup manifest');
    return {
        backupPath: normalizedOutputPath(path.join(repoRoot, backupRelativePath)),
        manifestPath: normalizedOutputPath(path.join(repoRoot, manifestRelativePath))
    };
}

function verifyAppliedMigrationReceipt(
    repoRoot: string,
    bundleRoot: string,
    prepared: PreparedMigration,
    expectedPlanSha256: string
): { backupPath: string; manifestPath: string; migratedSha256: string } {
    const currentSha256 = prepared.result.source_sha256;
    if (!currentSha256) {
        throw new Error('Already-current task timeline could not be authenticated.');
    }
    const { backupRelativePath, manifestRelativePath } = backupRelativePaths(
        repoRoot,
        bundleRoot,
        prepared.result.task_id,
        expectedPlanSha256
    );
    const manifestSnapshot = readAuthenticatedRepoFileSnapshot(
        repoRoot,
        manifestRelativePath,
        64 * 1024
    );
    if (!manifestSnapshot.content || !manifestSnapshot.identity || manifestSnapshot.identity.nlink !== 1) {
        throw new Error('Already-current timeline has no verified receipt for the expected migration plan.');
    }
    let manifest: Record<string, unknown>;
    try {
        const parsed = JSON.parse(manifestSnapshot.content.toString('utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not an object');
        }
        manifest = parsed as Record<string, unknown>;
    } catch {
        throw new Error('Already-current timeline migration receipt is invalid JSON.');
    }
    const sourceSha256 = toTrimmedLowerCaseString(manifest.source_sha256);
    const migratedSha256 = toTrimmedLowerCaseString(manifest.migrated_sha256);
    if (
        manifest.schema_version !== 1
        || manifest.event_source !== 'task-event-legacy-suffix-migration-backup'
        || manifest.task_id !== prepared.result.task_id
        || manifest.source_path !== prepared.repoRelativeTimelinePath
        || toTrimmedLowerCaseString(manifest.plan_sha256) !== expectedPlanSha256
        || !SHA256_PATTERN.test(sourceSha256)
        || migratedSha256 !== currentSha256
    ) {
        throw new Error('Already-current timeline does not match the expected migration receipt.');
    }
    const backupSnapshot = readAuthenticatedRepoFileSnapshot(
        repoRoot,
        backupRelativePath,
        MAX_TASK_TIMELINE_SNAPSHOT_BYTES
    );
    if (
        !backupSnapshot.content
        || !backupSnapshot.identity
        || backupSnapshot.identity.nlink !== 1
        || sha256(backupSnapshot.content) !== sourceSha256
    ) {
        throw new Error('Already-current timeline migration backup could not be verified.');
    }
    return {
        backupPath: normalizedOutputPath(path.join(repoRoot, backupRelativePath)),
        manifestPath: normalizedOutputPath(path.join(repoRoot, manifestRelativePath)),
        migratedSha256
    };
}

function confirmAppliedMigration(
    repoRoot: string,
    bundleRoot: string,
    prepared: PreparedMigration,
    expectedPlanSha256: string,
    timelinePath: string
): TaskEventSuffixMigrationResult {
    const receipt = verifyAppliedMigrationReceipt(
        repoRoot,
        bundleRoot,
        prepared,
        expectedPlanSha256
    );
    const integrity = inspectTaskEventFile(timelinePath, prepared.result.task_id);
    if (integrity.status !== 'PASS' && integrity.status !== 'PASS_WITH_LEGACY_PREFIX') {
        throw new Error('Already-current task timeline failed integrity verification.');
    }
    return {
        ...prepared.result,
        dry_run: false,
        plan_sha256: expectedPlanSha256,
        migrated_sha256: receipt.migratedSha256,
        backup_path: receipt.backupPath,
        backup_manifest_path: receipt.manifestPath,
        integrity_status: integrity.status
    };
}

function rollbackMigratedTimeline(
    repoRoot: string,
    prepared: PreparedMigration
): void {
    const sourceContent = prepared.sourceSnapshot?.content;
    const sourceMode = prepared.sourceSnapshot?.mode;
    const migratedContent = prepared.migratedContent;
    if (!sourceContent || sourceMode == null || !migratedContent) {
        throw new Error('Task-event migration rollback is missing authenticated source bytes.');
    }
    const current = readAuthenticatedRepoFileSnapshot(
        repoRoot,
        prepared.repoRelativeTimelinePath,
        MAX_TASK_TIMELINE_SNAPSHOT_BYTES
    );
    if (!current.content || !current.content.equals(migratedContent)) {
        throw new Error('Task-event migration rollback preserved a concurrent timeline change.');
    }
    replaceAuthenticatedRepoFile(
        repoRoot,
        prepared.repoRelativeTimelinePath,
        sourceContent,
        current,
        sourceMode & 0o777
    );
}

export function previewTaskEventSuffixMigration(
    repoRoot: string,
    bundleRoot: string,
    taskId: string
): TaskEventSuffixMigrationResult {
    return prepareMigration(repoRoot, bundleRoot, taskId).result;
}

export function applyTaskEventSuffixMigration(
    repoRoot: string,
    bundleRoot: string,
    taskId: string,
    options: ApplyTaskEventSuffixMigrationOptions
): TaskEventSuffixMigrationResult {
    const safeTaskId = assertCanonicalTaskId(taskId);
    const expectedPlanSha256 = assertExpectedPlanSha256(options.expectedPlanSha256);
    const timelinePath = path.join(bundleRoot, 'runtime', 'task-events', `${safeTaskId}.jsonl`);
    const taskLockPath = path.join(
        path.resolve(repoRoot),
        `.garda-task-event-suffix-migration-${safeTaskId}.lock`
    );

    return withFilesystemLock(taskLockPath, {
        ownerLabel: `task-event-suffix-migration:${safeTaskId}`
    }, () => {
        const prepared = prepareMigration(repoRoot, bundleRoot, safeTaskId);
        if (prepared.result.status === 'ALREADY_CURRENT') {
            return confirmAppliedMigration(repoRoot, bundleRoot, prepared, expectedPlanSha256, timelinePath);
        }
        if (
            prepared.result.status !== 'READY'
            || !prepared.result.plan_sha256
            || !prepared.sourceSnapshot
            || !prepared.migratedContent
        ) {
            throw new Error(
                `Task timeline is not eligible for migration: ${prepared.result.reason_code}: `
                + prepared.result.diagnostic
            );
        }
        if (prepared.result.plan_sha256 !== expectedPlanSha256) {
            throw new Error('Task timeline changed after preview; the migration plan is stale.');
        }

        const backup = writeOrVerifyExclusiveBackup(repoRoot, bundleRoot, prepared);
        options.beforeReplace?.();
        replaceAuthenticatedRepoFile(
            repoRoot,
            prepared.repoRelativeTimelinePath,
            prepared.migratedContent,
            prepared.sourceSnapshot,
            (prepared.sourceSnapshot.mode ?? 0o600) & 0o777
        );

        try {
            options.afterReplace?.();
            verifyRepoFile(
                repoRoot,
                prepared.repoRelativeTimelinePath,
                prepared.migratedContent,
                'Migrated task timeline'
            );
            const integrity = inspectTaskEventFile(timelinePath, safeTaskId);
            if (integrity.status !== 'PASS' && integrity.status !== 'PASS_WITH_LEGACY_PREFIX') {
                throw new Error(
                    `Migrated task timeline integrity verification failed: ${integrity.violations.join('; ')}`
                );
            }
            const warnings: string[] = [];
            try {
                reconcileTimelineSummaryForTask(path.dirname(timelinePath), safeTaskId);
            } catch (error: unknown) {
                warnings.push(
                    `Timeline summary refresh failed: ${error instanceof Error ? error.message : String(error)}`
                );
            }
            return {
                ...prepared.result,
                status: 'APPLIED' as const,
                dry_run: false,
                backup_path: backup.backupPath,
                backup_manifest_path: backup.manifestPath,
                integrity_status: integrity.status,
                warnings
            };
        } catch (error: unknown) {
            try {
                rollbackMigratedTimeline(repoRoot, prepared);
            } catch (rollbackError: unknown) {
                throw new AggregateError(
                    [error, rollbackError],
                    'Task-event suffix migration failed and rollback could not be completed safely.'
                );
            }
            throw new Error(
                `Task-event suffix migration failed and was rolled back: `
                + (error instanceof Error ? error.message : String(error))
            );
        }
    }).result;
}
