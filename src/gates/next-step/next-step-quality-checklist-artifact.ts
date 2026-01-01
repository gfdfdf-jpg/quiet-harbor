import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { isPlainRecord } from '../../core/records';
import { fileSha256 } from '../shared/helpers';
import { fileExists } from './next-step-review-artifact-files';

export function readJsonRecordOrNull(filePath: string): Record<string, unknown> | null {
    try {
        const parsed = JSON.parse(readInvocationTextFile(filePath));
        return isPlainRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function normalizeChecklistStatus(status: unknown): string {
    return String(status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
}

/** The hash the caller already read, otherwise the hash of the preflight file as it is now. */
export function readExpectedPreflightSha256(preflightPath: string, preflightSha256: string | null): string | null {
    return String(preflightSha256 || '').trim().toLowerCase()
        || (fileExists(preflightPath) ? fileSha256(preflightPath) : '');
}

export function recordedWorkflowConfigSha256(artifact: Record<string, unknown> | null): string | null {
    return typeof artifact?.workflow_config_sha256 === 'string'
        ? artifact.workflow_config_sha256.trim().toLowerCase()
        : null;
}
