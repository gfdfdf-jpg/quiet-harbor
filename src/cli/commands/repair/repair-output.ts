import { green, yellow } from '../cli-helpers';
import { formatKeyValueOutput } from '../shared-command-utils';
import type {
    CatalogRepairAction,
    RepairInspectResult,
    RepairLocksResult,
    RepairProtectedManifestResult,
    RepairRebuildIndexesResult
} from './repair-operations';
import type { TaskEventSuffixMigrationResult } from './task-event-suffix-migration';

export function printJson(value: unknown): void {
    console.log(JSON.stringify(value, null, 2));
}

export function printInspectResult(result: RepairInspectResult): void {
    console.log('GARDA_REPAIR_INSPECT');
    formatKeyValueOutput(result as unknown as Record<string, unknown>, ['targetRoot', 'bundleRoot']);
    console.log('CanonicalState: task-events=jsonl; review-artifacts=runtime/reviews; protected-manifest=trusted lifecycle baseline');
    console.log(`TimelineSummary: path=${result.derived_state.timeline_summary_path} present=${result.derived_state.timeline_summary_present} entries=${result.derived_state.timeline_summary_entries}`);
    console.log(`ReviewsIndex: path=${result.derived_state.reviews_index_path} source=${result.derived_state.reviews_index_source} entries=${result.derived_state.reviews_index_entries}`);
    console.log(`ProtectedManifest: status=${result.protected_manifest.status} changed_files=${result.protected_manifest.changed_files_count}`);
    console.log(`Locks: task-event active=${result.locks.task_event_active} stale=${result.locks.task_event_stale}; review-artifact active=${result.locks.review_artifact_active} stale=${result.locks.review_artifact_stale}; completion-finalization active=${result.locks.completion_finalization_active} stale=${result.locks.completion_finalization_stale}`);
}

export function printRebuildIndexesResult(result: RepairRebuildIndexesResult): void {
    console.log('GARDA_REPAIR_REBUILD_INDEXES');
    if (result.dryRun) {
        console.log(yellow('Dry run (default) - no derived indexes were rebuilt. Pass --confirm to apply.'));
    }
    formatKeyValueOutput(result as unknown as Record<string, unknown>, [
        'targetRoot',
        'dryRun',
        'task_event_files',
        'timeline_summary_entries_before',
        'timeline_summary_entries_after',
        'reviews_index_status',
        'reviews_index_entries_after'
    ]);
    if (result.invalid_task_event_file_actions.length > 0) {
        console.log(yellow(`Invalid task-event timeline proposals: ${result.invalid_task_event_file_actions.length}`));
        for (const action of result.invalid_task_event_file_actions) {
            console.log(`  - ${action.action}: ${action.path} (${action.reason})`);
        }
    }
    if (result.warnings.length > 0) {
        console.log(yellow(`Warnings: ${result.warnings.length}`));
        for (const warning of result.warnings) {
            console.log(`  - ${warning}`);
        }
    }
    if (!result.dryRun) {
        console.log(green('Derived indexes rebuilt.'));
    }
}

export function printProtectedManifestResult(result: RepairProtectedManifestResult): void {
    console.log('GARDA_REPAIR_PROTECTED_MANIFEST');
    if (result.dryRun) {
        console.log(yellow('Dry run (default) - protected manifest was not rewritten. Pass --confirm to apply.'));
    }
    formatKeyValueOutput(result as unknown as Record<string, unknown>, [
        'targetRoot',
        'dryRun',
        'status_before',
        'changed_files_count',
        'manifest_path',
        'written'
    ]);
}

export function printLocksResult(result: RepairLocksResult): void {
    console.log('GARDA_REPAIR_LOCKS');
    if (result.cleanup_requested && result.dryRun) {
        console.log(yellow('Dry run (default) - stale lock cleanup was only previewed. Pass --confirm to remove proven-stale locks.'));
    }
    formatKeyValueOutput(result as unknown as Record<string, unknown>, [
        'targetRoot',
        'dryRun',
        'cleanup_requested',
        'task_event_active',
        'task_event_stale',
        'review_artifact_active',
        'review_artifact_stale',
        'completion_finalization_active',
        'completion_finalization_stale'
    ]);
    if (result.retained_live_locks.length > 0) {
        console.log(yellow(`Retained live locks: ${result.retained_live_locks.length}`));
        for (const lockPath of result.retained_live_locks) {
            console.log(`  - ${lockPath}`);
        }
    }
    if (result.warnings.length > 0) {
        console.log(yellow(`Warnings: ${result.warnings.length}`));
        for (const warning of result.warnings) {
            console.log(`  - ${warning}`);
        }
    }
}

export function printCatalogResult(action: CatalogRepairAction, result: unknown): void {
    console.log(`GARDA_CATALOG_${action.toUpperCase()}`);
    const record = result as Record<string, unknown>;
    if (record.status === 'dry_run') {
        console.log(yellow('Dry run (default) - no catalog files were changed. Pass --confirm to apply.'));
    }
    formatKeyValueOutput(record, [
        'status',
        'canonicalReadable',
        'parity',
        'generation',
        'catalogPath',
        'canonicalSnapshotSha256',
        'catalogSnapshotSha256',
        'quarantinePath',
        'diagnostic'
    ]);
    const changedSources = Array.isArray(record.changedSources) ? record.changedSources : [];
    if (changedSources.length > 0) {
        console.log(yellow(`Changed canonical sources: ${changedSources.length}`));
        for (const sourcePath of changedSources) console.log(`  - ${String(sourcePath)}`);
    }
}

export function printTaskEventSuffixMigrationResult(result: TaskEventSuffixMigrationResult): void {
    console.log('GARDA_REPAIR_TASK_EVENT_LEGACY_SUFFIX');
    if (result.dry_run && result.status === 'READY') {
        console.log(yellow(
            'Preview only - pass --apply with --expected-plan-sha256 from this preview to migrate.'
        ));
    }
    formatKeyValueOutput(result as unknown as Record<string, unknown>, [
        'task_id',
        'status',
        'dry_run',
        'changed',
        'reason_code',
        'source_path',
        'source_sha256',
        'source_identity_sha256',
        'migrated_sha256',
        'plan_sha256',
        'anchor_line',
        'suffix_start_line',
        'suffix_event_count',
        'backup_path',
        'backup_manifest_path',
        'integrity_status',
        'diagnostic'
    ]);
    if (result.warnings.length > 0) {
        console.log(yellow(`Warnings: ${result.warnings.length}`));
        for (const warning of result.warnings) console.log(`  - ${warning}`);
    }
    if (result.status === 'APPLIED') {
        console.log(green('Authenticated legacy task-event suffix migrated.'));
    }
}
