import * as path from 'node:path';
import { pathExists, readTextFile } from '../../core/filesystem';
import {
    PROJECT_MEMORY_FILE_DEFINITIONS,
    buildProjectMemorySourceRelativePath,
    getProjectMemoryMeaningfulLines,
    normalizeProjectMemoryMarkdown,
    sha256Hex,
    stripProjectMemoryHtmlComments
} from '../../core/project-memory';

export interface ProjectMemorySummarySection {
    heading: string;
    content: string;
}

export interface ProjectMemoryFileSnapshot {
    fileName: string;
    sourcePath: string;
    purpose: string;
    exists: boolean;
    status: 'missing' | 'unreadable' | 'empty' | 'template_seed' | 'placeholder_only' | 'content';
    sha256: string | null;
    charCount: number | null;
    sections: ProjectMemorySummarySection[];
    meaningfulLines: string[];
}

export function resolveTemplateProjectMemoryDir(projectMemoryDir: string): string | null {
    const templateDir = path.resolve(projectMemoryDir, '..', '..', '..', 'template', 'docs', 'project-memory');
    return pathExists(templateDir) ? templateDir : null;
}

export function isTemplateSeedProjectMemoryFile(projectMemoryDir: string, fileName: string, content: string): boolean {
    const templateDir = resolveTemplateProjectMemoryDir(projectMemoryDir);
    if (!templateDir) {
        return false;
    }
    const templatePath = path.join(templateDir, fileName);
    if (!pathExists(templatePath)) {
        return false;
    }

    const templateContent = readTextFile(templatePath);
    return normalizeProjectMemoryMarkdown(content) === normalizeProjectMemoryMarkdown(templateContent);
}

function getProjectMemoryPurpose(fileName: string): string {
    return PROJECT_MEMORY_FILE_DEFINITIONS.find((definition) => definition.fileName === fileName)?.purpose
        || 'Custom durable project-memory file.';
}

/**
 * Extracts level-2 heading sections that have non-empty content after stripping HTML comments.
 * Comments are stripped from the full text first so headings inside comments are ignored.
 */
export function extractNonEmptySections(markdown: string): ProjectMemorySummarySection[] {
    const cleaned = stripProjectMemoryHtmlComments(markdown);
    const lines = cleaned.split(/\r?\n/);
    const sections: ProjectMemorySummarySection[] = [];
    let currentHeading: string | null = null;
    let currentLines: string[] = [];

    for (const line of lines) {
        const h2Match = line.match(/^##\s+(.+)$/);
        if (h2Match) {
            if (currentHeading !== null) {
                const content = currentLines.join('\n').trim();
                if (content) {
                    sections.push({ heading: currentHeading, content });
                }
            }
            currentHeading = h2Match[1].trim();
            currentLines = [];
        } else if (currentHeading !== null) {
            currentLines.push(line);
        }
    }

    if (currentHeading !== null) {
        const content = currentLines.join('\n').trim();
        if (content) {
            sections.push({ heading: currentHeading, content });
        }
    }

    return sections;
}

export function snapshotProjectMemoryFile(projectMemoryDir: string, fileName: string): ProjectMemoryFileSnapshot {
    const sourcePath = buildProjectMemorySourceRelativePath(fileName);
    const filePath = path.join(projectMemoryDir, fileName);
    if (!pathExists(filePath)) {
        return {
            fileName,
            sourcePath,
            purpose: getProjectMemoryPurpose(fileName),
            exists: false,
            status: 'missing',
            sha256: null,
            charCount: null,
            sections: [],
            meaningfulLines: []
        };
    }

    let raw: string;
    try {
        raw = readTextFile(filePath);
    } catch {
        return {
            fileName,
            sourcePath,
            purpose: getProjectMemoryPurpose(fileName),
            exists: true,
            status: 'unreadable',
            sha256: null,
            charCount: null,
            sections: [],
            meaningfulLines: []
        };
    }

    if (isTemplateSeedProjectMemoryFile(projectMemoryDir, fileName, raw)) {
        return {
            fileName,
            sourcePath,
            purpose: getProjectMemoryPurpose(fileName),
            exists: true,
            status: 'template_seed',
            sha256: sha256Hex(raw),
            charCount: raw.length,
            sections: [],
            meaningfulLines: []
        };
    }

    const sections = extractNonEmptySections(raw);
    const meaningfulLines = getProjectMemoryMeaningfulLines(raw);
    const status = raw.trim().length === 0
        ? 'empty'
        : meaningfulLines.length === 0
            ? 'placeholder_only'
            : 'content';

    return {
        fileName,
        sourcePath,
        purpose: getProjectMemoryPurpose(fileName),
        exists: true,
        status,
        sha256: sha256Hex(raw),
        charCount: raw.length,
        sections,
        meaningfulLines
    };
}
