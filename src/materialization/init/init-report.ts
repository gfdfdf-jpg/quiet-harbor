import { resolveBundleName } from '../../core/constants';
import type { ProjectMemoryBootstrapReport } from '../project-memory/project-memory-builder';
import { ruleRefreshReportLines } from '../rule-refresh-files';
import type {
    InitProjectDiscovery,
    ReviewCapabilitiesSyncResult,
    RuleSourceMapEntry,
    SourceInventory
} from './init-contracts';

interface BuildInitReportOptions {
    timestampIso: string;
    projectName: string;
    targetRoot: string;
    ruleSourceMap: RuleSourceMapEntry[];
    ruleFiles: readonly string[];
    copiedSupportDirs: number;
    configMergeStatuses: Record<string, string>;
    lang: string;
    brevity: string;
    trimmedSoT: string;
    enforceNoAutoCommit: boolean;
    tokenEconomyEnabled: boolean;
    discovery: InitProjectDiscovery;
    sourceInventory: SourceInventory;
    reviewCapabilitiesSync: ReviewCapabilitiesSyncResult | null;
    projectMemoryBootstrapReport: ProjectMemoryBootstrapReport;
    projectMemoryMaintenanceSummaryLine: string;
    projectMemoryRefreshHandoffPrompt: string;
    optionalQualityChecksNotice: string | null;
    legacyStyleGuidanceActive?: boolean;
}

function listEnabledOptionalReviews(reviewCapabilitiesSync: ReviewCapabilitiesSyncResult | null): string[] {
    return reviewCapabilitiesSync
        ? Object.entries(reviewCapabilitiesSync.capabilities)
            .filter(([key, enabled]) => !['code', 'db', 'security', 'refactor'].includes(key) && enabled)
            .map(([key]) => key)
            .sort()
        : [];
}

function buildConfigMergeLines(configMergeStatuses: Record<string, string>): string[] {
    return [
        '- Review capabilities config sync policy: preserve existing live values, normalize legacy keys/shapes, and fill missing keys from template.',
        `- Review capabilities config merge status: ${configMergeStatuses['review-capabilities'] || 'n/a'}`,
        '- Paths config sync policy: preserve existing live values, normalize legacy keys/shapes, and fill missing keys from template.',
        `- Paths config merge status: ${configMergeStatuses['paths'] || 'n/a'}`,
        '- Token economy config sync policy: preserve existing live values, normalize legacy keys/shapes, and fill missing keys from template.',
        `- Token economy config merge status: ${configMergeStatuses['token-economy'] || 'n/a'}`,
        '- Output filters config sync policy: preserve existing live values, normalize legacy keys/shapes, and fill missing keys from template.',
        `- Output filters config merge status: ${configMergeStatuses['output-filters'] || 'n/a'}`,
        '- Skill packs config sync policy: preserve existing live values, normalize legacy keys/shapes, and fill missing keys from template.',
        `- Skill packs config merge status: ${configMergeStatuses['skill-packs'] || 'n/a'}`,
        '- Optional skill selection policy config sync policy: preserve existing live values and fill missing keys from template.',
        `- Optional skill selection policy config merge status: ${configMergeStatuses['optional-skill-selection-policy'] || 'n/a'}`,
        '- Isolation mode config sync policy: preserve existing live values, fill missing keys from template.',
        `- Isolation mode config merge status: ${configMergeStatuses['isolation-mode'] || 'n/a'}`,
        '- Profiles config sync policy: preserve existing live values and user profiles, fill ordinary missing keys from template, and keep legacy remediation-mode policy omission FULL-only until explicit migration.',
        `- Profiles config merge status: ${configMergeStatuses['profiles'] || 'n/a'}`,
        '- Review artifact storage config sync policy: preserve existing live values, fill missing keys from template.',
        `- Review artifact storage config merge status: ${configMergeStatuses['review-artifact-storage'] || 'n/a'}`,
        '- Runtime retention config sync policy: preserve existing live values, fill missing keys from template.',
        `- Runtime retention config merge status: ${configMergeStatuses['runtime-retention'] || 'n/a'}`,
        '- Workflow config sync policy: preserve existing live values, fill missing keys from template; if the live file is missing, malformed, or non-object, apply template defaults and report the effective task test validation setting.',
        `- Workflow config merge status: ${configMergeStatuses['workflow-config'] || 'n/a'}`,
        '- Root config manifest sync policy: rewrite the canonical root manifest from template on every init/update.',
        `- Root config manifest merge status: ${configMergeStatuses['garda.config'] || 'n/a'}`
    ];
}

function buildUpdateNoticeLines(
    legacyStyleGuidanceActive: boolean | undefined,
    templateUpdateNotices: ProjectMemoryBootstrapReport['seed']['template_update_notices']
): string[] {
    const tick = '`';
    const lines: string[] = [];

    if (legacyStyleGuidanceActive) {
        lines.push('', '## Update Notices');
        lines.push('- **Style Guidance Update**: A new style contract is available, but was not applied because `docs/project-memory/` already has content and your `30-code-style.md` contains custom rules.');
        lines.push(`- The updated templates have been scaffolded as ${tick}${resolveBundleName()}/live/docs/agent-rules/30-code-style.template.md${tick} and ${tick}${resolveBundleName()}/live/docs/project-memory/conventions.template.md${tick}.`);
        lines.push('- Review them and manually update your code style or project memory to adopt the new contract. Delete the `.legacy-style-contract` marker when done.');
    }

    if (templateUpdateNotices.length > 0) {
        lines.push('', '## Project Memory Update Notices');
        lines.push(`- Existing files under ${tick}${resolveBundleName()}/live/docs/project-memory${tick} are user-owned and were preserved.`);
        lines.push('- Template guidance changed for the files below; review manually if you want to adopt the new guidance.');
        for (const notice of templateUpdateNotices) {
            lines.push(`- ${tick}${notice.livePath}${tick} preserved; compare with template ${tick}${notice.templatePath}${tick}.`);
        }
    }

    return lines;
}

export function buildInitReportLines(opts: BuildInitReportOptions): string[] {
    const {
        timestampIso,
        projectName,
        targetRoot,
        ruleSourceMap,
        ruleFiles,
        copiedSupportDirs,
        configMergeStatuses,
        lang,
        brevity,
        trimmedSoT,
        enforceNoAutoCommit,
        tokenEconomyEnabled,
        discovery,
        sourceInventory,
        reviewCapabilitiesSync,
        projectMemoryBootstrapReport,
        projectMemoryMaintenanceSummaryLine,
        projectMemoryRefreshHandoffPrompt,
        optionalQualityChecksNotice,
        legacyStyleGuidanceActive
    } = opts;
    const normalized = targetRoot.replace(/\\/g, '/');
    const tick = '`';
    const stackSummary = discovery.detectedStacks.length > 0
        ? discovery.detectedStacks.join(', ')
        : 'none detected';
    const dirSummary = discovery.topLevelDirectories.length > 0
        ? discovery.topLevelDirectories.slice(0, 10).join(', ')
        : 'none detected';
    const enabledOptionalReviews = listEnabledOptionalReviews(reviewCapabilitiesSync);

    const lines = [
        '# Init Report', '',
        `Generated at: ${timestampIso}`,
        `Project: ${projectName}`,
        `Target root: ${normalized}`, '',
        '## Summary',
        `- Rule files materialized in ${tick}${resolveBundleName()}/live/docs/agent-rules${tick}: ${ruleFiles.length}`,
        `- Support directories synced into ${tick}${resolveBundleName()}/live${tick}: ${copiedSupportDirs}`,
        ...buildConfigMergeLines(configMergeStatuses),
        `- Assistant response language: ${lang}`,
        `- Assistant response brevity: ${brevity}`,
        `- Source of truth entrypoint: ${trimmedSoT}`,
        `- Hard no-auto-commit guard: ${enforceNoAutoCommit ? 'enabled' : 'disabled'}`,
        `- Token economy mode: ${tokenEconomyEnabled ? 'enabled' : 'disabled'}`,
        `- Project discovery source: ${discovery.source}`,
        `- Project discovery stack signals: ${stackSummary}`,
        `- Project discovery top-level directories: ${dirSummary}`,
        `- Legacy docs discovered in \`docs/agent-rules\`: ${sourceInventory.legacyRuleFiles.length} files`,
        `- Optional review capabilities enabled from live skills: ${enabledOptionalReviews.length > 0 ? enabledOptionalReviews.join(', ') : 'none'}`,
        '- Project memory sync policy: add missing seed files only; preserve existing user-owned files without overwrite.',
        `- ${projectMemoryMaintenanceSummaryLine}`,
        `- Project memory init/refresh prompt: ${projectMemoryRefreshHandoffPrompt}`,
        `- Project memory copied missing files: ${projectMemoryBootstrapReport.seed.copied_files.length > 0 ? projectMemoryBootstrapReport.seed.copied_files.join(', ') : 'none'}`,
        `- Project memory preserved files: ${projectMemoryBootstrapReport.seed.preserved_files.length}`,
        `- Project memory template update notices: ${projectMemoryBootstrapReport.seed.template_update_notices.length}`,
        ...(optionalQualityChecksNotice ? [`- Optional quality checks notice: ${optionalQualityChecksNotice}`] : []),
        '- Contract migration snippets auto-applied: 0',
        '- No files were moved or deleted; discovery sources were read-only.', '',
        '## Rule Source Mapping',
        '| Rule file | Source | Origin | Destination |',
        '|---|---|---|---|'
    ];

    for (const item of ruleSourceMap) {
        lines.push(`| ${item.ruleFile} | ${tick}${item.source}${tick} | ${item.origin} | ${tick}${item.destination}${tick} |`);
    }

    lines.push('', ...ruleRefreshReportLines(ruleSourceMap));
    lines.push('', '## Context Fill Policy');
    lines.push('- Project-owned rules (`10/20/30`) prefer legacy docs, then live content, then template defaults.');
    lines.push('- Garda-owned rules (`00/35/70/80/90`) always use current templates. Mixed rules (`40/50/60`) refresh marked Garda sections and retain project bytes; unrecognized structures are preserved with warnings. Prior replaced live copies are saved under runtime/update-reports.');
    lines.push(`- Selected source-of-truth entrypoint (${tick}${trimmedSoT}${tick}) is provided by installer and points to ${tick}${resolveBundleName()}/live/docs/agent-rules/*${tick}.`);
    lines.push(...buildUpdateNoticeLines(legacyStyleGuidanceActive, projectMemoryBootstrapReport.seed.template_update_notices));

    return lines;
}
