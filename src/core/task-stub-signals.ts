import type { DiffFileBlock, DiffHunk } from '../gate-runtime/scoped-diff';
import { redactSecretText } from './redaction';

const PATTERNS = {
    placeholder: /(?:^|\s)(?:\/\/|#|\/\*+|\*|--)[ \t]*(?:TODO|FIXME)\b/iu,
    unimplemented: /(?:^|\{\s*)(?:(?:throw|raise)\s+(?:(?:new\s+)?[\w.]+\(\s*['"]not implemented\b|[\w.]*(?:NotImplementedError|NotImplementedException)\b)|(?:todo|unimplemented)!\s*\(|(?:panic|fatalError)\s*\(\s*['"](?:TODO|not implemented)\b)/iu,
    functionStart: /^(?!(?:if|else|for|while|switch|catch|with|try|using|synchronized)\b)[^{};]*\([^{};]*\)[^{};]*\{/u,
    emptyBody: /\{\s*\}\s*;?$/u,
    indentedFunction: /^(?:async\s+)?def\s+\w+\s*\(.*\).*:\s*$/u,
    inlinePass: /^(?:async\s+)?def\s+\w+\s*\(.*\).*:\s*pass\s*$/u,
    pass: /^pass\s*$/u,
    comment: /(?:^|\s)(?:\/\/|#|\/\*+|\*|--)[ \t]*(\S.*)$/u
};

export interface TaskStubSignal {
    file: string;
    line: number;
    reason: string;
    explanation: string | null;
}

interface HunkLine {
    code: string;
    indent: number;
    line: number;
    added: boolean;
    removedCodeBefore: boolean;
    explanation: string | null;
}

function readHunkLines(hunk: DiffHunk): HunkLine[] {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(hunk.header);
    if (!header) return [];
    let line = Number(header[1]);
    let removedCodeBefore = false;
    let explanation: string | null = null;
    const result: HunkLine[] = [];
    for (const patchLine of hunk.lines) {
        const sign = patchLine[0];
        const source = patchLine.slice(1);
        const text = source.trim();
        const comment = PATTERNS.comment.exec(text);
        if (sign === '-') {
            removedCodeBefore ||= /[^{};\s]/u.test(text) && comment?.index !== 0;
            continue;
        }
        if (sign !== ' ' && sign !== '+') continue;
        const commentText = sign === '+' && comment && !PATTERNS.placeholder.test(text)
            ? redactSecretText(comment[1].replace(/\*\/$/u, '').replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 240)) || null : null;
        const code = comment ? text.slice(0, comment.index).trimEnd() : text;
        const nearbyExplanation = commentText ?? explanation;
        if (code) {
            result.push({ code, indent: source.length - source.trimStart().length, line, added: sign === '+',
                removedCodeBefore, explanation: nearbyExplanation });
            explanation = null;
            removedCodeBefore = false;
        } else {
            explanation = commentText;
        }
        if (sign === '+' && PATTERNS.placeholder.test(text)) {
            result.push({ code: text, indent: source.length - source.trimStart().length, line,
                added: true, removedCodeBefore: false, explanation: nearbyExplanation });
        }
        line++;
    }
    return result;
}

export function scanTaskStubSignals(blocks: readonly DiffFileBlock[]): TaskStubSignal[] {
    const signals: TaskStubSignal[] = [];
    for (const block of blocks) {
        for (const hunk of block.hunks) {
            const lines = readHunkLines(hunk);
            for (const [index, current] of lines.entries()) {
                const previous = lines[index - 1];
                const next = lines[index + 1];
                let reason: string | null = null;
                if (current.added && PATTERNS.placeholder.test(current.code)) reason = 'TODO or FIXME placeholder';
                else if (current.added && PATTERNS.unimplemented.test(current.code)) reason = 'Not implemented body';
                else if (current.added && (PATTERNS.inlinePass.test(current.code)
                    || (PATTERNS.pass.test(current.code) && previous && current.indent > previous.indent
                        && PATTERNS.indentedFunction.test(previous.code) && (!next || next.indent < current.indent)))) {
                    reason = 'Pass-only body';
                } else if (PATTERNS.functionStart.test(current.code)
                    && ((current.added && current.removedCodeBefore && PATTERNS.emptyBody.test(current.code))
                        || (current.code.endsWith('{') && next?.code === '}' && next.removedCodeBefore))) {
                    reason = 'Empty function body replaced code';
                }
                if (reason) signals.push({ file: block.filePath, line: current.line, reason, explanation: current.explanation });
            }
        }
    }
    return signals;
}

export function formatTaskStubSignal(signal: TaskStubSignal): string {
    const file = /[\p{Cc}]/u.test(signal.file) ? JSON.stringify(signal.file) : signal.file;
    return `${file}:${signal.line} — ${signal.reason}${signal.explanation ? ` (${signal.explanation})` : ''}`;
}
