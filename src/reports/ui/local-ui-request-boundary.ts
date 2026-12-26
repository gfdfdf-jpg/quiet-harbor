import type * as http from 'node:http';
import { URL } from 'node:url';
import { isValidActionRequestBoundary } from './actions/http/action-http-common';

export const DEFAULT_UI_HOST = '127.0.0.1';

function headerValue(value: string | string[] | undefined): string {
    return Array.isArray(value) ? value[0] || '' : value || '';
}

function expectedLocalUiOrigin(request: http.IncomingMessage): string | null {
    const localPort = request.socket.localPort;
    if (typeof localPort !== 'number' || !Number.isInteger(localPort) || localPort < 0 || localPort > 65535) {
        return null;
    }
    return new URL(`http://${DEFAULT_UI_HOST}:${localPort}`).origin;
}

export function assertUiPostBoundary(request: http.IncomingMessage, actionToken: string): void {
    if (!isValidActionRequestBoundary(request, { actionToken, trustedOriginHost: DEFAULT_UI_HOST })) {
        throw new Error('Session request rejected by local UI boundary.');
    }
}

export function admitLocalUiRequest(request: http.IncomingMessage): URL {
    const expectedOrigin = expectedLocalUiOrigin(request);
    const fetchSite = request.headers['sec-fetch-site'];
    const hostHeaderCount = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'host').length;
    if (expectedOrigin === null || hostHeaderCount !== 1
        || (request.headers.host !== `${DEFAULT_UI_HOST}:${request.socket.localPort}`
            && !(request.socket.localPort === 80 && request.headers.host === DEFAULT_UI_HOST))
        || (request.headers.origin !== undefined && request.headers.origin !== expectedOrigin)
        || (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none')
        || !request.url?.startsWith('/')) {
        throw new Error('Request rejected by local UI boundary.');
    }
    const parsedUrl = new URL(request.url, expectedOrigin);
    if (parsedUrl.origin !== expectedOrigin) {
        throw new Error('Request rejected by local UI boundary.');
    }
    return parsedUrl;
}

export function localUiBoundaryErrorCode(request: http.IncomingMessage): string {
    if (request.method !== 'POST') return 'local_ui_boundary_rejected';
    const pathname = (request.url || '').split(/[?#]/u, 1)[0];
    if (pathname.startsWith('/api/session/')) return 'session_boundary_rejected';
    if (pathname === '/api/update-availability/check') return 'update_boundary_rejected';
    if (pathname === '/api/ordinary-docs') return 'ordinary_docs_boundary_rejected';
    return 'action_boundary_rejected';
}

function headerOriginMatches(value: string, expectedOrigin: string): boolean {
    try {
        return new URL(value).origin === expectedOrigin;
    } catch {
        return false;
    }
}

export function assertUiFileBoundary(
    request: http.IncomingMessage,
    parsedUrl: URL,
    actionToken: string
): void {
    const expectedOrigin = expectedLocalUiOrigin(request);
    const token = parsedUrl.searchParams.get('action_token') || '';
    const origin = headerValue(request.headers.origin);
    const referer = headerValue(request.headers.referer);
    if (expectedOrigin === null || token !== actionToken) {
        throw new Error('File request rejected by local UI boundary.');
    }
    if (origin && origin !== expectedOrigin) {
        throw new Error('File request rejected by local UI boundary.');
    }
    if (referer && !headerOriginMatches(referer, expectedOrigin)) {
        throw new Error('File request rejected by local UI boundary.');
    }
    if (!origin && !referer) {
        throw new Error('File request rejected by local UI boundary.');
    }
}
