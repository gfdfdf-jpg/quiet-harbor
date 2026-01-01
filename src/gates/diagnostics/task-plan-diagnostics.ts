import { splitValidationConjunction } from '../../core/validation-command-contract';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readBoundedTaskPlanFile, TASK_PLAN_READ_MAX_BYTES } from '../../core/task-plan-read';
import { computeTaskPlanDigest, validateTaskPlan, type TaskPlan } from '../../schemas/task-plan';
import { joinOrchestratorPath, normalizePath, resolvePathInsideRepo } from '../shared/helpers';
import type { TaskModeArtifact } from '../task-mode/task-mode-contracts';
import { getCurrentTaskModeEvidence } from '../task-mode/task-mode-evidence';

export interface TaskPlanDiagnostics {
    state: 'attached_json' | 'markdown_guidance' | 'none' | 'invalid';
    path: string;
    editable: false;
    evidence: 'current' | 'not_attached' | 'entry_invalid' | 'attachment_missing' | 'attachment_changed' | 'attachment_invalid';
    read_before_implementation: string;
}

type EntryPlanMetadata = Pick<TaskModeArtifact, 'plan' | 'markdown_working_plan'>;

function displayPath(repoRoot: string, file: string): string {
    return normalizePath(path.relative(path.resolve(repoRoot), file))
        .replace(/[\u0000-\u001f\u007f]/gu, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function inspectAttachment(repoRoot: string, taskId: string, entry: EntryPlanMetadata): {
    evidence: TaskPlanDiagnostics['evidence']; plan?: TaskPlan;
} {
    const metadata = entry.plan || entry.markdown_working_plan;
    if (!metadata) return { evidence: 'not_attached' };
    const file = 'plan_path' in metadata ? metadata.plan_path : metadata.working_plan_path;
    try {
        const resolved = resolvePathInsideRepo(file, repoRoot, { allowMissing: true, enforceInside: true })!;
        const content = readBoundedTaskPlanFile(repoRoot, resolved, TASK_PLAN_READ_MAX_BYTES);
        if (content === null) return { evidence: 'attachment_missing' };
        if (!entry.plan) {
            return { evidence: createHash('sha256').update(content, 'utf8').digest('hex') === entry.markdown_working_plan!.working_plan_sha256
                ? 'current' : 'attachment_changed' };
        }
        const plan = validateTaskPlan(JSON.parse(content));
        if (plan.task_id !== taskId || plan.status !== 'approved') return { evidence: 'attachment_invalid' };
        const digest = computeTaskPlanDigest(plan);
        if (plan.plan_sha256 && plan.plan_sha256 !== digest) return { evidence: 'attachment_invalid' };
        return digest === entry.plan.plan_sha256 ? { evidence: 'current', plan } : { evidence: 'attachment_changed' };
    } catch {
        return { evidence: 'attachment_invalid' };
    }
}

export function readRequiredValidationInputs(repoRoot: string, taskId: string, command: string): string[] | undefined {
    const current = getCurrentTaskModeEvidence(repoRoot, taskId);
    if (current.evidence_status !== 'PASS' || !current.plan || current.plan.has_required_validation_commands === false) return;
    const plan = inspectAttachment(repoRoot, taskId, current).plan;
    if (!plan?.required_validation_inputs) return;
    const paths = new Set<string>();
    for (const [index, key] of (plan.required_validation_commands ?? []).entries()) {
        if (key.trim() !== command.trim() && !splitValidationConjunction(key.trim()).includes(command.trim())) continue;
        const files = plan.required_validation_inputs[index];
        if (!files.length) return;
        for (const file of files) paths.add(file);
    }
    return [...paths];
}

export function readRequiredTaskPlanValidationCommands(repoRoot: string, taskId: string, entry: EntryPlanMetadata): string[] {
    const current = getCurrentTaskModeEvidence(repoRoot, taskId);
    if (current.evidence_status !== 'PASS') {
        throw new Error(`Required task validation cannot be resolved from current task-entry evidence (${current.evidence_status}).`);
    }
    if (entry.plan?.plan_path !== current.plan?.plan_path || entry.plan?.plan_sha256 !== current.plan?.plan_sha256) {
        throw new Error('Required task validation plan does not match the current task entry.');
    }
    if (!current.plan) return [];
    const result = inspectAttachment(repoRoot, taskId, current);
    if (!result.plan) {
        if (current.plan.has_required_validation_commands === false) return [];
        throw new Error(`Required task validation cannot be resolved from the approved JSON plan (${result.evidence}). Restore the original task-entry attachment.`);
    }
    const commands = result.plan.required_validation_commands ?? [];
    if (!commands.length && current.plan.has_required_validation_commands === true) {
        throw new Error('The approved JSON plan does not match the required validation declared at task entry.');
    }
    // Verify the exact approved plan first, then match the command runner's trimming.
    return commands.map(command => command.trim());
}

/** Read only the entry attachment; never discover or attach a second plan after start. */
export function buildTaskPlanDiagnostics(
    repoRoot: string,
    taskId: string,
    entry: EntryPlanMetadata,
    evidenceStatus = 'PASS'
): TaskPlanDiagnostics {
    const canonical = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-task-plan.json`));
    let file = canonical;
    let evidence: TaskPlanDiagnostics['evidence'] = evidenceStatus === 'PASS' ? 'not_attached' : 'entry_invalid';
    if (evidenceStatus === 'PASS' && (entry.plan || entry.markdown_working_plan)) {
        try {
            file = resolvePathInsideRepo(entry.plan?.plan_path || entry.markdown_working_plan!.working_plan_path,
                repoRoot, { allowMissing: true, enforceInside: true })!;
            evidence = inspectAttachment(repoRoot, taskId, entry).evidence;
        } catch {
            evidence = 'attachment_invalid';
        }
    }
    const state = evidence === 'current' ? (entry.plan ? 'attached_json' : 'markdown_guidance')
        : evidence === 'not_attached' ? 'none' : 'invalid';
    const planPath = displayPath(repoRoot, file);
    const hint = state === 'attached_json' ? `Read '${planPath}' before implementation.`
        : state === 'markdown_guidance' ? `Read optional Markdown guidance '${planPath}' before implementation.`
        : state === 'none' ? 'No plan attached; follow TASK.md before implementation.'
        : 'Inspect invalid attachment evidence before implementation; this diagnostic adds no readiness gate.';
    return { state, path: planPath, editable: false, evidence, read_before_implementation: hint };
}

export function formatTaskPlanDiagnostics(diagnostic: TaskPlanDiagnostics): string[] {
    return [
        `TaskPlanState: ${diagnostic.state}`,
        `TaskPlanPath: ${diagnostic.path}`,
        `TaskPlanEditable: ${diagnostic.editable}`,
        `TaskPlanEvidence: ${diagnostic.evidence}`,
        `ReadPlanHint: ${diagnostic.read_before_implementation}`
    ];
}
