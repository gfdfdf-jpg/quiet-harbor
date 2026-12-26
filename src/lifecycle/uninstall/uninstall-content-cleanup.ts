import {
    AGENTIGNORE_ACTIVE_MANAGED_COMMENT,
    AGENTIGNORE_OFF_MANAGED_COMMENT,
    COMMIT_GUARD_END,
    COMMIT_GUARD_START,
    getLegacyUninstallBackupGitignoreEntry,
    getUninstallBackupGitignoreEntry,
    GITIGNORE_MANAGED_COMMENT,
    MANAGED_END,
    MANAGED_START,
    removeClaudeAgentsImportLine,
    UNINSTALL_BACKUP_GITIGNORE_COMMENT
} from '../../materialization/content-builders';
import { detectLineEnding } from '../../core/line-endings';
import {
    escapeRegex,
    GITIGNORE_MANAGED_ENTRIES,
    looksLikeManagedFileWithoutMarkers,
    normalizeTextAfterManagedBlockRemoval
} from './uninstall-helpers';

type JsonObject = Record<string, unknown>;

/** The content left for the user (blank removes the file), a warning for a file left alone, or null when nothing is managed. */
export type ManagedContentRemoval = { content: string } | { warning: string } | null;

function isJsonObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function removeManagedFileContent(relativePath: string, content: string): ManagedContentRemoval {
    const pattern = new RegExp(escapeRegex(MANAGED_START) + '[\\s\\S]*?' + escapeRegex(MANAGED_END), '');

    if (!pattern.test(content)) {
        if (looksLikeManagedFileWithoutMarkers(relativePath, content)) {
            return { content: '' };
        }
        const withoutClaudeImport = relativePath === 'CLAUDE.md' ? removeClaudeAgentsImportLine(content) : null;
        if (withoutClaudeImport !== null) {
            return { content: normalizeTextAfterManagedBlockRemoval(withoutClaudeImport, true) };
        }
        return { warning: `Skipping '${relativePath}' because it no longer contains Garda managed block markers.` };
    }

    return { content: normalizeTextAfterManagedBlockRemoval(content.replace(pattern, ''), true) };
}

/** Removes managed values from the `section.list` array and drops the array, section and root that become empty. */
export function removeManagedSettingsEntries(
    relativePath: string,
    settings: unknown,
    section: string,
    list: string,
    managedEntries: readonly string[]
): ManagedContentRemoval {
    if (!isJsonObject(settings)) {
        return { warning: `Skipping '${relativePath}' because its JSON root is no longer an object.` };
    }

    const sectionValue = settings[section];
    if (!sectionValue || typeof sectionValue !== 'object') return null;
    const sectionSettings = sectionValue as JsonObject;
    const listValue = sectionSettings[list];
    const currentEntries = Array.isArray(listValue)
        ? listValue.filter((entry: unknown) => entry && String(entry).trim()).map((entry: unknown) => String(entry).trim())
        : [];
    const managedSet = new Set(managedEntries);
    const updatedEntries = currentEntries.filter((entry: string) => !managedSet.has(entry));

    if (updatedEntries.length === currentEntries.length) return null;

    const updatedSettings: JsonObject = { ...settings };
    const updatedSection: JsonObject = { ...sectionSettings };

    if (updatedEntries.length > 0) {
        updatedSection[list] = updatedEntries;
    } else {
        delete updatedSection[list];
    }

    if (Object.keys(updatedSection).length > 0) {
        updatedSettings[section] = updatedSection;
    } else {
        delete updatedSettings[section];
    }

    return { content: Object.keys(updatedSettings).length === 0 ? '' : JSON.stringify(updatedSettings, null, 2) };
}

export function removeManagedGitignoreEntries(content: string): ManagedContentRemoval {
    const lines = content.split(/\r?\n/);
    const updatedLines: string[] = [];
    let changed = false;
    const managedEntrySet = new Set(GITIGNORE_MANAGED_ENTRIES);

    for (let i = 0; i < lines.length; i += 1) {
        if (lines[i] !== GITIGNORE_MANAGED_COMMENT) {
            updatedLines.push(lines[i]);
            continue;
        }
        changed = true;
        while (i + 1 < lines.length && managedEntrySet.has(lines[i + 1])) {
            i += 1;
        }
    }

    return changed ? { content: normalizeTextAfterManagedBlockRemoval(updatedLines.join('\r\n')) } : null;
}

export function removeManagedAgentignoreBlocks(content: string): ManagedContentRemoval {
    const startCount = content.split(MANAGED_START).length - 1;
    const endCount = content.split(MANAGED_END).length - 1;
    if (startCount !== endCount) {
        return { warning: `Skipping '.agentignore' because managed block markers are incomplete.` };
    }

    const managedBlockPattern = new RegExp(
        escapeRegex(MANAGED_START) + '[\\s\\S]*?' + escapeRegex(MANAGED_END),
        'g'
    );
    let changed = false;
    const updatedContent = content.replace(managedBlockPattern, (block) => {
        if (block.includes(AGENTIGNORE_ACTIVE_MANAGED_COMMENT) || block.includes(AGENTIGNORE_OFF_MANAGED_COMMENT)) {
            changed = true;
            return '';
        }
        return block;
    });

    return changed ? { content: normalizeTextAfterManagedBlockRemoval(updatedContent) } : null;
}

export function removeCommitGuardBlock(content: string): ManagedContentRemoval {
    const pattern = new RegExp(escapeRegex(COMMIT_GUARD_START) + '[\\s\\S]*?' + escapeRegex(COMMIT_GUARD_END), '');
    if (!pattern.test(content)) return null;

    const updatedContent = normalizeTextAfterManagedBlockRemoval(content.replace(pattern, ''));
    return { content: /^#!\/usr\/bin\/env bash\s*$/.test(updatedContent) ? '' : updatedContent };
}

/** Returns the .gitignore text that ignores uninstall backups, or null when it already does. */
export function addUninstallBackupGitignoreEntry(existingContent: string): string | null {
    const ignoreEntry = getUninstallBackupGitignoreEntry();
    const legacyWildcardEntry = getLegacyUninstallBackupGitignoreEntry();
    const commentLine = UNINSTALL_BACKUP_GITIGNORE_COMMENT;

    const eol = existingContent ? detectLineEnding(existingContent) : '\n';
    const existingLines = existingContent ? existingContent.split(/\r?\n/) : [];

    const hasIgnoreEntry = existingLines.some((line) => line.trim() === ignoreEntry);
    const hasLegacyWildcard = existingLines.some((line) => line.trim() === legacyWildcardEntry);
    const hasComment = existingLines.some((line) => line.trim() === commentLine);

    if (hasIgnoreEntry && hasComment && !hasLegacyWildcard) return null;

    const lines = hasLegacyWildcard
        ? existingLines.filter((line) => line.trim() !== legacyWildcardEntry)
        : [...existingLines];

    if (!hasIgnoreEntry) {
        const base = lines.join(eol).trimEnd();
        const parts: string[] = [];
        if (base) parts.push(base);
        parts.push(`${commentLine}${eol}${ignoreEntry}`);
        return parts.join(eol + eol) + eol;
    }

    if (!hasComment) {
        const idx = lines.findIndex((line) => line.trim() === ignoreEntry);
        if (idx >= 0) lines.splice(idx, 0, commentLine);
    }
    return lines.join(eol).trimEnd() + eol;
}
