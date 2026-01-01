import { isPlainRecord } from '../../core/records';
import {
    assessTrustBoundaryMatrix,
    TRUST_BOUNDARY_ANALYSIS_RULE_ID,
    type TrustBoundaryMatrixEntry
} from '../../core/trust-boundary-analysis';
import { normalizePath, stringSha256 } from '../shared/helpers';
import {
    normalizeRuleId,
    normalizeTakenOverAnswer,
    type QualityChecklistTakenOverAnswer
} from './quality-checklist-template-contract';

export const QUALITY_CHECKLIST_ANSWER_STATUSES = Object.freeze([
    'PASS',
    'WARN',
    'ACTION_REQUIRED'
] as const);

export type QualityChecklistAnswerStatus = typeof QUALITY_CHECKLIST_ANSWER_STATUSES[number];

export interface QualityChecklistAnswerInput {
    rule_id?: unknown;
    status?: unknown;
    answer?: unknown;
    evidence_files?: unknown;
    actions_taken?: unknown;
    actions_required?: unknown;
    trust_boundary_matrix?: unknown;
    taken_over_from?: unknown;
}

export interface QualityChecklistAnswer {
    rule_id: string;
    status: QualityChecklistAnswerStatus;
    answer: string;
    evidence_files: string[];
    actions_taken: string[];
    actions_required: string[];
    trust_boundary_matrix?: TrustBoundaryMatrixEntry[];
    /** Present when the answer was kept from an earlier preflight with the same non-test content. */
    taken_over_from?: QualityChecklistTakenOverAnswer;
}

export function toTextArray(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.map((entry) => String(entry || '').trim()).filter(Boolean);
    }
    const text = String(value || '').trim();
    return text ? [text] : [];
}

function normalizeAnswerStatus(value: unknown): QualityChecklistAnswerStatus | null {
    const normalized = String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (normalized === 'OK' || normalized === 'PASSED') {
        return 'PASS';
    }
    if (normalized === 'WARNING' || normalized === 'WARNED') {
        return 'WARN';
    }
    if (normalized === 'ACTION' || normalized === 'REQUIRED' || normalized === 'NEEDS_ACTION') {
        return 'ACTION_REQUIRED';
    }
    return QUALITY_CHECKLIST_ANSWER_STATUSES.includes(normalized as QualityChecklistAnswerStatus)
        ? normalized as QualityChecklistAnswerStatus
        : null;
}

function readRuleId(input: Record<string, unknown>): string {
    return normalizeRuleId(input.rule_id ?? input.ruleId ?? input.id);
}

function readTrustBoundaryMatrix(input: Record<string, unknown>): unknown {
    return input.trust_boundary_matrix ?? input.trustBoundaryMatrix;
}

export function computeAnswerSha256(answer: QualityChecklistAnswer): string {
    return stringSha256(JSON.stringify([answer.rule_id, answer.status, answer.answer, answer.evidence_files,
        answer.actions_taken, answer.actions_required, answer.trust_boundary_matrix ?? null])) || '';
}

export function normalizeQualityChecklistAnswerInput(input: unknown): QualityChecklistAnswer | null {
    if (!isPlainRecord(input)) {
        return null;
    }
    const ruleId = readRuleId(input);
    const status = normalizeAnswerStatus(input.status);
    const answer = String(input.answer ?? input.summary ?? '').trim();
    if (!ruleId || !status || !answer) {
        return null;
    }
    const trustBoundaryMatrixInput = readTrustBoundaryMatrix(input);
    const trustBoundaryMatrix = trustBoundaryMatrixInput === undefined
        ? undefined
        : assessTrustBoundaryMatrix(trustBoundaryMatrixInput).matrix;
    const normalized: QualityChecklistAnswer = {
        rule_id: ruleId,
        status,
        answer,
        evidence_files: toTextArray(input.evidence_files ?? input.evidenceFiles).map(normalizePath).filter(Boolean),
        actions_taken: toTextArray(input.actions_taken ?? input.actionsTaken),
        actions_required: toTextArray(input.actions_required ?? input.actionsRequired),
        ...(trustBoundaryMatrix !== undefined ? { trust_boundary_matrix: trustBoundaryMatrix } : {})
    };
    // An answer rewritten since then is a new answer, so it no longer counts as taken over.
    const takenOverFrom = normalizeTakenOverAnswer(input.taken_over_from);
    return takenOverFrom?.answer_sha256 === computeAnswerSha256(normalized)
        ? { ...normalized, taken_over_from: takenOverFrom }
        : normalized;
}

function readAnswerEntries(value: unknown): unknown[] {
    const source = isPlainRecord(value) && Array.isArray(value.answers) ? value.answers : value;
    return Array.isArray(source) ? source : [];
}

export function normalizeAnswers(value: unknown): QualityChecklistAnswer[] {
    return readAnswerEntries(value)
        .map((entry) => normalizeQualityChecklistAnswerInput(entry))
        .filter((entry): entry is QualityChecklistAnswer => entry !== null);
}

/** The matrix of every trust-boundary answer as given, also of an answer that is unusable for another reason. */
export function readRawTrustBoundaryMatrices(value: unknown): unknown[] {
    return readAnswerEntries(value)
        .filter(isPlainRecord)
        .filter((entry) => readRuleId(entry) === TRUST_BOUNDARY_ANALYSIS_RULE_ID)
        .map(readTrustBoundaryMatrix);
}
