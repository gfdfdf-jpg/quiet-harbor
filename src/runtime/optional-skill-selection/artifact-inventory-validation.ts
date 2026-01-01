import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import { readInstalledSkillPacks } from '../skill-activation';
import { type SkillsHeadlineSkillEntry, type SkillsHeadlinePackEntry } from '../skill-headlines';
import { getRecommendedPacks, getSelectedSkills } from './artifact-payload-validation';
import {
    type OptionalSkillSelectionArtifact,
    type OptionalSkillSelectionEntry,
    type OptionalSkillSelectionPolicyMode,
    isMandatoryOptionalSkillSelectionPolicyMode,
    resolvePortableRepoPath,
    toPortableBundlePath
} from './types';

export interface OptionalSkillHeadlinesSurface {
    headlinesPath: string;
    headlinesSha256: string | null;
    materializationNeeded?: boolean;
    skills: SkillsHeadlineSkillEntry[];
    optional_packs: SkillsHeadlinePackEntry[];
}

export interface OptionalSkillInventory {
    selectableSkillsById: ReadonlyMap<string, SkillsHeadlineSkillEntry>;
    optionalPacksById: ReadonlyMap<string, SkillsHeadlinePackEntry>;
    installedPackIds: ReadonlySet<string>;
}

export function readOptionalSkillInventory(
    bundleRoot: string,
    policyMode: OptionalSkillSelectionPolicyMode,
    headlines: OptionalSkillHeadlinesSurface | null
): OptionalSkillInventory {
    return {
        selectableSkillsById: new Map((headlines?.skills || [])
            .filter((skill) => (
                (
                    skill.review_binding === 'general_purpose'
                    || (isMandatoryOptionalSkillSelectionPolicyMode(policyMode) && skill.review_binding === 'review_bound')
                )
                && (skill.source === 'installed_optional' || skill.source === 'custom_live')
                && skill.implemented !== false
            ))
            .map((skill) => [skill.id, skill])),
        optionalPacksById: new Map((headlines?.optional_packs || []).map((pack) => [pack.id, pack])),
        installedPackIds: new Set(readInstalledSkillPacks(bundleRoot).installedPackIds)
    };
}

export function pushHeadlinesBindingViolations(
    violations: string[],
    bundleRoot: string,
    payload: OptionalSkillSelectionArtifact,
    headlines: OptionalSkillHeadlinesSurface
): void {
    const expectedHeadlinesPath = toPortableBundlePath(bundleRoot, headlines.headlinesPath);
    if (String(payload.headlines_path || '').trim() !== expectedHeadlinesPath) {
        violations.push(
            `Optional skill selection artifact must bind to the current headlines surface '${expectedHeadlinesPath}'.`
        );
    }
    if (
        headlines.headlinesSha256
        && String(payload.headlines_sha256 || '').trim()
        && String(payload.headlines_sha256 || '').trim() !== headlines.headlinesSha256
    ) {
        violations.push('Optional skill selection artifact does not match the current skills-headlines surface hash.');
    }
}

export function pushRecommendedPackViolations(
    violations: string[],
    payload: OptionalSkillSelectionArtifact,
    inventory: OptionalSkillInventory
): void {
    for (const recommendedPack of getRecommendedPacks(payload)) {
        const currentPack = inventory.optionalPacksById.get(String(recommendedPack.id || '').trim());
        if (!currentPack) {
            violations.push(
                `Recommended missing pack '${recommendedPack.id}' is not present in the current optional skill pack inventory.`
            );
            continue;
        }
        if (inventory.installedPackIds.has(currentPack.id)) {
            violations.push(
                `Recommended missing pack '${recommendedPack.id}' is already installed in the current optional skill pack inventory.`
            );
        }
    }
}

function pushSkillInventoryViolations(
    violations: string[],
    bundleRoot: string,
    selectedSkill: OptionalSkillSelectionEntry,
    portablePath: string,
    inventory: OptionalSkillInventory
): void {
    const resolvedPath = resolvePortableRepoPath(bundleRoot, portablePath);
    if (!pathExists(resolvedPath)) {
        violations.push(
            `Selected skill '${selectedSkill.id}' points to a missing skill reference path '${portablePath}'.`
        );
        return;
    }

    const currentSkill = inventory.selectableSkillsById.get(String(selectedSkill.id || '').trim());
    if (!currentSkill) {
        violations.push(
            `Selected skill '${selectedSkill.id}' is not present in the current installed optional skill inventory.`
        );
        return;
    }

    const currentPack = currentSkill.pack || null;
    if ((selectedSkill.pack || null) !== currentPack) {
        violations.push(
            `Selected skill '${selectedSkill.id}' must keep its current pack binding '${currentPack || 'null'}'.`
        );
    }
    if (selectedSkill.source === 'installed_optional' && currentPack && !inventory.installedPackIds.has(currentPack)) {
        violations.push(
            `Selected skill '${selectedSkill.id}' belongs to optional pack '${currentPack}', which is not currently installed.`
        );
    }

    const expectedSkillPath = toPortableBundlePath(
        bundleRoot,
        path.join(bundleRoot, 'live', 'skills', String(currentSkill.directory || currentSkill.id || '').trim(), 'SKILL.md')
    );
    if (portablePath !== expectedSkillPath) {
        violations.push(
            `Selected skill '${selectedSkill.id}' must reference its canonical skill path '${expectedSkillPath}'.`
        );
    }
}

/** Every selected skill needs a path. Its target is compared only when the current inventory is supplied. */
export function pushSelectedSkillViolations(
    violations: string[],
    bundleRoot: string,
    payload: OptionalSkillSelectionArtifact,
    inventory: OptionalSkillInventory | null
): void {
    for (const selectedSkill of getSelectedSkills(payload)) {
        const portablePath = String(selectedSkill.allowed_skill_path || '').trim();
        if (!portablePath) {
            violations.push(`Selected skill '${selectedSkill.id}' is missing allowed_skill_path.`);
            continue;
        }
        if (inventory) {
            pushSkillInventoryViolations(violations, bundleRoot, selectedSkill, portablePath, inventory);
        }
    }
}
