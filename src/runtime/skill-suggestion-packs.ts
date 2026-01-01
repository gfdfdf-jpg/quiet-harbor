import type { SkillsIndexPackEntry } from './skill-index';

type SignalMatchCategory =
    | 'stack_signals'
    | 'task_signals'
    | 'changed_path_signals'
    | 'project_path_signals'
    | 'aliases_or_tags';

export interface SignalMatches {
    stack_signals: string[];
    task_signals: string[];
    changed_path_signals: string[];
    project_path_signals: string[];
    aliases_or_tags: string[];
}

export interface SkillSuggestion {
    id: string;
    name: string;
    pack: string;
    summary: string;
    score: number;
    installed: boolean;
    source?: 'builtin_pack' | 'installed_optional' | 'custom_live';
    directory?: string | null;
    matches: SignalMatches;
}

interface PackSuggestionAggregate {
    id: string;
    score: number;
    skillIds: string[];
    matches: SignalMatches;
}

interface PackSuggestion {
    id: string;
    label: string;
    description: string;
    implemented: boolean;
    collidesWithBaseline: boolean;
    score: number;
    installed: boolean;
    skillIds: string[];
    matches: SignalMatches;
}

interface DedupeSkillsResult {
    primary: SkillSuggestion[];
    collapsed: SkillSuggestion[];
}

function createEmptySignalMatches(): SignalMatches {
    return {
        stack_signals: [],
        task_signals: [],
        changed_path_signals: [],
        project_path_signals: [],
        aliases_or_tags: []
    };
}

// Same-pack dedupe – keeps the top-N suggestion list diverse across packs.
// The strongest skill per pack is always preserved.  Additional
// same-pack skills survive only when they contribute evidence in a signal
// category the primary skill does not cover.
export const MATCH_CATEGORIES = Object.freeze([
    'stack_signals', 'task_signals', 'changed_path_signals',
    'project_path_signals', 'aliases_or_tags'
]) as readonly SignalMatchCategory[];

export function hasDistinctSignalCoverage(primarySkill: SkillSuggestion, candidateSkill: SkillSuggestion): boolean {
    const pm = primarySkill.matches;
    const cm = candidateSkill.matches;
    for (const category of MATCH_CATEGORIES) {
        const primaryMatches = pm ? pm[category] : undefined;
        const candidateMatches = cm ? cm[category] : undefined;
        const primaryEmpty = !primaryMatches || primaryMatches.length === 0;
        const candidateHas = candidateMatches != null && candidateMatches.length > 0;
        if (primaryEmpty && candidateHas) {
            return true;
        }
    }
    return false;
}

export function dedupeSkillsByPack(sortedSkills: readonly SkillSuggestion[]): DedupeSkillsResult {
    const topByPack = new Map<string, SkillSuggestion>();
    const primary: SkillSuggestion[] = [];
    const collapsed: SkillSuggestion[] = [];

    for (const skill of sortedSkills) {
        const existing = topByPack.get(skill.pack);
        if (!existing) {
            topByPack.set(skill.pack, skill);
            primary.push(skill);
            continue;
        }
        if (hasDistinctSignalCoverage(existing, skill)) {
            primary.push(skill);
            continue;
        }
        collapsed.push(skill);
    }

    return { primary, collapsed };
}

export function aggregatePackSuggestions(
    skillSuggestions: readonly SkillSuggestion[],
    packIndex: Map<string, SkillsIndexPackEntry>,
    installedPackIds: readonly string[]
): PackSuggestion[] {
    const byPackId = new Map<string, PackSuggestionAggregate>();

    for (const suggestion of skillSuggestions) {
        const existing = byPackId.get(suggestion.pack) || {
            id: suggestion.pack,
            score: 0,
            skillIds: [],
            matches: createEmptySignalMatches()
        };

        existing.score = Math.max(existing.score, suggestion.score);
        existing.skillIds.push(suggestion.id);

        for (const key of MATCH_CATEGORIES) {
            for (const item of suggestion.matches[key]) {
                if (!existing.matches[key].includes(item)) {
                    existing.matches[key].push(item);
                }
            }
        }

        byPackId.set(suggestion.pack, existing);
    }

    return Array.from(byPackId.values())
        .map((entry: PackSuggestionAggregate) => {
            const pack = packIndex.get(entry.id);
            return {
                id: entry.id,
                label: pack?.label ?? entry.id,
                description: pack?.description ?? '',
                implemented: pack?.implemented !== false,
                collidesWithBaseline: pack?.collides_with_baseline === true,
                score: entry.score,
                installed: installedPackIds.includes(entry.id),
                skillIds: entry.skillIds.sort(),
                matches: entry.matches
            };
        })
        .sort((left: PackSuggestion, right: PackSuggestion) => {
            if (right.score !== left.score) {
                return right.score - left.score;
            }
            return left.id.localeCompare(right.id);
        });
}
