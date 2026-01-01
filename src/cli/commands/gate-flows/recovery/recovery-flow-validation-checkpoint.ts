import * as path from 'node:path';
import { readValidationFile, validationDigest } from '../../../../core/project-validation-identity';
import { ProjectValidationAuthorityError, type ProjectValidationAuthorityIssue } from '../../../../core/project-validation-errors';
import { readValidationEventSnapshot } from '../../../../gates/project-validation/attempt-evidence';
import { hasConfiguredCompileAuthority } from '../../../../gates/compile/compile-gate';
import { readExpectedRedPreparation, readExpectedRedReviewObligations, taskRequiresExpectedRed } from '../../../../gates/test-first/expected-red-evidence';
import { hasNonTestCoherentRecoveryChange } from '../../../../gates/test-first/expected-red-scope';
import type { WorkspaceSnapshotRequest } from '../../../../gates/workspace/workspace-snapshot-cache';
import { currentProjectValidationAuthority } from '../../../../gates/project-validation/authority';
import { readQualityValidationPhaseAnalysis } from '../../../../gates/review-context/review-context-trust-boundary-analysis';
import { buildFullSuiteValidationEvidence } from '../../../../gates/review-context/review-context-validation-evidence';
import { loadFullSuiteValidationConfig } from '../../../../core/full-suite-validation-config';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { readConfiguredCompileGateCommandForCompileGate } from '../compile/compile-flow-shared-evidence';
import { MAXIMUM_BINDING_BYTES, readCoherentRedAuthorityContext, readRetainedOutputFiltersPath, relativePath,
    type CoherentRedCheckpoint } from './recovery-flow-coherent-red-checkpoint';

export { assertCoherentRecoveryRequest, COHERENT_RED_PENDING_EVENT, normalizedCoherentRequest, publishCoherentRedCheckpoint,
    readCoherentRedCheckpoint, type CoherentRedCheckpoint } from './recovery-flow-coherent-red-checkpoint';

export function readReviewRecoveryValidation(repoRoot: string, taskId: string, reviewType?: string) {
    const snapshot = readValidationEventSnapshot(repoRoot, taskId);
    const preflight = JSON.parse(readValidationFile(repoRoot, relativePath(repoRoot, snapshot.preflight_path)).bytes.toString('utf8'));
    const analysis = readQualityValidationPhaseAnalysis({ repoRoot, taskId, preflight,
        preflightSha256: snapshot.preflight_sha256 });
    if (analysis.required && (analysis.status !== 'current'
        || (analysis.validation_phases && analysis.validation_phases.execution !== 'OBSERVED')))
        return { ready: false, reason: analysis.violations.join(' ') || 'Current native execution is still required.',
            // Typed, never read back from the reason text: the violations also carry user-supplied case ids and paths.
            ...(analysis.authority_issue ? { authorityIssue: analysis.authority_issue } : {}) };
    const requiredReviews = preflight.required_reviews as Record<string, boolean>;
    const evidence = buildFullSuiteValidationEvidence({ repoRoot, taskId,
        reviewType: reviewType || Object.keys(requiredReviews).find(key => requiredReviews[key]) || 'code',
        preflightPath: snapshot.preflight_path, preflightSha256: snapshot.preflight_sha256 });
    if (evidence?.required_for_review && (!evidence.available || !['PASSED', 'WARNED'].includes(evidence.status || '')
        || evidence.cycle_binding_valid !== true || evidence.violations.length > 0
        || evidence.command !== loadFullSuiteValidationConfig(repoRoot).command))
        return { ready: false, reason: evidence.violations.join(' ') || 'Current task-test validation is still required before this review.' };
    return { ready: true, reason: 'Current native validation prerequisites are observed.' };
}

interface CoherentRedCompletionReadiness {
    ready: boolean;
    reason: string;
    compileRequired?: { outputFiltersPath: string };
    /** Garda's typed authority rejection behind a not-ready answer: never reported as missing RED. */
    authorityIssue?: ProjectValidationAuthorityIssue;
    /**
     * With an authority issue: whether implementation already started, after which no new RED can precede it. Read from
     * the classified and live scopes, and from the cycle's implementation event as well.
     */
    implementationStarted?: boolean;
}

type RedEvidenceOptions = Parameters<typeof readExpectedRedPreparation>[0];
type RedObligation = ReturnType<typeof readExpectedRedReviewObligations>[number];
type ValidationSnapshot = ReturnType<typeof readValidationEventSnapshot>;
type CycleEvent = ValidationSnapshot['events'][number];

type AuthorityRejection = Pick<CoherentRedCompletionReadiness, 'authorityIssue' | 'implementationStarted'>;

function authorityRejection(issue: ProjectValidationAuthorityIssue | undefined,
    implementationStarted: () => boolean): AuthorityRejection {
    return issue === 'readmitted' ? { authorityIssue: issue, implementationStarted: implementationStarted() }
        : issue ? { authorityIssue: issue } : {};
}

function authorityRejectionOf(error: unknown, implementationStarted: () => boolean): AuthorityRejection {
    return authorityRejection(error instanceof ProjectValidationAuthorityError ? error.issue : undefined, implementationStarted);
}

function readAuthorityRejection(repoRoot: string, preflight: Record<string, unknown>,
    implementationStarted: () => boolean): CoherentRedCompletionReadiness | null {
    try { currentProjectValidationAuthority(repoRoot, preflight); }
    catch (error) {
        if (!(error instanceof ProjectValidationAuthorityError)) throw error;
        return { ready: false, reason: error.message, ...authorityRejection(error.issue, implementationStarted) };
    }
    return null;
}

/** Checks only authority for a pending RED recovery before the generic stale-workspace refresh. */
export function readStaleCoherentRedAuthorityRejection(repoRoot: string, taskId: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest): CoherentRedCompletionReadiness | null {
    const context = readCoherentRedAuthorityContext(repoRoot, taskId);
    return context && readAuthorityRejection(repoRoot, context.preflight, () => context.implementationRecorded
        || hasNonTestCoherentRecoveryChange(context.preflight, repoRoot, workspaceSnapshotRequest));
}

const RED_NOT_FIRST = 'Genuine current RED must precede implementation and compile.';

function redFollowsImplementation(reds: readonly RedObligation[], implementation: CycleEvent): boolean {
    return reds.some(red => !red.case_execution
        || red.case_execution.event_task_sequence >= Number(implementation.integrity?.task_sequence));
}

/** Before compile the cycle needs a RED; an implementation is only checked for its order once it started. */
function readPreparedRedRejection(options: RedEvidenceOptions, current: readonly CycleEvent[],
    implementationStarted: () => boolean): CoherentRedCompletionReadiness | null {
    try {
        const reds = readExpectedRedPreparation(options)?.obligations.filter(item => item.case_execution?.expected_failure) ?? [];
        const implementation = current.find(event => event.event_type === 'IMPLEMENTATION_STARTED');
        return !reds.length || implementation && redFollowsImplementation(reds, implementation)
            ? { ready: false, reason: RED_NOT_FIRST } : null;
    } catch (error) { return { ready: false, reason: String(error), ...authorityRejectionOf(error, implementationStarted) }; }
}

function hasReviewableRed(options: RedEvidenceOptions, preflight: Record<string, unknown>): boolean {
    try {
        const analysis = readQualityValidationPhaseAnalysis({ repoRoot: options.repoRoot, taskId: options.taskId, preflight,
            preflightSha256: options.preflightSha256 });
        return readExpectedRedReviewObligations(options, analysis.validation_phases?.obligations ?? [])
            .some(item => item.case_execution?.expected_failure);
    } catch { return false; /* Advice cannot preempt the normal test-only implementation route before GREEN. */ }
}

/** The output filters of the cycle's authenticated compile, or null while no passed compile belongs to its preflight. */
function readCurrentCompileFiltersPath(repoRoot: string, taskId: string, snapshot: ValidationSnapshot,
    current: readonly CycleEvent[]): string | null {
    const compiled = current.filter(event => ['COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED'].includes(event.event_type)).at(-1);
    const compilePath = resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`);
    if (compiled?.event_type !== 'COMPILE_GATE_PASSED' || compiled.details?.status !== 'PASSED'
        || Number(compiled.integrity?.task_sequence) <= snapshot.preflight_sequence
        || compiled.details?.preflight_hash_sha256 !== snapshot.preflight_sha256
        || compiled.details?.scope_content_sha256 !== snapshot.scope_content_sha256
        || path.resolve(String(compiled.details?.evidence_path)) !== path.resolve(compilePath))
        return null;
    const compile = JSON.parse(readValidationFile(repoRoot, relativePath(repoRoot, compilePath), MAXIMUM_BINDING_BYTES).bytes.toString('utf8'));
    if (compile.status !== 'PASSED' || compile.task_id !== taskId || compile.preflight_hash_sha256 !== snapshot.preflight_sha256
        || compile.scope_content_sha256 !== snapshot.scope_content_sha256
        || validationDigest(compile.compile_commands) !== validationDigest(compiled.details?.compile_commands))
        throw new Error('Coherent RED recovery compile artifact differs from its current native event.');
    for (const key of ['commands_path', 'workflow_config_path', 'compile_command_source', 'compile_declaration', 'output_filters_path']) {
        if (validationDigest(compile[key] ?? null) !== validationDigest(compiled.details?.[key] ?? null))
            throw new Error('Coherent RED recovery compile artifact differs from its current native event.');
    }
    const configuredCompile = readConfiguredCompileGateCommandForCompileGate(repoRoot);
    if (!hasConfiguredCompileAuthority(compile, configuredCompile.command) || typeof compile.output_filters_path !== 'string')
        throw new Error('Coherent RED recovery requires native workflow-config compile authority and output-filter identity.');
    return compile.output_filters_path;
}

/** After compile the RED must still be reviewable and precede an implementation that did start. */
function readReviewableRedRejection(options: RedEvidenceOptions, preflight: Record<string, unknown>,
    current: readonly CycleEvent[], implementationStarted: () => boolean): CoherentRedCompletionReadiness | null {
    const analysis = readQualityValidationPhaseAnalysis({ repoRoot: options.repoRoot, taskId: options.taskId, preflight,
        preflightSha256: options.preflightSha256 });
    // A rejected validation authority leaves no obligations to read RED from: say so instead of "missing RED".
    if (analysis.authority_issue) return { ready: false, reason: analysis.violations.join(' '),
        ...authorityRejection(analysis.authority_issue, implementationStarted) };
    try {
        const reds = readExpectedRedReviewObligations(options, analysis.validation_phases?.obligations ?? [])
            .filter(obligation => obligation.case_execution?.expected_failure);
        const implementation = current.find(event => event.event_type === 'IMPLEMENTATION_STARTED');
        return !reds.length || !implementation || redFollowsImplementation(reds, implementation)
            ? { ready: false, reason: RED_NOT_FIRST } : null;
    } catch (error) { return { ready: false, reason: String(error), ...authorityRejectionOf(error, implementationStarted) }; }
}

export function readCoherentRedCompletionReadiness(repoRoot: string, taskId: string,
    checkpoint: CoherentRedCheckpoint, workspaceSnapshotRequest?: WorkspaceSnapshotRequest): CoherentRedCompletionReadiness {
    const snapshot = readValidationEventSnapshot(repoRoot, taskId);
    const mode = snapshot.events.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
    const current = snapshot.events.slice(mode + 1);
    const requiresRed = taskRequiresExpectedRed(repoRoot, taskId);
    const preflight = JSON.parse(readValidationFile(repoRoot, relativePath(repoRoot, snapshot.preflight_path)).bytes.toString('utf8'));
    const implementationStarted = () => current.some(event => event.event_type === 'IMPLEMENTATION_STARTED')
        || hasNonTestCoherentRecoveryChange(preflight, repoRoot, workspaceSnapshotRequest);
    const redOptions = { repoRoot, taskId, preflightPath: snapshot.preflight_path, preflightSha256: snapshot.preflight_sha256 };
    if (requiresRed) {
        // The validation authority decides first: an audited readmission or a lost approval before any RED is reported
        // as itself, never as missing RED.
        const rejection = readAuthorityRejection(repoRoot, preflight, implementationStarted)
            ?? readPreparedRedRejection(redOptions, current, implementationStarted);
        if (rejection) return rejection;
    }
    const outputFiltersPath = readRetainedOutputFiltersPath(repoRoot, checkpoint);
    const canSuggestCompile = !requiresRed || preflight.scope_category !== 'test-only' || hasReviewableRed(redOptions, preflight);
    const compiledFiltersPath = readCurrentCompileFiltersPath(repoRoot, taskId, snapshot, current);
    if (compiledFiltersPath === null)
        return { ready: false, reason: 'Current native compile must follow genuine current RED and implementation.' };
    if (path.resolve(repoRoot, compiledFiltersPath) !== path.resolve(repoRoot, outputFiltersPath))
        return { ready: false, reason: 'Current native compile used a different output-filter source than the retained request.',
            ...(canSuggestCompile ? { compileRequired: { outputFiltersPath } } : {}) };
    if (!requiresRed) {
        if (readValidationEventSnapshot(repoRoot, taskId).timeline_sha256 !== snapshot.timeline_sha256)
            throw new Error('Coherent recovery changed during ordinary completion inspection.');
        return { ready: true, reason: 'Current compile is observed after the operator-selected ordinary lifecycle; all remaining gates still apply.' };
    }
    const rejection = readReviewableRedRejection(redOptions, preflight, current, implementationStarted);
    if (rejection) return rejection;
    if (readValidationEventSnapshot(repoRoot, taskId).timeline_sha256 !== snapshot.timeline_sha256)
        throw new Error('Coherent RED evidence changed during completion inspection.');
    return { ready: true, reason: 'Genuine current RED precedes implementation, with current compile and later GREEN observed.' };
}
