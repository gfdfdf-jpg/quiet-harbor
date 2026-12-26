import * as path from 'node:path';
import { pathExists } from '../core/filesystem';
import { getProjectDiscovery, readNodePackageDependencies } from '../materialization/project-discovery';
import { emitSkillSuggestedEvent } from './skill-telemetry';

import {
    anyPathMatchesSignal,
    getSignalMatches,
    normalizeSearchText,
    textContainsSignal
} from './skill-signal-matching';
import {
    aggregatePackSuggestions,
    dedupeSkillsByPack,
    type SkillSuggestion
} from './skill-suggestion-packs';

import {
    normalizeOptionalString,
    normalizeNonNegativeInteger,
    normalizeStringArray
} from './skill-manifest';

import {
    readSkillsIndex
} from './skill-index';
import type { SkillsIndexPackEntry, SkillsIndexSkillEntry } from './skill-index';
import { loadSkillsHeadlines } from './optional-skill-selection/headlines-cache';
import type { SkillsHeadlineSkillEntry } from './skill-headlines';

import {
    getSkillPacksConfigPath,
    readInstalledSkillPacks,
    listSkillPacks
} from './skill-activation';

export {
    FUZZY_ALIAS_GROUPS,
    getFuzzyAliasMap,
    containsAtWordBoundary,
    getSignalFuzzyVariants,
    textMatchesFuzzyVariant
} from './skill-signal-matching';
export { MATCH_CATEGORIES, hasDistinctSignalCoverage, dedupeSkillsByPack } from './skill-suggestion-packs';
export type { SignalMatches, SkillSuggestion } from './skill-suggestion-packs';

export interface ProjectDiscoveryData {
    source: string;
    detectedStacks: string[];
    topLevelDirectories: string[];
    relativeFiles: string[];
}

export interface SuggestionContext {
    discovery: ProjectDiscoveryData;
    taskText: string;
    taskTextLower: string;
    projectPaths: string[];
    changedPaths: string[];
    textCorpus: string;
    textCorpusLower: string;
}

const FRAMEWORKS = new Map([
    ['angular-app', { dependency: '@angular/core', markers: ['angular.json'] }],
    ['nextjs-app', { dependency: 'next', markers: ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next-env.d.ts'] }],
    ['vue-app', { dependency: 'vue', markers: ['vue.config.js', 'vue.config.ts'] }],
    ['sveltekit-app', { dependency: '@sveltejs/kit', markers: ['svelte.config.js', 'svelte.config.ts'] }]
]);

export function isFrameworkAppSkill(skillId: string): boolean {
    return FRAMEWORKS.has(skillId);
}

export function readFrameworkSkillEvidence(targetRoot: string, context: SuggestionContext): Map<string, { signal: string; dependency: boolean }> {
    const markers = new Set(['package.json', ...[...FRAMEWORKS.values()].flatMap(framework => framework.markers)]);
    const filesByPackage = new Map<string, Set<string>>();
    for (const file of context.projectPaths) {
        const basename = path.posix.basename(file);
        if (!markers.has(basename) || !pathExists(path.join(targetRoot, file))) continue;
        const directory = path.posix.dirname(file);
        const existing = filesByPackage.get(directory) ?? new Set<string>();
        existing.add(basename);
        filesByPackage.set(directory, existing);
    }

    const scopedPackages = new Set<string>();
    for (const file of context.changedPaths) {
        if (file === '..' || file.startsWith('../') || path.isAbsolute(file)) continue;
        let directory = path.posix.dirname(file);
        while (directory !== '.' && !filesByPackage.has(directory)) directory = path.posix.dirname(directory);
        scopedPackages.add(directory);
    }
    const evidence = new Map<string, { signal: string; dependency: boolean }>();
    for (const directory of context.changedPaths.length ? scopedPackages : filesByPackage.keys()) {
        const files = filesByPackage.get(directory);
        if (!files) continue;
        const dependencies = files.has('package.json') ? readNodePackageDependencies(path.join(targetRoot, directory)) : new Set<string>();
        for (const [skillId, framework] of FRAMEWORKS) {
            if (dependencies.has(framework.dependency)) {
                evidence.set(skillId, { signal: framework.dependency, dependency: true });
            } else if (!evidence.has(skillId)) {
                const marker = framework.markers.find(file => files.has(file));
                if (marker) evidence.set(skillId, { signal: marker, dependency: false });
            }
        }
    }
    return evidence;
}

export interface SkillScoringEntry {
    id: string;
    name: string;
    pack: string;
    summary: string;
    tags: string[];
    aliases: string[];
    stack_signals: string[];
    task_signals: string[];
    changed_path_signals: string[];
    priority: number;
    deprecated: boolean;
    implemented: boolean;
    source?: 'builtin_pack' | 'installed_optional' | 'custom_live';
    directory?: string | null;
}

interface SuggestSkillsOptions {
    taskText?: unknown;
    changedPaths?: unknown;
    limit?: unknown;
    packLimit?: unknown;
    taskId?: unknown;
}

const SUGGESTED_SKILL_MIN_SCORE = 75;
const SUGGESTED_PACK_MIN_SCORE = 75;

function normalizeChangedPath(targetRoot: string, value: unknown): string | null {
    const text = String(value || '').trim();
    if (!text) {
        return null;
    }

    if (!path.isAbsolute(text)) {
        return text.replace(/\\/g, '/');
    }

    const resolvedRoot = path.resolve(targetRoot);
    const resolvedPath = path.resolve(text);
    const relativePath = path.relative(resolvedRoot, resolvedPath).replace(/\\/g, '/');
    if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
        return relativePath;
    }

    return resolvedPath.replace(/\\/g, '/');
}

export function buildSuggestionContext(targetRoot: string, taskText: unknown, changedPaths: unknown): SuggestionContext {
    const discovery = getProjectDiscovery(targetRoot) as ProjectDiscoveryData;
    const normalizedChangedPaths = normalizeStringArray(changedPaths)
        .map((item) => normalizeChangedPath(targetRoot, item))
        .filter((item): item is string => item !== null);
    const projectPaths = Array.isArray(discovery.relativeFiles) ? discovery.relativeFiles : [];
    const taskTextValue = String(taskText || '').trim();
    const textCorpus = [
        taskTextValue,
        ...discovery.detectedStacks,
        ...discovery.topLevelDirectories,
        ...projectPaths,
        ...normalizedChangedPaths
    ].join('\n');

    return {
        discovery,
        taskText: taskTextValue,
        taskTextLower: normalizeSearchText(taskTextValue),
        projectPaths,
        changedPaths: normalizedChangedPaths,
        textCorpus,
        textCorpusLower: normalizeSearchText(textCorpus)
    };
}

export function scoreSkillSuggestion(
    skill: SkillScoringEntry,
    context: SuggestionContext,
    installedPackIds: readonly string[]
): SkillSuggestion | null {
    const aliasSignals = [
        skill.id,
        skill.name,
        ...skill.aliases
    ];

    const stackMatches = getSignalMatches(skill.stack_signals, (signal: string) => (
        textContainsSignal(context.textCorpusLower, signal) || anyPathMatchesSignal(context.projectPaths, signal)
    ));
    const taskMatches = getSignalMatches(skill.task_signals, (signal: string) => (
        textContainsSignal(context.taskTextLower, signal)
    ));
    const changedPathMatches = getSignalMatches(skill.changed_path_signals, (signal: string) => (
        anyPathMatchesSignal(context.changedPaths, signal)
    ));
    const projectPathMatches = getSignalMatches(skill.changed_path_signals, (signal: string) => (
        anyPathMatchesSignal(context.projectPaths, signal)
    )).filter((signal: string) => !changedPathMatches.includes(signal));
    const aliasMatches = getSignalMatches(aliasSignals, (signal: string) => (
        textContainsSignal(context.taskTextLower, signal) || anyPathMatchesSignal(context.changedPaths, signal)
    ));

    const evidenceCount =
        stackMatches.length +
        taskMatches.length +
        changedPathMatches.length +
        projectPathMatches.length +
        aliasMatches.length;

    if (evidenceCount === 0) {
        return null;
    }

    if (skill.stack_signals.length > 0 && stackMatches.length === 0 && aliasMatches.length === 0) {
        return null;
    }

    let score = 0;
    score += stackMatches.length * 40;
    score += taskMatches.length * 24;
    score += changedPathMatches.length * 30;
    score += projectPathMatches.length * 10;
    score += aliasMatches.length * 12;
    score += Math.min(Number(skill.priority || 0), 100) / 100;
    if (skill.deprecated) {
        score -= 25;
    }

    return {
        id: skill.id,
        name: skill.name,
        pack: skill.pack,
        summary: skill.summary,
        score,
        installed: skill.source === 'custom_live' || skill.source === 'installed_optional' || installedPackIds.includes(skill.pack),
        source: skill.source || (installedPackIds.includes(skill.pack) ? 'installed_optional' : 'builtin_pack'),
        directory: skill.directory || null,
        matches: {
            stack_signals: stackMatches,
            task_signals: taskMatches,
            changed_path_signals: changedPathMatches,
            project_path_signals: projectPathMatches,
            aliases_or_tags: aliasMatches
        }
    };
}

function toIndexScoringEntry(
    skill: SkillsIndexSkillEntry,
    installedPackIds: readonly string[],
    customLiveSkillsById: ReadonlyMap<string, SkillsHeadlineSkillEntry>
): SkillScoringEntry {
    const customLiveSkill = customLiveSkillsById.get(skill.id);
    return {
        ...skill,
        source: customLiveSkill
            ? 'custom_live'
            : installedPackIds.includes(skill.pack)
                ? 'installed_optional'
                : 'builtin_pack',
        directory: customLiveSkill?.directory || null
    };
}

function hasLiveSkillEntrypoint(bundleRoot: string, skill: SkillsHeadlineSkillEntry): boolean {
    const skillDirectory = String(skill.directory || skill.id || '').trim();
    if (!skillDirectory) {
        return false;
    }
    return pathExists(path.join(bundleRoot, 'live', 'skills', skillDirectory, 'SKILL.md'));
}

function getCustomLiveSkills(bundleRoot: string): SkillsHeadlineSkillEntry[] {
    const loadedHeadlines = loadSkillsHeadlines(bundleRoot, 'optional');
    const skills = Array.isArray(loadedHeadlines?.skills) ? loadedHeadlines.skills : [];
    return skills
        .filter((skill) => (
            skill.source === 'custom_live'
            && skill.implemented
            && skill.review_binding === 'general_purpose'
            && hasLiveSkillEntrypoint(bundleRoot, skill)
        ))
        .sort((left, right) => left.id.localeCompare(right.id));
}

function toCustomLiveScoringEntry(skill: SkillsHeadlineSkillEntry): SkillScoringEntry {
    return {
        id: skill.id,
        name: skill.name,
        pack: skill.pack || 'custom',
        summary: skill.summary,
        tags: [...skill.tags],
        aliases: [...skill.aliases],
        stack_signals: [],
        task_signals: [...skill.task_signals],
        changed_path_signals: [...skill.changed_path_signals],
        priority: 50,
        deprecated: false,
        implemented: skill.implemented,
        source: 'custom_live',
        directory: skill.directory || skill.id
    };
}

function isSkillAvailableLocally(skill: SkillSuggestion, liveSkillDirectorySet: ReadonlySet<string>): boolean {
    if (skill.source === 'custom_live') {
        return true;
    }
    const directory = String(skill.directory || '').trim();
    return liveSkillDirectorySet.has(skill.id) || (!!directory && liveSkillDirectorySet.has(directory));
}

/** Scores the indexed skills and the custom live skills missing from the index, strongest first. */
function rankSkillSuggestions(
    bundleRoot: string,
    indexedSkills: readonly SkillsIndexSkillEntry[],
    context: SuggestionContext,
    installedPackIds: readonly string[]
): SkillSuggestion[] {
    const customLiveSkills = getCustomLiveSkills(bundleRoot);
    const customLiveSkillsById = new Map(customLiveSkills.map((skill) => [skill.id, skill]));
    const indexedSkillIds = new Set(indexedSkills.map((skill: SkillsIndexSkillEntry) => skill.id));
    const supplementalCustomLiveSkills = customLiveSkills
        .filter((skill) => !indexedSkillIds.has(skill.id))
        .map(toCustomLiveScoringEntry);

    return [
        ...indexedSkills
            .filter((skill: SkillsIndexSkillEntry) => skill.implemented)
            .map((skill: SkillsIndexSkillEntry) => toIndexScoringEntry(skill, installedPackIds, customLiveSkillsById)),
        ...supplementalCustomLiveSkills
    ]
        .filter((skill) => skill.implemented)
        .map((skill) => scoreSkillSuggestion(skill, context, installedPackIds))
        .filter((skill): skill is SkillSuggestion => skill !== null)
        .sort((left: SkillSuggestion, right: SkillSuggestion) => {
            if (right.score !== left.score) {
                return right.score - left.score;
            }
            return left.id.localeCompare(right.id);
        });
}

export function suggestSkills(bundleRoot: string, targetRoot: string, options: SuggestSkillsOptions = {}) {
    const { indexPath, payload } = readSkillsIndex(bundleRoot);
    const { installedPackIds } = readInstalledSkillPacks(bundleRoot);
    const listing = listSkillPacks(bundleRoot, { refreshHeadlines: false });
    const liveSkillDirectorySet = new Set(listing.liveSkillDirectories);
    const context = buildSuggestionContext(targetRoot, options.taskText || '', options.changedPaths || []);
    const packIndex = new Map<string, SkillsIndexPackEntry>(payload.packs.map((pack: SkillsIndexPackEntry) => [pack.id, pack]));
    const limit = normalizeNonNegativeInteger(options.limit, 7) || 7;
    const packLimit = normalizeNonNegativeInteger(options.packLimit, 5) || 5;
    const allSkillSuggestions = rankSkillSuggestions(bundleRoot, payload.skills, context, installedPackIds);

    const availableRelevantSkillsFull = allSkillSuggestions.filter((skill: SkillSuggestion) => (
        isSkillAvailableLocally(skill, liveSkillDirectorySet)
    ));
    const suggestedSkillsFull = allSkillSuggestions.filter((skill: SkillSuggestion) => (
        !isSkillAvailableLocally(skill, liveSkillDirectorySet) &&
        skill.score >= SUGGESTED_SKILL_MIN_SCORE
    ));

    // Pack aggregation uses the full (non-deduped) skill lists so pack
    // scores and match summaries remain comprehensive.
    const availableRelevantPacks = aggregatePackSuggestions(
        availableRelevantSkillsFull.filter((skill) => skill.source !== 'custom_live'),
        packIndex,
        installedPackIds
    );
    const suggestedPacks = aggregatePackSuggestions(suggestedSkillsFull, packIndex, installedPackIds)
        .filter((pack) => !pack.installed && pack.score >= SUGGESTED_PACK_MIN_SCORE);

    // Dedupe same-pack skills to keep top-N diverse across packs.
    const suggestedDedupe = dedupeSkillsByPack(suggestedSkillsFull);
    const availableDedupe = dedupeSkillsByPack(availableRelevantSkillsFull);

    const cappedSuggestedSkills = suggestedDedupe.primary.slice(0, limit);

    // Emit skill_suggested telemetry when a taskId is provided.
    const taskId = normalizeOptionalString(options.taskId);
    if (taskId) {
        for (const suggestion of cappedSuggestedSkills) {
            emitSkillSuggestedEvent(bundleRoot, taskId, {
                id: suggestion.id,
                pack: suggestion.pack,
                score: suggestion.score,
                matches: null
            }, 'context_match', undefined);
        }
    }

    return {
        bundleRoot,
        targetRoot: path.resolve(targetRoot),
        indexPath,
        configPath: getSkillPacksConfigPath(bundleRoot),
        installedPackIds,
        baselineSkillDirectories: [...listing.baselineSkillDirectories],
        liveSkillDirectories: [...listing.liveSkillDirectories],
        installedOptionalSkillDirectories: [...listing.installedOptionalSkillDirectories],
        customSkillDirectories: [...listing.customSkillDirectories],
        taskText: context.taskText,
        changedPaths: context.changedPaths,
        discovery: {
            source: context.discovery.source,
            detectedStacks: context.discovery.detectedStacks,
            topLevelDirectories: context.discovery.topLevelDirectories
        },
        availableRelevantPacks: availableRelevantPacks.slice(0, packLimit),
        availableRelevantSkills: availableDedupe.primary.slice(0, limit),
        suggestedPacks: suggestedPacks.slice(0, packLimit),
        suggestedSkills: cappedSuggestedSkills,
        collapsedSamePackSkills: suggestedDedupe.collapsed,
        collapsedAvailableRelevantSkills: availableDedupe.collapsed
    };
}
