import * as fs from 'node:fs';
import { pathExists } from '../../core/filesystem';
import {
    DEFAULT_PROJECT_MEMORY_GENERATED_SUMMARY_MAX_CHARS,
    PROJECT_MEMORY_MAP_READ_GUIDANCE,
    PROJECT_MEMORY_MAP_WRITE_CONTRACT,
    PROJECT_MEMORY_REQUIRED_FILE_NAMES,
    getProjectMemoryMeaningfulLines
} from '../../core/project-memory';
import {
    snapshotProjectMemoryFile,
    type ProjectMemoryFileSnapshot,
    type ProjectMemorySummarySection
} from './project-memory-source-files';

interface ProjectMemorySummaryOptions {
    maxSummaryChars?: number;
}

function escapeMarkdownTableCell(value: string): string {
    return value.replace(/[\\|]/gu, '\\$&').replace(/[\r\n]+/gu, ' ').trim();
}

function getSummaryFileNames(entries: fs.Dirent[]): string[] {
    const required = new Set<string>(PROJECT_MEMORY_REQUIRED_FILE_NAMES);
    const extraFiles = entries
        .filter((entry) => {
            const lowerName = entry.name.toLowerCase();
            return entry.isFile()
                && lowerName.endsWith('.md')
                && !lowerName.endsWith('.template.md')
                && !required.has(entry.name);
        })
        .map((entry) => entry.name)
        .sort();

    return [...PROJECT_MEMORY_REQUIRED_FILE_NAMES, ...extraFiles];
}

function truncateSummaryText(text: string, maxLength = 180): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) {
        return normalized;
    }
    return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function isTaskIdMemoryHeading(heading: string): boolean {
    return /^T-\d+(?:[-\w]*)?\b/i.test(heading);
}

function formatProjectMemorySectionList(sections: ProjectMemorySummarySection[]): string {
    const mapSections = sections.filter((section) => !isTaskIdMemoryHeading(section.heading));
    const taskHeadingCount = sections.length - mapSections.length;
    if (mapSections.length > 0) {
        return [
            mapSections.map((section) => section.heading).join(', '),
            taskHeadingCount > 0 ? `${taskHeadingCount} task-id provenance heading(s) hidden` : ''
        ].filter(Boolean).join('; ');
    }
    if (taskHeadingCount > 0) {
        return `${taskHeadingCount} task-id provenance heading(s) hidden`;
    }
    return 'n/a';
}

function buildSectionPreviewLines(snapshot: ProjectMemoryFileSnapshot): string[] {
    const lines: string[] = [];
    const taskHeadingCount = snapshot.sections
        .filter((section) => isTaskIdMemoryHeading(section.heading))
        .length;
    const mapSections = snapshot.sections
        .filter((section) => !isTaskIdMemoryHeading(section.heading));
    const previewSections = mapSections.slice(0, 3);
    for (const section of previewSections) {
        const meaningfulLines = getProjectMemoryMeaningfulLines(section.content);
        const firstLine = meaningfulLines[0];
        if (!firstLine) {
            continue;
        }
        lines.push(`- ${section.heading}: ${truncateSummaryText(firstLine)}`);
    }
    if (taskHeadingCount > 0) {
        lines.push('- Task-id headings detected in source memory; treat them as provenance/history and prefer domain map headings.');
    }
    if (mapSections.length > 3) {
        lines.push(`- Additional sections: ${mapSections.length - 3}`);
    }
    if (lines.length === 0 && snapshot.meaningfulLines.length > 0) {
        for (const line of snapshot.meaningfulLines.slice(0, 3)) {
            lines.push(`- ${truncateSummaryText(line)}`);
        }
        if (snapshot.meaningfulLines.length > 3) {
            lines.push(`- Additional meaningful lines: ${snapshot.meaningfulLines.length - 3}`);
        }
    }
    return lines;
}

function formatHash(hash: string | null): string {
    return hash ? `\`${hash}\`` : '`n/a`';
}

interface BoundedLineState {
    lines: string[];
    usedChars: number;
    maxChars: number;
    truncated: boolean;
}

function createBoundedLineState(maxChars: number): BoundedLineState {
    return {
        lines: [],
        usedChars: 0,
        maxChars,
        truncated: false
    };
}

function pushBoundedLine(state: BoundedLineState, line: string): boolean {
    const separatorLength = state.lines.length === 0 ? 0 : 2;
    const nextLength = state.usedChars + separatorLength + line.length;
    if (nextLength > state.maxChars) {
        state.truncated = true;
        return false;
    }
    state.lines.push(line);
    state.usedChars = nextLength;
    return true;
}

function pushBoundedLines(state: BoundedLineState, lines: string[]): void {
    for (const line of lines) {
        if (!pushBoundedLine(state, line)) {
            return;
        }
    }
}

function pushSourceIndex(lines: BoundedLineState, snapshots: ProjectMemoryFileSnapshot[]): void {
    pushBoundedLines(lines, [
        '## Read Order', '',
        '1. Read `docs/project-memory/README.md`.',
        '2. Read `docs/project-memory/compact.md`.',
        '3. Read only focused memory files relevant to the task.',
        '4. Verify memory facts against source, tests, config, and docs before changing behavior.', '',
        '## Source Index', '',
        '| File | Purpose | Status | Chars | Sections |',
        '|---|---|---|---:|---|'
    ]);

    for (const snapshot of snapshots) {
        const sectionList = formatProjectMemorySectionList(snapshot.sections);
        pushBoundedLine(lines, `| \`${snapshot.sourcePath}\` | ${escapeMarkdownTableCell(snapshot.purpose)} | ${snapshot.status} | ${snapshot.charCount ?? 0} | ${escapeMarkdownTableCell(sectionList)} |`);
    }
}

function pushContentHighlights(lines: BoundedLineState, contentSnapshots: ProjectMemoryFileSnapshot[]): void {
    if (contentSnapshots.length === 0) {
        pushBoundedLines(lines, [
            '',
            '## Status', '',
            'All `docs/project-memory/` files exist but contain only placeholder templates.',
            'Fill in the sections with real project knowledge to enable this summary.', '',
            'Read-first files: `README.md`, then `compact.md`.',
            'Available category templates: `context.md`, `stack.md`, `architecture.md`, `module-map.md`, `commands.md`, `conventions.md`, `decisions.md`, `risks.md`.'
        ]);
        return;
    }

    pushBoundedLines(lines, ['', '## Content Highlights', '']);
    for (const snapshot of contentSnapshots) {
        pushBoundedLines(lines, [
            `### \`${snapshot.fileName}\``,
            `- Source: \`${snapshot.sourcePath}\``,
            `- SHA-256: ${formatHash(snapshot.sha256)}`,
            `- Sections: ${formatProjectMemorySectionList(snapshot.sections)}`
        ]);
        const previewLines = buildSectionPreviewLines(snapshot);
        if (previewLines.length > 0) {
            pushBoundedLines(lines, previewLines);
        }
        pushBoundedLine(lines, '');
    }
}

function pushProvenance(lines: BoundedLineState, snapshots: ProjectMemoryFileSnapshot[]): void {
    pushBoundedLines(lines, [
        '---', '',
        '## Provenance', '',
        '| File | Source | SHA-256 | Status |',
        '|---|---|---|---|'
    ]);
    for (const snapshot of snapshots) {
        pushBoundedLine(lines, `| \`${snapshot.fileName}\` | \`${snapshot.sourcePath}\` | ${formatHash(snapshot.sha256)} | ${snapshot.status} |`);
    }
}

/**
 * Generates a read-only, bounded, link-first summary of project-memory sources for agent-rules.
 * If the directory is absent or has no substantive content, returns a status-oriented stub.
 */
export function generateProjectMemorySummary(
    projectMemoryDir: string,
    timestampIso: string,
    options: ProjectMemorySummaryOptions = {}
): string {
    const HEADER = '<!-- DO NOT EDIT — regenerated from project-memory/ -->';
    const TITLE = '# 15 · Project Memory Summary';
    const maxSummaryChars = Math.max(500, options.maxSummaryChars ?? DEFAULT_PROJECT_MEMORY_GENERATED_SUMMARY_MAX_CHARS);
    const lines = createBoundedLineState(maxSummaryChars);

    pushBoundedLines(lines, [
        HEADER, '',
        TITLE, '',
        `Generated at: ${timestampIso}`, '',
        '> Auto-generated from `docs/project-memory/`. Edit source files there;',
        '> this summary regenerates on every init, reinit, and update.',
        '> This is a link-first orientation index, not a full copy of project memory.', '',
        '## Map Contract', '',
        `- ${PROJECT_MEMORY_MAP_READ_GUIDANCE}`,
        `- ${PROJECT_MEMORY_MAP_WRITE_CONTRACT}`, ''
    ]);

    if (!pathExists(projectMemoryDir)) {
        pushBoundedLines(lines, [
            '## Status', '',
            'No `docs/project-memory/` directory found.',
            'Populate it with project knowledge files to enable this summary.', '',
            'Run init or reinit to seed the default category templates.'
        ]);
        return lines.lines.join('\r\n');
    }

    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(projectMemoryDir, { withFileTypes: true });
    } catch {
        pushBoundedLines(lines, [
            '## Status', '',
            'Could not read `docs/project-memory/` directory.'
        ]);
        return lines.lines.join('\r\n');
    }

    const mdFiles = getSummaryFileNames(entries);
    const snapshots = mdFiles.map((fileName) => snapshotProjectMemoryFile(projectMemoryDir, fileName));
    const existingMarkdownCount = snapshots.filter((snapshot) => snapshot.exists).length;

    if (existingMarkdownCount === 0) {
        pushBoundedLines(lines, [
            '## Status', '',
            '`docs/project-memory/` contains no content files yet.',
            'Populate it with project knowledge to enable this summary.', '',
            'Read-first files: `README.md`, then `compact.md`.',
            'Available category templates: `context.md`, `stack.md`, `architecture.md`, `module-map.md`, `commands.md`, `conventions.md`, `decisions.md`, `risks.md`.'
        ]);
        return lines.lines.join('\r\n');
    }

    pushSourceIndex(lines, snapshots);
    pushContentHighlights(lines, snapshots.filter((snapshot) => snapshot.status === 'content'));
    pushProvenance(lines, snapshots);

    if (lines.truncated) {
        pushBoundedLine(lines, '');
        pushBoundedLine(lines, '> Summary truncated to the configured generated project-memory budget. Read source files directly for details.');
    }

    return lines.lines.join('\r\n');
}
