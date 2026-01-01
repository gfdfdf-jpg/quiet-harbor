import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { writeFileAtomically } from '../../core/filesystem';
import type { WorkspaceSnapshot } from './workspace-snapshot-authentication';
import { CACHE_VERSION } from './workspace-snapshot-fingerprint';
import { canonicalJson, hashCanonicalJson, measureBoundedJsonUtf8Bytes } from './workspace-snapshot-json';
import { normalizeRepoCacheKey, type WorkspaceSnapshotCacheParams } from './workspace-snapshot-params';

const CACHE_INTEGRITY_SCHEMA_VERSION = 3;
export const MAX_PERSISTED_CACHE_BYTES = 8 * 1024 * 1024;

export interface WorkspaceSnapshotCacheEntry {
    cache_version: number;
    fingerprint: string;
    snapshot: WorkspaceSnapshot;
    timestamp_utc: string;
    params: Omit<WorkspaceSnapshotCacheParams, 'explicit_changed_files_hash'> & {
        explicit_changed_files_hash: string | null;
    };
    git_state: {
        head_sha: string | null;
        index_mtime_ms: number;
        index_size: number;
    };
    integrity: {
        schema_version: number;
        snapshot_sha256: string;
        params_sha256: string;
        workspace_identity_sha256: string;
        entry_sha256: string;
        entry_hmac_sha256: string;
    };
}

export function buildWorkspaceIdentitySha256(
    repoKey: string,
    fingerprint: string
): string {
    return hashCanonicalJson({
        repo_root: repoKey,
        fingerprint
    });
}

function buildCacheEntrySha256(entry: Omit<WorkspaceSnapshotCacheEntry, 'integrity'>, integrity: {
    snapshot_sha256: string;
    params_sha256: string;
    workspace_identity_sha256: string;
}): string {
    return hashCanonicalJson({
        cache_version: entry.cache_version,
        fingerprint: entry.fingerprint,
        timestamp_utc: entry.timestamp_utc,
        params: entry.params,
        git_state: entry.git_state,
        snapshot_sha256: integrity.snapshot_sha256,
        params_sha256: integrity.params_sha256,
        workspace_identity_sha256: integrity.workspace_identity_sha256
    });
}

function buildCacheEntryHmacSha256(
    entrySha256: string,
    authenticationKey: Buffer
): string {
    return createHmac('sha256', authenticationKey)
        .update(canonicalJson({
            schema_version: CACHE_INTEGRITY_SCHEMA_VERSION,
            entry_sha256: entrySha256
        }), 'utf8')
        .digest('hex');
}

export function sealWorkspaceSnapshotCacheEntry(
    entry: Omit<WorkspaceSnapshotCacheEntry, 'integrity'>,
    authenticationKey: Buffer
): WorkspaceSnapshotCacheEntry {
    const hashes = {
        snapshot_sha256: hashCanonicalJson(entry.snapshot),
        params_sha256: hashCanonicalJson(entry.params),
        workspace_identity_sha256: buildWorkspaceIdentitySha256(
            normalizeRepoCacheKey(entry.params.repo_root),
            entry.fingerprint
        )
    };
    const integrityWithoutHmac = {
        schema_version: CACHE_INTEGRITY_SCHEMA_VERSION,
        ...hashes,
        entry_sha256: buildCacheEntrySha256(entry, hashes)
    };
    return {
        ...entry,
        integrity: {
            ...integrityWithoutHmac,
            entry_hmac_sha256: buildCacheEntryHmacSha256(integrityWithoutHmac.entry_sha256, authenticationKey)
        }
    };
}

function hasValidCacheEntryIntegrity(entry: WorkspaceSnapshotCacheEntry): boolean {
    try {
        const integrity = entry.integrity;
        if (
            !integrity
            || integrity.schema_version !== CACHE_INTEGRITY_SCHEMA_VERSION
            || ![
                integrity.snapshot_sha256,
                integrity.params_sha256,
                integrity.workspace_identity_sha256,
                integrity.entry_sha256,
                integrity.entry_hmac_sha256
            ]
                .every((value) => /^[0-9a-f]{64}$/u.test(String(value || '')))
        ) {
            return false;
        }
        const unsealedEntry: Omit<WorkspaceSnapshotCacheEntry, 'integrity'> = {
            cache_version: entry.cache_version,
            fingerprint: entry.fingerprint,
            snapshot: entry.snapshot,
            timestamp_utc: entry.timestamp_utc,
            params: entry.params,
            git_state: entry.git_state
        };
        return integrity.snapshot_sha256 === hashCanonicalJson(entry.snapshot)
            && integrity.params_sha256 === hashCanonicalJson(entry.params)
            && integrity.workspace_identity_sha256 === buildWorkspaceIdentitySha256(
                normalizeRepoCacheKey(entry.params.repo_root),
                entry.fingerprint
            )
            && integrity.entry_sha256 === buildCacheEntrySha256(unsealedEntry, integrity);
    } catch {
        return false;
    }
}

export function hasValidCacheEntryAuthentication(
    entry: WorkspaceSnapshotCacheEntry,
    authenticationKey: Buffer
): boolean {
    if (!hasValidCacheEntryIntegrity(entry)) return false;
    const expected = Buffer.from(
        buildCacheEntryHmacSha256(entry.integrity.entry_sha256, authenticationKey),
        'hex'
    );
    const actual = Buffer.from(entry.integrity.entry_hmac_sha256, 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Read the persisted snapshot cache from disk.
 * Returns null if the file is missing, corrupt, or schema-incompatible.
 */
export function readSnapshotCacheEnvelope(cachePath: string): WorkspaceSnapshotCacheEntry | null {
    try {
        const resolved = path.resolve(cachePath);
        if (!fs.existsSync(resolved)) return null;
        const descriptor = fs.openSync(resolved, 'r');
        let raw: string;
        try {
            const stat = fs.fstatSync(descriptor);
            if (
                !stat.isFile()
                || !Number.isSafeInteger(stat.size)
                || stat.size < 0
                || stat.size > MAX_PERSISTED_CACHE_BYTES
            ) {
                return null;
            }
            const buffer = Buffer.allocUnsafe(stat.size + 1);
            let bytesRead = 0;
            while (bytesRead < buffer.length) {
                const count = fs.readSync(
                    descriptor,
                    buffer,
                    bytesRead,
                    buffer.length - bytesRead,
                    bytesRead
                );
                if (count === 0) break;
                bytesRead += count;
            }
            if (bytesRead > MAX_PERSISTED_CACHE_BYTES || bytesRead !== stat.size) {
                return null;
            }
            raw = buffer.subarray(0, bytesRead).toString('utf8');
        } finally {
            fs.closeSync(descriptor);
        }
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.cache_version !== CACHE_VERSION) return null;
        if (!/^[0-9a-f]{64}$/u.test(String(parsed.fingerprint || ''))) return null;
        if (!parsed.snapshot || typeof parsed.snapshot !== 'object') return null;
        const snapshot = parsed.snapshot as Record<string, unknown>;
        if (!snapshot.changed_file_stats || typeof snapshot.changed_file_stats !== 'object') return null;
        if (!parsed.params || typeof parsed.params !== 'object') return null;
        if (!parsed.git_state || typeof parsed.git_state !== 'object') return null;
        if (!parsed.integrity || typeof parsed.integrity !== 'object') return null;
        return parsed as unknown as WorkspaceSnapshotCacheEntry;
    } catch {
        return null;
    }
}

export function readSnapshotCache(cachePath: string): WorkspaceSnapshotCacheEntry | null {
    const entry = readSnapshotCacheEnvelope(cachePath);
    return entry && hasValidCacheEntryIntegrity(entry) ? entry : null;
}

/**
 * Write the snapshot cache to disk atomically (write-rename).
 */
export function writeSnapshotCache(cachePath: string, entry: WorkspaceSnapshotCacheEntry): void {
    const resolved = path.resolve(cachePath);
    const measuredByteSize = measureBoundedJsonUtf8Bytes(entry, MAX_PERSISTED_CACHE_BYTES - 1);
    if (measuredByteSize === null) {
        throw new Error(`Workspace snapshot cache exceeds ${MAX_PERSISTED_CACHE_BYTES} bytes.`);
    }
    const serialized = JSON.stringify(entry) + '\n';
    writeFileAtomically(resolved, serialized, { encoding: 'utf8', fsync: false });
}
