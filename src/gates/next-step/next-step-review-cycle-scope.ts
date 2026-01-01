import { readInvocationTextFile } from '../../core/invocation-file-observation';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    getReviewLaneScopeSha256,
    normalizeDomainScopeFingerprints,
    type DomainScopeFingerprints
} from '../scope/domain-scope-fingerprints';
import { isPlainRecord } from '../../core/records';
import { resolveReviewExecutionPolicyModeFromPreflight } from '../../core/review-execution-policy';

export type { DomainScopeFingerprints };

function normalizeReviewCycleScopeHash(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

function getTimelineReviewScopeHash(details: Record<string, unknown> | null): string | null {
    return normalizeReviewCycleScopeHash(details?.review_scope_sha256 ?? details?.reviewScopeSha256);
}

function getTimelineCodeScopeHash(details: Record<string, unknown> | null): string | null {
    return normalizeReviewCycleScopeHash(details?.code_scope_sha256 ?? details?.codeScopeSha256);
}

function readCurrentReviewCyclePreflight<T>(
    eventsRoot: string,
    taskId: string,
    read: (preflight: Record<string, unknown>) => T | null
): T | null {
    const preflightPath = path.resolve(eventsRoot, '..', 'reviews', `${taskId}-preflight.json`);
    if (!fs.existsSync(preflightPath) || !fs.statSync(preflightPath).isFile()) {
        return null;
    }
    try {
        return read(JSON.parse(readInvocationTextFile(preflightPath)) as Record<string, unknown>);
    } catch {
        return null;
    }
}

export function readCurrentReviewCyclePreflightFingerprints(
    eventsRoot: string,
    taskId: string
): DomainScopeFingerprints | null {
    return readCurrentReviewCyclePreflight(eventsRoot, taskId, (preflight) => normalizeDomainScopeFingerprints(
        (isPlainRecord(preflight.metrics) ? preflight.metrics : {}).domain_scope_fingerprints
    ));
}

/** The review execution mode frozen in the task preflight, or null without a readable one. */
export function readCurrentReviewCyclePreflightReviewExecutionMode(eventsRoot: string, taskId: string): string | null {
    return readCurrentReviewCyclePreflight(eventsRoot, taskId, (preflight) => resolveReviewExecutionPolicyModeFromPreflight(preflight));
}

export function reviewCycleAttemptMatchesCurrentScope(
    reviewType: string,
    details: Record<string, unknown> | null,
    currentFingerprints: DomainScopeFingerprints | null
): boolean {
    const expectedScopeSha256 = getReviewLaneScopeSha256(reviewType, currentFingerprints);
    if (!expectedScopeSha256) {
        return true;
    }
    const detailFingerprints = normalizeDomainScopeFingerprints(details?.domain_scope_fingerprints);
    const detailScopeSha256 = getReviewLaneScopeSha256(reviewType, detailFingerprints)
        || (reviewType === 'test'
            ? getTimelineReviewScopeHash(details)
            : getTimelineCodeScopeHash(details) || getTimelineReviewScopeHash(details));
    if (!detailScopeSha256) {
        return true;
    }
    return detailScopeSha256 === expectedScopeSha256;
}
