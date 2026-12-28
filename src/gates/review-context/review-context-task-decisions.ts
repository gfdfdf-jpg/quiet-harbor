import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isReviewFindingsFollowUpTaskId } from '../../core/task-ids';
import { parseCanonicalActiveTaskQueue } from '../../core/task-md-table';
import { isConfirmedReviewFollowUpTask, resolveReviewFollowUpTaskClosurePolicy } from '../../core/review-follow-up-task-closure-policy';
import { confirmReviewFollowUpTaskClosurePolicy } from '../review/review-findings-disposition-evidence';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringSha256 } from '../../gate-runtime/hash';
import { normalizePath } from '../shared/helpers';

const MAX_TASK_DECISION_RECORDS = 8;
const MAX_TASK_DECISION_TEXT_CHARS = 2_000;
const OPERATOR_DECISIONS_SECTION_HEADING = '## Operator Decisions';
const DECISION_LINE_PATTERN = /^\s*-\s*(T-[A-Za-z0-9-]+)\s+operator decision\s+\((\d{4}-\d{2}-\d{2})\):\s*(\S(?:.*\S)?)\s*$/u;
const DECISION_CANDIDATE_PATTERN = /^\s*-\s*(T-[A-Za-z0-9-]+)\s+operator decision\b/u;

export interface ReviewContextOperatorDecisionRecord {
    task_id: string;
    date: string;
    text: string;
    source_line: number;
    record_sha256: string;
}

export interface ReviewContextOperatorDecisions {
    status: 'available' | 'none' | 'missing' | 'invalid';
    source_path: string;
    source_sha256: string | null;
    source_section_sha256: string | null;
    ordering: 'source_line_ascending';
    current: ReviewContextOperatorDecisionRecord | null;
    records: ReviewContextOperatorDecisionRecord[];
    warnings: string[];
    violations: string[];
}

function buildUnavailableDecisions(
    taskPath: string,
    status: 'none' | 'missing',
    sourceSha256: string | null,
    violation?: string
): ReviewContextOperatorDecisions {
    return {
        status,
        source_path: normalizePath(taskPath),
        source_sha256: sourceSha256,
        source_section_sha256: null,
        ordering: 'source_line_ascending',
        current: null,
        records: [],
        warnings: [],
        violations: violation ? [violation] : []
    };
}

/** The single `## Operator Decisions` section as [first line after the heading, end), or null when absent or repeated. */
function findOperatorDecisionsSection(sourceLines: readonly string[]): { headingIndex: number; endIndex: number } | null {
    const headingIndexes = sourceLines
        .map((line, index) => line.trim() === OPERATOR_DECISIONS_SECTION_HEADING ? index : -1)
        .filter((index) => index >= 0);
    if (headingIndexes.length !== 1) return null;
    const headingIndex = headingIndexes[0];
    const nextSectionOffset = sourceLines.slice(headingIndex + 1).findIndex((line) => /^##\s+/u.test(line.trim()));
    return { headingIndex, endIndex: nextSectionOffset < 0 ? sourceLines.length : headingIndex + 1 + nextSectionOffset };
}

/** Use the same queue and artifact checks as task entry. Only the direct materializing parent contributes. */
function decisionSources(repoRoot: string, sourceText: string, taskId: string): Set<string> {
    const sources = new Set([taskId]);
    if (!isReviewFindingsFollowUpTaskId(taskId)) return sources;
    const queue = parseCanonicalActiveTaskQueue(sourceText);
    if (queue.unavailableReason || queue.diagnostics?.length) return sources;
    const readTaskNotes = (id: string) => queue.rows.find(row => row.taskId === id)?.notes ?? null;
    const policy = resolveReviewFollowUpTaskClosurePolicy(readTaskNotes(taskId), { taskId, taskRows: queue.rows });
    const confirmed = confirmReviewFollowUpTaskClosurePolicy(policy, {
        repoRoot, orchestratorRoot: joinOrchestratorPath(repoRoot, ''), taskId, readTaskNotes
    });
    if (isConfirmedReviewFollowUpTask(confirmed)) sources.add(taskId.slice(0, taskId.lastIndexOf('-F')));
    return sources;
}

/** Bind every visible decision candidate, including malformed entries and their section membership. */
export function listTaskOperatorDecisionLines(repoRoot: string, sourceText: string, taskId: string): Array<{ line: string; in_section: boolean }> {
    if (!taskId) return [];
    const sources = decisionSources(repoRoot, sourceText, taskId);
    const sourceLines = sourceText.split(/\r?\n/u);
    const section = findOperatorDecisionsSection(sourceLines);
    return sourceLines.flatMap((line, index) => {
        const candidate = line.match(DECISION_CANDIDATE_PATTERN);
        if (!candidate || !sources.has(candidate[1])) return [];
        return [{ line, in_section: !!section && index > section.headingIndex && index < section.endIndex }];
    });
}

function isValidIsoDate(value: string): boolean {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export function readTaskOperatorDecisions(repoRoot: string, taskId: string | null): ReviewContextOperatorDecisions {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!taskId || !fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return buildUnavailableDecisions(
            taskPath,
            'missing',
            null,
            'TASK.md operator-decision source is missing; task-scoped decisions cannot be verified.'
        );
    }

    const sourceText = fs.readFileSync(taskPath, 'utf8');
    const sourceSha256 = stringSha256(sourceText) || null;
    const sourceLines = sourceText.split(/\r?\n/u);
    const section = findOperatorDecisionsSection(sourceLines);
    // Without a record for this task the shape of the section does not matter.
    if (!section && listTaskOperatorDecisionLines(repoRoot, sourceText, taskId).length === 0) {
        return buildUnavailableDecisions(taskPath, 'none', sourceSha256);
    }
    if (!section) {
        const headingCount = sourceLines.filter((line) => line.trim() === OPERATOR_DECISIONS_SECTION_HEADING).length;
        return {
            ...buildUnavailableDecisions(taskPath, 'missing', sourceSha256),
            status: 'invalid',
            violations: [`TASK.md must contain exactly one '${OPERATOR_DECISIONS_SECTION_HEADING}' section; found ${headingCount}.`]
        };
    }
    const sectionHeadingIndex = section.headingIndex;
    const sectionEndIndex = section.endIndex;
    const sourceSectionSha256 = stringSha256(
        sourceLines.slice(sectionHeadingIndex + 1, sectionEndIndex).join('\n')
    ) || null;
    const records: ReviewContextOperatorDecisionRecord[] = [];
    const sources = decisionSources(repoRoot, sourceText, taskId);
    const violations: string[] = [];
    const recordIdentities = new Set<string>();
    for (const [index, rawLine] of sourceLines.entries()) {
        const sourceId = rawLine.match(DECISION_CANDIDATE_PATTERN)?.[1];
        if (!sourceId || !sources.has(sourceId)) {
            continue;
        }
        if (index <= sectionHeadingIndex || index >= sectionEndIndex) {
            violations.push(`Operator decision candidate for ${sourceId} at TASK.md line ${index + 1} is outside the '${OPERATOR_DECISIONS_SECTION_HEADING}' section.`);
            continue;
        }
        const match = rawLine.match(DECISION_LINE_PATTERN);
        if (!match || match[1] !== sourceId) {
            violations.push(`Malformed operator decision for ${sourceId} at TASK.md line ${index + 1}; expected '- ${sourceId} operator decision (YYYY-MM-DD): <text>'.`);
            continue;
        }
        const [, recordTaskId, date, text] = match;
        if (!isValidIsoDate(date)) {
            violations.push(`Malformed operator decision date '${date}' for ${sourceId} at TASK.md line ${index + 1}.`);
            continue;
        }
        if (text.length > MAX_TASK_DECISION_TEXT_CHARS) {
            violations.push(`Operator decision for ${sourceId} at TASK.md line ${index + 1} exceeds ${MAX_TASK_DECISION_TEXT_CHARS} characters.`);
            continue;
        }
        const recordSha256 = stringSha256(rawLine) || '';
        const recordIdentity = JSON.stringify([recordTaskId, date, text]);
        if (recordIdentities.has(recordIdentity)) {
            violations.push(`Duplicate operator decision for ${sourceId} at TASK.md line ${index + 1}; record sha256=${recordSha256}.`);
            continue;
        }
        recordIdentities.add(recordIdentity);
        records.push({
            task_id: recordTaskId,
            date,
            text,
            source_line: index + 1,
            record_sha256: recordSha256
        });
    }

    const counts = new Map<string, number>();
    const validRecords: ReviewContextOperatorDecisionRecord[] = [];
    const latest = new Map<string, ReviewContextOperatorDecisionRecord>();
    for (const record of records) {
        const count = (counts.get(record.task_id) ?? 0) + 1;
        counts.set(record.task_id, count);
        if (count <= MAX_TASK_DECISION_RECORDS) validRecords.push(record);
        const previous = latest.get(record.task_id);
        if (previous && record.date < previous.date) {
            violations.push(`Operator decisions for ${record.task_id} are ambiguously ordered: ${record.date} follows ${previous.date} in source order.`);
        }
        if (previous && record.date === previous.date && record.text !== previous.text) {
            violations.push(`Operator decisions for ${record.task_id} have conflicting records dated ${record.date}; use distinct dates to establish precedence.`);
        }
        latest.set(record.task_id, record);
    }

    for (const [sourceId, count] of counts) {
        if (count > MAX_TASK_DECISION_RECORDS) {
            violations.push(`TASK.md contains ${count} operator decisions for ${sourceId}; maximum is ${MAX_TASK_DECISION_RECORDS}.`);
        }
    }
    if (validRecords.length === 0 && violations.length === 0) {
        return buildUnavailableDecisions(taskPath, 'none', sourceSha256);
    }
    return {
        status: violations.length > 0 ? 'invalid' : 'available',
        source_path: normalizePath(taskPath),
        source_sha256: sourceSha256,
        source_section_sha256: sourceSectionSha256,
        ordering: 'source_line_ascending',
        current: violations.length === 0 ? latest.get(taskId) ?? validRecords.at(-1) ?? null : null,
        records: validRecords,
        warnings: [],
        violations
    };
}
