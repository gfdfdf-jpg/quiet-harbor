import type * as http from 'node:http';
import * as fs from 'node:fs';
import type { URL } from 'node:url';
import { isCanonicalTaskId } from '../../core/task-ids';
import type { UpdateAvailabilityService, UpdateAvailabilityView } from '../../lifecycle/update-availability/update-availability-types';
import {
    buildReportDataContract,
    buildSystemStateReport,
    buildReportTaskDetail,
    readCanonicalActiveQueueRows,
    type ReportDataContract,
    type ReportTaskDetail
} from '../report-data-contract';
import { buildReportSnapshotCacheKey } from '../report-data/report-snapshot-fingerprint';
import type { ReportTaskListRow } from '../report-data/types';
import {
    buildUiActionsPayload,
    buildUiCleanupPayload,
    buildUiProfilePayload,
    buildUiReviewCatalogActionPayload,
    buildUiSettingsPayload,
    handleUiActionRequest,
    handleUiCleanupRunPostRequest,
    handleUiCleanupSettingsPostRequest,
    handleUiCleanupTaskPurgePostRequest,
    handleUiProfilesPostRequest,
    handleUiReviewCatalogPostRequest,
    handleUiSettingRequest,
    handleUiTaskActionRequest,
    type LocalUiServerRuntimeOptions
} from './ui-action-http';
import { sendApiError, sendJson } from './actions/http/action-http-common';
import { resolveSafeRepoFile } from './local-ui-repo-file';
import {
    admitLocalUiRequest,
    assertUiFileBoundary,
    assertUiPostBoundary,
    localUiBoundaryErrorCode
} from './local-ui-request-boundary';
import type { LocalUiSessionController } from './local-ui-session';
import { handleOrdinaryDocsPostRequest } from './ordinary-docs-http';
import { renderLocalUiHtml } from './ui-dashboard-html';
import { readTaskFinalReport } from './task-final-report';
import type { LocalUiLanguage } from './ui-i18n';

export interface LocalUiRequestServices {
    repoRoot: string;
    options: LocalUiServerRuntimeOptions;
    language: LocalUiLanguage;
    session: LocalUiSessionController;
    updates: UpdateAvailabilityService;
    waitForStartupUpdateCheck: () => Promise<unknown>;
}

interface ReportSnapshotCache {
    fingerprint: string | null;
    report: ReportDataContract<ReportTaskListRow> | null;
}

interface MutationRoute {
    handle: typeof handleUiActionRequest;
    error: string;
    code: string;
}

const MUTATION_ROUTES: ReadonlyMap<string, MutationRoute> = new Map([
    ['/api/actions', {
        handle: handleUiActionRequest,
        error: 'Could not process the action request.',
        code: 'invalid_action_request'
    }],
    ['/api/settings', {
        handle: handleUiSettingRequest,
        error: 'Could not process the setting request.',
        code: 'invalid_setting_request'
    }],
    ['/api/profiles', {
        handle: handleUiProfilesPostRequest,
        error: 'Could not process the profile request.',
        code: 'invalid_profile_request'
    }],
    ['/api/review-catalog', {
        handle: handleUiReviewCatalogPostRequest,
        error: 'Could not process the review catalog request.',
        code: 'invalid_review_catalog_request'
    }],
    ['/api/ordinary-docs', {
        handle: handleOrdinaryDocsPostRequest,
        error: 'Could not process the ordinary docs request.',
        code: 'invalid_ordinary_docs_request'
    }],
    ['/api/cleanup-settings', {
        handle: handleUiCleanupSettingsPostRequest,
        error: 'Could not process the cleanup settings request.',
        code: 'invalid_cleanup_settings_request'
    }],
    ['/api/cleanup-run', {
        handle: handleUiCleanupRunPostRequest,
        error: 'Could not process the cleanup run request.',
        code: 'invalid_cleanup_run_request'
    }],
    ['/api/cleanup-task-purge', {
        handle: handleUiCleanupTaskPurgePostRequest,
        error: 'Could not process the cleanup task purge request.',
        code: 'invalid_cleanup_task_purge_request'
    }]
]);

function sendHtml(response: http.ServerResponse, html: string): void {
    response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store'
    });
    response.end(html);
}

function sendText(response: http.ServerResponse, statusCode: number, body: string): void {
    response.writeHead(statusCode, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store'
    });
    response.end(body);
}

function sendRequestError(
    response: http.ServerResponse,
    requestPath: string | undefined,
    statusCode: number,
    error: string,
    code: string
): void {
    if (requestPath?.startsWith('/api/')) {
        sendApiError(response, statusCode, error, code);
    } else {
        sendText(response, statusCode, error);
    }
}

function sendUpdateAvailability(response: http.ServerResponse, view: Promise<UpdateAvailabilityView>): void {
    void view.then(result => sendJson(response, 200, result)).catch(() => {
        sendJson(response, 200, { status: 'unavailable', currentVersion: null, latestVersion: null, updateCommand: null });
    });
}

function getCachedReport(repoRoot: string, cache: ReportSnapshotCache): ReportDataContract<ReportTaskListRow> {
    const fingerprint = buildReportSnapshotCacheKey(repoRoot);
    if (fingerprint !== null && cache.report && cache.fingerprint === fingerprint) {
        return cache.report;
    }
    const report = buildReportDataContract({ repoRoot, taskListOnly: true });
    cache.fingerprint = fingerprint;
    cache.report = report;
    return report;
}

function findTask(repoRoot: string, taskId: string): boolean {
    return readCanonicalActiveQueueRows(repoRoot).rows.some((row) => row.task_id === taskId);
}

function decodeTaskIdSegment(segment: string): string | null {
    try {
        return decodeURIComponent(segment);
    } catch (error) {
        if (error instanceof URIError) {
            return null;
        }
        throw error;
    }
}

function resolveRequestedTaskId(response: http.ServerResponse, repoRoot: string, segment: string): string | null {
    const taskId = decodeTaskIdSegment(segment);
    if (taskId === null || !isCanonicalTaskId(taskId)) {
        sendApiError(response, 400, 'Invalid task id.', 'invalid_task_id');
        return null;
    }
    if (!findTask(repoRoot, taskId)) {
        sendApiError(response, 404, 'Task not found.', 'task_not_found');
        return null;
    }
    return taskId;
}

function handleUpdateCheckRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    actionToken: string,
    updates: UpdateAvailabilityService
): void {
    try {
        assertUiPostBoundary(request, actionToken);
        request.resume();
    } catch {
        sendApiError(response, 403, 'Update check rejected by local UI boundary.', 'update_boundary_rejected');
        return;
    }
    sendUpdateAvailability(response, updates.check({ manual: true }));
}

function handleSessionPostRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    actionToken: string,
    updateSession: () => unknown
): void {
    try {
        assertUiPostBoundary(request, actionToken);
        sendJson(response, 200, updateSession());
    } catch {
        sendApiError(response, 403, 'Request rejected by local UI boundary.', 'session_boundary_rejected');
    }
}

function handleTaskActionPostRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    repoRoot: string,
    options: LocalUiServerRuntimeOptions,
    taskIdSegment: string
): void {
    if (!options.actionsEnabled) {
        sendApiError(response, 403, 'UI actions are disabled. Restart with --actions to enable allow-listed commands.', 'actions_disabled');
        return;
    }
    try {
        assertUiPostBoundary(request, options.actionToken);
    } catch {
        sendApiError(response, 403, 'UI action request failed origin, token, or content-type validation.', 'action_boundary_rejected');
        return;
    }
    const taskId = resolveRequestedTaskId(response, repoRoot, taskIdSegment);
    if (taskId === null) {
        return;
    }
    handleUiTaskActionRequest(request, response, repoRoot, taskId, options).catch(() => {
        sendApiError(response, 400, 'Could not process the task action request.', 'invalid_task_action_request');
    });
}

/** Returns false when no POST route owns the path. */
function handlePostRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    pathname: string,
    { repoRoot, options, session, updates }: LocalUiRequestServices
): boolean {
    if (pathname === '/api/update-availability/check') {
        handleUpdateCheckRequest(request, response, options.actionToken, updates);
        return true;
    }
    if (pathname === '/api/session/activity') {
        handleSessionPostRequest(request, response, options.actionToken, session.recordActivity);
        return true;
    }
    if (pathname === '/api/session/shutdown') {
        handleSessionPostRequest(request, response, options.actionToken, session.requestShutdown);
        return true;
    }
    const mutation = MUTATION_ROUTES.get(pathname);
    if (mutation) {
        mutation.handle(request, response, repoRoot, options).catch(() => {
            sendApiError(response, 400, mutation.error, mutation.code);
        });
        return true;
    }
    const taskActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/actions$/u);
    if (taskActionMatch) {
        handleTaskActionPostRequest(request, response, repoRoot, options, taskActionMatch[1]);
        return true;
    }
    return false;
}

function handleFilePreviewRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    parsedUrl: URL,
    repoRoot: string,
    actionToken: string
): void {
    try {
        assertUiFileBoundary(request, parsedUrl, actionToken);
    } catch {
        sendText(response, 403, 'Request rejected by local UI boundary.');
        return;
    }
    try {
        const filePath = resolveSafeRepoFile(repoRoot, parsedUrl.searchParams.get('path'));
        sendText(response, 200, fs.readFileSync(filePath, 'utf8'));
    } catch {
        sendText(response, 404, 'Requested file is unavailable.');
    }
}

function handleTaskReadRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    parsedUrl: URL,
    repoRoot: string,
    actionToken: string
): void {
    const detailMatch = parsedUrl.pathname.match(/^\/api\/tasks\/([^/]+)\/(detail|final-report)$/u);
    if (!detailMatch) {
        sendRequestError(response, parsedUrl.pathname, 404, 'Not found.', 'not_found');
        return;
    }
    const isFinalReport = detailMatch[2] === 'final-report';
    if (isFinalReport) {
        try {
            assertUiFileBoundary(request, parsedUrl, actionToken);
        } catch {
            sendApiError(response, 403, 'Request rejected by local UI boundary.', 'invalid_file_request');
            return;
        }
    }
    const taskId = resolveRequestedTaskId(response, repoRoot, detailMatch[1]);
    if (taskId === null) {
        return;
    }
    const detail: ReportTaskDetail = buildReportTaskDetail({ repoRoot, taskId });
    sendJson(response, 200, isFinalReport
        ? readTaskFinalReport({ repoRoot, taskId, reference: detail.progress?.final_report })
        : detail);
}

function handleGetRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    parsedUrl: URL,
    services: LocalUiRequestServices,
    reportCache: ReportSnapshotCache
): void {
    const { repoRoot, options, updates } = services;
    switch (parsedUrl.pathname) {
        case '/':
            sendHtml(response, renderLocalUiHtml(options.actionsEnabled, options.actionToken, services.language));
            return;
        case '/api/update-availability':
            sendUpdateAvailability(response, services.waitForStartupUpdateCheck()
                .then(() => updates.snapshotAsync ? updates.snapshotAsync() : updates.snapshot()));
            return;
        case '/files':
            handleFilePreviewRequest(request, response, parsedUrl, repoRoot, options.actionToken);
            return;
        case '/api/session':
            sendJson(response, 200, services.session.snapshot());
            return;
        case '/api/report':
            sendJson(response, 200, getCachedReport(repoRoot, reportCache));
            return;
        case '/api/report/system-state': {
            const report = getCachedReport(repoRoot, reportCache);
            sendJson(response, 200, buildSystemStateReport({
                repoRoot,
                generatedAtUtc: new Date().toISOString(),
                tasks: report.tasks_tab.rows,
                workflowTab: report.workflow_config_tab,
                initTab: report.init_settings_tab,
                projectMemoryTab: report.project_memory_tab
            }));
            return;
        }
        case '/api/actions':
            sendJson(response, 200, buildUiActionsPayload(repoRoot, options.actionsEnabled));
            return;
        case '/api/settings':
            sendJson(response, 200, buildUiSettingsPayload(repoRoot, options.actionsEnabled));
            return;
        case '/api/profiles':
            sendJson(response, 200, buildUiProfilePayload(repoRoot, options.actionsEnabled));
            return;
        case '/api/review-catalog':
            sendJson(response, 200, buildUiReviewCatalogActionPayload(
                repoRoot,
                options.actionsEnabled,
                parsedUrl.searchParams.get('profile')
            ));
            return;
        case '/api/cleanup-settings':
            sendJson(response, 200, buildUiCleanupPayload(repoRoot, options.actionsEnabled));
            return;
        default:
            handleTaskReadRequest(request, response, parsedUrl, repoRoot, options.actionToken);
    }
}

export function createLocalUiRequestHandler(services: LocalUiRequestServices): http.RequestListener {
    const reportCache: ReportSnapshotCache = {
        fingerprint: null,
        report: null
    };
    const handleRequest = (request: http.IncomingMessage, response: http.ServerResponse): void => {
        response.setHeader('x-content-type-options', 'nosniff');
        response.setHeader('x-frame-options', 'DENY');
        response.setHeader('content-security-policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
        response.setHeader('cross-origin-resource-policy', 'same-origin');
        response.setHeader('referrer-policy', 'same-origin');
        let parsedUrl: URL;
        try {
            parsedUrl = admitLocalUiRequest(request);
        } catch {
            sendRequestError(response, request.url, 403, 'Request rejected by local UI boundary.', localUiBoundaryErrorCode(request));
            return;
        }
        if (request.method === 'POST' && handlePostRequest(request, response, parsedUrl.pathname, services)) {
            return;
        }
        if (request.method !== 'GET') {
            sendRequestError(response, parsedUrl.pathname, 405, 'Only GET is supported.', 'method_not_allowed');
            return;
        }
        handleGetRequest(request, response, parsedUrl, services, reportCache);
    };
    return (request, response) => {
        // A failing request (for example unreadable runtime state) must not terminate the whole UI process.
        try {
            handleRequest(request, response);
        } catch {
            if (response.headersSent) {
                response.destroy();
            } else {
                sendRequestError(response, request.url, 500, 'Local UI could not read workspace state. Run garda status or garda repair inspect.', 'internal_error');
            }
        }
    };
}
