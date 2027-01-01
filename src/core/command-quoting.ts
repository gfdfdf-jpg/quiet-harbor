export function quoteCommandValue(value: string): string {
    const text = String(value);
    if (/["$`]/.test(text)) {
        if (process.platform === 'win32') {
            return `'${text.replace(/'/g, "''")}'`;
        }
        return `'${text.replace(/'/g, "'\\''")}'`;
    }
    return `"${text.replace(/\\/g, '\\\\')}"`;
}

/**
 * The read-only fallback and correction checks use the bound review context, including non-default paths.
 */
export function buildReviewerSelfCheckCommand(cliPrefix: string, taskId: string, reviewType: string, reviewContextPath: string | null): string {
    const quote = (value: string) => quoteCommandValue(value.replace(/\\/g, '/'));
    return `${cliPrefix} gate record-review-result --check-only --task-id ${quote(taskId)} --review-type ${quote(reviewType)}`
        + (reviewContextPath ? ` --review-context-path ${quote(reviewContextPath)}` : '');
}
