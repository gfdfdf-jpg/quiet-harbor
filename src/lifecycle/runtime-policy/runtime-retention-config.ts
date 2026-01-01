import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateManagedConfigByName } from '../../schemas/config-artifacts';

export interface RuntimeRetentionPolicyDocument {
    version: number;
    active_tasks: {
        protect_runtime_grace_days: number;
    };
    healthy_done: {
        compact_after_days: number;
        require_ledger: boolean;
    };
    problem_tasks: {
        compress_after_days: number;
        preserve_detailed_evidence: boolean;
    };
    purge: {
        require_confirm: boolean;
    };
    daily_maintenance: {
        enabled: boolean;
        max_tasks_per_run: number;
        eligible_older_than_days: number;
        keep_latest_tasks: number;
        dry_run: boolean;
    };
    [key: string]: unknown;
}

export interface RuntimeRetentionPolicy {
    version: number;
    activeTasks: {
        protectRuntimeGraceDays: number;
    };
    healthyDone: {
        compactAfterDays: number;
        requireLedger: boolean;
    };
    problemTasks: {
        compressAfterDays: number;
        preserveDetailedEvidence: boolean;
    };
    purge: {
        requireConfirm: boolean;
    };
    dailyMaintenance: {
        enabled: boolean;
        maxTasksPerRun: number;
        eligibleOlderThanDays: number;
        keepLatestTasks: number;
        dryRun: boolean;
    };
}

const DEFAULT_POLICY_DOCUMENT: RuntimeRetentionPolicyDocument = Object.freeze({
    version: 1,
    active_tasks: {
        protect_runtime_grace_days: 7,
    },
    healthy_done: {
        compact_after_days: 30,
        require_ledger: true,
    },
    problem_tasks: {
        compress_after_days: 30,
        preserve_detailed_evidence: true
    },
    purge: {
        require_confirm: false
    },
    daily_maintenance: {
        enabled: false,
        max_tasks_per_run: 25,
        eligible_older_than_days: 30,
        keep_latest_tasks: 0,
        dry_run: false
    }
});

function buildDefaultPolicy(): RuntimeRetentionPolicy {
    return {
        version: DEFAULT_POLICY_DOCUMENT.version,
        activeTasks: {
            protectRuntimeGraceDays: DEFAULT_POLICY_DOCUMENT.active_tasks.protect_runtime_grace_days,
        },
        healthyDone: {
            compactAfterDays: DEFAULT_POLICY_DOCUMENT.healthy_done.compact_after_days,
            requireLedger: DEFAULT_POLICY_DOCUMENT.healthy_done.require_ledger,
        },
        problemTasks: {
            compressAfterDays: DEFAULT_POLICY_DOCUMENT.problem_tasks.compress_after_days,
            preserveDetailedEvidence: DEFAULT_POLICY_DOCUMENT.problem_tasks.preserve_detailed_evidence
        },
        purge: {
            requireConfirm: DEFAULT_POLICY_DOCUMENT.purge.require_confirm
        },
        dailyMaintenance: {
            enabled: DEFAULT_POLICY_DOCUMENT.daily_maintenance.enabled,
            maxTasksPerRun: DEFAULT_POLICY_DOCUMENT.daily_maintenance.max_tasks_per_run,
            eligibleOlderThanDays: DEFAULT_POLICY_DOCUMENT.daily_maintenance.eligible_older_than_days,
            keepLatestTasks: DEFAULT_POLICY_DOCUMENT.daily_maintenance.keep_latest_tasks,
            dryRun: DEFAULT_POLICY_DOCUMENT.daily_maintenance.dry_run
        }
    };
}

export function resolveRuntimeRetentionPolicyConfigPath(bundleRoot: string): string {
    return path.join(bundleRoot, 'live', 'config', 'runtime-retention.json');
}

export function readRuntimeRetentionPolicyDocument(bundleRoot: string): RuntimeRetentionPolicyDocument {
    const configPath = resolveRuntimeRetentionPolicyConfigPath(bundleRoot);
    if (!fs.existsSync(configPath)) {
        return JSON.parse(JSON.stringify(DEFAULT_POLICY_DOCUMENT)) as RuntimeRetentionPolicyDocument;
    }

    try {
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return validateManagedConfigByName('runtime-retention', raw) as RuntimeRetentionPolicyDocument;
    } catch {
        return JSON.parse(JSON.stringify(DEFAULT_POLICY_DOCUMENT)) as RuntimeRetentionPolicyDocument;
    }
}

export function loadRuntimeRetentionPolicy(bundleRoot: string): RuntimeRetentionPolicy {
    const document = readRuntimeRetentionPolicyDocument(bundleRoot);
    const defaults = buildDefaultPolicy();
    return {
        version: Number(document.version || defaults.version),
        activeTasks: {
            protectRuntimeGraceDays: Number(document.active_tasks?.protect_runtime_grace_days ?? defaults.activeTasks.protectRuntimeGraceDays),
        },
        healthyDone: {
            compactAfterDays: Number(document.healthy_done?.compact_after_days ?? defaults.healthyDone.compactAfterDays),
            requireLedger: Boolean(document.healthy_done?.require_ledger ?? defaults.healthyDone.requireLedger),
        },
        problemTasks: {
            compressAfterDays: Number(document.problem_tasks?.compress_after_days ?? defaults.problemTasks.compressAfterDays),
            preserveDetailedEvidence: Boolean(
                document.problem_tasks?.preserve_detailed_evidence
                ?? defaults.problemTasks.preserveDetailedEvidence
            )
        },
        purge: {
            requireConfirm: Boolean(document.purge?.require_confirm ?? defaults.purge.requireConfirm)
        },
        dailyMaintenance: {
            enabled: Boolean(document.daily_maintenance?.enabled ?? defaults.dailyMaintenance.enabled),
            maxTasksPerRun: Number(document.daily_maintenance?.max_tasks_per_run ?? defaults.dailyMaintenance.maxTasksPerRun),
            eligibleOlderThanDays: Number(
                document.daily_maintenance?.eligible_older_than_days
                ?? defaults.dailyMaintenance.eligibleOlderThanDays
            ),
            keepLatestTasks: Number(document.daily_maintenance?.keep_latest_tasks ?? defaults.dailyMaintenance.keepLatestTasks),
            dryRun: Boolean(document.daily_maintenance?.dry_run ?? defaults.dailyMaintenance.dryRun)
        }
    };
}
