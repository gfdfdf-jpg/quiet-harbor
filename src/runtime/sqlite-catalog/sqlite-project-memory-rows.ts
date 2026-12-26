import type { SQLInputValue } from 'node:sqlite';

import { sha256Hex } from '../../core/project-memory';
import type { CatalogDatabase } from './sqlite-catalog-driver';
import type {
    MemoryDocument,
    MemoryRelationship,
    MemorySection,
    MemorySnapshot
} from './sqlite-project-memory-snapshot';

function documentRow(document: MemoryDocument, indexedAtUtc: string | null): SQLInputValue[] {
    return [
        document.documentId,
        document.sourcePath,
        document.fileName,
        document.readRole,
        document.title,
        document.contentSha256,
        document.indexedContentSha256,
        document.redactionApplied ? 1 : 0,
        indexedAtUtc
    ];
}

function documentEntityRow(document: MemoryDocument): SQLInputValue[] {
    return [
        document.documentEntityId,
        document.documentId,
        'document',
        document.title,
        document.title.toLocaleLowerCase('en-US'),
        document.sourcePath,
        1,
        0,
        sha256Hex(document.title)
    ];
}

function sectionEntityRow(document: MemoryDocument, section: MemorySection): SQLInputValue[] {
    return [
        section.entityId,
        document.documentId,
        'section',
        section.heading,
        section.heading.toLocaleLowerCase('en-US'),
        document.sourcePath,
        section.sourceLine,
        section.ordinal,
        sha256Hex(`${section.heading}\n${section.body}`)
    ];
}

function sectionFtsRow(document: MemoryDocument, section: MemorySection): SQLInputValue[] {
    return [
        section.entityId,
        document.documentId,
        document.sourcePath,
        section.sourceLine,
        document.title,
        section.heading,
        section.body
    ];
}

function relationshipRow(relationship: MemoryRelationship): SQLInputValue[] {
    return [
        relationship.relationshipId,
        relationship.sourceEntityId,
        relationship.targetEntityId,
        relationship.kind,
        relationship.sourcePath,
        relationship.sourceLine
    ];
}

function expectedIndexProjection(snapshot: MemorySnapshot, indexedAtUtc: string | null): unknown {
    return {
        documents: snapshot.documents.map((document) => documentRow(document, indexedAtUtc)),
        entities: snapshot.documents.flatMap((document) => [
            documentEntityRow(document),
            ...document.sections.map((section) => sectionEntityRow(document, section))
        ]).sort((left, right) => String(left[0]).localeCompare(String(right[0]), 'en')),
        relationships: snapshot.relationships
            .map(relationshipRow)
            .sort((left, right) => String(left[0]).localeCompare(String(right[0]), 'en')),
        fts: snapshot.documents
            .flatMap((document) => document.sections.map((section) => sectionFtsRow(document, section)))
            .sort((left, right) => String(left[0]).localeCompare(String(right[0]), 'en'))
    };
}

function actualIndexProjection(database: CatalogDatabase): unknown {
    const documents = database.prepare(`
        SELECT document_id, source_path, file_name, read_role, title,
               content_sha256, indexed_content_sha256, redaction_applied, indexed_at_utc
        FROM project_memory_documents
        ORDER BY source_path
    `).all() as Record<string, unknown>[];
    const entities = database.prepare(`
        SELECT entity_id, document_id, entity_kind, label, normalized_label,
               source_path, source_line, ordinal, content_sha256
        FROM project_memory_entities
        ORDER BY entity_id
    `).all() as Record<string, unknown>[];
    const relationships = database.prepare(`
        SELECT relationship_id, source_entity_id, target_entity_id,
               relationship_kind, source_path, source_line
        FROM project_memory_relationships
        ORDER BY relationship_id
    `).all() as Record<string, unknown>[];
    const fts = database.prepare(`
        SELECT entity_id, document_id, source_path, source_line, title, heading, body
        FROM project_memory_fts
        ORDER BY entity_id, rowid
    `).all() as Record<string, unknown>[];
    return {
        documents: documents
            .map((row) => [
                String(row.document_id),
                String(row.source_path),
                String(row.file_name),
                String(row.read_role),
                String(row.title),
                String(row.content_sha256),
                String(row.indexed_content_sha256),
                Number(row.redaction_applied),
                typeof row.indexed_at_utc === 'string' ? row.indexed_at_utc : null
            ])
            .sort((left, right) => String(left[1]).localeCompare(String(right[1]), 'en')),
        entities: entities
            .map((row) => [
                String(row.entity_id),
                String(row.document_id),
                String(row.entity_kind),
                String(row.label),
                String(row.normalized_label),
                String(row.source_path),
                Number(row.source_line),
                Number(row.ordinal),
                String(row.content_sha256)
            ])
            .sort((left, right) => String(left[0]).localeCompare(String(right[0]), 'en')),
        relationships: relationships
            .map((row) => [
                String(row.relationship_id),
                String(row.source_entity_id),
                String(row.target_entity_id),
                String(row.relationship_kind),
                String(row.source_path),
                Number(row.source_line)
            ])
            .sort((left, right) => String(left[0]).localeCompare(String(right[0]), 'en')),
        fts: fts
            .map((row) => [
                String(row.entity_id),
                String(row.document_id),
                String(row.source_path),
                Number(row.source_line),
                String(row.title),
                String(row.heading),
                String(row.body)
            ])
            .sort((left, right) => String(left[0]).localeCompare(String(right[0]), 'en'))
    };
}

export function indexProjectionMatches(
    database: CatalogDatabase,
    snapshot: MemorySnapshot,
    indexedAtUtc: string | null
): boolean {
    return sha256Hex(JSON.stringify(actualIndexProjection(database)))
        === sha256Hex(JSON.stringify(expectedIndexProjection(snapshot, indexedAtUtc)));
}

export function changedMemorySourcePaths(database: CatalogDatabase, snapshot: MemorySnapshot): readonly string[] {
    const indexedRows = database.prepare(`
        SELECT source_path, content_sha256 FROM project_memory_documents ORDER BY source_path
    `).all() as Record<string, unknown>[];
    const indexed = new Map(indexedRows.map((row) => [String(row.source_path), String(row.content_sha256)]));
    const changed = snapshot.documents
        .filter((document) => indexed.get(document.sourcePath) !== document.contentSha256)
        .map((document) => document.sourcePath);
    for (const sourcePath of indexed.keys()) {
        if (!snapshot.documents.some((document) => document.sourcePath === sourcePath)) changed.push(sourcePath);
    }
    return Object.freeze([...new Set(changed)].sort((left, right) => left.localeCompare(right, 'en')));
}

/** Runs inside the caller's write transaction. */
export function replaceIndexedMemory(
    database: CatalogDatabase,
    snapshot: MemorySnapshot,
    indexedAtUtc: string
): void {
    database.exec([
        'DELETE FROM project_memory_fts;',
        'DELETE FROM project_memory_relationships;',
        'DELETE FROM project_memory_entities;',
        'DELETE FROM project_memory_documents;'
    ].join('\n'));
    const insertDocument = database.prepare(`
        INSERT INTO project_memory_documents (
            document_id, source_path, file_name, read_role, title,
            content_sha256, indexed_content_sha256, redaction_applied, indexed_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEntity = database.prepare(`
        INSERT INTO project_memory_entities (
            entity_id, document_id, entity_kind, label, normalized_label,
            source_path, source_line, ordinal, content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = database.prepare(`
        INSERT INTO project_memory_fts (
            entity_id, document_id, source_path, source_line, title, heading, body
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRelationship = database.prepare(`
        INSERT INTO project_memory_relationships (
            relationship_id, source_entity_id, target_entity_id,
            relationship_kind, source_path, source_line
        ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const document of snapshot.documents) {
        insertDocument.run(...documentRow(document, indexedAtUtc));
        insertEntity.run(...documentEntityRow(document));
        for (const section of document.sections) {
            insertEntity.run(...sectionEntityRow(document, section));
            insertFts.run(...sectionFtsRow(document, section));
        }
    }
    for (const relationship of snapshot.relationships) {
        insertRelationship.run(...relationshipRow(relationship));
    }
    const entityCount = snapshot.documents.reduce((count, document) => count + 1 + document.sections.length, 0);
    database.prepare(`
        UPDATE project_memory_index_state
        SET index_status = 'ready', snapshot_sha256 = ?, indexed_at_utc = ?,
            source_count = ?, entity_count = ?, relationship_count = ?
        WHERE singleton_id = 1
    `).run(
        snapshot.snapshotSha256,
        indexedAtUtc,
        snapshot.documents.length,
        entityCount,
        snapshot.relationships.length
    );
}
