import * as path from 'node:path';

import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import {
    PROJECT_MEMORY_FILE_DEFINITIONS,
    PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH,
    normalizeProjectMemoryMarkdown,
    sha256Hex,
    stripProjectMemoryHtmlComments,
    type ProjectMemoryReadRole
} from '../../core/project-memory';
import { redactSecretText } from '../../core/redaction';
import {
    ProjectMemorySourceError,
    decodeUtf8,
    readSafeMemoryFile,
    sourcePathFor
} from './sqlite-project-memory-source';

const MAX_PROJECT_MEMORY_SECTIONS_PER_DOCUMENT = 128;
const MAX_PROJECT_MEMORY_LINKS_PER_DOCUMENT = 256;

interface MemoryLine {
    readonly line: number;
    readonly text: string;
    readonly relationshipEligible: boolean;
}

export interface MemorySection {
    readonly entityId: string;
    readonly heading: string;
    readonly sourceLine: number;
    readonly ordinal: number;
    readonly body: string;
    readonly lines: readonly MemoryLine[];
}

export interface MemoryDocument {
    readonly documentId: string;
    readonly documentEntityId: string;
    readonly fileName: string;
    readonly sourcePath: string;
    readonly readRole: ProjectMemoryReadRole;
    readonly title: string;
    readonly contentSha256: string;
    readonly indexedContentSha256: string;
    readonly sourceFingerprint: string;
    readonly redactionApplied: boolean;
    readonly sections: readonly MemorySection[];
}

export interface MemoryRelationship {
    readonly relationshipId: string;
    readonly sourceEntityId: string;
    readonly targetEntityId: string;
    readonly kind: 'contains' | 'links_to';
    readonly sourcePath: string;
    readonly sourceLine: number;
}

export interface MemorySnapshot {
    readonly repoRoot: string;
    readonly snapshotSha256: string;
    readonly documents: readonly MemoryDocument[];
    readonly relationships: readonly MemoryRelationship[];
}

function cleanHeading(value: string): string {
    return value
        .replace(/\s+#+\s*$/u, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
        .replace(/[`*_~]/gu, '')
        .trim();
}

function buildSections(sourcePath: string, documentId: string, content: string): readonly MemorySection[] {
    const sections: Array<{
        heading: string;
        sourceLine: number;
        bodyLines: MemoryLine[];
        explicitHeading: boolean;
    }> = [];
    let current = {
        heading: 'Overview',
        sourceLine: 1,
        bodyLines: [] as MemoryLine[],
        explicitHeading: false
    };
    let fence: { readonly marker: '`' | '~'; readonly length: number } | null = null;
    const lines = content.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
        const lineNumber = index + 1;
        const line = lines[index];
        const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/u);
        if (fenceMatch) {
            const sequence = fenceMatch[1];
            const marker = sequence[0] as '`' | '~';
            if (fence === null) fence = { marker, length: sequence.length };
            else if (fence.marker === marker && sequence.length >= fence.length) fence = null;
            current.bodyLines.push({ line: lineNumber, text: line, relationshipEligible: false });
            continue;
        }
        const headingMatch = fence === null ? line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/u) : null;
        if (headingMatch) {
            if (current.explicitHeading || current.bodyLines.some((entry) => entry.text.trim())) {
                sections.push(current);
            }
            current = {
                heading: cleanHeading(headingMatch[1]) || 'Untitled section',
                sourceLine: lineNumber,
                bodyLines: [],
                explicitHeading: true
            };
            continue;
        }
        current.bodyLines.push({
            line: lineNumber,
            text: line,
            relationshipEligible: fence === null
        });
    }
    sections.push(current);
    if (sections.length > MAX_PROJECT_MEMORY_SECTIONS_PER_DOCUMENT) {
        throw new ProjectMemorySourceError(
            sourcePath,
            `Approved project-memory source exceeds ${MAX_PROJECT_MEMORY_SECTIONS_PER_DOCUMENT} sections: ${sourcePath}.`
        );
    }
    return sections.map((section, index) => {
        const ordinal = index + 1;
        const body = section.bodyLines.map((entry) => entry.text).join('\n').trim();
        return Object.freeze({
            entityId: sha256Hex(`project-memory:section:${documentId}:${ordinal}:${section.heading}`),
            heading: section.heading,
            sourceLine: section.sourceLine,
            ordinal,
            body,
            lines: Object.freeze(section.bodyLines.map((entry) => Object.freeze(entry)))
        });
    });
}

function extractTitle(fileName: string, content: string): string {
    let fence: { readonly marker: '`' | '~'; readonly length: number } | null = null;
    for (const line of content.split('\n')) {
        const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/u);
        if (fenceMatch) {
            const sequence = fenceMatch[1];
            const marker = sequence[0] as '`' | '~';
            if (fence === null) fence = { marker, length: sequence.length };
            else if (fence.marker === marker && sequence.length >= fence.length) fence = null;
            continue;
        }
        const headingMatch = fence === null ? line.match(/^\s{0,3}#\s+(.+?)\s*$/u) : null;
        if (headingMatch) return cleanHeading(headingMatch[1]) || fileName;
    }
    return fileName.replace(/\.md$/iu, '');
}

function readMemoryDocument(
    repoRoot: string,
    definition: typeof PROJECT_MEMORY_FILE_DEFINITIONS[number]
): MemoryDocument {
    const orchestratorRoot = joinOrchestratorPath(repoRoot, '');
    const memoryRoot = joinOrchestratorPath(repoRoot, PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH);
    const sourcePath = sourcePathFor(definition.fileName);
    const source = readSafeMemoryFile(orchestratorRoot, memoryRoot, definition.fileName);
    const original = normalizeProjectMemoryMarkdown(decodeUtf8(source.content, sourcePath));
    const redacted = redactSecretText(original);
    const indexed = normalizeProjectMemoryMarkdown(stripProjectMemoryHtmlComments(redacted));
    const documentId = sha256Hex(`project-memory:document:${sourcePath}`);
    const title = extractTitle(definition.fileName, indexed);
    return Object.freeze({
        documentId,
        documentEntityId: sha256Hex(`project-memory:entity:${documentId}`),
        fileName: definition.fileName,
        sourcePath,
        readRole: definition.readRole,
        title,
        contentSha256: sha256Hex(original),
        indexedContentSha256: sha256Hex(indexed),
        sourceFingerprint: source.sourceFingerprint,
        redactionApplied: redacted !== original,
        sections: buildSections(sourcePath, documentId, indexed)
    });
}

function approvedLinkTarget(value: string, documentsByFileName: ReadonlyMap<string, MemoryDocument>): MemoryDocument | null {
    const unwrapped = value.trim().replace(/^<|>$/gu, '');
    const targetPath = unwrapped.split('#', 1)[0].replace(/^\.\//u, '');
    if (!targetPath || targetPath.includes('/') || targetPath.includes('\\')) return null;
    return documentsByFileName.get(targetPath) || null;
}

function buildRelationships(documents: readonly MemoryDocument[]): readonly MemoryRelationship[] {
    const documentsByFileName = new Map(documents.map((document) => [document.fileName, document]));
    const relationships = new Map<string, MemoryRelationship>();
    for (const document of documents) {
        let linkCount = 0;
        for (const section of document.sections) {
            const containsId = sha256Hex(`project-memory:contains:${document.documentEntityId}:${section.entityId}`);
            relationships.set(containsId, Object.freeze({
                relationshipId: containsId,
                sourceEntityId: document.documentEntityId,
                targetEntityId: section.entityId,
                kind: 'contains',
                sourcePath: document.sourcePath,
                sourceLine: section.sourceLine
            }));
            for (const line of section.lines) {
                if (!line.relationshipEligible) continue;
                const linkPattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/gu;
                let match: RegExpExecArray | null;
                while ((match = linkPattern.exec(line.text)) !== null) {
                    const target = approvedLinkTarget(match[1], documentsByFileName);
                    if (!target) continue;
                    linkCount += 1;
                    if (linkCount > MAX_PROJECT_MEMORY_LINKS_PER_DOCUMENT) {
                        throw new ProjectMemorySourceError(
                            document.sourcePath,
                            `Approved project-memory source exceeds ${MAX_PROJECT_MEMORY_LINKS_PER_DOCUMENT} approved links: ${document.sourcePath}.`
                        );
                    }
                    const relationshipId = sha256Hex(
                        `project-memory:links-to:${section.entityId}:${target.documentEntityId}`
                    );
                    if (!relationships.has(relationshipId)) {
                        relationships.set(relationshipId, Object.freeze({
                            relationshipId,
                            sourceEntityId: section.entityId,
                            targetEntityId: target.documentEntityId,
                            kind: 'links_to',
                            sourcePath: document.sourcePath,
                            sourceLine: line.line
                        }));
                    }
                }
            }
        }
    }
    return Object.freeze([...relationships.values()].sort((left, right) => (
        left.sourcePath.localeCompare(right.sourcePath, 'en')
        || left.sourceLine - right.sourceLine
        || left.relationshipId.localeCompare(right.relationshipId, 'en')
    )));
}

export function buildMemorySnapshot(repoRoot: string): MemorySnapshot {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const documents = PROJECT_MEMORY_FILE_DEFINITIONS
        .map((definition) => readMemoryDocument(resolvedRepoRoot, definition))
        .sort((left, right) => left.sourcePath.localeCompare(right.sourcePath, 'en'));
    const snapshotPayload = documents
        .map((document) => `${document.sourcePath}\0${document.contentSha256}`)
        .join('\n');
    return Object.freeze({
        repoRoot: resolvedRepoRoot,
        snapshotSha256: sha256Hex(snapshotPayload),
        documents: Object.freeze(documents),
        relationships: buildRelationships(documents)
    });
}

export function snapshotSourceFingerprintsKey(snapshot: MemorySnapshot): string {
    return snapshot.documents
        .map((document) => `${document.sourcePath}\0${document.sourceFingerprint}`)
        .join('\n');
}
