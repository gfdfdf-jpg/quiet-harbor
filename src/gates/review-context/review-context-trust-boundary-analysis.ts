import { countNextStepWork, describeProcessInputs } from '../../core/next-step-measurement';
import * as path from 'node:path';
import { createInvocationReadMemoKey, isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import { isPlainRecord } from '../../core/records';
import { readReviewValidationNode } from './review-validation-invocation';
import { readQualityChecklistArtifact, readQualityChecklistArtifactBinding } from './review-context-quality-artifact';
import { currentProjectValidationAuthority } from '../project-validation/authority';
import { ProjectValidationAuthorityError, type ProjectValidationAuthorityIssue } from '../../core/project-validation-errors';
import { validationDigest } from '../../core/project-validation-identity';
import { inspectQualityValidationPhases, type QualityValidationPhases } from '../quality-checklist/quality-checklist-validation-phases';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';

import {
    assessTrustBoundaryAnalysisApplicability,
    assessBoundTrustBoundaryMatrix,
    normalizeQualityCheckRuleId,
    TRUST_BOUNDARY_ANALYSIS_RULE_ID,
    type TrustBoundaryMatrixEntry
} from '../../core/trust-boundary-analysis';
import {
    QUALITY_CHECKLIST_ID,
    resolveDefaultQualityChecklistArtifactPath
} from '../quality-checklist';
import { normalizePath } from '../shared/helpers';

export interface ReviewContextTrustBoundaryAnalysis {
    required: boolean;
    status: 'not_required' | 'missing' | 'invalid' | 'current';
    applicability_reasons: string[];
    rule_id: typeof TRUST_BOUNDARY_ANALYSIS_RULE_ID;
    artifact_path: string | null;
    artifact_sha256: string | null;
    recorded_artifact_sha256: string | null;
    binding_event_sha256: string | null;
    matrix_sha256: string | null;
    matrix: TrustBoundaryMatrixEntry[];
    validation_phases?: QualityValidationPhases;
    violations: string[];
    /**
     * Set when Garda's own typed authority error rejected the declared validation, so consumers route on the type and
     * never on the violation text (which also carries user-supplied case ids and paths).
     */
    authority_issue?: ProjectValidationAuthorityIssue;
}

type ReviewContextTrustBoundaryAnalysisBase = Omit<
    ReviewContextTrustBoundaryAnalysis,
    'status' | 'matrix_sha256' | 'matrix' | 'violations'
>;

function authorityIssueOf(error: unknown): Pick<ReviewContextTrustBoundaryAnalysis, 'authority_issue'> {
    return error instanceof ProjectValidationAuthorityError ? { authority_issue: error.issue } : {};
}

function invalidAnalysis(
    base: ReviewContextTrustBoundaryAnalysisBase,
    violations: string[]
): ReviewContextTrustBoundaryAnalysis {
    return {
        ...base,
        status: 'invalid',
        matrix_sha256: null,
        matrix: [],
        violations
    };
}

interface QualityAnalysisOptions {
    repoRoot: string;
    taskId: string | null;
    preflight: Record<string, unknown>;
    preflightSha256: string | null;
    inspection?: ValidationEvidenceInspection;
}

type BoundQualityEvidence = {
    terminal: ReviewContextTrustBoundaryAnalysis;
} | {
    base: ReviewContextTrustBoundaryAnalysisBase;
    violations: string[];
    /** Garda's typed authority rejection behind the violations, if any; reported only with them. */
    authorityIssue: ProjectValidationAuthorityIssue | undefined;
    observedExecutionViolationIndex: number | null;
    matrixSha256: string | null;
    matrix: TrustBoundaryMatrixEntry[];
    phases: QualityValidationPhases | null;
};

const QUALITY_EVIDENCE = createInvocationReadMemoKey<BoundQualityEvidence>('bound-quality-evidence-v1');
const QUALITY_ANALYSIS = createInvocationReadMemoKey<ReviewContextTrustBoundaryAnalysis>('bound-quality-analysis-v1');

function qualityEvidenceIdentity(options: QualityAnalysisOptions): unknown[] {
    return [path.resolve(options.repoRoot), options.taskId, options.preflightSha256,
        options.preflight, options.inspection ?? 'active'];
}

type QualityAnalysisRequirement = {
    terminal: ReviewContextTrustBoundaryAnalysis;
} | {
    base: ReviewContextTrustBoundaryAnalysisBase;
    declared: boolean;
    /** The preflight itself calls for the matrix; a declared contract alone calls only for its phases. */
    matrixRequired: boolean;
};

function resolveQualityAnalysisRequirement(
    options: Pick<QualityAnalysisOptions, 'repoRoot' | 'preflight'>
): QualityAnalysisRequirement {
    const applicability = assessTrustBoundaryAnalysisApplicability(options.preflight);
    const base: ReviewContextTrustBoundaryAnalysisBase = {
        required: applicability.required,
        applicability_reasons: applicability.reasons,
        rule_id: TRUST_BOUNDARY_ANALYSIS_RULE_ID,
        artifact_path: null,
        artifact_sha256: null,
        recorded_artifact_sha256: null,
        binding_event_sha256: null
    };
    let declared = false;
    try {
        declared = currentProjectValidationAuthority(options.repoRoot, options.preflight) !== null;
    }
    catch (error) {
        return { terminal: invalidAnalysis({ ...base, required: true, ...authorityIssueOf(error) },
            [`Declared validation authority rejected: ${String(error)}`]) };
    }
    if (declared) {
        base.required = true;
        base.applicability_reasons = [...base.applicability_reasons, 'declared-validation-contract'];
    }
    if (!base.required) {
        return { terminal: {
            ...base,
            status: 'not_required',
            matrix_sha256: null,
            matrix: [],
            violations: []
        } };
    }
    return { base, declared, matrixRequired: applicability.required };
}

function collectArtifactBindingViolations(
    artifact: Record<string, unknown>,
    artifactSha256: string,
    recordedArtifactSha256: string | null,
    options: Pick<QualityAnalysisOptions, 'taskId' | 'preflightSha256'>
): string[] {
    const violations: string[] = [];
    if (recordedArtifactSha256 && artifactSha256 !== recordedArtifactSha256) {
        violations.push('Quality-checklist artifact sha256 does not match its gate-recorded task timeline binding.');
    }
    if (artifact.task_id !== options.taskId || artifact.checklist_id !== QUALITY_CHECKLIST_ID) {
        violations.push('Quality-checklist artifact belongs to a foreign task or checklist.');
    }
    const expectedPreflightSha256 = String(options.preflightSha256 || '').trim().toLowerCase();
    const artifactPreflightSha256 = String(artifact.preflight_sha256 || '').trim().toLowerCase();
    if (!expectedPreflightSha256 || artifactPreflightSha256 !== expectedPreflightSha256) {
        violations.push('Quality-checklist artifact is missing or stale for the current preflight hash.');
    }
    return violations;
}

function findTrustBoundaryEntry(entries: unknown, ruleIdField: 'id' | 'rule_id'): Record<string, unknown> | undefined {
    return Array.isArray(entries)
        ? entries.find((entry) => (
            isPlainRecord(entry) && normalizeQualityCheckRuleId(entry[ruleIdField]) === TRUST_BOUNDARY_ANALYSIS_RULE_ID
        ))
        : undefined;
}

/** Validation phases, declared or native, replace the plain checklist status as the readiness evidence. */
function assessArtifactReadiness(
    artifact: Record<string, unknown>,
    declared: boolean,
    phases: QualityValidationPhases | null
): { violations: string[]; awaitsObservedExecution: boolean } {
    const status = String(artifact.status || '').trim().toUpperCase();
    const violations: string[] = [];
    let awaitsObservedExecution = false;
    if (declared || phases) {
        if (!phases || !isPlainRecord(artifact.validation_phases)
            || validationDigest(artifact.validation_phases) !== validationDigest(phases))
            violations.push('Quality-checklist validation phases are missing, changed or stale for the current canonical obligations.');
        if (status !== 'PENDING_VALIDATION') violations.push('Declared validation phases require PENDING_VALIDATION quality evidence.');
        if (phases && (phases.structural !== 'BOUND' || phases.execution === 'REJECTED'))
            violations.push('Declared validation phases require bound structure and genuine current execution before review.');
        else awaitsObservedExecution = phases !== null && phases.execution !== 'OBSERVED';
    } else if (status !== 'PASS' && status !== 'WARN') {
        violations.push(`Quality-checklist artifact status '${status || '<missing>'}' is not reviewer-ready.`);
    }
    return { violations, awaitsObservedExecution };
}

function captureBoundQualityEvidence(options: QualityAnalysisOptions): BoundQualityEvidence {
    countNextStepWork('derive:readBoundQualityAnalysis');
    const requirement = resolveQualityAnalysisRequirement(options);
    if ('terminal' in requirement) return requirement;
    const { base, declared, matrixRequired } = requirement;
    if (!options.taskId) {
        return { terminal: invalidAnalysis(base, ['Applicable trust-boundary analysis has no task id.']) };
    }
    const artifactPath = resolveDefaultQualityChecklistArtifactPath(options.repoRoot, options.taskId);
    const binding = readQualityChecklistArtifactBinding({
        artifactPath,
        taskId: options.taskId,
        preflightSha256: options.preflightSha256
    });
    const boundBase: ReviewContextTrustBoundaryAnalysisBase = {
        ...base,
        artifact_path: normalizePath(artifactPath),
        recorded_artifact_sha256: binding.recordedArtifactSha256,
        binding_event_sha256: binding.bindingEventSha256
    };
    const artifactRead = readQualityChecklistArtifact(artifactPath, options);
    if (artifactRead.status === 'missing') {
        return { terminal: {
            ...boundBase,
            status: 'missing',
            matrix_sha256: null,
            matrix: [],
            violations: [
                'Applicable trust-boundary analysis has no quality-checklist artifact.',
                ...binding.violations
            ]
        } };
    }
    boundBase.artifact_sha256 = artifactRead.artifactSha256;
    if (artifactRead.status === 'invalid') return { terminal: invalidAnalysis(boundBase, [artifactRead.violation]) };
    const { artifact, artifactSha256 } = artifactRead;
    const violations = [...binding.violations,
        ...collectArtifactBindingViolations(artifact, artifactSha256, binding.recordedArtifactSha256, options)];
    if (matrixRequired && findTrustBoundaryEntry(artifact.rules, 'id')?.scope_applicability !== 'active') {
        violations.push('Applicable trust-boundary rule is missing or not active in the quality-checklist artifact.');
    }
    const answer = findTrustBoundaryEntry(artifact.answers, 'rule_id');
    if (matrixRequired && !answer) {
        violations.push('Applicable trust-boundary rule has no recorded answer.');
    }
    let validation: ReturnType<typeof inspectQualityValidationPhases> = null;
    let authorityIssue: ProjectValidationAuthorityIssue | undefined;
    try {
        validation = inspectQualityValidationPhases({ ...options, taskId: options.taskId,
            matrixRequired, matrix: answer?.trust_boundary_matrix });
        if (validation && 'authorityIssue' in validation) authorityIssue = validation.authorityIssue;
    } catch (error) {
        violations.push(`Declared validation phases rejected: ${String(error)}`);
        authorityIssue = authorityIssueOf(error).authority_issue;
    }
    const readiness = assessArtifactReadiness(artifact, declared, validation?.phases ?? null);
    violations.push(...readiness.violations);
    const observedExecutionViolationIndex = readiness.awaitsObservedExecution ? violations.length : null;
    const matrixAssessment = validation?.matrixAssessment ?? (matrixRequired
        ? assessBoundTrustBoundaryMatrix(answer?.trust_boundary_matrix, { repoRoot: options.repoRoot }) : null);
    violations.push(...(matrixAssessment?.violations ?? []));
    return { base: boundBase, violations, authorityIssue, observedExecutionViolationIndex,
        matrixSha256: matrixAssessment?.matrix_sha256 ?? null, matrix: matrixAssessment?.matrix ?? [],
        phases: validation?.phases ?? null };
}

/** Pure mode projection; a soft result can never authorize a strict consumer. */
function deriveBoundQualityAnalysis(evidence: BoundQualityEvidence, requireObservedExecution: boolean): ReviewContextTrustBoundaryAnalysis {
    countNextStepWork(requireObservedExecution ? 'derive:trust_boundary_analysis' : 'derive:quality_phase_analysis');
    if ('terminal' in evidence) return evidence.terminal;
    const violations = [...evidence.violations];
    if (requireObservedExecution && evidence.observedExecutionViolationIndex !== null) {
        violations.splice(evidence.observedExecutionViolationIndex, 0,
            'Declared validation phases require bound structure and genuine current execution before review.');
    }
    if (violations.length > 0) {
        return invalidAnalysis({ ...evidence.base, ...(evidence.authorityIssue ? { authority_issue: evidence.authorityIssue } : {}) },
            [...new Set(violations)]);
    }
    return {
        ...evidence.base,
        status: 'current',
        matrix_sha256: evidence.matrixSha256,
        matrix: evidence.matrix,
        ...(evidence.phases ? { validation_phases: evidence.phases } : {}),
        violations: []
    };
}

function readBoundQualityAnalysis(options: QualityAnalysisOptions, requireObservedExecution: boolean): ReviewContextTrustBoundaryAnalysis {
    // Inspect caller descriptors before projecting fields: projection must not invoke getters.
    if (!isInvocationReadObservationActive() || describeProcessInputs(options).opaque)
        return deriveBoundQualityAnalysis(captureBoundQualityEvidence(options), requireObservedExecution);
    return readReviewValidationNode(QUALITY_ANALYSIS,
        () => [qualityEvidenceIdentity(options), requireObservedExecution], () => {
            const evidence = readReviewValidationNode(QUALITY_EVIDENCE, () => qualityEvidenceIdentity(options),
                () => captureBoundQualityEvidence(options));
            return deriveBoundQualityAnalysis(evidence, requireObservedExecution);
        });
}

export function readReviewContextTrustBoundaryAnalysis(options: QualityAnalysisOptions): ReviewContextTrustBoundaryAnalysis {
    return readBoundQualityAnalysis(options, true);
}

export function readQualityValidationPhaseAnalysis(options: QualityAnalysisOptions): ReviewContextTrustBoundaryAnalysis {
    return readBoundQualityAnalysis(options, false);
}

export function assertReviewContextTrustBoundaryAnalysisReady(
    analysis: ReviewContextTrustBoundaryAnalysis
): void {
    if (!analysis.required || analysis.status === 'current') {
        return;
    }
    throw new Error(
        `Review context cannot be built because required trust-boundary analysis is '${analysis.status}'. `
        + analysis.violations.join(' ')
    );
}

export function buildTrustBoundaryAnalysisMarkdown(
    analysis: ReviewContextTrustBoundaryAnalysis
): string[] {
    if (!analysis.required) {
        return [];
    }
    const lines = [
        '## Trust-Boundary Analysis',
        `- Status: ${analysis.status}`,
        `- Rule: ${analysis.rule_id}`,
        `- Quality-checklist artifact: ${analysis.artifact_path || 'missing'}`,
        `- Artifact sha256: ${analysis.artifact_sha256 || 'missing'}`,
        `- Gate-recorded artifact sha256: ${analysis.recorded_artifact_sha256 || 'missing'}`,
        `- Binding event sha256: ${analysis.binding_event_sha256 || 'missing'}`,
        `- Matrix sha256: ${analysis.matrix_sha256 || 'missing'}`,
        `- Applicability: ${analysis.applicability_reasons.join(', ') || 'unknown'}`
    ];
    if (analysis.violations.length > 0) {
        lines.push('- Blocking matrix diagnostics:');
        for (const violation of analysis.violations) lines.push(`  - ${violation}`);
        return lines;
    }
    if (analysis.validation_phases) {
        lines.push(`- Validation phases: structural=${analysis.validation_phases.structural}; execution=${analysis.validation_phases.execution}; semantic=${analysis.validation_phases.semantic}.`);
        for (const execution of analysis.validation_phases.executions)
            lines.push(`  - Recipe ${execution.recipe_id}: ${execution.execution}; attempt=${execution.attempt_id}; result=${execution.result_status}; sha256=${execution.result_sha256}.`);
        for (const obligation of analysis.validation_phases.obligations)
            lines.push(`  - Obligation ${obligation.id}: ${obligation.recipe_id}/${obligation.target_id}; source=${obligation.source_identity.path}; source_sha256=${obligation.source_identity.sha256}; selector=${obligation.selector}; ${analysis.validation_phases.semantic}.`);
    }
    for (const entry of analysis.matrix) {
        lines.push(`- ${entry.boundary_id} — ${entry.boundary}`);
        lines.push(`  - Authority source: ${entry.authority_source}`);
        lines.push(`  - Mutable inputs: ${entry.mutable_inputs.join('; ')}`);
        lines.push(`  - Integrity evidence: ${entry.integrity_evidence.join('; ')}`);
        lines.push(`  - Canonical reconstruction: ${entry.canonical_reconstruction}`);
        lines.push(`  - TOCTOU/replay: ${entry.toctou_replay}`);
        lines.push('  - Negative paths:');
        for (const negativePath of entry.negative_paths) {
            lines.push(
                `    - [${negativePath.kind}] ${negativePath.scenario}; expected: ${negativePath.expected_behavior}; `
                + `evidence: ${negativePath.evidence_files.join(', ')}`
            );
        }
    }
    lines.push('- Reviewer instruction: use this matrix as assigned evidence, verify every listed boundary and negative path, and report any omitted or contradicted trust condition as an ordinary finding.');
    return lines;
}
