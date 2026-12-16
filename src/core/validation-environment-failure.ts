// Use concrete OS diagnostics. Generic assertion failures or a test's own timeout are validation failures.
const ENVIRONMENT_DIAGNOSTIC =
    /\b(?:EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ENOSPC|EDQUOT|EROFS|EIO)\b|\b(?:getaddrinfo ENOTFOUND|no space left on device|disk quota exceeded|read-only file system|no route to host)\b/iu;
const ASSERTION_DIAGNOSTIC = /\b(?:AssertionError|assertion failed)\b/iu;

export function isValidationEnvironmentFailure(timedOut: unknown, diagnostics: readonly unknown[]): boolean {
    return timedOut === true || diagnostics.some(line => typeof line === 'string'
        && !ASSERTION_DIAGNOSTIC.test(line) && ENVIRONMENT_DIAGNOSTIC.test(line));
}
