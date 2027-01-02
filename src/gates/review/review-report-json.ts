/**
 * The one JSON reading of a returned report: surrounding whitespace and a byte order mark, which some shells write,
 * do not matter. The saved bytes and their digests stay as they are. Throws for text that is no JSON.
 */
export function parseReviewReportJson(content: unknown): unknown {
    return JSON.parse(String(content || '').trim()) as unknown;
}
