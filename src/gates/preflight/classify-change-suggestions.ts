import type { ReviewCapabilityKey } from '../../core/review-capabilities';
import { matchAnyRegex } from '../../gate-runtime/text-utils';
import type { ClassifyChangeOptions } from './classify-change-config';
import type { PathDetectionResult } from './classify-change-path-detection';
import type { PerformanceReviewDecision, RefactorReviewDecision } from './classify-change-review-decisions';
import { mentionsReviewSecurityWord, splitFileNameWords, usesDefaultSecurityWords } from './trigger-name-tokens';

interface ReviewSuggestion {
    lane: ReviewCapabilityKey;
    reason: string;
    file?: string;
}

/** Advice does not change routing. Show at most one reason per available specialist. */
export function collectReviewSuggestions(
    options: ClassifyChangeOptions,
    input: { documents: string[]; files: string[] },
    intents: string[],
    paths: PathDetectionResult,
    decisions: { performance: PerformanceReviewDecision; refactor: RefactorReviewDecision }
): ReviewSuggestion[] {
    const config = options.classificationConfig;
    const suggestions = new Map<string, ReviewSuggestion>();
    function suggest(lane: ReviewCapabilityKey, reason: string, file?: string) {
        if (options.reviewCapabilities?.[lane] === false || suggestions.has(lane)) return;
        suggestions.set(lane, { lane, reason, ...(file && { file }) });
    }
    const matches = (file: string, patterns: string[]) =>
        matchAnyRegex(file, patterns, { caseInsensitive: true, skipInvalidRegex: true });
    const rules = {
        security: config.security_trigger_regexes, db: config.db_trigger_regexes,
        api: config.api_trigger_regexes, infra: config.infra_trigger_regexes,
        dependency: config.dependency_trigger_regexes, performance: config.performance_trigger_regexes,
        refactor: config.refactor_trigger_regexes, test: config.test_trigger_regexes
    };
    for (const file of input.documents) {
        if (/\.mdx$/iu.test(file)) suggest('code', 'check for executable MDX', file);
        const lines = options.changedLinesByFile?.get(file) ?? [];
        const tokens = config.security_trigger_name_tokens ?? [];
        if (mentionsReviewSecurityWord([file, ...lines], [...tokens, 'authenticate', 'authorize'], usesDefaultSecurityWords(tokens))) {
            suggest('security', 'document mentions security-sensitive behavior', file);
        }
        if (lines.some(line => /\b(?:openapi|swagger|graphql|api|endpoint)\b/iu.test(line))) {
            suggest('api', 'possible contract in documentation', file);
        }
        for (const lane of Object.keys(rules) as (keyof typeof rules)[]) {
            if (matches(file, rules[lane])) suggest(lane, 'document path', file);
        }
    }
    for (const file of input.files) {
        if (matches(file, rules.test)) continue;
        const words = splitFileNameWords(file);
        if (matches(file, rules.refactor) && (/(?:^|\/)(?:configs?|schemas?|contracts?)\//iu.test(file)
            || words.some(word => ['config', 'tsconfig', 'settings', 'options', 'paths', 'contract', 'schema', 'dto'].includes(word)))) {
            suggest('refactor', 'configuration or structure', file);
        }
        if (matches(file, rules.api) && (words.some(word => /^(?:request|response|handler|router|route|dto|schema|contract)s?\d*$/u.test(word))
            || /(?:controller|endpoint)s?\d*\./iu.test(file))) suggest('api', 'possible contract', file);
        if (matches(file, rules.performance) && words.some(word => ['cache', 'query', 'search'].includes(word))) {
            suggest('performance', 'possible hot path', file);
        }
        if (paths.dbWeakSignalFiles.includes(file)) suggest('db', 'possible data access', file);
        if (matches(file, rules.dependency) && !paths.dependencyTriggered) suggest('dependency', 'manifest metadata', file);
    }
    if (decisions.performance.heuristicTriggered) suggest('performance', 'large API or database change');
    if (decisions.refactor.heuristicReasons.length) suggest('refactor', 'change distribution');
    if (intents.some(text => /\b(?:extract|simplify)\b/iu.test(text))) suggest('refactor', 'task wording');
    if (intents.some(text => /\b(?:handler|callback)\b/iu.test(text))) suggest('api', 'check whether externally callable');
    return [...suggestions.values()];
}
