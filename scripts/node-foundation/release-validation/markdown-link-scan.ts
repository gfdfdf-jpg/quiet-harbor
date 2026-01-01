const MARKDOWN_REFERENCE_DEFINITION_PATTERN = /^[ \t]{0,3}\[([^\]\r\n]+)\]:[ \t]*(?:<([^>\r\n]+)>|(\S+))(?:[ \t]+(?:(?:"[^"]*")|(?:'[^']*')|(?:\([^)]*\))))?[ \t]*$/gmu;
const MARKDOWN_REFERENCE_USE_PATTERN = /!?\[([^\]\r\n]+)\]\[([^\]\r\n]*)\]/gu;
const MARKDOWN_SHORTCUT_REFERENCE_USE_PATTERN = /(?<!!)(?<!\\)(?<!\])\[([^\]\r\n]+)\](?![\[(]|[ \t]*:)/gu;
const HTML_LINK_TARGET_PATTERN = /<(?:a|area)\b[^>]*\bhref[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)')[^>]*>/giu;
const HTML_ANCHOR_PATTERN = /<[^>]+\b(?:id|name)[ \t]*=[ \t]*(?:"([^"]+)"|'([^']+)')[^>]*>/giu;

interface MarkdownTargets {
    targets: string[];
    undefinedReferences: string[];
}

function normalizeMarkdownTarget(rawTarget: string): string {
    const trimmed = rawTarget.trim();
    if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

function stripFencedMarkdownCode(markdown: string): string {
    return markdown.replace(
        /^[ \t]{0,3}(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^[ \t]{0,3}\1[ \t]*$/gmu,
        ''
    );
}

function prepareMarkdownForLinkScan(markdown: string): string {
    return stripFencedMarkdownCode(markdown).replace(/(`+)([^\r\n]*?)\1/gu, '');
}

function prepareMarkdownForAnchorScan(markdown: string): string {
    return stripFencedMarkdownCode(markdown).replace(/(`+)([^\r\n]*?)\1/gu, '$2');
}

function collectInlineMarkdownTargets(markdown: string): string[] {
    const targets: string[] = [];
    for (let cursor = 0; cursor < markdown.length - 1; cursor += 1) {
        if (markdown[cursor] !== ']' || markdown[cursor + 1] !== '(') {
            continue;
        }

        let targetStart = cursor + 2;
        while (targetStart < markdown.length && /[ \t\r\n]/u.test(markdown[targetStart])) {
            targetStart += 1;
        }
        if (targetStart >= markdown.length) {
            continue;
        }

        if (markdown[targetStart] === '<') {
            let targetEnd = targetStart + 1;
            while (targetEnd < markdown.length && markdown[targetEnd] !== '>') {
                targetEnd += markdown[targetEnd] === '\\' ? 2 : 1;
            }
            if (targetEnd < markdown.length) {
                targets.push(markdown.slice(targetStart + 1, targetEnd));
                cursor = targetEnd;
            }
            continue;
        }

        let targetEnd = targetStart;
        let nestedParentheses = 0;
        let escaped = false;
        while (targetEnd < markdown.length) {
            const character = markdown[targetEnd];
            if (escaped) {
                escaped = false;
                targetEnd += 1;
                continue;
            }
            if (character === '\\') {
                escaped = true;
                targetEnd += 1;
                continue;
            }
            if (character === '(') {
                nestedParentheses += 1;
                targetEnd += 1;
                continue;
            }
            if (character === ')') {
                if (nestedParentheses === 0) {
                    break;
                }
                nestedParentheses -= 1;
                targetEnd += 1;
                continue;
            }
            if (/[ \t\r\n]/u.test(character) && nestedParentheses === 0) {
                break;
            }
            targetEnd += 1;
        }
        if (targetEnd > targetStart) {
            targets.push(markdown.slice(targetStart, targetEnd).replace(/\\([()])/gu, '$1'));
            cursor = targetEnd;
        }
    }
    return targets;
}

function normalizeReferenceLabel(label: string): string {
    return label.trim().replace(/[ \t\r\n]+/gu, ' ').toLocaleLowerCase('en-US');
}

export function collectMarkdownTargets(markdown: string): MarkdownTargets {
    const source = prepareMarkdownForLinkScan(markdown);
    const targets = collectInlineMarkdownTargets(source);
    const definitions = new Map<string, string>();

    for (const match of source.matchAll(MARKDOWN_REFERENCE_DEFINITION_PATTERN)) {
        const label = normalizeReferenceLabel(match[1] || '');
        const target = normalizeMarkdownTarget(match[2] || match[3] || '');
        if (label && target && !definitions.has(label)) {
            definitions.set(label, target);
            targets.push(target);
        }
    }

    const undefinedReferences: string[] = [];
    for (const match of source.matchAll(MARKDOWN_REFERENCE_USE_PATTERN)) {
        const label = normalizeReferenceLabel(match[2] || match[1] || '');
        if (label && !definitions.has(label)) {
            undefinedReferences.push(label);
        }
    }
    for (const match of source.matchAll(MARKDOWN_SHORTCUT_REFERENCE_USE_PATTERN)) {
        const label = normalizeReferenceLabel(match[1] || '');
        const isTaskCheckbox = label === '' || label.toLocaleLowerCase('en-US') === 'x';
        const isFootnote = label.startsWith('^');
        if (!isTaskCheckbox && !isFootnote && !definitions.has(label)) {
            undefinedReferences.push(label);
        }
    }
    for (const match of source.matchAll(HTML_LINK_TARGET_PATTERN)) {
        const target = normalizeMarkdownTarget(match[1] || match[2] || '');
        if (target) {
            targets.push(target);
        }
    }

    return {
        targets: [...new Set(targets)],
        undefinedReferences: [...new Set(undefinedReferences)]
    };
}

function normalizeHeadingText(heading: string): string {
    return heading
        .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
        .replace(/!?\[([^\]]*)\]\[[^\]]*\]/gu, '$1')
        .replace(/<[^>]+>/gu, '')
        .replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/giu, '')
        .replace(/\\([!"#$%&'()*+,./:;<=>?@[\]^_`{|}~-])/gu, '$1')
        .replace(/[*_~`]/gu, '');
}

function githubHeadingSlug(heading: string): string {
    return normalizeHeadingText(heading)
        .trim()
        .toLocaleLowerCase('en-US')
        .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- \t]/gu, '')
        .replace(/[ \t]+/gu, '-');
}

export function collectMarkdownAnchors(markdown: string): Set<string> {
    const source = prepareMarkdownForAnchorScan(markdown);
    const baseSlugCounts = new Map<string, number>();
    const anchors = new Set<string>();
    const headings: string[] = [];

    for (const match of source.matchAll(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gmu)) {
        headings.push(match[1] || '');
    }
    for (const match of source.matchAll(/^([^\r\n]+)\r?\n[ \t]{0,3}(?:=+|-+)[ \t]*$/gmu)) {
        headings.push(match[1] || '');
    }
    for (const heading of headings) {
        const baseSlug = githubHeadingSlug(heading);
        if (!baseSlug) {
            continue;
        }
        const duplicateIndex = baseSlugCounts.get(baseSlug) || 0;
        anchors.add(duplicateIndex === 0 ? baseSlug : `${baseSlug}-${duplicateIndex}`);
        baseSlugCounts.set(baseSlug, duplicateIndex + 1);
    }
    for (const match of source.matchAll(HTML_ANCHOR_PATTERN)) {
        const anchor = match[1] || match[2] || '';
        if (anchor) {
            anchors.add(anchor);
        }
    }
    return anchors;
}
