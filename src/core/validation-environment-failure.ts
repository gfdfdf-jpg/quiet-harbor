// Use concrete OS diagnostics. Generic assertion failures or a test's own timeout are validation failures.
const ENVIRONMENT_DIAGNOSTIC =
    /\b(?:EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ENOSPC|EDQUOT|EROFS|EIO)\b|\b(?:getaddrinfo ENOTFOUND|no space left on device|disk quota exceeded|read-only file system|no route to host)\b/iu;
const ASSERTION_DIAGNOSTIC = /\b(?:AssertionError|assertion failed)\b/iu;

const TEST_TITLE = /^\s*(?:[✓✔√✕✖✗✘×●]|(?:[>❯]\s*)?\d+\s*\||FAIL\b|(?:not\s+)?ok\s+\d+\b|#\s*Subtest:|PASS(?:ED)?\b)/iu;

export function isValidationEnvironmentFailure(timedOut: unknown, diagnostics: readonly unknown[]): boolean {
    if (timedOut === true) return true;
    const lines: string[] = [];
    let titleStart: number | undefined;
    for (const line of diagnostics) {
        if (typeof line !== 'string' || TEST_TITLE.test(line)) continue;
        // Mocha can wrap a numbered test title across suite names, ending with a colon.
        if (/^\s*\d+\)\s/u.test(line)) {
            titleStart = line.trimEnd().endsWith(':') ? undefined : lines.length;
            continue;
        }
        if (titleStart !== undefined) {
            if (!/^\s/u.test(line) || /^\s*\w*Error:/u.test(line)) titleStart = undefined;
            else if (line.trimEnd().endsWith(':')) {
                lines.length = titleStart;
                titleStart = undefined;
                continue;
            }
        }
        lines.push(line);
    }
    return !lines.some(line => ASSERTION_DIAGNOSTIC.test(line)) && lines.some(line => ENVIRONMENT_DIAGNOSTIC.test(line));
}
