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
    removedBefore: string;
    explanation: string | null;
}

const HAS_CODE = /[^{};\s]/u;

// An added `name(...) {}` replaced an implementation only when the removed code declared the same name with a body.
function replacesSameImplementation(code: string, removed: string): boolean {
    const arrow = /([\p{L}\p{N}_$]+)\s*[:=]\s*(?:async\s*)?\([^)]*\)\s*=>/u.exec(code);
    const name = arrow?.[1] ?? /([\p{L}\p{N}_$]+)\s*(?:<[^()]*>)?\s*\(/u.exec(code)?.[1];
    if (!name || !HAS_CODE.test(removed)) return false;
    const at = removed.search(new RegExp(`(?<![\\p{L}\\p{N}_$])${name.replace(/\$/gu, '\\$')}(?![\\p{L}\\p{N}_$])`, 'u'));
    if (at < 0) return false;
    const rest = removed.slice(at + name.length);
    if (arrow && !/^\s*[:=]\s*(?:async\s*)?\([^)]*\)\s*=>/u.test(rest)) return false;
    const brace = rest.indexOf('{');
    return brace >= 0 ? /[^\s{}]/u.test(rest.slice(brace + 1)) : /=>/u.test(rest);
}

// Code removed between a kept `{` and `}` belongs to that body only if it never closes an outer block.
function removedInsideBody(removed: string): boolean {
    let depth = 0;
    for (const char of removed) {
        if (char === '{') depth++;
        else if (char === '}' && --depth < 0) return false;
    }
    return HAS_CODE.test(removed);
}

function readHunkLines(hunk: DiffHunk): HunkLine[] {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(hunk.header);
    if (!header) return [];
    let line = Number(header[1]);
    let removedBefore = '';
    let explanation: string | null = null;
    const result: HunkLine[] = [];
    for (const patchLine of hunk.lines) {
        const sign = patchLine[0];
        const source = patchLine.slice(1);
        const text = source.trim();
        const comment = PATTERNS.comment.exec(text);
        if (sign === '-') {
            if (text && comment?.index !== 0) removedBefore += `${text}\n`;
            continue;
        }
        if (sign !== ' ' && sign !== '+') continue;
        const commentText = sign === '+' && comment && !PATTERNS.placeholder.test(text)
            ? redactSecretText(comment[1].replace(/\*\/$/u, '').replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 240)) || null : null;
        const code = comment ? text.slice(0, comment.index).trimEnd() : text;
        const nearbyExplanation = commentText ?? explanation;
        if (code) {
            result.push({ code, indent: source.length - source.trimStart().length, line, added: sign === '+',
                removedBefore, explanation: nearbyExplanation });
            explanation = null;
            removedBefore = '';
        } else {
            explanation = commentText;
        }
        if (sign === '+' && PATTERNS.placeholder.test(text)) {
            result.push({ code: text, indent: source.length - source.trimStart().length, line,
                added: true, removedBefore: '', explanation: nearbyExplanation });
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
                    && ((current.added && PATTERNS.emptyBody.test(current.code)
                        && replacesSameImplementation(current.code, current.removedBefore))
                        || (current.code.endsWith('{') && next?.code === '}' && removedInsideBody(next.removedBefore)))) {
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
