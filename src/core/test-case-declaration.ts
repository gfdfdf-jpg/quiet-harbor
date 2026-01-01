import { maskTestEvidenceRegexLiterals } from './test-evidence-lexing';

const ENABLED_SUITE_CALLS = new Set(['describe', 'describe.only', 'suite', 'suite.only', 'context', 'context.only']);
const UNSAFE_BLOCK_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'function', 'do']);
const ASSERTION_IDENTIFIERS = new Set(['assert', 'expect', 'should']);

/**
 * Returns the last index of the comment or quoted literal that starts at `start`, or null for code.
 * An unterminated one ends past the source.
 */
function findNonCodeEnd(source: string, start: number, quoteEndsAtLineBreak = false): number | null {
    const character = source[start];
    if (character === '/' && source[start + 1] === '/') {
        const lineBreak = source.indexOf('\n', start + 2);
        return lineBreak < 0 ? source.length : lineBreak;
    }
    if (character === '/' && source[start + 1] === '*') {
        const terminator = source.indexOf('*/', start + 2);
        return terminator < 0 ? source.length : terminator + 1;
    }
    if (character !== "'" && character !== '"' && character !== '`') return null;
    const endsAtLineBreak = quoteEndsAtLineBreak && character !== '`';
    let cursor = start + 1;
    while (cursor < source.length && source[cursor] !== character && !(endsAtLineBreak && source[cursor] === '\n')) {
        cursor += source[cursor] === '\\' ? 2 : 1;
    }
    return cursor;
}

function skipWhitespace(source: string, start: number): number {
    let cursor = start;
    while (/\s/u.test(source[cursor] || '')) cursor += 1;
    return cursor;
}

function skipInlineWhitespace(source: string, start: number): number {
    let cursor = start;
    while (source[cursor] === ' ' || source[cursor] === '\t') cursor += 1;
    return cursor;
}

function findIdentifierEnd(source: string, start: number): number {
    let cursor = start;
    while (/[\w$]/u.test(source[cursor] || '')) cursor += 1;
    return cursor;
}

function readCallNameBeforeParenthesis(source: string, openParenthesisIndex: number): string | null {
    let cursor = openParenthesisIndex - 1;
    while (/\s/u.test(source[cursor] || '')) cursor -= 1;
    const segments: string[] = [];
    while (cursor >= 0) {
        const segmentEnd = cursor + 1;
        while (/[\w$]/u.test(source[cursor] || '')) cursor -= 1;
        if (segmentEnd === cursor + 1) break;
        segments.unshift(source.slice(cursor + 1, segmentEnd));
        while (/\s/u.test(source[cursor] || '')) cursor -= 1;
        if (source[cursor] !== '.') break;
        cursor -= 1;
        while (/\s/u.test(source[cursor] || '')) cursor -= 1;
    }
    return segments.length > 0 ? segments.join('.') : null;
}

/** Looks for a direct assertion statement outside conditional control flow and nested callbacks. */
function hasAssertionSignal(source: string, startIndex: number, endIndex: number): boolean {
    const unsafeBlockStack: boolean[] = [];
    let parenthesisDepth = 0;
    let bracketDepth = 0;
    let statementStart = true;
    let awaitPrefix = false;
    let pendingUnsafeBlock = false;
    for (let cursor = startIndex; cursor < endIndex; cursor += 1) {
        const nonCodeEnd = findNonCodeEnd(source, cursor);
        if (nonCodeEnd !== null) {
            cursor = nonCodeEnd;
            continue;
        }
        const character = source[cursor];
        const atStatementLevel = parenthesisDepth === 0 && bracketDepth === 0;
        if (character === '{' || character === '}') {
            if (character === '{') {
                unsafeBlockStack.push(pendingUnsafeBlock);
                pendingUnsafeBlock = false;
            } else {
                unsafeBlockStack.pop();
            }
            statementStart = true;
            awaitPrefix = false;
        } else if (character === '(') {
            parenthesisDepth += 1;
        } else if (character === ')') {
            parenthesisDepth = Math.max(0, parenthesisDepth - 1);
        } else if (character === '[') {
            bracketDepth += 1;
        } else if (character === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (character === '=' && source[cursor + 1] === '>') {
            pendingUnsafeBlock = true;
            statementStart = false;
            cursor += 1;
        } else if (atStatementLevel && character === ';') {
            statementStart = true;
            awaitPrefix = false;
            pendingUnsafeBlock = false;
        } else if (/[A-Za-z_$]/u.test(character)) {
            const identifierEnd = findIdentifierEnd(source, cursor + 1);
            const identifier = source.slice(cursor, identifierEnd);
            cursor = identifierEnd - 1;
            if (!atStatementLevel) continue;
            if (UNSAFE_BLOCK_KEYWORDS.has(identifier)) pendingUnsafeBlock = true;
            const inUnsafeBlock = unsafeBlockStack.includes(true);
            // An unconditional exit leaves every later assertion of this body unreachable.
            if (!inUnsafeBlock && statementStart && (identifier === 'return' || identifier === 'throw')) return false;
            if (!inUnsafeBlock && (statementStart || awaitPrefix) && ASSERTION_IDENTIFIERS.has(identifier)) {
                const signal = source[skipWhitespace(source, identifierEnd)];
                if (signal === '(' || signal === '.') return true;
            }
            awaitPrefix = !inUnsafeBlock && statementStart && identifier === 'await';
            statementStart = false;
        }
    }
    return false;
}

function findMatchingBrace(source: string, openBraceIndex: number): number | null {
    let braceDepth = 1;
    for (let cursor = openBraceIndex + 1; cursor < source.length; cursor += 1) {
        const nonCodeEnd = findNonCodeEnd(source, cursor);
        if (nonCodeEnd !== null) {
            cursor = nonCodeEnd;
            continue;
        }
        if (source[cursor] === '{') braceDepth += 1;
        if (source[cursor] === '}') {
            braceDepth -= 1;
            if (braceDepth === 0) return cursor;
        }
    }
    return null;
}

/** Reads `test('name',` or `it("name",` and returns the name with the index after the comma. */
function readTestCallHeader(source: string, startIndex: number): { name: string; argumentsStart: number } | null {
    const identifier = source.startsWith('test', startIndex) ? 'test' : source.startsWith('it', startIndex) ? 'it' : null;
    if (!identifier) return null;
    const identifierEnd = startIndex + identifier.length;
    if (/[\w$]/u.test(source[identifierEnd] || '')) return null;
    let cursor = skipInlineWhitespace(source, identifierEnd);
    if (source[cursor] !== '(') return null;
    cursor = skipInlineWhitespace(source, cursor + 1);
    const quote = source[cursor];
    if (quote !== "'" && quote !== '"') return null;
    const nameStart = cursor + 1;
    cursor = nameStart;
    while (cursor < source.length && source[cursor] !== quote) {
        if (source[cursor] === '\\' || source[cursor] === '\n' || source[cursor] === '\r') return null;
        cursor += 1;
    }
    if (source[cursor] !== quote) return null;
    const name = source.slice(nameStart, cursor);
    cursor = skipInlineWhitespace(source, cursor + 1);
    return source[cursor] === ',' ? { name, argumentsStart: cursor + 1 } : null;
}

function isAssertiveBlockBody(source: string, openBraceIndex: number): boolean {
    const bodyEnd = findMatchingBrace(source, openBraceIndex);
    return bodyEnd !== null && hasAssertionSignal(source, openBraceIndex + 1, bodyEnd);
}

function isAssertiveArrowBody(source: string, arrowEnd: number): boolean {
    const bodyStart = skipWhitespace(source, arrowEnd);
    if (source[bodyStart] === '{') return isAssertiveBlockBody(source, bodyStart);
    let expressionEnd = bodyStart;
    let parenthesisDepth = 1;
    while (expressionEnd < source.length) {
        if (source[expressionEnd] === '(') parenthesisDepth += 1;
        if (source[expressionEnd] === ')') {
            parenthesisDepth -= 1;
            if (parenthesisDepth === 0) break;
        }
        expressionEnd += 1;
    }
    return hasAssertionSignal(source, bodyStart, expressionEnd);
}

function startsFunctionKeyword(source: string, index: number): boolean {
    return source.startsWith('function', index)
        && !/[\w$]/u.test(source[index - 1] || '')
        && !/[\w$]/u.test(source[index + 'function'.length] || '');
}

/** Inspects the first callback among the remaining call arguments; null means the call never closes. */
function readTestCallbackAssertiveness(source: string, argumentsStart: number): boolean | null {
    let parenthesisDepth = 1;
    let braceDepth = 0;
    let bracketDepth = 0;
    let functionCandidate = false;
    for (let cursor = argumentsStart; cursor < source.length; cursor += 1) {
        const nonCodeEnd = findNonCodeEnd(source, cursor);
        if (nonCodeEnd !== null) {
            cursor = nonCodeEnd;
            continue;
        }
        const character = source[cursor];
        const atArgumentLevel = parenthesisDepth === 1 && braceDepth === 0 && bracketDepth === 0;
        if (character === '(') {
            parenthesisDepth += 1;
        } else if (character === ')') {
            parenthesisDepth -= 1;
            if (parenthesisDepth === 0) return false;
        } else if (character === '[') {
            bracketDepth += 1;
        } else if (character === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (character === '{') {
            if (functionCandidate && atArgumentLevel) return isAssertiveBlockBody(source, cursor);
            braceDepth += 1;
        } else if (character === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
        } else if (atArgumentLevel && startsFunctionKeyword(source, cursor)) {
            functionCandidate = true;
            cursor += 'function'.length - 1;
        } else if (atArgumentLevel && character === '=' && source[cursor + 1] === '>') {
            return isAssertiveArrowBody(source, cursor + 2);
        }
    }
    return null;
}

/** Whether the source declares an enabled test with this exact name whose callback asserts directly. */
export function declaresAssertiveNamedTestCase(sourceText: string, testName: string, evidenceFile: string): boolean {
    const source = maskTestEvidenceRegexLiterals(sourceText, evidenceFile);
    if (source === null) return false;
    let lineLeading = true;
    let pendingCallbackBody = false;
    const declarationBlockStack: boolean[] = [];
    const callStack: Array<string | null> = [];
    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (character === '\n') {
            lineLeading = true;
            continue;
        }
        const nonCodeEnd = findNonCodeEnd(source, index, true);
        if (nonCodeEnd !== null) {
            lineLeading = source[nonCodeEnd] === '\n';
            index = nonCodeEnd;
            continue;
        }
        if (character === '(') {
            callStack.push(readCallNameBeforeParenthesis(source, index));
            pendingCallbackBody = false;
        } else if (character === ')') {
            pendingCallbackBody = callStack.pop() === 'function';
        } else if (character === '=' && source[index + 1] === '>') {
            pendingCallbackBody = true;
            index += 1;
        } else if (character === '{') {
            const isSuiteCallbackBody = pendingCallbackBody
                && ENABLED_SUITE_CALLS.has(callStack[callStack.length - 1] ?? '');
            declarationBlockStack.push(!isSuiteCallbackBody);
            pendingCallbackBody = false;
        } else if (character === '}') {
            declarationBlockStack.pop();
            pendingCallbackBody = false;
        } else {
            if (lineLeading && (character === ' ' || character === '\t' || character === '\r')) continue;
            const header = lineLeading && !declarationBlockStack.includes(true) ? readTestCallHeader(source, index) : null;
            const assertive = header?.name === testName ? readTestCallbackAssertiveness(source, header.argumentsStart) : null;
            if (assertive !== null) return assertive;
            if (!/\s/u.test(character)) pendingCallbackBody = false;
        }
        lineLeading = false;
    }
    return false;
}
