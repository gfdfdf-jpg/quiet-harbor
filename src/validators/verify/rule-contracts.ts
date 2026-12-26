import * as path from 'node:path';
import {
    getBundleCliCommand,
    getSourceCliCommand,
    resolveBundleName
} from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { getCompileCommands } from '../../gates/compile/compile-gate';
import { getRuleContractSnippetAlternatives } from '../../materialization/rule-contract-snippets';
import { getTaskModeRuleSectionMigrations } from '../../materialization/rule-contracts';
import { PROJECT_COMMAND_PLACEHOLDERS, RULE_FILES } from '../workspace-layout';

function escapeRegex(text: string): string {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getMarkdownHeadingLevel(heading: string): number {
    const headingPrefixMatch = heading.trim().match(/^(#+)\s+/);
    if (!headingPrefixMatch) {
        return 0;
    }
    return headingPrefixMatch[1].length;
}

function getMarkdownSection(content: string, heading: string): string | null {
    const headingLevel = getMarkdownHeadingLevel(heading);
    if (headingLevel === 0) {
        return null;
    }

    const headingPattern = new RegExp(`^${escapeRegex(heading)}\\s*$`, 'm');
    const headingMatch = headingPattern.exec(content);
    if (!headingMatch) {
        return null;
    }

    const sectionStart = headingMatch.index;
    const searchStart = sectionStart + headingMatch[0].length;
    const remainder = content.slice(searchStart);
    const nextHeadingPattern = new RegExp(`^#{1,${headingLevel}}\\s+`, 'm');
    const nextHeadingMatch = nextHeadingPattern.exec(remainder);
    const sectionEnd = nextHeadingMatch
        ? searchStart + nextHeadingMatch.index
        : content.length;

    return content.slice(sectionStart, sectionEnd);
}

function normalizeMarkdownSectionForComparison(content: string): string {
    return String(content).replace(/\r?\n/g, '\n').trim();
}

function requiresExactTaskModeRuleSectionParity(heading: string): boolean {
    return heading === '## Integrity Priority Rules';
}

export function detectCommandsViolations(targetRoot: string): string[] {
    const violations: string[] = [];
    const commandsPath = path.join(targetRoot, resolveBundleName() + '/live/docs/agent-rules/40-commands.md');
    if (!pathExists(commandsPath)) return violations;
    const content = readTextFile(commandsPath);
    const requiredSnippets = [
        `${getBundleCliCommand()} gate enter-task-mode`,
        `${getBundleCliCommand()} gate load-rule-pack`,
        '### Compile Gate (Mandatory)',
        `${getBundleCliCommand()} gate classify-change`,
        `${getBundleCliCommand()} gate compile-gate`,
        `${getBundleCliCommand()} gate required-reviews-check`,
        `${getBundleCliCommand()} gate doc-impact-gate`,
        `${getBundleCliCommand()} gate completion-gate`,
        `${getBundleCliCommand()} gate log-task-event`,
        `${getBundleCliCommand()} gate task-events-summary`,
        `${getBundleCliCommand()} gate build-scoped-diff`,
        `${getBundleCliCommand()} gate build-review-context`,
        `${getBundleCliCommand()} gate validate-manifest`,
        '40-command-reference.md'
    ];
    for (const requiredSnippet of requiredSnippets) {
        const alternatives = getCommandSnippetAlternatives(requiredSnippet);
        const present = alternatives.some((alternative) => content.includes(alternative));
        if (!present) {
            violations.push(`40-commands.md must include gate contract snippet '${requiredSnippet}'.`);
        }
    }
    for (const placeholder of PROJECT_COMMAND_PLACEHOLDERS) {
        if (content.includes(placeholder)) {
            violations.push(`40-commands.md contains unresolved command placeholder: ${placeholder}`);
        }
    }
    try {
        getCompileCommands(commandsPath, { allowUnconfiguredSentinel: true });
    } catch (error) {
        violations.push('40-commands.md compile gate command contract violation: ' + (error instanceof Error ? error.message : String(error)));
    }
    const commandReferencePath = path.join(targetRoot, resolveBundleName() + '/live/docs/agent-rules/40-command-reference.md');
    if (!pathExists(commandReferencePath)) {
        violations.push('40-command-reference.md must exist when 40-commands.md defers tool-specific command tables.');
    } else {
        const appendixContent = readTextFile(commandReferencePath);
        const appendixSnippets = [
            '## Version Control (git)',
            '## Package Managers',
            '## Build, Lint, And Type-Check',
            '## Search And File Inspection',
            '## Containers And Infrastructure',
            '`rg -l --max-count=5',
            '`docker logs --tail 50',
            '`--noEmit --pretty false`',
            '`--format=compact`'
        ];
        for (const snippet of appendixSnippets) {
            if (!appendixContent.includes(snippet)) {
                violations.push(`40-command-reference.md must include command-reference snippet '${snippet}'.`);
            }
        }
    }
    return violations;
}

export function detectTaskModeRuleContractViolations(targetRoot: string): string[] {
    const violations: string[] = [];

    for (const migration of getTaskModeRuleSectionMigrations()) {
        const fullPath = path.join(targetRoot, migration.liveRelativePath);
        if (!pathExists(fullPath)) {
            continue;
        }

        const content = readTextFile(fullPath);
        const fileLabel = path.basename(migration.liveRelativePath);
        const sectionContent = getMarkdownSection(content, migration.heading);
        const templatePath = path.join(targetRoot, migration.templateRelativePath);
        if (requiresExactTaskModeRuleSectionParity(migration.heading) && pathExists(templatePath)) {
            const templateSection = getMarkdownSection(readTextFile(templatePath), migration.heading);
            if (templateSection) {
                if (
                    sectionContent == null
                    || normalizeMarkdownSectionForComparison(sectionContent)
                        !== normalizeMarkdownSectionForComparison(templateSection)
                ) {
                    violations.push(`${fileLabel} section '${migration.heading}' must stay synchronized with template source.`);
                    continue;
                }
            }
        }

        const fallbackSectionContent = sectionContent ?? '';
        for (const snippet of migration.requiredSnippets) {
            const alternatives = getCommandSnippetAlternatives(snippet);
            let present = false;
            for (const candidate of alternatives) {
                if (fallbackSectionContent.includes(candidate)) {
                    present = true;
                    break;
                }
            }
            if (!present) {
                violations.push(`${fileLabel} must include task-mode contract snippet '${snippet}'.`);
            }
        }
    }

    return violations;
}

function getCommandSnippetAlternatives(snippet: string): string[] {
    const normalizedSnippet = String(snippet || '');
    const wordingAlternatives = getRuleContractSnippetAlternatives(normalizedSnippet);
    if (wordingAlternatives.length > 1) return [...wordingAlternatives];
    const effectiveBundlePath = getBundleCliCommand();
    if (!normalizedSnippet.includes(effectiveBundlePath)) {
        return [normalizedSnippet];
    }

    const sourcePath = getSourceCliCommand();
    return [
        normalizedSnippet,
        normalizedSnippet.replace(effectiveBundlePath, sourcePath)
    ];
}

export function detectCoreRuleViolations(
    targetRoot: string,
    assistantLanguage: string | null,
    assistantBrevity: string | null
): string[] {
    const violations: string[] = [];
    const coreRulesPath = path.join(targetRoot, resolveBundleName() + '/live/docs/agent-rules/00-core.md');
    if (!pathExists(coreRulesPath)) {
        violations.push('00-core.md missing; core contract validation failed.');
        return violations;
    }
    const content = readTextFile(coreRulesPath);
    if (!/^Respond in .+ for explanations and assistance\.$/m.test(content)) {
        violations.push('00-core.md must define configured assistant language sentence.');
    }
    if (!/^Default response brevity: .+\.$/m.test(content)) {
        violations.push('00-core.md must define configured assistant response brevity sentence.');
    }
    if (assistantLanguage) {
        const expectedLanguageLine = `Respond in ${assistantLanguage} for explanations and assistance.`;
        const expectedLanguagePattern = new RegExp(`^${escapeRegex(expectedLanguageLine)}$`, 'm');
        if (!expectedLanguagePattern.test(content)) {
            violations.push(`00-core.md language does not match init answers artifact. Expected: '${expectedLanguageLine}'.`);
        }
    }
    if (assistantBrevity) {
        const expectedBrevityLine = `Default response brevity: ${assistantBrevity}.`;
        const expectedBrevityPattern = new RegExp(`^${escapeRegex(expectedBrevityLine)}$`, 'm');
        if (!expectedBrevityPattern.test(content)) {
            violations.push(`00-core.md response brevity does not match init answers artifact. Expected: '${expectedBrevityLine}'.`);
        }
    }
    return violations;
}

export function detectEntrypointViolations(targetRoot: string, canonicalEntrypoint: string | null): string[] {
    const violations: string[] = [];
    if (!canonicalEntrypoint) return violations;
    const entrypointPath = path.join(targetRoot, canonicalEntrypoint);
    if (!pathExists(entrypointPath)) {
        violations.push(`Canonical entrypoint missing: ${canonicalEntrypoint}`);
        return violations;
    }
    const content = readTextFile(entrypointPath);
    if (!/^# Garda Agent Orchestrator Rule Index$/m.test(content)) {
        violations.push(`${canonicalEntrypoint} must contain canonical rule index content.`);
    }
    const rulePathPattern = new RegExp(`${escapeRegex(resolveBundleName())}\\/live\\/docs\\/agent-rules\\/[0-9]{2}[-a-z]+\\.md`, 'g');
    const ruleLinks = content.match(rulePathPattern);
    const uniqueRuleLinks = ruleLinks ? Array.from(new Set(ruleLinks)) : [];
    if (uniqueRuleLinks.length < RULE_FILES.length) {
        violations.push(`${canonicalEntrypoint} has fewer rule links than expected. Found=${uniqueRuleLinks.length}, ExpectedAtLeast=${RULE_FILES.length}`);
    }
    for (const ruleLink of uniqueRuleLinks) {
        if (!pathExists(path.join(targetRoot, ruleLink))) {
            violations.push(`${canonicalEntrypoint} route target missing: ${ruleLink}`);
        }
    }
    return violations;
}
