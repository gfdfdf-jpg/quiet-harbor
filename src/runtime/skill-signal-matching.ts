type FuzzyAliasMap = Map<string, string[]>;

// Fuzzy alias expansion – deterministic, reviewable synonym groups for
// abbreviation ↔ full-name matching.
// Each inner array is a group of equivalent terms.  Matching is symmetric:
// if signal says "kubernetes" and text says "k8s" (or vice-versa), the
// alias layer bridges the gap.  All terms are compared lowercased.
export const FUZZY_ALIAS_GROUPS = Object.freeze([
    ['k8s', 'kubernetes', 'kube'],
    ['pg', 'postgres', 'postgresql', 'pgsql'],
    ['js', 'javascript'],
    ['ts', 'typescript'],
    ['dotnet', '.net', 'csharp', 'c#'],
    ['py', 'python'],
    ['rb', 'ruby'],
    ['rs', 'rust'],
    ['tf', 'terraform'],
    ['mongo', 'mongodb'],
    ['gql', 'graphql'],
    ['nodejs', 'node.js'],
    ['reactjs', 'react.js'],
    ['vuejs', 'vue.js'],
    ['nextjs', 'next.js'],
    ['sveltekit', 'svelte-kit'],
    ['expressjs', 'express.js'],
    ['fastapi', 'fast-api'],
]);

let _fuzzyAliasMap: FuzzyAliasMap | null = null;

export function getFuzzyAliasMap(): FuzzyAliasMap {
    if (_fuzzyAliasMap) {
        return _fuzzyAliasMap;
    }
    _fuzzyAliasMap = new Map<string, string[]>();
    for (const group of FUZZY_ALIAS_GROUPS) {
        for (const term of group) {
            const key = term.toLowerCase();
            const aliases = _fuzzyAliasMap.get(key) || [];
            for (const other of group) {
                const otherKey = other.toLowerCase();
                if (otherKey !== key && !aliases.includes(otherKey)) {
                    aliases.push(otherKey);
                }
            }
            _fuzzyAliasMap.set(key, aliases);
        }
    }
    return _fuzzyAliasMap;
}

export function containsAtWordBoundary(text: string, term: string): boolean {
    let startIndex = 0;
    while (startIndex <= text.length - term.length) {
        const idx = text.indexOf(term, startIndex);
        if (idx === -1) {
            return false;
        }
        const before = idx > 0 ? text[idx - 1] : '';
        const after = idx + term.length < text.length ? text[idx + term.length] : '';
        const boundaryBefore = !before || /[^a-z0-9]/.test(before);
        const boundaryAfter = !after || /[^a-z0-9]/.test(after);
        if (boundaryBefore && boundaryAfter) {
            return true;
        }
        startIndex = idx + 1;
    }
    return false;
}

export function getSignalFuzzyVariants(normalizedSignal: string): string[] {
    const aliasMap = getFuzzyAliasMap();
    const variants: string[] = [];
    for (const [term, aliases] of aliasMap) {
        if (!containsAtWordBoundary(normalizedSignal, term)) {
            continue;
        }
        for (const alias of aliases) {
            const variant = normalizedSignal.replace(term, alias);
            if (variant !== normalizedSignal && !variants.includes(variant)) {
                variants.push(variant);
            }
        }
    }
    return variants;
}

export function textMatchesFuzzyVariant(text: string, normalizedSignal: string): boolean {
    const variants = getSignalFuzzyVariants(normalizedSignal);
    for (const variant of variants) {
        if (containsAtWordBoundary(text, variant)) {
            return true;
        }
    }
    return false;
}

export function normalizeSearchText(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

function normalizeSignalText(value: unknown): string {
    return normalizeSearchText(value).replace(/\*/g, '').replace(/\\/g, '/');
}

export function textContainsSignal(text: string, signal: string): boolean {
    const normalizedSignal = normalizeSignalText(signal);
    if (!normalizedSignal) {
        return false;
    }
    const normalizedText = normalizeSearchText(text);
    if (normalizedText.includes(normalizedSignal)) {
        return true;
    }
    return textMatchesFuzzyVariant(normalizedText, normalizedSignal);
}

export function anyPathMatchesSignal(paths: readonly string[], signal: string): boolean {
    const normalizedSignal = normalizeSignalText(signal);
    if (!normalizedSignal) {
        return false;
    }

    return paths.some((candidate: string) => {
        const normalizedCandidate = String(candidate || '').replace(/\\/g, '/').toLowerCase();
        if (normalizedCandidate.includes(normalizedSignal)) {
            return true;
        }
        return textMatchesFuzzyVariant(normalizedCandidate, normalizedSignal);
    });
}

export function getSignalMatches(signals: unknown, matcher: (signal: string) => boolean): string[] {
    const matches: string[] = [];
    const candidates: unknown[] = Array.isArray(signals) ? signals : [];
    for (const signal of candidates) {
        const text = String(signal || '').trim();
        if (!text || matches.includes(text)) {
            continue;
        }
        if (matcher(text)) {
            matches.push(text);
        }
    }
    return matches.sort();
}
