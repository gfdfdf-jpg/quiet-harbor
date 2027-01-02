import * as path from 'node:path';

import { splitCommandLine } from '../../cli/gate-cli/gates-subprocess';
import { assertCurrentIntermediateSelection, intermediateSourcePathKey, type IntermediateSelectionBinding } from '../../core/intermediate-selected-cases';
import { readValidationFile, validationDigest } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { declaredValidationCommandTargets } from '../../core/task-validation-plan';
import type { ValidationReportEvidenceBinding } from '../../core/validation-report-contract';
import { MAX_RETAINED_VALIDATION_OUTPUT_BYTES, parseValidationReportEvidenceBinding, readRetainedValidationReports } from '../../core/validation-report-evidence';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { isFocusedIntermediateCommand } from '../shared/focused-intermediate-command-grammar';
import { normalizePath } from '../shared/helpers';
import type { TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import { bindRecordedOutput, isSha256Hex, malformedHashViolation, preflightCoverageViolation, readCommandArtifact,
    readPreflightCoverageBinding, readRecordedCommandRun, type CommandArtifact, type RecordedCommandOutput } from './bound-intermediate-record';
import { bindSelectedExecution, type SelectedExecution } from './bound-intermediate-selection';
import type { ExpectedFailureIntermediateEvidenceEntry, FocusedIntermediateEvidenceEntry } from './focused-intermediate-evidence';
import { focusedTestPathsFromCommand } from './focused-intermediate-events';
import type { PolicyValidationCarry } from './policy-validation-carry';

interface BoundIntermediateCommandEvidence<T = FocusedIntermediateEvidenceEntry> {
    entry: T | null;
    violation: string | null;
}

interface BoundIntermediateCommandOptions {
    event: TaskAuditEvent;
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    expectedPreflightPath?: string | null;
    expectedPreflightSha256?: string | null;
    expectedCoverageContractSha256?: string | null;
    expectedScopeContentSha256?: string;
    candidateTestPaths?: readonly string[];
    executionOnly?: boolean;
    requiredInputs?: string;
    inspection?: ValidationEvidenceInspection;
    policyCarry?: PolicyValidationCarry;
}

function observedScopeViolation(record: Record<string, unknown>, details: Record<string, unknown>,
    expectedScope: string | undefined, expectedFailure: boolean): string | null {
    return expectedScope && (!isSha256Hex(expectedScope)
        || record.timed_out !== false || record.cancelled !== false
        || (expectedFailure ? record.expected_failure !== true : record.expected_failure === true)
        || record.scope_content_sha256_before !== expectedScope || record.scope_content_sha256_after !== expectedScope
        || details.scope_content_sha256_before !== expectedScope || details.scope_content_sha256_after !== expectedScope)
        ? 'native execution source-content binding differs from the current scope' : null;
}

function readReportEvidence(record: Record<string, unknown>, details: Record<string, unknown>,
    evidenceDirectory: string): ValidationReportEvidenceBinding | undefined {
    if (record.report_evidence === undefined && details.report_evidence === undefined
        && record.output_encoding === undefined && details.output_encoding === undefined) return undefined;
    const reportEvidence = parseValidationReportEvidenceBinding(record.report_evidence, evidenceDirectory);
    if (validationDigest(record.report_evidence) !== validationDigest(details.report_evidence)
        || record.output_encoding !== 'base64-streams' || details.output_encoding !== 'base64-streams'
        || !Array.isArray(record.report_violations) || record.report_violations.length !== 0
        || !Array.isArray(details.report_violations) || details.report_violations.length !== 0)
        throw new Error('Failed or foreign report evidence cannot prove a successful intermediate execution.');
    return reportEvidence;
}

/** Report outputs may change during the run; every other captured input must still hold its original content. */
function assertUnchangedInputs(repoRoot: string, selected: SelectedExecution, reportEvidence: ValidationReportEvidenceBinding | undefined): void {
    const outputs = new Set(reportEvidence?.declarations.map(report => intermediateSourcePathKey(report.path)) ?? []);
    const currentInputs: string[] = [];
    for (const [index, source] of selected.binding.before.sources.entries()) {
        if (outputs.has(intermediateSourcePathKey(source.path))) continue;
        if (validationDigest(source) !== validationDigest(selected.binding.after?.[index]))
            throw new Error('Captured command input changed during execution.');
        if (!selected.originalRed?.productionInputs.has(intermediateSourcePathKey(source.path))) currentInputs.push(source.path);
    }
    assertCurrentIntermediateSelection(repoRoot, selected.binding, currentInputs);
}

function readRetainedOutput(repoRoot: string, artifact: CommandArtifact, details: Record<string, unknown>,
    output: RecordedCommandOutput, selected: SelectedExecution | null): { reportEvidence?: ValidationReportEvidenceBinding } | { violation: string } {
    try {
        const reportEvidence = readReportEvidence(artifact.record, details,
            normalizePath(path.relative(repoRoot, artifact.path)) + '.reports');
        const retained = readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, output.path)),
            MAX_RETAINED_VALIDATION_OUTPUT_BYTES);
        if (retained.bytes.length !== output.sizeBytes || retained.identity.sha256 !== output.sha256) {
            return { violation: 'output artifact size or sha256 no longer matches the recorded evidence' };
        }
        if (reportEvidence) {
            const envelope: unknown = JSON.parse(retained.bytes.toString('utf8'));
            if (!isPlainRecord(envelope)) throw new Error('Report capture envelope is malformed.');
            readRetainedValidationReports({ repoRoot, capture: envelope.report_capture,
                declarations: reportEvidence.declarations, expectedStartSha256: reportEvidence.start_sha256,
                evidenceDirectory: reportEvidence.evidence_directory, executionViolations: [] });
        }
        if (selected) assertUnchangedInputs(repoRoot, selected, reportEvidence);
        return { reportEvidence };
    } catch (error) {
        return { violation: `output artifact is unavailable or invalid: ${String(error)}` };
    }
}

function resolveFocusedTestPaths(command: string, selection: IntermediateSelectionBinding | undefined,
    candidateTestPaths: readonly string[] | undefined): string[] {
    if (!selection) return focusedTestPathsFromCommand(command, candidateTestPaths);
    const { cases, sources } = selection.before;
    const mappedPaths = cases.length ? candidateTestPaths : declaredValidationCommandTargets(command, candidateTestPaths ?? []);
    return [...new Set((cases.length ? cases.map(item => item.source) : sources.map(item => item.path))
        .map(source => mappedPaths?.find(candidate => intermediateSourcePathKey(candidate) === intermediateSourcePathKey(source))
            ?? (cases.some(claim => intermediateSourcePathKey(claim.source) === intermediateSourcePathKey(source)) ? source : undefined))
        .filter((source): source is string => source !== undefined))].sort();
}

/** The concrete tests this command targeted, or why it cannot serve as focused evidence. */
function readFocusedTargets(options: BoundIntermediateCommandOptions, commandSource: string, command: string,
    selection: IntermediateSelectionBinding | undefined): string[] | { violation: string } {
    if (!selection && !isFocusedIntermediateCommand(commandSource, splitCommandLine(command))) {
        return { violation: 'command is not an allowed focused test invocation' };
    }
    const focusedTestPaths = resolveFocusedTestPaths(command, selection, options.candidateTestPaths);
    if (selection) {
        try { assertCurrentIntermediateSelection(options.repoRoot, selection, focusedTestPaths); }
        catch (error) { return { violation: String(error) }; }
    }
    return focusedTestPaths.length === 0 ? { violation: 'focused command does not name a concrete test path' } : focusedTestPaths;
}

export function readBoundIntermediateCommandEvidence(options: BoundIntermediateCommandOptions & {
    expectedFailure: true;
}): BoundIntermediateCommandEvidence<ExpectedFailureIntermediateEvidenceEntry>;
export function readBoundIntermediateCommandEvidence(options: BoundIntermediateCommandOptions & {
    expectedFailure?: false;
}): BoundIntermediateCommandEvidence;
export function readBoundIntermediateCommandEvidence(options: BoundIntermediateCommandOptions & {
    expectedFailure?: boolean;
}): BoundIntermediateCommandEvidence<FocusedIntermediateEvidenceEntry | ExpectedFailureIntermediateEvidenceEntry> {
    const { repoRoot, reviewsRoot, taskId } = options;
    const expectedFailure = !!options.expectedFailure;
    const rejected = (violation: string) => ({ entry: null, violation });
    const run = readRecordedCommandRun(options.event, expectedFailure);
    if ('violation' in run) return rejected(run.violation);
    const artifact = readCommandArtifact(repoRoot, reviewsRoot, run);
    if ('violation' in artifact) return rejected(artifact.violation);
    const { details, command, commandSource } = run;
    const { record, binding } = artifact;
    const expected = {
        preflightPath: normalizePath(options.expectedPreflightPath || ''),
        preflightSha256: String(options.expectedPreflightSha256 || '').trim().toLowerCase(),
        coverageContractSha256: String(options.expectedCoverageContractSha256 || '').trim().toLowerCase()
    };
    let selected: SelectedExecution | null = null;
    if (record.selected_case_binding !== undefined) {
        try {
            selected = bindSelectedExecution(options, run, artifact, expected);
        } catch (error) { return rejected(`selected execution binding rejected: ${String(error)}`); }
    }
    if (options.requiredInputs && !selected) return rejected('Missing required validation selection.');
    if (!expectedFailure && !selected && (record.execution_preflight !== undefined || details.execution_preflight !== undefined))
        return rejected('Native execution preflight capture requires its selected source binding.');
    const expectedScope = selected ? selected.expectedScope : options.expectedScopeContentSha256;
    const eventBinding = readPreflightCoverageBinding(details);
    const bindingViolation = observedScopeViolation(record, details, expectedScope, expectedFailure)
        ?? malformedHashViolation(eventBinding, binding, expected);
    if (bindingViolation) return rejected(bindingViolation);
    const output = bindRecordedOutput({ repoRoot, reviewsRoot, taskId, expectedFailure }, run, record);
    if ('violation' in output) return rejected(output.violation);
    const preflightViolation = preflightCoverageViolation(repoRoot, eventBinding, binding, expected, !!selected?.equivalentNativePreflight);
    if (preflightViolation) return rejected(preflightViolation);
    const retained = readRetainedOutput(repoRoot, artifact, details, output, selected);
    if ('violation' in retained) return rejected(retained.violation);
    const focusedTestPaths = options.executionOnly ? selected?.originalRed?.testPaths ?? []
        : readFocusedTargets(options, commandSource, command, selected?.binding);
    if ('violation' in focusedTestPaths) return rejected(focusedTestPaths.violation);
    return {
        entry: {
            command_source: commandSource,
            command,
            ...(expectedFailure ? { status: record.status as 'PENDING_REVIEW' | 'EXPECTED_FAILURE',
                exit_code: record.exit_code as number, expected_failure: true as const }
                : { status: 'PASSED' as const, exit_code: 0 as const }),
            preflight_path: binding.preflightPath || null,
            preflight_sha256: binding.preflightSha256 || null,
            coverage_contract_sha256: binding.coverageContractSha256 || null,
            event_timestamp_utc: run.timestampUtc,
            event_task_sequence: run.taskSequence,
            artifact_path: normalizePath(artifact.path),
            artifact_sha256: run.artifactSha256,
            output_artifact_path: normalizePath(output.path),
            output_artifact_sha256: output.sha256,
            output_artifact_size_bytes: output.sizeBytes,
            ...(retained.reportEvidence ? { output_encoding: 'base64-streams' as const, report_evidence: retained.reportEvidence } : {}),
            focused_test_paths: focusedTestPaths,
            ...(selected ? { selected_case_binding: selected.binding, execution_id: String(record.execution_id),
                semantic_status: 'PENDING_INDEPENDENT_REVIEW' as const } : {}),
            ...(expectedScope ? { scope_content_sha256: expectedScope } : {})
        },
        violation: null
    };
}
