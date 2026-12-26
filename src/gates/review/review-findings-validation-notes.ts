import { inspectRecipeFocusedCommand } from '../project-validation/focused';
import { isRecord, normalizeString, parseEvidenceArray, parseStringArray, pushDuplicateViolations,
    pushUnknownKeyViolations } from './review-findings-parsing';
import { REVIEW_FINDINGS_ID_PATTERN, REVIEW_VALIDATION_NOTE_ID_PATTERN, reviewFindingsReportJsonSchema,
    type ReviewFindingsEvidence, type ReviewFindingsValidationNote, type ReviewFocusedCommandOutcome } from './review-findings-report-contract';
import { inspectReviewerFocusedValidationCommand } from './review-focused-command-inspection';
import { getFocusedCommandTokens } from './review-focused-command-invocation';
import { focusedEvidenceExplainsTargetRelevance, isActionableFocusedDiagnostics } from './review-focused-validation-evidence';
import { REVIEWER_FOCUSED_SELF_VALIDATION_TOPIC } from './reviewer-execution-contract';

const VALIDATION_NOTE_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.validation_note.properties));

interface ParsedValidationNoteFields {
    subject: string;
    id: string | null;
    topic: string | null;
    note: string | null;
    evidence: ReviewFindingsEvidence[];
    command: string | null;
    commandOutcome: string | null;
    diagnostics: string | null;
    findingIds: string[];
    isFocusedSelfValidation: boolean;
    hasFocusedCommandFields: boolean;
    requiresFocusedCommandFields: boolean;
    allowsEmptyEvidence: boolean;
}

function readValidationNoteFields(
    entry: Record<string, unknown>,
    subject: string,
    violations: string[],
    emptyReviewScope = false
): ParsedValidationNoteFields {
    pushUnknownKeyViolations(subject, entry, VALIDATION_NOTE_KEYS, violations);
    const topic = normalizeString(entry.topic);
    const command = typeof entry.command === 'string' && entry.command.trim() ? entry.command : null;
    const commandOutcome = normalizeString(entry.command_outcome)?.toLowerCase() || null;
    const diagnostics = normalizeString(entry.diagnostics);
    const findingIds = entry.finding_ids === undefined
        ? []
        : parseStringArray(entry.finding_ids, `${subject}.finding_ids`, violations);
    const isFocusedSelfValidation = topic?.toLowerCase() === REVIEWER_FOCUSED_SELF_VALIDATION_TOPIC;
    const hasFocusedCommandFields = command !== null
        || commandOutcome !== null
        || diagnostics !== null
        || entry.finding_ids !== undefined;
    const allowsEmptyEvidence = emptyReviewScope && !isFocusedSelfValidation && !hasFocusedCommandFields;
    return {
        subject,
        id: normalizeString(entry.id),
        topic,
        note: normalizeString(entry.note),
        evidence: parseEvidenceArray(entry.evidence, subject, violations, allowsEmptyEvidence),
        command,
        commandOutcome,
        diagnostics,
        findingIds,
        isFocusedSelfValidation,
        hasFocusedCommandFields,
        requiresFocusedCommandFields: isFocusedSelfValidation || hasFocusedCommandFields,
        allowsEmptyEvidence
    };
}

function validateValidationNoteIdentity(fields: ParsedValidationNoteFields, violations: string[]): void {
    if (!fields.id || !REVIEW_VALIDATION_NOTE_ID_PATTERN.test(fields.id)) {
        violations.push(`${fields.subject}.id must match N-###.`);
    }
    if (!fields.topic) {
        violations.push(`${fields.subject}.topic is required.`);
    }
    if (!fields.note) {
        violations.push(`${fields.subject}.note is required.`);
    }
}

function validateFocusedValidationNoteMetadata(
    fields: ParsedValidationNoteFields,
    violations: string[]
): void {
    if (fields.hasFocusedCommandFields && !fields.isFocusedSelfValidation) {
        violations.push(
            `${fields.subject}.topic must be '${REVIEWER_FOCUSED_SELF_VALIDATION_TOPIC}' when focused command evidence is recorded.`
        );
    }
    if (!fields.command) {
        violations.push(`${fields.subject}.command is required when focused command evidence is recorded.`);
    }
    if (!fields.commandOutcome || !['passed', 'failed', 'unavailable', 'prohibited'].includes(fields.commandOutcome)) {
        violations.push(`${fields.subject}.command_outcome must be passed, failed, unavailable, or prohibited.`);
    }
    if (!fields.diagnostics) {
        violations.push(`${fields.subject}.diagnostics is required when focused command evidence is recorded.`);
    } else if (!isActionableFocusedDiagnostics(fields.diagnostics)) {
        violations.push(
            `${fields.subject}.diagnostics must contain concrete, actionable command result detail rather than a placeholder.`
        );
    }
}

function validateFocusedValidationNoteFindingLinks(
    fields: ParsedValidationNoteFields,
    violations: string[]
): void {
    const invalidFindingId = fields.findingIds.find((findingId) => (
        !REVIEW_FINDINGS_ID_PATTERN.test(findingId) || findingId === 'F-000'
    ));
    if (invalidFindingId) {
        violations.push(`${fields.subject}.finding_ids may contain only ordinary F-### finding ids, excluding F-000.`);
    }
    if (fields.commandOutcome === 'failed' && fields.findingIds.length === 0) {
        violations.push(
            `${fields.subject} requires an ordinary severity finding when a focused command fails; `
            + 'finding_ids must link that failure to at least one ordinary finding.'
        );
    }
    if (fields.commandOutcome && fields.commandOutcome !== 'failed' && fields.findingIds.length > 0) {
        violations.push(`${fields.subject}.finding_ids is allowed only when command_outcome is failed.`);
    }
}

function validateFocusedValidationNoteCommand(
    fields: ParsedValidationNoteFields,
    violations: string[],
    repoRoot?: string,
    expectedTaskId?: string
): void {
    if (!fields.command) {
        return;
    }
    const commandInspection = inspectReviewerFocusedValidationCommand(fields.command, repoRoot, expectedTaskId);
    violations.push(...commandInspection.violations);
    if (commandInspection.syntax_supported && fields.commandOutcome === 'passed' && repoRoot && expectedTaskId) {
        if (commandInspection.process_passed === false)
            violations.push(`Focused command '${fields.command}' requires a current authenticated successful process observation before claiming passed.`);
        const recipe = inspectRecipeFocusedCommand(repoRoot, expectedTaskId, getFocusedCommandTokens(fields.command));
        if (recipe && !recipe.process_passed) violations.push('Declared recipe process PASS requires a current authenticated successful process observation.');
    }
    if (
        (commandInspection.targets ?? (commandInspection.target ? [commandInspection.target] : [])).some(target =>
            !focusedEvidenceExplainsTargetRelevance(fields.evidence, target, expectedTaskId))
        && fields.commandOutcome !== 'passed'
    ) {
        violations.push(
            'Reviewer focused self-validation authenticated changed-file evidence must name the exact focused command target and why it is relevant in one clause: that same clause must include the current task id or affected/changed/modified/new/updated plus a relationship verb such as validates/covers/exercises/asserts. Semicolons, newlines, sentence punctuation, and contrastive conjunctions but/however/whereas/while start a new clause. Keep evidence.location inside the assigned lane domain and put the target path in evidence.observation when necessary, rather than only in note, command, or diagnostics.'
        );
    }
}

function validateFocusedValidationNote(
    fields: ParsedValidationNoteFields,
    violations: string[],
    repoRoot?: string,
    expectedTaskId?: string
): void {
    if (!fields.requiresFocusedCommandFields) {
        return;
    }
    validateFocusedValidationNoteMetadata(fields, violations);
    validateFocusedValidationNoteFindingLinks(fields, violations);
    validateFocusedValidationNoteCommand(fields, violations, repoRoot, expectedTaskId);
}

function buildValidationNote(fields: ParsedValidationNoteFields): ReviewFindingsValidationNote | null {
    if (
        !fields.id
        || !fields.topic
        || !fields.note
        || (fields.evidence.length === 0 && !fields.allowsEmptyEvidence)
        || (fields.requiresFocusedCommandFields
            && (!fields.command || !fields.commandOutcome || !fields.diagnostics))
    ) {
        return null;
    }
    const baseNote = {
        id: fields.id,
        topic: fields.topic,
        note: fields.note,
        evidence: fields.evidence
    };
    if (!fields.requiresFocusedCommandFields) {
        return baseNote;
    }
    return {
        ...baseNote,
        command: fields.command as string,
        command_outcome: fields.commandOutcome as ReviewFocusedCommandOutcome,
        diagnostics: fields.diagnostics as string,
        ...(fields.findingIds.length > 0 ? { finding_ids: fields.findingIds } : {})
    };
}

export function parseValidationNotes(
    value: unknown,
    violations: string[],
    repoRoot?: string,
    expectedTaskId?: string,
    emptyReviewScope = false
): ReviewFindingsValidationNote[] {
    if (!Array.isArray(value)) {
        violations.push('validation_notes must be an array.');
        return [];
    }
    const notes: ReviewFindingsValidationNote[] = [];
    const ids: string[] = [];
    value.forEach((entry, index) => {
        const subject = `validation_notes[${index}]`;
        if (!isRecord(entry)) {
            violations.push(`${subject} must be an object.`);
            return;
        }
        const fields = readValidationNoteFields(entry, subject, violations, emptyReviewScope);
        validateValidationNoteIdentity(fields, violations);
        validateFocusedValidationNote(fields, violations, repoRoot, expectedTaskId);
        if (fields.id && REVIEW_VALIDATION_NOTE_ID_PATTERN.test(fields.id)) {
            ids.push(fields.id);
        }
        const note = buildValidationNote(fields);
        if (note) {
            notes.push(note);
        }
    });
    pushDuplicateViolations('validation note', ids, violations);
    if (notes.length === 0) {
        violations.push('validation_notes must contain at least one validation note.');
    }
    return notes;
}
