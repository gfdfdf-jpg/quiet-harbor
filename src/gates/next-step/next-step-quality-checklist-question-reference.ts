import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SELECTED_CASE_EVIDENCE_HINT } from '../../core/intermediate-selected-cases';
import { countNextStepWork } from '../../core/next-step-measurement';
import { TEST_VERIFICATION_SCOPE_RULE_ID } from '../../core/optional-quality-check-rules';
import {
    TRUST_BOUNDARY_ANALYSIS_RULE_ID, TRUST_BOUNDARY_MATRIX_EXAMPLE, TRUST_BOUNDARY_NEGATIVE_PATH_KINDS
} from '../../core/trust-boundary-analysis';
import { joinOrchestratorPath } from '../shared/helpers';
import { isPathInsideRoot, normalizePath } from '../shared/path-utils';
import { NextStepEffectPlanStaleError, type NextStepEffectController } from './next-step-effects';
import { fileExists } from './next-step-review-artifact-files';

export const TRUST_BOUNDARY_CITED_CASE_RUN_NOTE = 'Every case you cite in the trust_boundary_matrix must then run through '
    + '`gate run-intermediate-command` before the checklist is recorded, so cite only the cases you will run. '
    + 'Use one of these values for negative_paths[].kind — ' + TRUST_BOUNDARY_NEGATIVE_PATH_KINDS.join(', ') + '. '
    + SELECTED_CASE_EVIDENCE_HINT;

/** Said with the question about tests: a check that Garda runs after the checklist has no result yet. */
export const LATER_CHECKS_NOTE = 'Garda itself runs the compile check, the task tests and the checks of the approved plan after this checklist. '
    + 'Their missing result is not an open action here: answer only whether the tests in the change cover its behavior.';

export const TRUST_BOUNDARY_EXAMPLE_NOTE = 'Example of a filled trust_boundary_matrix for an ordinary parser that refuses a negative quantity: '
    + JSON.stringify(TRUST_BOUNDARY_MATRIX_EXAMPLE);

/** The one place the active-question reference is written; the reviews root does not move it. */
function resolveActiveQuestionReferencePath(repoRoot: string, taskId: string): string {
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'tmp', `${taskId}-quality-checklist-questions.md`));
}

export function formatActiveQuestionReferencePath(repoRoot: string, taskId: string): string {
    return normalizePath(path.relative(repoRoot, resolveActiveQuestionReferencePath(repoRoot, taskId)));
}

function writeActiveQuestionReference(options: {
    repoRoot: string;
    taskId: string;
    rules: readonly { id: string; prompt?: string }[];
    effects: NextStepEffectController;
}): string {
    const referencePath = resolveActiveQuestionReferencePath(options.repoRoot, options.taskId);
    assertActiveQuestionReferencePathIsSafe(referencePath, options.repoRoot);
    const lines = [
        `# Active quality-checklist questions for ${options.taskId}`,
        '',
        ...options.rules.flatMap((rule) => [
            `- ${rule.id}: ${String(rule.prompt || '').trim()}`,
            // Said before the answers are written, so the agent cites only the cases it will actually run.
            ...(rule.id === TRUST_BOUNDARY_ANALYSIS_RULE_ID ? [
                `  ${TRUST_BOUNDARY_CITED_CASE_RUN_NOTE}`, `  ${TRUST_BOUNDARY_EXAMPLE_NOTE}`
            ] : []),
            ...(rule.id === TEST_VERIFICATION_SCOPE_RULE_ID ? [`  ${LATER_CHECKS_NOTE}`] : [])
        ])
    ];
    const content = `${lines.join('\n')}\n`;
    if (fileExists(referencePath) && fs.readFileSync(referencePath, 'utf8') === content) {
        return referencePath;
    }
    return options.effects.run({
        kind: 'materialize-quality-checklist-question-reference',
        summary: `Materialize the active quality-checklist question reference for ${options.taskId}`,
        input: {
            task_id: options.taskId,
            reference_path: normalizePath(referencePath),
            content_sha256: createHash('sha256').update(content).digest('hex')
        },
        preview: () => referencePath,
        execute: () => {
            fs.mkdirSync(path.dirname(referencePath), { recursive: true });
            fs.writeFileSync(referencePath, content, 'utf8');
            return referencePath;
        }
    });
}

export function tryWriteActiveQuestionReference(options: {
    repoRoot: string;
    taskId: string;
    rules: readonly { id: string; prompt?: string }[];
    effects: NextStepEffectController;
}): { path: string | null; error: string | null } {
    try {
        return { path: writeActiveQuestionReference(options), error: null };
    } catch (error: unknown) {
        if (error instanceof NextStepEffectPlanStaleError) {
            throw error;
        }
        return {
            path: null,
            error: error instanceof Error ? error.message : String(error)
        };
    }
}

function assertActiveQuestionReferencePathIsSafe(pathValue: string, repoRoot: string): void {
    const absoluteRoot = path.resolve(repoRoot);
    const absolutePath = path.resolve(pathValue);
    const relativePath = path.relative(absoluteRoot, absolutePath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        throw new Error(`Quality checklist active-question reference must stay inside repo root: ${normalizePath(absolutePath)}`);
    }
    let currentPath = absoluteRoot;
    for (const segment of relativePath.split(path.sep).filter(Boolean)) {
        countNextStepWork('visit:next-step-quality-checklist-readiness:416');
        currentPath = path.join(currentPath, segment);
        if (!fs.existsSync(currentPath)) break;
        if (fs.lstatSync(currentPath).isSymbolicLink()) {
            throw new Error(`Quality checklist active-question reference path must not contain symbolic links: ${normalizePath(currentPath)}`);
        }
    }
    let existingAncestor = fs.existsSync(absolutePath) ? absolutePath : path.dirname(absolutePath);
    while (!fs.existsSync(existingAncestor) && existingAncestor !== path.dirname(existingAncestor)) {
        existingAncestor = path.dirname(existingAncestor);
    }
    const repoRealPath = fs.realpathSync.native(absoluteRoot);
    const ancestorRealPath = fs.realpathSync.native(existingAncestor);
    if (!isPathInsideRoot(ancestorRealPath, repoRealPath)) {
        throw new Error(`Quality checklist active-question reference must resolve inside repo root: ${normalizePath(absolutePath)}`);
    }
}
