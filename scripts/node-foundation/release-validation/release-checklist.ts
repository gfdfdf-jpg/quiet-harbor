import * as path from 'node:path';

import { escapeRegExp, isGitTracked, readTextFileIfExists } from './shared';
import { RELEASE_READINESS_CHECKLIST_PATH } from './types';

function extractReleaseChecklistItems(checklistMarkdown: string, version: string): {
    releaseChecklistItems: string[];
    openReleaseChecklistItems: string[];
} {
    const releaseChecklistItems: string[] = [];
    const openReleaseChecklistItems: string[] = [];
    let inVersionSection = false;
    const sectionPattern = new RegExp(`^##\\s+${escapeRegExp(version)}(?:\\s|$)`, 'u');

    for (const line of checklistMarkdown.split(/\r?\n/u)) {
        if (sectionPattern.test(line)) {
            inVersionSection = true;
            continue;
        }
        if (inVersionSection && /^##\s+/u.test(line)) {
            break;
        }
        if (!inVersionSection) {
            continue;
        }

        const match = line.match(/^-\s+\[([xX ])\]\s+(.+?)\s*$/u);
        if (!match) {
            continue;
        }
        const item = match[2];
        releaseChecklistItems.push(item);
        if (match[1] === ' ') {
            openReleaseChecklistItems.push(item);
        }
    }

    return { releaseChecklistItems, openReleaseChecklistItems };
}

export function validateReleaseChecklist(repoRoot: string, version: string | null): {
    releaseChecklistItems: string[];
    openReleaseChecklistItems: string[];
    details: string[];
} {
    const checklistPath = path.join(repoRoot, ...RELEASE_READINESS_CHECKLIST_PATH.split('/'));
    const checklistMarkdown = readTextFileIfExists(checklistPath);
    if (checklistMarkdown === null) {
        return {
            releaseChecklistItems: [],
            openReleaseChecklistItems: [],
            details: [`Missing tracked release checklist: ${RELEASE_READINESS_CHECKLIST_PATH}`]
        };
    }
    if (!isGitTracked(repoRoot, RELEASE_READINESS_CHECKLIST_PATH)) {
        return {
            releaseChecklistItems: [],
            openReleaseChecklistItems: [],
            details: [`Untracked release checklist: ${RELEASE_READINESS_CHECKLIST_PATH}`]
        };
    }

    const targetVersion = version || 'unknown';
    const { releaseChecklistItems, openReleaseChecklistItems } = extractReleaseChecklistItems(
        checklistMarkdown,
        targetVersion
    );
    const details = [
        `Release ${targetVersion} checklist items: ${releaseChecklistItems.length}`,
        `Open checklist items: ${openReleaseChecklistItems.length === 0 ? 'none' : openReleaseChecklistItems.join('; ')}`
    ];

    if (releaseChecklistItems.length === 0) {
        details.push(`No checklist items were found in the Release ${targetVersion} section.`);
    }

    return { releaseChecklistItems, openReleaseChecklistItems, details };
}
