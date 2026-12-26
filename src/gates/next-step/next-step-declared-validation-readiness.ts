import { countNextStepWork } from '../../core/next-step-measurement';
import { ProjectValidationAuthorityError, type ProjectValidationAuthorityIssue } from '../../core/project-validation-errors';
import { isPlainRecord } from '../../core/records';
import { assessTrustBoundaryAnalysisApplicability, normalizeQualityCheckRuleId, TRUST_BOUNDARY_ANALYSIS_RULE_ID } from '../../core/trust-boundary-analysis';
import { CASE_SOURCE_CORRECTION_PREFIX } from '../../core/trust-boundary-source-evidence';
import { resolveValidationSemanticReviewLanes, type EffectiveReviewSnapshot } from '../../policy/effective-review-snapshot';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { currentProjectValidationAuthority } from '../project-validation/authority';
import { readValidationRecipeRuns, type ValidationRecipeRuns } from '../project-validation/recipe-runs';
import { inspectQualityValidationPhases, type QualityValidationPhases } from '../quality-checklist/quality-checklist-validation-phases';
import { readQualityValidationPhaseAnalysis } from '../review-context/review-context-trust-boundary-analysis';
import { readFocusedCommandHints } from '../test-first/expected-red-evidence';
import { toRepoDisplayPath } from './next-step-command-formatters';
import { materializePendingQualityChecklistAnswers, type QualityChecklistTarget } from './next-step-quality-checklist-answers';
import type { NextStepQualityChecklistReadiness } from './next-step-quality-checklist-result';
import { readInspectionFailureFacts, type NextStepValidationRejectionFacts } from './next-step-validation-inspection-failure';

/** A fresh-run suggestion is advisory. The rejected execution remains rejected by its existing owner. */
function inspectValidationRecovery(options: {
    repoRoot: string; taskId: string; preflightPath: string; phases: QualityValidationPhases; rejection: string;
    cases?: Array<{ source: string; case_id: string }>;
}): NextStepQualityChecklistReadiness['validationRecovery'] {
    if (options.phases.structural !== 'BOUND'
        || !/current authenticated preflight lineage|stale or foreign task\/cycle binding|requires the current canonical preflight|Foreign or stale execution facts/u.test(options.rejection))
        return undefined;
    if (options.phases.execution_kind === 'task-command') {
        const cases = options.cases;
        if (!cases?.length) return undefined;
        const sources = [...new Set(cases.map(item => item.source))];
        const hints = readFocusedCommandHints(options.repoRoot, options.taskId, { sources, cases });
        if (!hints?.length) return undefined;
        const preflightPath = toRepoDisplayPath(options.repoRoot, options.preflightPath);
        return hints.length === 1 ? { kind: 'native', hint: hints[0], preflightPath } : { kind: 'groups', hints, preflightPath };
    }
    const rejected = options.phases.executions.find(item => item.execution === 'REJECTED');
    return rejected ? { kind: 'recipe', recipeId: rejected.recipe_id } : undefined;
}

/** Whether the classified scope declares validation, and why its authority cannot be read. */
export interface DeclaredValidationRequirement {
    required: boolean;
    authorityError: string | null;
    authorityIssue: ProjectValidationAuthorityIssue;
}

export function readDeclaredValidationRequirement(
    repoRoot: string,
    preflight: Record<string, unknown> | null
): DeclaredValidationRequirement {
    try {
        const required = !!(preflight && (currentProjectValidationAuthority(repoRoot, preflight)
            || assessTrustBoundaryAnalysisApplicability(preflight).required));
        return { required, authorityError: null, authorityIssue: 'approval' };
    } catch (error) {
        return { required: true, authorityError: String(error),
            authorityIssue: error instanceof ProjectValidationAuthorityError ? error.issue : 'approval' };
    }
}

export interface DeclaredValidationInspection {
    target: QualityChecklistTarget;
    preflight: Record<string, unknown> | null;
    preflightSha256: string | null;
    inspection?: ValidationEvidenceInspection;
    inspectionRetry?: string | null;
}

interface DeclaredPhaseRejection {
    rejection?: string;
    facts?: NextStepValidationRejectionFacts;
    recovery?: NextStepQualityChecklistReadiness['validationRecovery'];
    recipeRuns?: ValidationRecipeRuns;
    /** The agent only has to correct the case sources it cited in the answers. */
    caseSourceViolations?: string[];
}

function readOpenRecipeRuns(
    { target, inspection }: DeclaredValidationInspection,
    phases: QualityValidationPhases
): ValidationRecipeRuns | undefined {
    // A completed task runs no recipe again.
    return phases.execution_kind === 'task-command' || (inspection ?? 'active') !== 'active' ? undefined
        : readValidationRecipeRuns({ repoRoot: target.repoRoot, taskId: target.taskId,
            recipeIds: phases.executions.filter(item => item.execution !== 'OBSERVED').map(item => item.recipe_id) });
}

function inspectDeclaredPhaseRejection(
    declared: DeclaredValidationInspection,
    checklistStatus: string | null,
    artifact: Record<string, unknown> | null
): DeclaredPhaseRejection {
    const { repoRoot, taskId, preflightPath } = declared.target;
    const answer = Array.isArray(artifact?.answers)
        ? artifact.answers.find(entry => (countNextStepWork('visit:next-step-quality-checklist-readiness:698'), isPlainRecord(entry)
            && normalizeQualityCheckRuleId(entry.rule_id) === TRUST_BOUNDARY_ANALYSIS_RULE_ID)) : null;
    const current = inspectQualityValidationPhases({ repoRoot, taskId,
        preflight: declared.preflight!, preflightSha256: declared.preflightSha256, inspection: declared.inspection,
        matrixRequired: assessTrustBoundaryAnalysisApplicability(declared.preflight).required,
        matrix: answer?.trust_boundary_matrix });
    if (!current || (current.phases.structural === 'BOUND' && current.phases.execution !== 'REJECTED')) return {};
    const phases: QualityValidationPhases = current.phases;
    const violations = current.matrixAssessment?.violations ?? [];
    // Declared phases keep matrix violations out of the execution diagnostics: name them, or nobody can fix them.
    const rejection = [...new Set([...phases.execution_diagnostics, ...violations])]
        .join(' ') || 'Declared structural evidence is invalid.';
    const taskCommand = phases.execution_kind === 'task-command';
    const recipeRuns = readOpenRecipeRuns(declared, phases);
    const cases = taskCommand ? phases.obligations.filter(item => item.execution !== 'OBSERVED').map(obligation =>
        ({ source: obligation.source_identity.path, case_id: obligation.target_id })) : undefined;
    const facts: NextStepValidationRejectionFacts = { source: 'phases', executionKind: taskCommand ? 'task-command' : 'declared',
        structural: phases.structural, rejectedRecipeIds: taskCommand ? []
            : phases.executions.filter(item => item.execution === 'REJECTED').map(item => item.recipe_id),
        ...('authorityIssue' in current && current.authorityIssue ? { authorityIssue: current.authorityIssue } : {}),
        ...(cases ? { cases } : {}) };
    if (checklistStatus === 'PENDING_VALIDATION' && phases.structural === 'INVALID' && taskCommand
        && violations.length && violations.every(violation => violation.startsWith(CASE_SOURCE_CORRECTION_PREFIX)))
        return { rejection, facts, recipeRuns, caseSourceViolations: violations };
    let recovery: DeclaredPhaseRejection['recovery'];
    try { recovery = inspectValidationRecovery({ repoRoot, taskId, preflightPath, phases, rejection, cases }); }
    catch { /* Hint inspection cannot replace the owning structural/integrity diagnostic. */ }
    return { rejection, facts, recipeRuns, recovery };
}

function readDeclaredPhaseRejection(
    declared: DeclaredValidationInspection,
    checklistStatus: string | null,
    artifact: Record<string, unknown> | null
): DeclaredPhaseRejection {
    try {
        return inspectDeclaredPhaseRejection(declared, checklistStatus, artifact);
    } catch (error) {
        const { repoRoot, taskId, preflightPath } = declared.target;
        return { rejection: String(error),
            facts: readInspectionFailureFacts(error, repoRoot, taskId, preflightPath, declared.inspectionRetry ?? null) };
    }
}

/** Holds a ready checklist to the validation its scope declares: authority, review lanes, phases and their execution. */
export function applyDeclaredValidation(
    readiness: NextStepQualityChecklistReadiness,
    artifact: Record<string, unknown> | null,
    { authorityError, authorityIssue }: DeclaredValidationRequirement,
    declared: DeclaredValidationInspection
): NextStepQualityChecklistReadiness {
    const requiredReadiness = { ...readiness, enabled: true, required: true };
    if (authorityError) return { ...requiredReadiness, ready: false, status: 'CONFIG_ERROR',
        evidenceStatus: 'invalid', effect: 'invalid', reason: authorityError, validationRejection: authorityError,
        validationRejectionFacts: { source: 'authority', issue: authorityIssue } };
    if (!readiness.ready || readiness.evidenceStatus !== 'current'
        || readiness.status === 'ACTION_REQUIRED' || readiness.status === 'CONFIG_ERROR') return requiredReadiness;
    const analysis = readQualityValidationPhaseAnalysis({ repoRoot: declared.target.repoRoot, taskId: declared.target.taskId,
        preflight: declared.preflight!, preflightSha256: declared.preflightSha256, inspection: declared.inspection });
    if (analysis.status === 'current' && analysis.validation_phases?.obligations.length) {
        try { resolveValidationSemanticReviewLanes(declared.preflight!.effective_review_snapshot as EffectiveReviewSnapshot); }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return { ...requiredReadiness, ready: false, status: 'CONFIG_ERROR', evidenceStatus: 'invalid',
                effect: 'invalid', reason, validationRejection: reason, validationRejectionFacts: { source: 'review-lanes' } };
        }
    }
    if (analysis.status === 'current' && analysis.validation_phases) return { ...requiredReadiness,
        validationPhases: analysis.validation_phases, validationRecipeRuns: readOpenRecipeRuns(declared, analysis.validation_phases),
        effect: 'validation_pending',
        reason: 'Current declared validation phases retain pending independent semantic obligations.' };
    const { rejection, facts, recovery, recipeRuns, caseSourceViolations } =
        readDeclaredPhaseRejection(declared, readiness.status, artifact);
    if (caseSourceViolations) {
        const template = materializePendingQualityChecklistAnswers(declared.target);
        return { ...requiredReadiness, ready: false, evidenceStatus: 'invalid', effect: 'invalid',
            reason: `${caseSourceViolations.join(' ')} Edit the checklist answers and resubmit through quality-checklist.`,
            answersTemplatePath: template.answersPath ?? readiness.answersTemplatePath };
    }
    const template = rejection ? null : materializePendingQualityChecklistAnswers(declared.target);
    return { ...requiredReadiness, ready: false, evidenceStatus: rejection ? 'invalid' : 'stale',
        effect: rejection ? 'invalid' : 'stale', reason: analysis.violations.join(' '),
        ...(rejection ? { validationRejection: rejection, validationRejectionFacts: facts ?? { source: 'inspection' } } : {}),
        ...(recovery ? { validationRecovery: recovery } : {}), ...(recipeRuns ? { validationRecipeRuns: recipeRuns } : {}),
        answersTemplatePath: template?.answersPath ?? readiness.answersTemplatePath };
}
