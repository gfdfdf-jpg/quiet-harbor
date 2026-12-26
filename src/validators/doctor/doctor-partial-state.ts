import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    getLifecycleOperationLockPath,
    readUninstallSentinel,
    readUpdateSentinel,
    type UninstallSentinelMetadata,
    type UpdateSentinelMetadata
} from '../../lifecycle/common';
import { getBundlePath } from '../workspace-layout';

export interface PartialStateEvidence {
    passed: boolean;
    update_sentinel: UpdateSentinelMetadata | null;
    uninstall_sentinel: UninstallSentinelMetadata | null;
    update_sentinel_state?: 'missing' | 'present' | 'unknown';
    uninstall_sentinel_state?: 'missing' | 'present' | 'unknown';
    lifecycle_lock_exists: boolean;
    lifecycle_lock_owner: Record<string, unknown> | null;
    violations: string[];
}

function collectSentinelEvidence<T>(read: () => T | null, label: string, violations: string[]): {
    metadata: T | null;
    state: 'missing' | 'present' | 'unknown';
} {
    try {
        const metadata = read();
        return { metadata, state: metadata === null ? 'missing' : 'present' };
    } catch {
        violations.push(
            `Lifecycle state unknown: ${label} sentinel cannot be safely read. ` +
            'Preserve it and inspect its contents and filesystem access before explicit recovery.'
        );
        return { metadata: null, state: 'unknown' };
    }
}

export function checkPartialState(targetRoot: string): PartialStateEvidence {
    const bundlePath = getBundlePath(targetRoot);
    const violations: string[] = [];

    const updateEvidence = collectSentinelEvidence(() => readUpdateSentinel(bundlePath), 'update', violations);
    const updateSentinel = updateEvidence.metadata;
    if (updateSentinel) {
        const fromVer = updateSentinel.fromVersion || 'unknown';
        const toVer = updateSentinel.toVersion || 'unknown';
        const started = updateSentinel.startedAt || 'unknown';
        violations.push(
            'Interrupted update detected (from ' + fromVer + ' to ' + toVer +
            ', started ' + started + '). Run update or rollback to recover.'
        );
    }

    const uninstallEvidence = collectSentinelEvidence(() => readUninstallSentinel(targetRoot), 'uninstall', violations);
    const uninstallSentinel = uninstallEvidence.metadata;
    if (uninstallSentinel) {
        const operation = uninstallSentinel.operation || 'uninstall';
        const started = uninstallSentinel.startedAt || 'unknown';
        violations.push(
            'Interrupted ' + operation + ' detected (started ' + started +
            '). Re-run uninstall or setup to recover.'
        );
    }

    const lockPath = getLifecycleOperationLockPath(targetRoot);
    const lockExists = fs.existsSync(lockPath);
    let lockOwner: Record<string, unknown> | null = null;
    if (lockExists) {
        const ownerPath = path.join(lockPath, 'owner.json');
        try {
            if (fs.existsSync(ownerPath)) {
                lockOwner = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as Record<string, unknown>;
            }
        } catch {
            // corrupt metadata is itself a partial-state signal
        }
        violations.push(
            'Lifecycle operation lock exists at ' + lockPath.replace(/\\/g, '/') +
            '. Another operation may be in progress, or a previous operation was interrupted.'
        );
    }

    return {
        passed: violations.length === 0,
        update_sentinel: updateSentinel,
        uninstall_sentinel: uninstallSentinel,
        update_sentinel_state: updateEvidence.state,
        uninstall_sentinel_state: uninstallEvidence.state,
        lifecycle_lock_exists: lockExists,
        lifecycle_lock_owner: lockOwner,
        violations
    };
}
