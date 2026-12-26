import * as path from 'node:path';

import {
    assessQualityChecklistAnswersTemplateFile,
    buildQualityChecklistArtifact,
    resolveDefaultQualityChecklistAnswersTemplatePath
} from '../quality-checklist';
import type { QualityValidationPhases } from '../quality-checklist/quality-checklist-validation-phases';
import type { NextStepQualityChecklistArguments } from './next-step-command-execution';
import { toRepoDisplayPath } from './next-step-command-formatters';
import { buildTaskModePathCommandParts, resolveTaskModePathCommandValue } from './next-step-review-command-builders';

/**
 * The command and its typed arguments; both are empty until the answers file is complete and valid. With them come
 * the validation phases a PENDING_VALIDATION checklist would record from those answers, so routing can see a pending
 * focused run; any other recorded status carries no candidate phases.
 */
export function buildQualityChecklistInvocation(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    answersTemplatePath?: string | null
): { command: string; arguments: NextStepQualityChecklistArguments | null; candidateValidationPhases?: QualityValidationPhases | null;
    pendingRuleIds?: string[] } {
    const absoluteAnswersPath = answersTemplatePath
        ? path.resolve(repoRoot, answersTemplatePath)
        : resolveDefaultQualityChecklistAnswersTemplatePath(repoRoot, taskId);
    let candidateValidationPhases: QualityValidationPhases | null = null;
    try {
        const assessment = assessQualityChecklistAnswersTemplateFile({
            repoRoot,
            taskId,
            preflightPath: preflightCommandPath,
            answersPath: absoluteAnswersPath
        });
        const candidate = assessment.status === 'current' && assessment.template !== null
            ? buildQualityChecklistArtifact({
                repoRoot,
                taskId,
                preflightPath: preflightCommandPath,
                answers: assessment.template
            })
            : null;
        if (!candidate || candidate.status === 'CONFIG_ERROR') {
            if (candidate?.answers.length && assessment.template) {
                const filled = new Set(candidate.answers.map(answer => answer.rule_id));
                const pendingRuleIds = assessment.template.active_rule_ids.filter(id => !filled.has(id));
                if (pendingRuleIds.length) return { command: '', arguments: null, pendingRuleIds };
            }
            return { command: '', arguments: null };
        }
        // Only answers that would record PENDING_VALIDATION wait on a focused run: ACTION_REQUIRED answers record the
        // finding that explains why a case cannot run yet (a disabled case, a setup fix), so they are never preempted.
        candidateValidationPhases = candidate.status === 'PENDING_VALIDATION' ? candidate.validation_phases ?? null : null;
    } catch {
        return { command: '', arguments: null };
    }
    const answersPath = toRepoDisplayPath(repoRoot, absoluteAnswersPath);
    return {
        command: [
            `${cliPrefix} gate quality-checklist`,
            `--task-id "${taskId}"`,
            `--preflight-path "${preflightCommandPath}"`,
            ...buildTaskModePathCommandParts(repoRoot, taskId, taskModePath),
            `--answers-path "${answersPath}"`,
            '--repo-root "."'
        ].join(' '),
        // The quality-checklist gate takes no task-mode path; a nondefault one leaves the command agent-run.
        arguments: resolveTaskModePathCommandValue(repoRoot, taskId, taskModePath)
            ? null
            : { task_id: taskId, preflight_path: preflightCommandPath, answers_path: answersPath },
        candidateValidationPhases
    };
}
