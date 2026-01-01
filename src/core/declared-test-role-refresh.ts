import { isPlainRecord } from './records';

/**
 * Marks a classification that only gave files of unchanged content another role, for example because the task declared
 * one of them as a test. It names the classification it refreshed, so that everything Garda already ran or recorded for
 * the same bytes stays valid with its original time.
 */
export interface DeclaredTestRoleRefresh {
    schema_version: 1;
    source_preflight_sha256: string;
    /** The execution identity the runs of the source classification were recorded under. */
    source_semantic_sha256: string;
}

const SHA256 = /^[a-f0-9]{64}$/u;

export function readDeclaredTestRoleRefresh(preflight: unknown): DeclaredTestRoleRefresh | null {
    const value = isPlainRecord(preflight) ? preflight.declared_test_role_refresh : null;
    return isPlainRecord(value) && value.schema_version === 1
        && typeof value.source_preflight_sha256 === 'string' && SHA256.test(value.source_preflight_sha256)
        && typeof value.source_semantic_sha256 === 'string' && SHA256.test(value.source_semantic_sha256)
        ? { schema_version: 1, source_preflight_sha256: value.source_preflight_sha256,
            source_semantic_sha256: value.source_semantic_sha256 } : null;
}
