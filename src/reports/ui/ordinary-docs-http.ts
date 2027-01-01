import type * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    ORDINARY_DOC_PATHS_CONFIG_KEY,
    normalizeOrdinaryDocPathPattern
} from '../../core/ordinary-doc-paths';
import { joinOrchestratorPath, toPosix } from '../../gates/shared/helpers';
import { appendUiActionAudit } from './actions/action-common';
import { sendApiError, sendJson, type LocalUiServerRuntimeOptions } from './actions/http/action-http-common';
import { resolveSafeRepoFile } from './local-ui-repo-file';
import { assertUiPostBoundary } from './local-ui-request-boundary';

const ORDINARY_DOCS_CONFIRMATION_PHRASE = 'APPLY ORDINARY DOCS';
const REQUIRED_CONFIRMATION = {
    requires_confirmation: true,
    confirmation_phrase: ORDINARY_DOCS_CONFIRMATION_PHRASE
};

function getPathsConfigPath(repoRoot: string): string {
    return joinOrchestratorPath(path.resolve(repoRoot), path.join('live', 'config', 'paths.json'));
}

function readPathsConfig(pathsConfigPath: string): Record<string, unknown> {
    const parsed = JSON.parse(fs.readFileSync(pathsConfigPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('paths.json root must be an object.');
    }
    return parsed as Record<string, unknown>;
}

function normalizeExistingOrdinaryDocPaths(config: Record<string, unknown>): string[] {
    const rawPaths = config[ORDINARY_DOC_PATHS_CONFIG_KEY];
    return Array.isArray(rawPaths)
        ? rawPaths
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .map((entry) => normalizeOrdinaryDocPathPattern(entry, `paths.${ORDINARY_DOC_PATHS_CONFIG_KEY}`))
        : [];
}

function assertLiteralExistingOrdinaryDoc(repoRoot: string, normalizedPath: string): void {
    if (/[*?]/u.test(normalizedPath)) {
        throw new Error('Add one concrete document path, not a glob pattern.');
    }
    resolveSafeRepoFile(repoRoot, normalizedPath);
}

function writeOrdinaryDocPaths(pathsConfigPath: string, config: Record<string, unknown>, paths: string[]): void {
    fs.writeFileSync(pathsConfigPath, `${JSON.stringify({
        ...config,
        [ORDINARY_DOC_PATHS_CONFIG_KEY]: paths
    }, null, 2)}\n`, 'utf8');
}

function readOrdinaryDocsPayload(request: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
        let raw = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => {
            raw += chunk;
            if (raw.length > 8192) {
                reject(new Error('Request body is too large.'));
                request.destroy();
            }
        });
        request.on('error', reject);
        request.on('end', () => {
            try {
                const parsed = raw.trim() ? JSON.parse(raw) as unknown : {};
                resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {});
            } catch {
                reject(new Error('Request body must be valid JSON.'));
            }
        });
    });
}

export async function handleOrdinaryDocsPostRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    repoRoot: string,
    options: LocalUiServerRuntimeOptions
): Promise<void> {
    if (!options.actionsEnabled) {
        sendApiError(response, 403, 'Ordinary document edits are disabled. Restart with --actions to enable guarded edits.', 'ordinary_docs_disabled');
        return;
    }
    try {
        assertUiPostBoundary(request, options.actionToken);
    } catch {
        sendApiError(response, 403, 'Request rejected by local UI boundary.', 'ordinary_docs_boundary_rejected');
        return;
    }
    const payload = await readOrdinaryDocsPayload(request);
    const operation = payload.operation === 'remove' ? 'remove' : 'add';
    const mode = payload.mode === 'execute' ? 'execute' : 'preview';
    const normalizedPath = normalizeOrdinaryDocPathPattern(payload.path, `paths.${ORDINARY_DOC_PATHS_CONFIG_KEY}`);
    if (operation === 'add') {
        assertLiteralExistingOrdinaryDoc(repoRoot, normalizedPath);
    }
    const pathsConfigPath = getPathsConfigPath(repoRoot);
    const config = readPathsConfig(pathsConfigPath);
    const currentPaths = normalizeExistingOrdinaryDocPaths(config);
    const normalizedKey = normalizedPath.toLowerCase();
    const proposedPaths = operation === 'add'
        ? currentPaths.some((entry) => entry.toLowerCase() === normalizedKey) ? currentPaths : [...currentPaths, normalizedPath]
        : currentPaths.filter((entry) => entry.toLowerCase() !== normalizedKey);
    const command = `${operation} ${normalizedPath} in ${toPosix(path.relative(path.resolve(repoRoot), pathsConfigPath)) || pathsConfigPath}`;
    const auditAndRespond = (statusCode: number, status: string, confirmation: Partial<typeof REQUIRED_CONFIRMATION>): void => {
        const auditPath = appendUiActionAudit(repoRoot, {
            timestamp_utc: new Date().toISOString(),
            action_id: `ordinary-docs:${operation}`,
            mode,
            status,
            command
        });
        sendJson(response, statusCode, {
            operation,
            path: normalizedPath,
            mode,
            status,
            current_paths: currentPaths,
            proposed_paths: proposedPaths,
            command,
            ...confirmation,
            audit_path: auditPath
        });
    };
    if (mode === 'preview') {
        auditAndRespond(200, 'previewed', REQUIRED_CONFIRMATION);
        return;
    }
    if (payload.confirmation !== ORDINARY_DOCS_CONFIRMATION_PHRASE) {
        auditAndRespond(409, 'confirmation_required', REQUIRED_CONFIRMATION);
        return;
    }
    writeOrdinaryDocPaths(pathsConfigPath, config, proposedPaths);
    auditAndRespond(200, 'executed', {});
}
