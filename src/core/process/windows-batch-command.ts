import * as fs from 'node:fs';
import * as path from 'node:path';
import { WINDOWS_SYSTEM32_ROOT } from './windows-process-tree';

const WINDOWS_BATCH_FILE_PATTERN = /\.(?:cmd|bat)$/i;
const WINDOWS_BATCH_UNSAFE_LITERAL_PATTERN = /[\0\r\n%!"]/u;
const WINDOWS_BATCH_QUOTED_TOKEN_PATTERN = /[ \t"&|<>()^]/u;

function quoteWindowsBatchArgument(argument: string): string {
    const text = String(argument ?? '');
    let escaped = '"';
    let backslashCount = 0;
    for (const character of text) {
        if (character === '\\') {
            backslashCount += 1;
            continue;
        }
        if (character === '"') {
            escaped += '\\'.repeat(backslashCount * 2 + 1);
            escaped += '"';
            backslashCount = 0;
            continue;
        }
        if (backslashCount > 0) {
            escaped += '\\'.repeat(backslashCount);
            backslashCount = 0;
        }
        escaped += character;
    }
    if (backslashCount > 0) {
        escaped += '\\'.repeat(backslashCount * 2);
    }
    escaped += '"';
    return escaped;
}

function formatWindowsBatchToken(argument: string, alwaysQuote = false): string {
    const text = String(argument ?? '');
    if (!alwaysQuote && text && !WINDOWS_BATCH_QUOTED_TOKEN_PATTERN.test(text)) {
        return text;
    }
    return quoteWindowsBatchArgument(text);
}

function assertSafeWindowsBatchLiteral(value: string, label: string): void {
    if (!value) {
        throw new Error(`${label} must not be empty.`);
    }
    if (WINDOWS_BATCH_UNSAFE_LITERAL_PATTERN.test(value)) {
        throw new Error(
            `${label} contains cmd.exe expansion, delayed expansion, quote, or control characters (` +
            'percent signs, exclamation marks, quotes, CR, or LF) that are not allowed for Windows batch execution without a proven escaping strategy.'
        );
    }
}

export function assertBatchCommandToken(commandToken: string, label: string, requireAbsolute = false): string {
    const normalized = String(commandToken || '').trim();
    if (!normalized) {
        throw new Error(`${label} must not be empty.`);
    }
    if (requireAbsolute && !path.isAbsolute(normalized)) {
        throw new Error(`Windows batch execution requires an absolute executable path. Received: ${commandToken}`);
    }
    if (!WINDOWS_BATCH_FILE_PATTERN.test(normalized)) {
        throw new Error(
            `spawnShellCommand is restricted to Windows .cmd/.bat execution. Received: ${commandToken}`
        );
    }
    assertSafeWindowsBatchLiteral(normalized, label);
    return normalized;
}

export function getWindowsCommandProcessor(): string {
    const configuredProcessor = process.env.ComSpec?.trim();
    const processorPath = configuredProcessor || path.join(WINDOWS_SYSTEM32_ROOT, 'cmd.exe');
    const normalizedProcessorPath = path.win32.normalize(processorPath);
    const processorRoot = path.win32.parse(normalizedProcessorPath).root;
    if (!path.win32.isAbsolute(normalizedProcessorPath) || processorRoot === path.win32.sep) {
        throw new Error('Windows command processor must use a fully qualified absolute path.');
    }
    try {
        const resolvedProcessor = fs.realpathSync.native(normalizedProcessorPath);
        if (!fs.statSync(resolvedProcessor).isFile()) {
            throw new Error('Windows command processor must be a regular file.');
        }
        return resolvedProcessor;
    } catch (error) {
        throw new Error(`Cannot resolve Windows command processor as a regular file: ${processorPath}`, {
            cause: error
        });
    }
}

export function buildWindowsBatchCommandLine(executablePath: string, args: readonly string[] = []): string {
    const batchCommandToken = assertBatchCommandToken(executablePath, 'Batch command token');
    const commandParts = [formatWindowsBatchToken(batchCommandToken, true)];
    for (let index = 0; index < args.length; index += 1) {
        const argument = String(args[index] ?? '');
        assertSafeWindowsBatchLiteral(argument, `Batch argument #${index + 1}`);
        commandParts.push(formatWindowsBatchToken(argument));
    }
    // /s /c strips this outer quote pair. Invoke the batch file directly:
    // CALL adds another expansion pass and doubles quoted carets before batch entry.
    return `"${commandParts.join(' ')}"`;
}
