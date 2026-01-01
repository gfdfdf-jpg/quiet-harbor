import {
    cloneUnknownProperties,
    ensurePlainObject,
    normalizeBooleanLike,
    normalizeInteger,
    normalizeNonEmptyString,
    normalizeOptionalString,
    normalizeStringArray
} from './shared';
import { assertNoCaseMismatchedKnownKeys, assertNoUnknownKeys } from './config-artifacts-shared';

const VALID_RETENTION_MODES = new Set(['none', 'summary', 'full']);
const VALID_COMPRESSION_FORMATS = new Set(['gzip']);

export function validateReviewArtifactStorageConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'review-artifact-storage');
    const knownKeys = new Set([
        'version',
        'retention_mode',
        'compress_after_days',
        'compression_format',
        'preserve_gate_receipts',
        'gate_receipt_suffixes',
        'privacy_notice'
    ]);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.version = normalizeInteger(raw.version, 'review-artifact-storage.version', { minimum: 1 });

    const mode = normalizeNonEmptyString(raw.retention_mode, 'review-artifact-storage.retention_mode').toLowerCase();
    if (!VALID_RETENTION_MODES.has(mode)) {
        throw new Error(
            `review-artifact-storage.retention_mode must be one of: ${[...VALID_RETENTION_MODES].join(', ')}.`
        );
    }
    normalized.retention_mode = mode;

    normalized.compress_after_days = normalizeInteger(
        raw.compress_after_days,
        'review-artifact-storage.compress_after_days',
        { minimum: 0 }
    );

    const format = normalizeNonEmptyString(
        raw.compression_format,
        'review-artifact-storage.compression_format'
    ).toLowerCase();
    if (!VALID_COMPRESSION_FORMATS.has(format)) {
        throw new Error(
            `review-artifact-storage.compression_format must be one of: ${[...VALID_COMPRESSION_FORMATS].join(', ')}.`
        );
    }
    normalized.compression_format = format;

    normalized.preserve_gate_receipts = normalizeBooleanLike(
        raw.preserve_gate_receipts,
        'review-artifact-storage.preserve_gate_receipts'
    );

    const suffixes = normalizeStringArray(
        raw.gate_receipt_suffixes,
        'review-artifact-storage.gate_receipt_suffixes',
        { allowScalar: true }
    );

    if (suffixes.length === 0) {
        throw new Error('review-artifact-storage.gate_receipt_suffixes must not be empty.');
    }

    normalized.gate_receipt_suffixes = suffixes;

    if (raw.privacy_notice !== undefined) {
        normalized.privacy_notice = normalizeOptionalString(raw.privacy_notice) ?? '';
    }

    return normalized;
}

function readRuntimeRetentionSection(
    raw: Record<string, unknown>,
    sectionName: string,
    knownKeys: readonly string[]
): Record<string, unknown> {
    const fieldName = `runtime-retention.${sectionName}`;
    const section = ensurePlainObject(raw[sectionName], fieldName);
    assertNoCaseMismatchedKnownKeys(section, knownKeys, fieldName);
    assertNoUnknownKeys(section, knownKeys, fieldName);
    return section;
}

function validateDailyMaintenanceSection(raw: Record<string, unknown>): Record<string, unknown> {
    const dailyMaintenance = readRuntimeRetentionSection(raw, 'daily_maintenance', ['enabled', 'max_tasks_per_run', 'eligible_older_than_days', 'keep_latest_tasks', 'dry_run']);
    return {
        enabled: normalizeBooleanLike(
            dailyMaintenance.enabled,
            'runtime-retention.daily_maintenance.enabled'
        ),
        max_tasks_per_run: normalizeInteger(
            dailyMaintenance.max_tasks_per_run,
            'runtime-retention.daily_maintenance.max_tasks_per_run',
            { minimum: 1 }
        ),
        eligible_older_than_days: dailyMaintenance.eligible_older_than_days === undefined
            ? 30
            : normalizeInteger(
                dailyMaintenance.eligible_older_than_days,
                'runtime-retention.daily_maintenance.eligible_older_than_days',
                { minimum: 0 }
            ),
        keep_latest_tasks: dailyMaintenance.keep_latest_tasks === undefined
            ? 0
            : normalizeInteger(
                dailyMaintenance.keep_latest_tasks,
                'runtime-retention.daily_maintenance.keep_latest_tasks',
                { minimum: 0 }
            ),
        dry_run: dailyMaintenance.dry_run === undefined
            ? true
            : normalizeBooleanLike(
                dailyMaintenance.dry_run,
                'runtime-retention.daily_maintenance.dry_run'
            )
    };
}

export function validateRuntimeRetentionConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'runtime-retention');
    const knownKeys = new Set([
        'version',
        'active_tasks',
        'healthy_done',
        'problem_tasks',
        'purge',
        'daily_maintenance'
    ]);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.version = normalizeInteger(raw.version, 'runtime-retention.version', { minimum: 1 });

    const activeTasks = readRuntimeRetentionSection(raw, 'active_tasks', ['protect_runtime_grace_days', 'protect_current_cycle_artifacts']);
    normalized.active_tasks = {
        protect_runtime_grace_days: normalizeInteger(
            activeTasks.protect_runtime_grace_days,
            'runtime-retention.active_tasks.protect_runtime_grace_days',
            { minimum: 0 }
        ),
        ...(activeTasks.protect_current_cycle_artifacts === undefined ? {} : { protect_current_cycle_artifacts: normalizeBooleanLike(activeTasks.protect_current_cycle_artifacts, 'runtime-retention.active_tasks.protect_current_cycle_artifacts') })
    };

    const healthyDone = readRuntimeRetentionSection(raw, 'healthy_done', ['compact_after_days', 'require_ledger', 'retain_task_events_until_ledger_verified']);
    normalized.healthy_done = {
        compact_after_days: normalizeInteger(
            healthyDone.compact_after_days,
            'runtime-retention.healthy_done.compact_after_days',
            { minimum: 0 }
        ),
        require_ledger: normalizeBooleanLike(
            healthyDone.require_ledger,
            'runtime-retention.healthy_done.require_ledger'
        ),
        ...(healthyDone.retain_task_events_until_ledger_verified === undefined ? {} : { retain_task_events_until_ledger_verified: normalizeBooleanLike(healthyDone.retain_task_events_until_ledger_verified, 'runtime-retention.healthy_done.retain_task_events_until_ledger_verified') })
    };

    const problemTasks = readRuntimeRetentionSection(raw, 'problem_tasks', ['compress_after_days', 'preserve_detailed_evidence']);
    normalized.problem_tasks = {
        compress_after_days: normalizeInteger(
            problemTasks.compress_after_days,
            'runtime-retention.problem_tasks.compress_after_days',
            { minimum: 0 }
        ),
        preserve_detailed_evidence: normalizeBooleanLike(
            problemTasks.preserve_detailed_evidence,
            'runtime-retention.problem_tasks.preserve_detailed_evidence'
        )
    };

    const purge = readRuntimeRetentionSection(raw, 'purge', ['require_confirm']);
    normalized.purge = {
        require_confirm: normalizeBooleanLike(
            purge.require_confirm,
            'runtime-retention.purge.require_confirm'
        )
    };

    normalized.daily_maintenance = validateDailyMaintenanceSection(raw);

    return normalized;
}
