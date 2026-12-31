import * as path from 'node:path';
import { pathExists, readTextFile } from '../core/filesystem';
import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../core/constants';
import { stripProjectMemoryHtmlComments as stripHtmlComments } from '../core/project-memory';

import { GARDA_OWNED_RULE_FILES, MIXED_RULE_FILES } from './rule-refresh';

export { OPTIONAL_RULE_SUPPORT_FILES } from './rule-support-files';
export {
    extractNonEmptySections,
    isTemplateSeedProjectMemoryFile,
    resolveTemplateProjectMemoryDir
} from './project-memory/project-memory-source-files';
export { generateProjectMemorySummary } from './project-memory/project-memory-summary';
export { stripHtmlComments };

interface SelectRuleSourceOptions {
    targetRoot: string;
    liveRuleRoot: string;
    templateRuleRoot: string;
}

interface RuleSourceSelection {
    path: string;
    origin: 'template' | 'live-existing' | 'legacy-docs';
}

export const RULE_FILES = Object.freeze([
    '00-core.md', '10-project-context.md', '15-project-memory.md',
    '20-architecture.md', '30-code-style.md', '35-strict-coding-rules.md',
    '40-commands.md', '50-structure-and-docs.md', '60-operating-rules.md',
    '70-security.md', '80-task-workflow.md', '90-skill-catalog.md'
]);

export const GENERATED_RULE_FILES = Object.freeze(['15-project-memory.md']);

export const CONTEXT_RULE_FILES = Object.freeze([
    '10-project-context.md', '20-architecture.md', '30-code-style.md',
    '40-commands.md', '50-structure-and-docs.md', '60-operating-rules.md'
]);

export const DISCOVERY_AUGMENTED_RULE_FILES = CONTEXT_RULE_FILES;

export const LANGUAGE_PLACEHOLDER = '{{ASSISTANT_RESPONSE_LANGUAGE}}';
export const BREVITY_PLACEHOLDER = '{{ASSISTANT_RESPONSE_BREVITY}}';
export const MEANINGFUL_DIFF_THRESHOLD = 5;

export const LEGACY_BOOTSTRAP_CODE_STYLE_TEMPLATE = [
    '# Code Style',
    '',
    'Primary entry point: selected source-of-truth entrypoint for this workspace.',
    '',
    '## Purpose',
    'Define style rules for languages that actually exist in this repository.',
    '',
    '## Global Rules',
    '- Prefer small, testable functions and explicit naming.',
    '- Keep public APIs stable and documented.',
    '- Follow explicit project rules first, not vague habit or local drift.',
    '- If formatter or linter exists, treat it as source of truth.',
    '- Do not copy inconsistent, legacy, or obviously low-quality patterns just because they already exist in the repository.',
    '',
    '## Style Priority Order',
    '- Rules written in this file are the primary source of truth.',
    '- Formatter, linter, and static-analysis configs come next.',
    '- Strong, consistent patterns from high-quality project modules may refine local style decisions.',
    '- Common best practices are the fallback when project-specific guidance is missing.',
    '',
    '## Bootstrap Policy When Repository Is Empty',
    '- If there is little or no real project code yet, do not invent a silent style policy.',
    '- Ask the user a mandatory question: accept the default policy of explicit rules + tooling + common best practices, or provide custom project-specific style rules now.',
    '- Record that answer here before broad implementation starts.',
    '- If the default policy is accepted, state it explicitly instead of leaving the section vague.',
    '- As soon as stable project-specific rules exist, replace this bootstrap policy with concrete repository-specific guidance.',
    '',
    '## Language-Specific Rules (Fill Only Relevant Sections)',
    '',
    '### Java or Kotlin (if present)',
    '- DTO and domain mapping style: `TODO`',
    '- Null-safety and error handling approach: `TODO`',
    '- Transaction and persistence conventions: `TODO`',
    '',
    '### TypeScript or JavaScript (if present)',
    '- Type strictness level and runtime validation strategy: `TODO`',
    '- Component and state management conventions: `TODO`',
    '- API contract and schema handling: `TODO`',
    '',
    '### Python (if present)',
    '- Type hinting policy and linting rules: `TODO`',
    '- Async patterns and dependency management: `TODO`',
    '- Framework-specific conventions: `TODO`',
    '',
    '### Go (if present)',
    '- Package boundaries and interface patterns: `TODO`',
    '- Error wrapping and logging rules: `TODO`',
    '',
    '### Rust (if present)',
    '- Ownership and error handling conventions: `TODO`',
    '- Module and crate organization rules: `TODO`',
    '',
    '## Definition of Done for Style',
    '- Rules above must match actual stack from `live/project-discovery.md`.',
    '- Outdated language sections must be removed or explicitly marked as not applicable.'
].join('\n');

function normalizeSeedMarkdown(content: string): string {
    return String(content || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .trim();
}

function removeSectionByHeading(markdown: string, sectionHeading: string): string {
    const lines = markdown.split(/\r?\n/);
    const result: string[] = [];
    let skipping = false;

    for (const line of lines) {
        const h2 = line.match(/^## (.+)$/);
        if (h2) {
            skipping = h2[1].trim() === sectionHeading;
        }
        if (!skipping) {
            result.push(line);
        }
    }

    return result.join('\n');
}

export function getMeaningfulLines(text: string): string[] {
    let cleaned = stripHtmlComments(text);
    cleaned = removeSectionByHeading(cleaned, 'Project Discovery Snapshot');

    return cleaned
        .split(/\r?\n/)
        .map((line: string) => line.trim())
        .filter((line: string) =>
            line.length > 0 &&
            !line.match(/^#+\s/) &&
            line !== '```' &&
            line !== '```text' &&
            line !== '```bash' &&
            !line.match(/^\|[-:\s|]+\|$/) &&
            line !== '---' &&
            line !== '`TODO`' &&
            line !== 'TODO'
        );
}

export function countMeaningfulAddedLines(liveContent: string, templateContent: string): number {
    const templateSet = new Set(getMeaningfulLines(templateContent));
    const liveLines = getMeaningfulLines(liveContent);
    return liveLines.filter((line: string) => !templateSet.has(line)).length;
}

export function countLegacyBootstrapNovelLines(content: string, templateContent: string): number {
    const meaningfulLines = getMeaningfulLines(content);
    const knownBootstrapLines = new Set([
        ...getMeaningfulLines(LEGACY_BOOTSTRAP_CODE_STYLE_TEMPLATE),
        ...getMeaningfulLines(templateContent)
    ]);
    return meaningfulLines.filter((line) => !knownBootstrapLines.has(line)).length;
}

export function isBootstrapOnlyLegacyCodeStyleRule(content: string, templateContent: string): boolean {
    const normalized = normalizeSeedMarkdown(content);
    if (!normalized) {
        return false;
    }

    const stillLooksLikeLegacyBootstrap = normalized.includes('## Bootstrap Policy When Repository Is Empty')
        && normalized.includes('## Language-Specific Rules (Fill Only Relevant Sections)');

    return stillLooksLikeLegacyBootstrap
        && countLegacyBootstrapNovelLines(normalized, templateContent) <= MEANINGFUL_DIFF_THRESHOLD;
}

function resolveExistingRuleSourceCandidates(ruleFile: string, options: SelectRuleSourceOptions): RuleSourceSelection[] {
    const { targetRoot, liveRuleRoot, templateRuleRoot } = options;

    const legacyCandidate = path.join(targetRoot, 'docs/agent-rules', ruleFile);
    const liveCandidate = path.join(liveRuleRoot, ruleFile);
    const templateCandidate = path.join(templateRuleRoot, ruleFile);
    const isContextRule = CONTEXT_RULE_FILES.includes(ruleFile);
    const candidates: RuleSourceSelection[] = [];

    if (GARDA_OWNED_RULE_FILES.includes(ruleFile)) {
        candidates.push(
            { path: templateCandidate, origin: 'template' },
            { path: liveCandidate, origin: 'live-existing' },
            { path: legacyCandidate, origin: 'legacy-docs' }
        );
    } else if (MIXED_RULE_FILES.includes(ruleFile)) {
        candidates.push(
            { path: liveCandidate, origin: 'live-existing' },
            { path: legacyCandidate, origin: 'legacy-docs' },
            { path: templateCandidate, origin: 'template' }
        );
    } else if (isContextRule) {
        candidates.push(
            { path: legacyCandidate, origin: 'legacy-docs' },
            { path: liveCandidate, origin: 'live-existing' },
            { path: templateCandidate, origin: 'template' }
        );
    } else {
        candidates.push(
            { path: liveCandidate, origin: 'live-existing' },
            { path: templateCandidate, origin: 'template' },
            { path: legacyCandidate, origin: 'legacy-docs' }
        );
    }

    return candidates.filter((candidate) => pathExists(candidate.path));
}

function resolveRuleSourceCandidates(ruleFile: string, options: SelectRuleSourceOptions): RuleSourceSelection[] {
    const { templateRuleRoot } = options;
    const templateCandidate = path.join(templateRuleRoot, ruleFile);
    const existingCandidates = resolveExistingRuleSourceCandidates(ruleFile, options);
    if (ruleFile !== '30-code-style.md' || !pathExists(templateCandidate)) {
        return existingCandidates;
    }

    const templateContent = readTextFile(templateCandidate);
    return existingCandidates.filter((candidate) => candidate.origin === 'template' || !isBootstrapOnlyLegacyCodeStyleRule(
        readTextFile(candidate.path),
        templateContent
    ));
}

/**
 * Selects the best source for a rule file following priority rules:
 * - Garda-owned rules: template > live > legacy
 * - Project rules (10/20/30): legacy > live > template
 * - Mixed rules (40/50/60): live > legacy > template
 * - Other rules: live > template > legacy
 */
export function selectRuleSource(ruleFile: string, options: SelectRuleSourceOptions): RuleSourceSelection | null {
    return resolveRuleSourceCandidates(ruleFile, options)[0] ?? null;
}

/**
 * Returns all existing source candidates for a rule file in the same priority
 * order used by selectRuleSource().
 */
export function selectRuleSources(ruleFile: string, options: SelectRuleSourceOptions): RuleSourceSelection[] {
    return resolveRuleSourceCandidates(ruleFile, options);
}

/**
 * Returns all existing source candidates for a rule file in priority order
 * without applying bootstrap-only legacy filtering. Use this when the caller
 * needs to inspect potentially disposable legacy content before deciding.
 */
export function selectRuleSourceCandidates(ruleFile: string, options: SelectRuleSourceOptions): RuleSourceSelection[] {
    return resolveExistingRuleSourceCandidates(ruleFile, options);
}

export function applyContextDefaults(content: string, ruleFile: string, discoveryOverlay: string | null | undefined): string {
    if (!DISCOVERY_AUGMENTED_RULE_FILES.includes(ruleFile) || !discoveryOverlay) {
        return content;
    }

    // A snapshot is its heading plus `- key: value` bullets. Earlier releases could leave several
    // (including Garda's own repository snapshot) before later subsections, so remove every
    // snapshot body exactly and keep one current overlay where the first one was.
    const snapshotPattern = /^## Project Discovery Snapshot[ \t]*(?:\r?\n|$)(?:[ \t]*-[^\r\n]*(?:\r?\n|$)|[ \t]*\r?\n)*/gm;
    const trimmed = content.trimEnd();
    const firstSnapshot = trimmed.search(snapshotPattern);
    if (firstSnapshot === -1) {
        return trimmed + '\r\n\r\n' + discoveryOverlay + '\r\n';
    }
    const before = trimmed.slice(0, firstSnapshot).replace(snapshotPattern, '');
    const after = trimmed.slice(firstSnapshot).replace(snapshotPattern, '');
    const rest = after.trim() ? '\r\n\r\n' + after.replace(/^\s+/u, '') : '';
    return (before.trimEnd() ? before.trimEnd() + '\r\n\r\n' : '') + discoveryOverlay + rest + '\r\n';
}

function isReplaceableCompileGatePlaceholder(command: string): boolean {
    const normalized = command.trim();
    return normalized === UNCONFIGURED_COMPILE_GATE_COMMAND
        || /^<[^>]+>$/.test(normalized);
}

export function applyCompileGateCommandDefaults(content: string, ruleFile: string, suggestedCompileGateCommands: readonly string[]): string {
    if (ruleFile !== '40-commands.md') {
        return content;
    }

    const command = String(suggestedCompileGateCommands[0] || '').trim() || UNCONFIGURED_COMPILE_GATE_COMMAND;
    if (!command) {
        return content;
    }

    const sectionPattern = /(^### Compile Gate \(Mandatory\)[\s\S]*?```[^\r\n]*(?:\r?\n))([\s\S]*?)(\r?\n```)/m;
    const match = sectionPattern.exec(content);
    if (!match) {
        return content;
    }

    const bodyLines = match[2].split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const firstCommand = bodyLines.find((line) => !line.startsWith('#')) || '';
    if (firstCommand && !isReplaceableCompileGatePlaceholder(firstCommand)) {
        return content;
    }

    return content.replace(sectionPattern, (_match, head: string, _old: string, tail: string) => `${head}${command}${tail}`);
}

export function migrateLegacyOutputCompactionGuidance(content: string, templateContent: string): string {
    const legacyLine = '- At `depth=1` and `depth=2`, the implementation summary must include an output-compaction line; at `depth=3` it is optional. Use chars as the primary unit, keep approximate percentage when baseline is known, keep spaced breakdown formatting, and include token estimate only as a secondary note when available: `Suppressed output: ~3528 chars (~67%) (code review context ~3296 chars + DB review context ~100 chars + compile gate output ~132 chars). Token estimate: ~882.`';
    if (!content.includes(legacyLine)) return content;

    const replacement = templateContent.split(/\r?\n/).find((line) => (
        line.startsWith('- Do not add an agent-authored output-compaction line ')
    ));
    if (!replacement) return content;

    // Replace only the exact shipped legacy line; retain user wording and line endings.
    return content.replace(new RegExp(`^${escapeRegex(legacyLine)}(?=\\r?$)`, 'gm'), () => replacement);
}

export function migrateLegacyTaskTestSelectionGuidance(content: string, templateContent: string): string {
    const legacyLine = '- `garda workflow set` is a guarded workflow-config mutation surface and requires separate explicit operator approval with `--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>"`; agents must not approve workflow-config mutations for themselves.';
    const lines = templateContent.split(/\r?\n/u);
    const general = lines.find(line => line.startsWith('- Ordinary `garda workflow set` mutations '));
    const selection = lines.find(line => line.startsWith('- `task_test_selection.require_operator_confirmation` defaults '));
    if (!general || !selection) return content;
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    return content.replace(new RegExp(`^${escapeRegex(legacyLine)}(?=\\r?$)`, 'gm'), () => general + newline + selection);
}

export function applyAssistantDefaults(content: string, ruleFile: string, assistantLanguage: string, assistantBrevity: string): string {
    if (ruleFile !== '00-core.md') return content;

    return applyAssistantAnswerLines(content
        .replace(new RegExp(escapeRegex(LANGUAGE_PLACEHOLDER), 'g'), () => assistantLanguage)
        .replace(new RegExp(escapeRegex(BREVITY_PLACEHOLDER), 'g'), () => assistantBrevity),
    assistantLanguage, assistantBrevity);
}

/** Rewrites only the four lines of 00-core.md that state the answered language and brevity. */
export function applyAssistantAnswerLines(content: string, assistantLanguage: string, assistantBrevity: string): string {
    return content
        .replace(/^Respond in .+ for explanations and assistance\.$/m,
            () => `Respond in ${assistantLanguage} for explanations and assistance.`)
        .replace(/^1\. Respond in .+\.$/m, () => `1. Respond in ${assistantLanguage}.`)
        .replace(/^Default response brevity: .+\.$/m, () => `Default response brevity: ${assistantBrevity}.`)
        .replace(/^2\. Keep responses .+ unless the user explicitly asks for more or less detail\.$/m,
            () => `2. Keep responses ${assistantBrevity} unless the user explicitly asks for more or less detail.`);
}

function escapeRegex(text: string): string {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
