import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringSha256 } from '../../gate-runtime/hash';
import { writeArtifactFileAtomically } from '../../gate-runtime/review-artifacts';
import { normalizePath } from '../shared/helpers';
import type { GitDiffSummary } from './review-context-diff';

export function resolveSharedScopedDiffSummaryPath(preflightPath: string): string {
    const directory = path.dirname(preflightPath);
    const fileName = path.basename(preflightPath);
    const baseName = fileName.endsWith('-preflight.json')
        ? fileName.slice(0, -'-preflight.json'.length)
        : fileName.replace(/\.json$/i, '');
    return path.join(directory, `${baseName}-scoped-diff-summary.json`);
}

export function buildPreflightStagedBaselineTrustFingerprint(preflight: Record<string, unknown>): string | null {
    const triggers = preflight.triggers && typeof preflight.triggers === 'object' && !Array.isArray(preflight.triggers)
        ? preflight.triggers as Record<string, unknown>
        : null;
    if (!triggers) {
        return null;
    }
    const status = String(triggers.dirty_workspace_staged_baseline_trust_status || '').trim().toUpperCase();
    const inputSha256 = String(triggers.dirty_workspace_staged_baseline_trust_input_sha256 || '').trim().toLowerCase();
    const violations = Array.isArray(triggers.dirty_workspace_staged_baseline_trust_violations)
        ? triggers.dirty_workspace_staged_baseline_trust_violations.map((entry) => String(entry || '')).filter(Boolean)
        : [];
    if (!status && !inputSha256 && violations.length === 0) {
        return null;
    }
    return stringSha256(JSON.stringify({
        schema_version: 1,
        status,
        input_sha256: /^[0-9a-f]{64}$/u.test(inputSha256) ? inputSha256 : null,
        violations
    })) || null;
}

function normalizeCachedGitDiffSummary(value: unknown, cachePath: string): GitDiffSummary | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    return {
        stat: typeof record.stat === 'string' ? record.stat : null,
        diff: typeof record.diff === 'string' ? record.diff : null,
        diff_truncated: record.diff_truncated === true,
        diff_char_count: typeof record.diff_char_count === 'number' ? record.diff_char_count : 0,
        command_status: typeof record.command_status === 'number' ? record.command_status : null,
        source: typeof record.source === 'string' ? record.source : 'cache',
        error: typeof record.error === 'string' ? record.error : null,
        cache_path: normalizePath(cachePath),
        cached: true
    };
}

export function readCachedGitDiffSummary(cachePath: string, cacheKey: string): GitDiffSummary | null {
    try {
        if (!fs.existsSync(cachePath) || !fs.statSync(cachePath).isFile()) {
            return null;
        }
        const document = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, unknown>;
        if (document.schema_version !== 2 || document.cache_key !== cacheKey) {
            return null;
        }
        return normalizeCachedGitDiffSummary(document.summary, cachePath);
    } catch {
        return null;
    }
}

export function writeCachedGitDiffSummary(cachePath: string, cacheKey: string, preflightSha256: string | null, summary: GitDiffSummary): void {
    try {
        writeArtifactFileAtomically(cachePath, JSON.stringify({
            schema_version: 2,
            cache_key: cacheKey,
            preflight_sha256: preflightSha256,
            summary: {
                stat: summary.stat,
                diff: summary.diff,
                diff_truncated: summary.diff_truncated,
                diff_char_count: summary.diff_char_count,
                command_status: summary.command_status,
                source: summary.source,
                error: summary.error
            }
        }, null, 2) + '\n');
    } catch {
        // Cache writes are opportunistic; review context generation still returns the freshly computed diff.
    }
}
