import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ProjectValidationAuthorityError, ValidationInspectionRaceError,
    type ProjectValidationAuthorityIssue } from '../../core/project-validation-errors';
import { freezeValidationRecipe } from '../project-validation/authority';
import type { QualityValidationPhases } from '../quality-checklist/quality-checklist-validation-phases';
import { joinOrchestratorPath } from '../shared/helpers';
import { resolveCurrentNoOpPreflightPath } from '../task-mode/no-op';

/**
 * Where a declared validation rejection came from, read from the evidence structure and Garda's typed errors (never from
 * the rejection text, which also carries user-supplied case ids and paths), so the navigator can say who resolves it:
 * the operator (authority, review lanes, uninspectable evidence) or the agent.
 */
export type NextStepValidationRejectionFacts =
    | { source: 'review-lanes' }
    /** `readmitted`: an audited admission newer than the frozen one; the agent's preflight refresh binds it. */
    | { source: 'authority'; issue: ProjectValidationAuthorityIssue }
    /**
     * `retry`: a typed inspection race and the step that clears it (a fresh next-step inspection when both reads name the
     * classified preflight, otherwise a preflight refresh). Absent: an unknown exception, which the operator resolves.
     */
    | { source: 'inspection'; retry?: 'next-step' | 'classify-change';
        /** The value of `--inspection-retry` on the stated retry: the next attempt and the inputs' content witness. */
        retryToken?: string;
        /**
         * Why a typed race is not retried again: the same race on unchanged inputs (`unchanged`), the retry bound spent
         * (`exhausted`), or a stable preflight equal to what the recipes froze (`preflight-identity`): not a race at all.
         */
        stop?: 'unchanged' | 'exhausted' | 'preflight-identity'; attempts?: number }
    | { source: 'phases'; executionKind: 'declared' | 'task-command'; structural: QualityValidationPhases['structural'];
        /** Admitted recipes whose latest execution was rejected; a fresh run of each is the agent's way on. */
        rejectedRecipeIds: string[];
        /** A recipe's evidence was rejected by a typed authority or approval failure: no fresh run fixes that. */
        authorityIssue?: ProjectValidationAuthorityIssue;
        /** The task-command cases the rejected phases require; the route names their recorded command when one covers them. */
        cases?: Array<{ source: string; case_id: string }> };

/** Consecutive fresh inspections a typed race may ask for before the operator decides, so the retry is never endless. */
export const VALIDATION_INSPECTION_RETRY_LIMIT = 3;

function readLiveFileSha256(filePath: string): string | null {
    // A fresh read, outside the invocation memo: the point is to see the bytes as they are now.
    try { return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); } catch { return null; }
}

function readRecipeSnapshotSha256(repoRoot: string, taskId: string, recipeId: string): string | null {
    // The recipe, its executable, inputs, scope and authority as the batch freezes them; an unfreezable recipe has none.
    try { return freezeValidationRecipe(repoRoot, taskId, recipeId).snapshot_sha256; } catch { return null; }
}

/**
 * Content witness of what a validation inspection race compares: the preflight and native task timeline bytes, and the
 * frozen identity of every recipe the inspection read (recipe, executable, inputs and scope sources).
 */
function readInspectionRaceWitness(error: ValidationInspectionRaceError, repoRoot: string, taskId: string,
    preflightPath: string): string {
    const timelinePath = path.join(joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')), `${taskId}.jsonl`);
    const recipeSnapshots = [...new Set(error.recipeIds)].sort()
        .map(recipeId => [recipeId, readRecipeSnapshotSha256(repoRoot, taskId, recipeId)]);
    return createHash('sha256').update(JSON.stringify({ schema_version: 2, race: error.race,
        preflight_sha256: readLiveFileSha256(preflightPath), timeline_sha256: readLiveFileSha256(timelinePath),
        recipe_snapshots: recipeSnapshots })).digest('hex');
}

/**
 * The typed facts of an exception thrown while reading declared validation; unknown exceptions carry no retry. A race is
 * retried through next-step at most VALIDATION_INSPECTION_RETRY_LIMIT times in a row, and never on unchanged content:
 * the stated retry carries the attempt and a content witness (`--inspection-retry`), which the next answer compares.
 */
export function readInspectionFailureFacts(error: unknown, repoRoot: string, taskId: string,
    preflightPath: string, priorRetry: string | null = null): NextStepValidationRejectionFacts {
    if (error instanceof ProjectValidationAuthorityError) return { source: 'authority', issue: error.issue };
    if (!(error instanceof ValidationInspectionRaceError)) return { source: 'inspection' };
    if (error.race === 'preflight') {
        // The recipes froze the latest classified preflight; this run read its own. Another file: only a refresh at this
        // path makes both reads name one file.
        try { resolveCurrentNoOpPreflightPath(repoRoot, taskId, preflightPath); }
        catch { return { source: 'inspection', retry: 'classify-change' }; }
        // Same file, read twice now: stable and equal to what the recipes froze means nothing is changing. This run's own
        // identity of it differs, so a retry would only repeat the mismatch.
        const first = readLiveFileSha256(preflightPath);
        if (first !== null && first === readLiveFileSha256(preflightPath) && first === error.recordedPreflightSha256)
            return { source: 'inspection', stop: 'preflight-identity' };
    }
    const witness = readInspectionRaceWitness(error, repoRoot, taskId, preflightPath);
    const prior = /^(\d{1,3}):([a-f0-9]{64})$/u.exec(String(priorRetry || '').trim());
    const attempts = prior ? Number(prior[1]) : 0;
    if (prior?.[2] === witness) return { source: 'inspection', stop: 'unchanged', attempts };
    if (attempts >= VALIDATION_INSPECTION_RETRY_LIMIT) return { source: 'inspection', stop: 'exhausted', attempts };
    return { source: 'inspection', retry: 'next-step', retryToken: `${attempts + 1}:${witness}` };
}
