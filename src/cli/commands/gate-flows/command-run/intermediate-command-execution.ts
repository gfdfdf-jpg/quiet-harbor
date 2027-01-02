import { requiredInputDigest } from '../../../../gates/diagnostics/required-validation-inputs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { hasEquivalentIntermediatePreflightLineage } from '../../../../core/intermediate-execution-preflight-identity';
import { completeIntermediateSelection, type IntermediateSelectionBinding } from '../../../../core/intermediate-selected-cases';
import { validationDigest } from '../../../../core/project-validation-identity';
import { completeValidationReportCapture, prepareValidationReportCapture } from '../../../../core/validation-report-capture';
import type { ValidationReportEvidenceBinding } from '../../../../core/validation-report-contract';
import { validationPathKey } from '../../../../core/validation-relative-path';
import { appendMandatoryTaskEvent, appendMandatoryTaskEventAsync } from '../../../../gate-runtime/task-events-io';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { executeCommandAsync } from '../../../gate-cli/gates-subprocess';
import type { IntermediateCommandArtifacts } from './intermediate-command-artifacts';
import type { AdmittedIntermediateCommand, IntermediateCommandRequest } from './intermediate-command-request';
import { observeNativeIntermediateScope } from './intermediate-command-scope';
import {
    bindIntermediateSourceComposition,
    observeCompositionAuthority,
    observeIntermediateSource,
    type IntermediateCompositionAuthority,
    type IntermediateSourceComposition
} from './intermediate-source-composition';

type NativeScope = AdmittedIntermediateCommand['nativeScope'];

export interface ObservedIntermediateExecution {
    result: Awaited<ReturnType<typeof executeCommandAsync>>;
    durationMs: number;
    reports: ReturnType<typeof completeValidationReportCapture>;
    reportEvidence?: ValidationReportEvidenceBinding;
    executionId?: string;
    validationInputs?: string;
    selectionBinding?: IntermediateSelectionBinding;
    nativeScopeAfter: NativeScope | null;
    /** The scope observed after the run still describes the preflight the command was admitted under. */
    keptPreflight: boolean;
    authorityBefore: IntermediateCompositionAuthority;
    sourceComposition: IntermediateSourceComposition;
}

function nativePreflightStayedEquivalent(before: NativeScope, after: NativeScope | null): boolean {
    if (!before.execution_preflight) return !!after && after.preflight_sha256 === before.preflight_sha256;
    if (!after?.execution_preflight) return false;
    return hasEquivalentIntermediatePreflightLineage({ identity: before.execution_preflight.identity,
        currentIdentity: after.execution_preflight.identity, preflightSha256: before.execution_preflight.preflight_sha256,
        originSequence: before.execution_preflight.preflight_sequence,
        currentPreflightSequence: after.execution_preflight.preflight_sequence,
        entries: after.execution_preflight_lineage });
}

function beginReportCapture(
    { repoRoot, reportFiles }: IntermediateCommandRequest,
    { nativeScope, selection }: AdmittedIntermediateCommand,
    artifacts: IntermediateCommandArtifacts,
    eventsRoot: string | undefined
): ReturnType<typeof prepareValidationReportCapture> {
    const reportPaths = new Set(reportFiles.map(report => validationPathKey(report.path)));
    return prepareValidationReportCapture(repoRoot, reportFiles, {
        evidenceDirectory: gateHelpers.normalizePath(path.relative(repoRoot, artifacts.artifactPath)) + '.reports',
        excludedRoots: [gateHelpers.joinOrchestratorPath(repoRoot, 'runtime/reviews'),
            eventsRoot ?? gateHelpers.joinOrchestratorPath(repoRoot, 'runtime/task-events')]
            .map(directory => gateHelpers.normalizePath(path.relative(repoRoot, path.resolve(repoRoot, directory)))),
        excludedPaths: [...nativeScope.changed_files, ...selection?.cases.map(claim => claim.source) ?? [],
            ...selection?.sources.map(source => source.path).filter(file => !reportPaths.has(validationPathKey(file))) ?? [],
            ...[artifacts.artifactPath, artifacts.outputPath].map(file => gateHelpers.normalizePath(path.relative(repoRoot, file)))]
    });
}

/** Runs the command between two observations of its reports, selected sources, native scope and Git source. */
export async function executeObservedIntermediateCommand(input: {
    request: IntermediateCommandRequest;
    admission: AdmittedIntermediateCommand;
    artifacts: IntermediateCommandArtifacts;
    eventsRoot: string | undefined;
    signal: AbortSignal | undefined;
    declaredFailure: boolean;
    grouped: boolean;
}): Promise<ObservedIntermediateExecution> {
    const { request, admission, artifacts, eventsRoot } = input;
    const { repoRoot, taskId, command, preflightPath, timeoutMs } = request;
    const { nativeScope, selection } = admission;
    const executionId = selection ? randomUUID() : undefined;
    const reportStart = beginReportCapture(request, admission, artifacts, eventsRoot);
    const reportEvidence: ValidationReportEvidenceBinding | undefined = reportStart ? {
        declarations: reportStart.declarations, start_sha256: validationDigest(reportStart),
        evidence_directory: path.posix.dirname(reportStart.anchor.identity.path)
    } : undefined;
    const authorityBefore = observeCompositionAuthority(repoRoot);
    const sourceBefore = observeIntermediateSource(repoRoot);
    const inputs = selection && nativeScope.execution_preflight && !input.declaredFailure && request.commandSource === 'validation'
        ? requiredInputDigest(repoRoot, taskId, command) : undefined;
    const appendStart = input.grouped ? appendMandatoryTaskEvent : appendMandatoryTaskEventAsync;
    if (selection) await appendStart(gateHelpers.joinOrchestratorPath(repoRoot, ''), taskId,
        'INTERMEDIATE_COMMAND_STARTED', 'STARTED', 'Native intermediate command selection captured before execution.', {
            command_source: request.commandSource, command, execution_id: executionId,
            ...(inputs ? { validation_inputs_sha256: inputs } : {}),
            owner_pid: process.pid, deadline_ms: Date.now() + timeoutMs,
            expected_failure: input.declaredFailure,
            artifact_path: artifacts.artifactPath, selected_case_selection: selection,
            ...(reportEvidence ? { report_evidence: reportEvidence } : {}),
            preflight_path: preflightPath ? gateHelpers.normalizePath(preflightPath) : undefined,
            preflight_sha256: request.preflightSha256, scope_content_sha256_before: nativeScope.scope_content_sha256,
            ...(nativeScope.execution_preflight ? { execution_preflight: nativeScope.execution_preflight } : {})
        }, { actor: 'gate', eventsRoot });
    const startedAt = Date.now();
    const result = await executeCommandAsync(command, {
        cwd: repoRoot,
        timeoutMs,
        signal: input.signal,
        captureInvocations: true
    });
    const durationMs = Date.now() - startedAt;
    const reports = completeValidationReportCapture(repoRoot, reportStart);
    const selectionBinding = selection ? completeIntermediateSelection(repoRoot, selection) : undefined;
    const nativeScopeAfter = nativeScope.scope_content_sha256
        ? observeNativeIntermediateScope(repoRoot, taskId, preflightPath) : null;
    return {
        result, durationMs, reports, reportEvidence, executionId, selectionBinding, nativeScopeAfter,
        validationInputs: inputs && requiredInputDigest(repoRoot, taskId, command) === inputs ? inputs : undefined,
        keptPreflight: request.expectFailure
            ? nativeScopeAfter?.preflight_sha256 === nativeScope.preflight_sha256
            : nativePreflightStayedEquivalent(nativeScope, nativeScopeAfter),
        authorityBefore,
        sourceComposition: bindIntermediateSourceComposition(sourceBefore, observeIntermediateSource(repoRoot))
    };
}
