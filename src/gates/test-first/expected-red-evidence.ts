import * as path from 'node:path';
import { readTaskQueueEntries } from '../../core/task-queue-read';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { isPlainRecord } from '../../core/records';
import { readValidationFile, validationDigest } from '../../core/project-validation-identity';
import { ProjectValidationAuthorityError } from '../../core/project-validation-errors';
import { currentProjectValidationAuthority } from '../project-validation/authority';
import { assertCurrentIntermediateSelection, isIntermediateSelection, latestMatchingIntermediateAttempt,
    selectionMatchesCase } from '../../core/intermediate-selected-cases';
import { parseValidationReportFiles, type ValidationReportFile } from '../../core/validation-report-contract';
import { readValidationEventSnapshot } from '../project-validation/attempt-evidence';
import type { QualityValidationObligation } from '../quality-checklist/quality-checklist-validation-phases';
import { latestFilterResults, omitsNamedCase } from '../review/native-case-command-filter';
import { getCurrentIntermediateTestTargets } from '../../cli/commands/gate-flows/command-run/intermediate-command-scope';
import { requiredExpectedRedFiles } from './expected-red-scope';
import { hasTestFirstExpectedRedDeclaration } from './test-first-declaration';
import { readRecipeExpectedRedObligations, readRecipeExpectedRedPreparation, readRetainedRecipeExpectedRedRejection,
    RECIPE_RED_INSPECTION_FAILURE } from './expected-red-recipe-evidence';
import { readExpectedRedVerdict, type ExpectedRedEvidenceOptions, type ExpectedRedVerdict } from './expected-red-native-projection';

export { readExpectedRedVerdict, type ExpectedRedVerdict, type ExpectedRedRun } from './expected-red-native-projection';

export function taskRequiresExpectedRed(repoRoot: string, taskId: string): boolean {
    return hasTestFirstExpectedRedDeclaration(readTaskQueueEntries(repoRoot).get(taskId));
}

export const EXPECTED_RED_RECOVERY = 'To record it, set the fix aside so the test fails, run the same command with --expect-failure, '
    + 'restore the fix and run it again without --expect-failure; or with operator approval remove the `Test-first: expected-red` '
    + 'marker from TASK.md and continue the ordinary cycle. Tests, compile, task-test validation and every required review remain mandatory. '
    + 'Do not use task-reset for this.';

export class ExpectedRedEvidenceError extends Error {
    constructor(message: string, readonly needsGreen = false) { super(message); }
}

/** The one wording of a verdict that is not yet complete; the navigator adds the exact commands. */
export function describeExpectedRedVerdict(verdict: Exclude<ExpectedRedVerdict, { state: 'complete' }>): string {
    if (verdict.state === 'missing') return 'Expected-RED is missing: no recorded run of the task tests failed before the fix. '
        + EXPECTED_RED_RECOVERY;
    if (verdict.state === 'stale') return `The RED test source changed after RED: ${verdict.changed.join(', ')}. `
        + `Record a fresh RED for the current test bytes with the same command and --expect-failure. ${EXPECTED_RED_RECOVERY}`;
    return 'GREEN is missing for the recorded RED: after the fix, run the same command (same --command and --command-source) '
        + 'without --expect-failure while the RED test sources keep their bytes.';
}

function rethrowCurrentAuthorityRejection(options: ExpectedRedEvidenceOptions, error: unknown): void {
    if (error instanceof ProjectValidationAuthorityError) throw error;
    let preflight: unknown;
    try {
        const relative = path.relative(options.repoRoot, path.resolve(options.repoRoot, options.preflightPath));
        const file = readValidationFile(options.repoRoot, relative.split(path.sep).join('/'));
        if (file.identity.sha256 !== options.preflightSha256) return;
        preflight = JSON.parse(file.bytes.toString('utf8'));
    }
    catch { return; } // An unreadable preflight keeps the original rejection below.
    if (!isPlainRecord(preflight) || preflight.task_id !== options.taskId) return;
    try { currentProjectValidationAuthority(options.repoRoot, preflight); }
    catch (authority) { if (authority instanceof ProjectValidationAuthorityError) throw authority; }
}

/** RED and GREEN obligations for the ordinary test review: the native verdict plus admitted recipe RED, if declared. */
export function readExpectedRedReviewObligations(options: ExpectedRedEvidenceOptions,
    currentObligations: readonly QualityValidationObligation[] = []): QualityValidationObligation[] {
    let recipe: QualityValidationObligation[];
    let verdict: ExpectedRedVerdict;
    try {
        recipe = readRecipeExpectedRedObligations(options, currentObligations);
        verdict = readExpectedRedVerdict(options);
    } catch (error) {
        // Garda's typed authority rejection keeps its type: callers route it as such, never as a missing or stale RED.
        rethrowCurrentAuthorityRejection(options, error);
        const rejection = readRetainedRecipeExpectedRedRejection(options);
        if (!rejection && /GREEN/u.test(String(error))) throw new ExpectedRedEvidenceError(String(error), true);
        throw new ExpectedRedEvidenceError(`${rejection ?? String(error)} ${EXPECTED_RED_RECOVERY}`);
    }
    if (verdict.state === 'complete') return [...verdict.obligations, ...recipe];
    if (verdict.state === 'missing' && recipe.length) return recipe;
    // A retained recipe RED that no longer applies is reported as itself. One that cannot be read is no evidence of a
    // stale RED, so it carries no recovery advice.
    const recipeRejection = verdict.state === 'missing' ? readRetainedRecipeExpectedRedRejection(options) : null;
    const error = new ExpectedRedEvidenceError(recipeRejection
        ? recipeRejection + (recipeRejection.startsWith(RECIPE_RED_INSPECTION_FAILURE) ? '' : ` ${EXPECTED_RED_RECOVERY}`)
        : describeExpectedRedVerdict(verdict), verdict.state === 'needs-green');
    rethrowCurrentAuthorityRejection(options, error);
    throw error;
}

/**
 * RED recorded before implementation, for a prepared coherent recovery: the RED bindings of the one verdict plus admitted
 * recipe RED. Null when no RED is recorded or a RED test changed; GREEN and semantic review remain separate proofs.
 */
export function readExpectedRedPreparation(options: ExpectedRedEvidenceOptions): { obligations: QualityValidationObligation[] } | null {
    if (!taskRequiresExpectedRed(options.repoRoot, options.taskId)) return null;
    const verdict = readExpectedRedVerdict(options);
    const red = verdict.state === 'needs-green' || verdict.state === 'complete'
        ? verdict.obligations.filter(item => item.case_execution?.expected_failure) : [];
    const obligations = [...red, ...readRecipeExpectedRedPreparation(options)];
    return obligations.length ? { obligations } : null;
}

/** Authenticated invocation hint only; old execution and assertion semantics remain rejected. */
export interface FocusedCommandHint {
    command: string;
    cases: Array<{ source: string; case_id: string; selector: string }>;
    reports: ValidationReportFile[];
}
export function readFocusedCommandHints(repoRoot: string, taskId: string,
    options: { sources?: readonly string[]; cases?: readonly { source: string; case_id: string }[];
        expectedFailureOnly?: boolean } = {}): FocusedCommandHint[] | null {
    const status = readTaskQueueStatusToken(readTaskQueueEntries(repoRoot).get(taskId)?.status ?? null);
    if (status !== 'IN_PROGRESS' && status !== 'IN_REVIEW') return null;
    const snapshot = readValidationEventSnapshot(repoRoot, taskId);
    const preflight = JSON.parse(readValidationFile(repoRoot,
        path.relative(repoRoot, snapshot.preflight_path).replace(/\\/gu, '/')).bytes.toString('utf8'));
    const required = options.sources ?? requiredExpectedRedFiles(preflight, repoRoot).filter((file): file is string => typeof file === 'string');
    if (!required.length) return null;
    const cycle = snapshot.events.slice(snapshot.events.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED') + 1);
    const attempts = cycle.filter(event => ['INTERMEDIATE_COMMAND_STARTED', 'INTERMEDIATE_COMMAND_RUN',
        'TEST_FIRST_EXPECTED_FAILURE_RECORDED'].includes(event.event_type));
    if (required.some(source => latestMatchingIntermediateAttempt(attempts, source)?.event_type === 'INTERMEDIATE_COMMAND_STARTED'))
        return null;
    const all = options.cases ?? [];
    const results = latestFilterResults(repoRoot, cycle);
    const remaining = new Set(all);
    let fallback: FocusedCommandHint | null = null;
    const hints: FocusedCommandHint[] = [];
    for (const event of [...snapshot.events].reverse()) {
        const details = event.details;
        if (!(options.expectedFailureOnly ? event.event_type === 'TEST_FIRST_EXPECTED_FAILURE_RECORDED'
            : ['INTERMEDIATE_COMMAND_RUN', 'TEST_FIRST_EXPECTED_FAILURE_RECORDED'].includes(event.event_type))
            || details?.command_source !== 'targeted-test' || typeof details.command !== 'string'
            || typeof details.artifact_path !== 'string' || typeof details.artifact_sha256 !== 'string') continue;
        try {
            const retained = readValidationFile(repoRoot,
                path.relative(repoRoot, path.resolve(repoRoot, details.artifact_path)).replace(/\\/gu, '/'));
            if (retained.identity.sha256 !== details.artifact_sha256) continue;
            const record: unknown = JSON.parse(retained.bytes.toString('utf8'));
            if (!isPlainRecord(record) || record.task_id !== taskId || record.command !== details.command
                || record.command_source !== details.command_source
                || record.execution_id !== details.execution_id || !isPlainRecord(record.selected_case_binding)
                || !isIntermediateSelection(record.selected_case_binding.before)
                || validationDigest(record.selected_case_binding) !== validationDigest(details.selected_case_binding)) continue;
            assertCurrentIntermediateSelection(repoRoot, record.selected_case_binding, []);
            const selection = record.selected_case_binding.before;
            const start = snapshot.events.filter(item => item.event_type === 'INTERMEDIATE_COMMAND_STARTED'
                && item.details?.execution_id === record.execution_id);
            if (start.length !== 1 || start[0].details?.command !== details.command
                || start[0].details?.command_source !== details.command_source || start[0].details?.artifact_path !== details.artifact_path
                || Number(start[0].integrity?.task_sequence) >= Number(event.integrity?.task_sequence)
                || validationDigest(start[0].details?.selected_case_selection) !== validationDigest(selection)) continue;
            if (validationDigest(record.report_evidence ?? null) !== validationDigest(details.report_evidence ?? null)) continue;
            const reports = parseValidationReportFiles(isPlainRecord(record.report_evidence) ? record.report_evidence.declarations : undefined);
            const targets = getCurrentIntermediateTestTargets(repoRoot, details.command,
                [...new Set([...snapshot.changed_files, ...required])], selection);
            const hint = { command: details.command, cases: selection.cases, reports };
            // A timed-out combined run must not displace the individual checks that replaced it.
            if (record.timed_out === true || record.cancelled === true) continue;
            if (!remaining.size) {
                if (required.every(source => targets.includes(source))) return [hint];
                continue;
            }
            // Replaying a filter that leaves a requested case out would only repeat the gap.
            const titles = options.expectedFailureOnly ? undefined : results(details.command);
            const selects = (claim: { source: string; case_id: string }) => targets.includes(claim.source)
                && selectionMatchesCase(selection, claim.source, claim.case_id)
                && !omitsNamedCase(selection, details.command, claim.source, claim.case_id, all, titles);
            if (!fallback && all.length && all.every(selects)
                && (!selection.cases.length || selection.cases.every(i => all.some(c => c.source === i.source && c.case_id === i.case_id))))
                fallback = hint;
            const covered = [...remaining].filter(selects);
            if (!covered.length) continue;
            if (selection.cases.length && selection.cases.some(item => !covered.some(claim =>
                claim.source === item.source && claim.case_id === item.case_id))) continue;
            if (!selection.cases.length && (hints.length || covered.length !== remaining.size)) continue;
            hints.push(hint);
            for (const claim of covered) remaining.delete(claim);
            if (!remaining.size) return hints.reverse();
        } catch {
            // Unavailable historical metadata supplies no hint and never grants execution readiness.
        }
    }
    return fallback ? [fallback] : null;
}
