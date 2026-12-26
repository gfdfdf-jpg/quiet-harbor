const REVIEW_STATUS_PREFIX_PATTERNS = Object.freeze([
    /^(?:reviewed|checked|validated|inspected)\s+(?:(?:the\s+)?(?:full|whole|entire|all(?:\s+of)?|every|each)\s+)?(?:the\s+)?(?:files?|scope|code|diff|patch|changes?)\b/u,
    /^(?:(?:after|following|during)\s+(?:the\s+)?(?:review|inspection|validation|check),?\s+)?(?:(?:the|all)\s+)?(?:(?:changed|entire|whole)\s+)?(?:files?|scope|code|implementation|changes?|diff|patch)\s+(?:was|were|is|are|has\s+been|have\s+been)\s+(?:(?:carefully|fully|thoroughly|completely)\s+)*(?:reviewed|checked|validated|inspected)\b/u,
    /^(?:we|i)\s+(?:(?:carefully|fully|thoroughly|completely)\s+)*(?:reviewed|checked|validated|inspected)\s+(?:the\s+)?(?:changed\s+)?(?:file|scope|code|implementation|changes?|diff|patch)\b/u
]);
const GENERIC_REVIEW_STATUS_WORDS = new Set([
    'a',
    'after',
    'all',
    'and',
    'as',
    'at',
    'api',
    'been',
    'behavior',
    'by',
    'carefully',
    'change',
    'changed',
    'changes',
    'check',
    'checked',
    'code',
    'complete',
    'completed',
    'completely',
    'compatibility',
    'correct',
    'correctly',
    'correctness',
    'defect',
    'defects',
    'coverage',
    'diff',
    'during',
    'each',
    'every',
    'entire',
    'everything',
    'expected',
    'for',
    'file',
    'files',
    'fine',
    'following',
    'found',
    'full',
    'fully',
    'good',
    'has',
    'have',
    'i',
    'implementation',
    'in',
    'inspection',
    'inspected',
    'is',
    'issue',
    'issues',
    'it',
    'looks',
    'lgtm',
    'manually',
    'maintainability',
    'me',
    'no',
    'none',
    'of',
    'ok',
    'okay',
    'overall',
    'patch',
    'passed',
    'passes',
    'performance',
    'problem',
    'problems',
    'quality',
    'reliability',
    'review',
    'reviewed',
    'reviewer',
    'robustness',
    'scope',
    'ship',
    'security',
    'safety',
    'style',
    'successfully',
    'that',
    'the',
    'these',
    'this',
    'those',
    'to',
    'thoroughly',
    'test',
    'testing',
    'validated',
    'validation',
    'was',
    'we',
    'were',
    'whole',
    'nothing',
    'suspicious',
    'without',
    'work',
    'worked',
    'works'
]);
const GENERIC_NO_DEFECT_SUFFIX_PATTERN =
    /^(?:(?:(?:and|with)\s+)?no(?:\s+[a-z0-9_-]+){0,4}\s+(?:defects?|findings?|issues?|problems?)(?:\s+(?:were\s+)?(?:detected|found|identified))?|(?:and\s+)?(?:detected|found|identified)\s+no(?:\s+[a-z0-9_-]+){0,4}\s+(?:defects?|findings?|issues?|problems?)|(?:and\s+)?there\s+(?:was|were)\s+no(?:\s+[a-z0-9_-]+){0,4}\s+(?:defects?|findings?|issues?|problems?)(?:\s+(?:detected|found|identified))?|without(?:\s+any)?(?:\s+[a-z0-9_-]+){0,4}\s+(?:defects?|findings?|issues?|problems?))$/u;
const GENERIC_NO_DEFECT_DECLARATION_PATTERN =
    /^(?:no(?:\s+[a-z0-9_-]+){0,4}\s+(?:defects?|findings?|issues?|problems?)(?:\s+(?:were\s+)?(?:detected|found|identified))?|(?:we|i)\s+(?:detected|found|identified)\s+no(?:\s+[a-z0-9_-]+){0,4}\s+(?:defects?|findings?|issues?|problems?)|there\s+(?:was|were)\s+no(?:\s+[a-z0-9_-]+){0,4}\s+(?:defects?|findings?|issues?|problems?)(?:\s+(?:detected|found|identified))?)(?:\s+(?:(?:after|following)\s+(?:(?:the\s+)?(?:review|inspection|validation|check)|(?:reviewing|checking|inspecting|validating)(?:\s+(?:the\s+)?(?:file|scope|code|implementation|changes?|diff|patch))?)|during\s+(?:the\s+)?(?:review|inspection|validation|check)))?$/u;

function extractReviewStatusWords(value: string): string[] {
    return value
        .replace(/^[\s,;:—–-]+|[.!?]+$/gu, '')
        .split(/[^a-z0-9_-]+/u)
        .filter(word => /[a-z0-9]/u.test(word));
}

function usesOnlyGenericReviewStatusVocabulary(normalized: string): boolean {
    const words = extractReviewStatusWords(normalized);
    return words.length > 0
        && words.every((word) => GENERIC_REVIEW_STATUS_WORDS.has(word));
}

function isGenericReviewStatusDeclaration(normalized: string): boolean {
    const normalizedDeclaration = normalized.replace(/^[\s,;:—–-]+|[.!?]+$/gu, '');
    if (
        usesOnlyGenericReviewStatusVocabulary(normalized)
        || GENERIC_NO_DEFECT_DECLARATION_PATTERN.test(normalizedDeclaration)
    ) {
        return true;
    }
    const prefix = REVIEW_STATUS_PREFIX_PATTERNS
        .map((pattern) => normalized.match(pattern))
        .find((match): match is RegExpMatchArray => match !== null);
    if (!prefix) {
        return false;
    }
    const normalizedSuffix = normalized
        .slice(prefix[0].length)
        .replace(/^[\s,;:—–-]+|[.!?]+$/gu, '');
    const suffixWords = extractReviewStatusWords(normalizedSuffix);
    return suffixWords.length === 0
        || suffixWords.every((word) => GENERIC_REVIEW_STATUS_WORDS.has(word))
        || GENERIC_NO_DEFECT_SUFFIX_PATTERN.test(normalizedSuffix);
}

// 'full scope' and 'all files' are also technical terms (Keycloak client scopes, glob matchers);
// a review-status sentence built only from them is still rejected through GENERIC_REVIEW_STATUS_WORDS.
const GENERIC_OBSERVATION_PHRASE_PATTERN = /\b(?:no issues|looks good|everything)\b/u;
const QUOTED_OBSERVATION_SEGMENT_PATTERN = /`[^`]*`|"[^"]*"|(?<![\p{L}\p{N}_])'[^']*'(?![\p{L}\p{N}_])/gu;

function getReviewCodePatterns(): { operand: string; compoundOperand: string; operator: string } {
    const identifier = String.raw`[a-zA-Z_$][\w$]*`;
    const literal = String.raw`(?:\d+(?:\.\d+)?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')`;
    const scalar = `(?:${identifier}|${literal})`;
    const operator = String.raw`(?:={1,3}|!={1,2}|[<>]=?|&&|\|\||\?\?|[-+*/%]=?)`;
    const property = `\\s*\\.\\s*${identifier}`;
    const simpleOperand = `${scalar}(?:${property}|\\s*\\[\\s*${scalar}\\s*\\])*`;
    const simpleExpression = `${simpleOperand}(?:\\s*${operator}\\s*${simpleOperand})*`;
    const accessOrCall = `(?:\\s*\\[\\s*${simpleExpression}\\s*\\]`
        + `|\\s*\\(\\s*(?:${simpleExpression}(?:\\s*,\\s*${simpleExpression})*)?\\s*\\))`;
    const suffix = `(?:${property}|${accessOrCall})`;
    return {
        operand: `${scalar}(?:${suffix})*`,
        compoundOperand: `${identifier}(?:${property})*${accessOrCall}(?:${suffix})*`,
        operator
    };
}

function isQuotedCodeExpression(value: string): boolean {
    const { operand, compoundOperand, operator } = getReviewCodePatterns();
    const expression = value.trim().replace(/^\((.*)\)$/u, '$1');
    return new RegExp(`^\\s*(?:${operand}\\s*${operator}\\s*${operand}|${compoundOperand})\\s*;?\\s*$`, 'u')
        .test(expression);
}

function wouldSplitGenericApproval(value: string, offset: number, length: number): boolean {
    const end = offset + length;
    return [...value.matchAll(/\b(?:looks good|no issues)\b/giu)].some(match => {
        const phraseEnd = match.index + match[0].length;
        return offset < phraseEnd && end > match.index
            && !(offset <= match.index && end >= phraseEnd);
    });
}

function removeQuotedCodeTokens(value: string): string {
    if (isQuotedCodeExpression(value)) return ' ';
    const { compoundOperand } = getReviewCodePatterns();
    const prose = value.replace(new RegExp(`\\b${compoundOperand}`, 'gu'), (token, offset: number) => (
        wouldSplitGenericApproval(value, offset, token.length) ? token : ' '
    ));
    return prose.replace(/[a-zA-Z_$][\w$]*(?:(?:[./\\]|::)[\w$-]+)*/gu, (token, offset: number) => {
        const uppercaseIdentifier = /^[A-Z][A-Z0-9_]*$/u.test(token)
            && (prose.trim() === token || !GENERIC_REVIEW_STATUS_WORDS.has(token.toLowerCase())
                || /["']/u.test(prose[offset - 1] || ''));
        const codeToken = /[./\\_]|[a-z][A-Z]/u.test(token) || uppercaseIdentifier
            || prose[offset + token.length] === '('
            || (prose[offset - 1] === '(' && prose[offset + token.length] === ')');
        return codeToken && !wouldSplitGenericApproval(prose, offset, token.length) ? ' ' : token;
    });
}

function isConcreteQuotedTestName(value: string): boolean {
    const condition = value.match(/^(?:returns?|rejects?|throws?|accepts?|handles?|preserves?|allows?|no issues)\b.+?\b(?:when|unless|if)\s+(.+)$/iu);
    if (!condition) return false;
    const conditionValue = removeReviewReferenceLocations(condition[1]);
    if (isQuotedCodeExpression(conditionValue)) return true;
    const prose = removeQuotedCodeTokens(conditionValue).toLowerCase();
    return !/\b(?:looks good|no issues)\b/u.test(prose) && extractReviewStatusWords(prose).length > 0
        && !usesOnlyGenericReviewStatusVocabulary(prose);
}

function removeReviewReferenceLocations(value: string): string {
    return value.replace(/\b([a-zA-Z_$][\w$]*(?:[./\\][\w$-]+)+)(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:-L?\d+)?|\(\s*(\d+)\s*,\s*\d+\s*\))/giu,
        (location, reference: string, tupleLine: string | undefined) => (
            tupleLine !== undefined && !/\.[cm]?[jt]sx?$/iu.test(reference) ? location : reference
        ));
}

function removeReviewStatusReferences(value: string): string {
    const text = removeReviewReferenceLocations(value.replace(
        QUOTED_OBSERVATION_SEGMENT_PATTERN, segment => segment.slice(1, -1)
    ));
    const operand = String.raw`(?:[a-zA-Z_$][\w.$]*|\d+(?:\.\d+)?|"[^"]*"|'[^']*')`;
    const operator = String.raw`(?:={1,3}|!={1,2}|[<>]=?|&&|\|\||\?\?|[-+*/%]=?)`;
    const expressions = [...text.matchAll(new RegExp(`\\b${operand}\\s*${operator}\\s*${operand}`, 'gu'))]
        .filter(match => {
            const suffix = text.slice(match.index + match[0].length);
            return !/^\s+[a-zA-Z_$]/u.test(suffix)
                || /^\s+(?:for|before|after|when|while|with)\b/u.test(suffix);
        });
    const callArguments = new RegExp(`^\\(\\s*(?:${operand}(?:\\s*,\\s*${operand})*)?\\s*\\)`, 'u');
    return text.replace(/[a-zA-Z_$][\w$]*(?:(?:[./\\]|::)[\w$-]+)*/gu, (token, offset: number) => {
        const expressionToken = expressions.some(match => offset >= match.index && offset < match.index + match[0].length)
            || callArguments.test(text.slice(offset + token.length));
        const reference = /[./\\_]|[a-z][A-Z]|^[A-Z][A-Z0-9_]*$/u.test(token);
        return reference && !expressionToken ? ' ' : token;
    });
}

export function describeGenericObservation(observation: string): string | null {
    const original = String(observation || '').trim();
    const normalized = original.toLowerCase();
    if (normalized.length < 24) return 'it is shorter than 24 characters';
    const unquoted = normalized.replace(QUOTED_OBSERVATION_SEGMENT_PATTERN, segment => segment.slice(1, -1));
    const statusWithoutReferences = removeReviewStatusReferences(original).toLowerCase();
    if (isGenericReviewStatusDeclaration(unquoted)
        || (/\blgtm\b/u.test(unquoted) && isGenericReviewStatusDeclaration(statusWithoutReferences))) {
        return 'it only declares review status without naming a concrete symbol, behavior or check';
    }

    const phraseText = original.replace(QUOTED_OBSERVATION_SEGMENT_PATTERN, (segment: string, offset: number) => {
        const token = segment.slice(1, -1).trim();
        // Explicit literal/output context identifies a quoted value, not the reviewer's conclusion.
        const quoteContext = original.slice(0, offset).toLowerCase();
        const valueContext = quoteContext.match(/\b(literal|prints|emits|outputs)\s*:?\s*$/u)?.[1];
        const afterQuote = original.slice(offset + segment.length).toLowerCase();
        const returnedOrAssignedLiteral = /\b(?:returns?|assigns?|stores?|sets?)\s+(?:the\s+)?literal\s*:?\s*$/u.test(quoteContext)
            || /^\s+(?:is\s+)?(?:returned|assigned|stored|set)\b/u.test(afterQuote);
        const quotedValue = valueContext !== undefined && (valueContext !== 'literal'
            || returnedOrAssignedLiteral
            || /^\s+(?:is\s+)?(?:asserted|compared|matched|checked)\b/u.test(afterQuote));
        const namedTest = /\b(?:test|case|spec)(?:\s+(?:named|called))?\s*:?\s*$/u.test(quoteContext)
            || /^\s+(?:test|case|spec)\b/u.test(original.slice(offset + segment.length).toLowerCase());
        const prose = removeQuotedCodeTokens(token);
        const genericProse = GENERIC_OBSERVATION_PHRASE_PATTERN.test(prose.toLowerCase());
        const concreteTestName = namedTest && isConcreteQuotedTestName(token);
        return quotedValue || concreteTestName || !genericProse ? ' ' : prose;
    }).toLowerCase();
    const phrase = phraseText.match(GENERIC_OBSERVATION_PHRASE_PATTERN)?.[0];
    // A generic remark next to a concrete statement does not make the whole observation generic.
    const statements = original.split(/(?<=[.;])\s+/u);
    if (phrase && statements.length > 1 && statements.some(statement => describeGenericObservation(statement) === null)) return null;
    return phrase
        ? `it uses the generic phrase '${phrase}' outside quotes or as a quoted review conclusion`
        : null;
}
