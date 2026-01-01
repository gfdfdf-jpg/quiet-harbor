import { stringSha256 } from '../../gate-runtime/hash';
import { taskIntentSha256, type OperatorTaskIntent } from './review-context-task-intent';

/**
 * The task criteria a review was judged against: the task's own TASK.md row text (title and notes, every
 * row with the task id), the attached plan, the whole task-card section the
 * row links (the reviewer is given that section, whatever form its criteria take) and direct and inherited
 * operator-decision entries in TASK.md. Status, owner, dates, unrelated tasks' rows and decisions are workflow
 * bookkeeping, not criteria. Authenticated follow-up and repair-handoff notes written by Garda are also
 * bookkeeping. Text keeps its case, indentation, line structure and internal whitespace; only line endings
 * and trailing horizontal whitespace are normalized.
 */
export interface TaskCriteriaBinding {
    schema: typeof TASK_CRITERIA_BINDING_SCHEMA;
    task_id: string;
    task_rows: Array<{ title: string; notes: string }>;
    task_intent: string;
    /** Audits wording independently of the criteria digest; old review evidence is never rewritten. */
    task_intent_sha256: string;
    /** Only an authenticated operator-confirmed change makes intent a task criterion. */
    operator_task_intent: OperatorTaskIntent | null;
    /**
     * Scope-derived obligations that change what every review must check remain criteria independently of agent
     * descriptions and lane policy. A lane the scope newly requires (api, performance, refactor) is not one: the
     * required reviews launch it, and passed reviews are kept.
     */
    scope_review_requirements: { security: boolean; trust_boundary_analysis: boolean };
    task_plan: { path: string; declared_sha256: string; content_sha256: string | null } | null;
    /** The linked task-card section: its path and the sha256 of its whitespace-normalized text. */
    task_card: { path: string; section_sha256: string } | null;
    /** This task's operator-decision lines, whitespace-normalized, in TASK.md order. */
    task_operator_decisions: Array<{ text: string; in_section: boolean }>;
    sha256: string;
}

// Older bindings did not distinguish operator criteria from agent descriptions.
export const TASK_CRITERIA_BINDING_SCHEMA = 'garda.task-criteria-binding.v5';

export function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function digestTaskCriteria(binding: Omit<TaskCriteriaBinding, 'sha256'>): string {
    return stringSha256(JSON.stringify([
        binding.schema, binding.task_id, binding.task_rows.map((row) => [row.title, row.notes]),
        binding.operator_task_intent, binding.scope_review_requirements, binding.task_plan,
        binding.task_card ? [binding.task_card.path, binding.task_card.section_sha256] : null,
        binding.task_operator_decisions.map((entry) => [entry.text, entry.in_section])
    ]))!;
}

/** A recorded binding whose digest matches its own fields, or null for a missing, older-schema or altered one. */
export function readTaskCriteriaBinding(value: unknown): TaskCriteriaBinding | null {
    if (!isRecord(value) || value.schema !== TASK_CRITERIA_BINDING_SCHEMA || typeof value.task_id !== 'string'
        || typeof value.task_intent !== 'string' || value.task_intent_sha256 !== taskIntentSha256(value.task_id, value.task_intent)
        || (value.operator_task_intent !== null && (!isRecord(value.operator_task_intent)
            || typeof value.operator_task_intent.task_intent !== 'string'
            || value.operator_task_intent.task_intent_sha256 !== taskIntentSha256(value.task_id, value.operator_task_intent.task_intent)
            || !/^[a-f0-9]{64}$/u.test(String(value.operator_task_intent.event_sha256 || ''))))
        || !isRecord(value.scope_review_requirements)
        || !['security', 'trust_boundary_analysis']
            .every(key => typeof (value.scope_review_requirements as Record<string, unknown>)[key] === 'boolean')
        || !Array.isArray(value.task_rows)
        || !Array.isArray(value.task_operator_decisions) || typeof value.sha256 !== 'string') return null;
    const rows = value.task_rows.map((row) => isRecord(row) && typeof row.title === 'string' && typeof row.notes === 'string'
        ? { title: row.title, notes: row.notes } : null);
    const decisions = value.task_operator_decisions.map((entry) => isRecord(entry) && typeof entry.text === 'string'
        && typeof entry.in_section === 'boolean' ? { text: entry.text, in_section: entry.in_section } : null);
    const card = value.task_card === null ? null
        : isRecord(value.task_card) && typeof value.task_card.path === 'string' && typeof value.task_card.section_sha256 === 'string'
            ? { path: value.task_card.path, section_sha256: value.task_card.section_sha256 } : undefined;
    const plan = value.task_plan === null ? null
        : isRecord(value.task_plan) && typeof value.task_plan.path === 'string' && typeof value.task_plan.declared_sha256 === 'string'
            && (value.task_plan.content_sha256 === null || typeof value.task_plan.content_sha256 === 'string')
            ? { path: value.task_plan.path, declared_sha256: value.task_plan.declared_sha256, content_sha256: value.task_plan.content_sha256 } : undefined;
    if (rows.some((row) => !row) || decisions.some((entry) => !entry) || card === undefined || plan === undefined) return null;
    const unsigned: Omit<TaskCriteriaBinding, 'sha256'> = {
        schema: TASK_CRITERIA_BINDING_SCHEMA, task_id: value.task_id, task_intent: value.task_intent,
        task_intent_sha256: value.task_intent_sha256 as string, operator_task_intent: value.operator_task_intent as OperatorTaskIntent | null,
        scope_review_requirements: value.scope_review_requirements as TaskCriteriaBinding['scope_review_requirements'], task_plan: plan,
        task_rows: rows as TaskCriteriaBinding['task_rows'], task_card: card,
        task_operator_decisions: decisions as TaskCriteriaBinding['task_operator_decisions']
    };
    return digestTaskCriteria(unsigned) === value.sha256.toLowerCase() ? { ...unsigned, sha256: value.sha256.toLowerCase() } : null;
}
