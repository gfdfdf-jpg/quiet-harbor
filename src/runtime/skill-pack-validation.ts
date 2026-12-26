import * as path from 'node:path';
import { pathExists } from '../core/filesystem';
import { readSkillContentInputs } from './skill-content-inputs';
import { scanSkillContent, type SkillContentFinding } from './skill-content-scan';
import {
    BASELINE_SKILL_DIRECTORIES,
    collectMissingReferenceIssues,
    getBuiltinSkillPackDefinition,
    isRetiredBaselineSkillDirectory,
    readBaselineSkillManifest,
    readSkillManifest,
    type BuiltinSkillPackDefinition
} from './skill-manifest';

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function collectBaselineSkillIssues(liveSkillsRoot: string, skillDir: string): string[] {
    const issues: string[] = [];
    const skillRoot = path.join(liveSkillsRoot, skillDir);
    const skillPath = path.join(skillRoot, 'SKILL.md');
    const skillManifestPath = path.join(skillRoot, 'skill.json');

    if (!pathExists(skillRoot)) {
        return [`Baseline skill directory is missing: ${skillRoot}`];
    }

    if (!pathExists(skillManifestPath)) {
        issues.push(`Baseline skill '${skillDir}' is missing '${skillDir}/skill.json'.`);
    } else {
        try {
            const manifest = readBaselineSkillManifest(skillRoot);
            if (manifest.id !== skillDir) {
                issues.push(`Baseline skill '${skillDir}' declares id '${manifest.id}' instead of '${skillDir}'.`);
            }
            issues.push(...collectMissingReferenceIssues(skillRoot, manifest, `Baseline skill '${skillDir}'`));
        } catch (error) {
            issues.push(`Baseline skill '${skillDir}' has an invalid manifest: ${getErrorMessage(error)}`);
        }
    }

    if (!pathExists(skillPath)) {
        issues.push(`Baseline skill '${skillDir}' is missing '${skillDir}/SKILL.md'.`);
    }
    return issues;
}

/** Optional packs and their skills must not reuse baseline or retired baseline ids. */
export function collectReservedPackIdIssues(
    pack: Pick<BuiltinSkillPackDefinition, 'id' | 'collidesWithBaseline' | 'skillDirectories'>
): string[] {
    const issues: string[] = [];
    if (pack.collidesWithBaseline) {
        issues.push(`Optional skill pack '${pack.id}' collides with baseline skill id '${pack.id}'. Optional packs must not duplicate baseline skills.`);
    }
    if (isRetiredBaselineSkillDirectory(pack.id)) {
        issues.push(`Optional skill pack '${pack.id}' uses reserved retired baseline skill id '${pack.id}'.`);
    }
    for (const skillDir of pack.skillDirectories) {
        if (BASELINE_SKILL_DIRECTORIES.includes(skillDir)) {
            issues.push(`Optional skill pack '${pack.id}' includes skill directory '${skillDir}' that duplicates a baseline skill.`);
        }
        if (isRetiredBaselineSkillDirectory(skillDir)) {
            issues.push(`Optional skill pack '${pack.id}' includes skill directory '${skillDir}' that uses a reserved retired baseline skill id.`);
        }
    }
    return issues;
}

function collectInstalledSkillIssues(liveSkillsRoot: string, packId: string, skillDir: string): string[] {
    const issues: string[] = [];
    const skillRoot = path.join(liveSkillsRoot, skillDir);
    const skillPath = path.join(skillRoot, 'SKILL.md');
    const skillManifestPath = path.join(skillRoot, 'skill.json');

    if (!pathExists(skillRoot)) {
        return [`Installed skill pack '${packId}' is missing live skill directory '${skillDir}'.`];
    }

    if (!pathExists(skillManifestPath)) {
        issues.push(`Installed skill pack '${packId}' is missing '${skillDir}/skill.json'.`);
    } else {
        try {
            const manifest = readSkillManifest(skillRoot, packId);
            if (manifest.id !== skillDir) {
                issues.push(`Installed skill '${skillDir}' declares id '${manifest.id}' instead of '${skillDir}'.`);
            }
            if (manifest.pack !== packId) {
                issues.push(`Installed skill '${skillDir}' declares pack '${manifest.pack}' instead of '${packId}'.`);
            }
            issues.push(...collectMissingReferenceIssues(skillRoot, manifest, `Installed skill '${skillDir}'`));
        } catch (error) {
            issues.push(`Installed skill '${skillDir}' has an invalid manifest: ${getErrorMessage(error)}`);
        }
    }

    if (!pathExists(skillPath)) {
        issues.push(`Installed skill pack '${packId}' is missing '${skillDir}/SKILL.md'.`);
    }
    return issues;
}

export function collectInstalledPackIssues(bundleRoot: string, liveSkillsRoot: string, packId: string): string[] {
    const pack = getBuiltinSkillPackDefinition(bundleRoot, packId);
    if (!pack) {
        return [`Installed skill pack '${packId}' is not a known built-in pack.`];
    }
    return pack.skillDirectories.flatMap((skillDir) => collectInstalledSkillIssues(liveSkillsRoot, packId, skillDir));
}

/** Every finding is returned; HIGH findings and failed scans are also issues. */
export function scanLiveSkillContent(
    liveSkillsRoot: string,
    skillDirectories: readonly string[]
): { contentFindings: SkillContentFinding[]; issues: string[] } {
    const contentFindings: SkillContentFinding[] = [];
    const issues: string[] = [];
    for (const directory of skillDirectories) {
        try {
            const snapshot = readSkillContentInputs(path.join(liveSkillsRoot, directory));
            for (const finding of scanSkillContent(snapshot.files)) {
                const located = { ...finding, file: directory + '/' + finding.file };
                contentFindings.push(located);
                if (finding.severity === 'HIGH') issues.push(
                    finding.rule_id + ' ' + finding.severity + ' ' + located.file + ':' + finding.line + ': ' + finding.excerpt);
            }
        } catch (error) {
            issues.push("Skill '" + directory + "' content scan failed: " + getErrorMessage(error));
        }
    }
    return { contentFindings, issues };
}
