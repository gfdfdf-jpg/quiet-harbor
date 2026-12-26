import * as path from 'node:path';

import { hasEquivalentIntermediatePreflightLineage, isIntermediateExecutionPreflightObservation,
    type IntermediateExecutionPreflightObservation
} from '../../core/intermediate-execution-preflight-identity';
import { assertCurrentIntermediateSelection, type IntermediateSelectionBinding } from '../../core/intermediate-selected-cases';
import { validationDigest } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { readImmutableValidationEventSnapshot, type ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import type { TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import type { CommandArtifact, PreflightCoverageBinding, RecordedCommandRun } from './bound-intermediate-record';
import { authenticateOriginalRedExecution, type OriginalRedExecution } from './expected-red-original-execution';
import type { ValidationEventSnapshot } from './focused-intermediate-window';
import type { PolicyValidationCarry } from './policy-validation-carry';

export interface SelectedExecution {
    binding: IntermediateSelectionBinding;
    /** Source content the execution must have observed before and after it ran. */
    expectedScope: string | undefined;
    /** The run named an earlier preflight that an authenticated native refresh proves equivalent. */
    equivalentNativePreflight: boolean;
    originalRed: OriginalRedExecution | null;
}

interface SelectedExecutionOptions {
    event: TaskAuditEvent;
    repoRoot: string;
    taskId: string;
    expectedFailure?: boolean;
    expectedScopeContentSha256?: string;
    inspection?: ValidationEvidenceInspection;
    policyCarry?: PolicyValidationCarry;
}

function parseNativeExecutionCapture(record: Record<string, unknown>, details: Record<string, unknown>) {
    const capture = record.execution_preflight;
    if (capture === undefined && details.execution_preflight === undefined) return null;
    if (!isPlainRecord(capture) || capture.schema_version !== 1
        || Object.keys(capture).sort().join(',') !== 'after,before,schema_version'
        || !isIntermediateExecutionPreflightObservation(capture.before)
        || !isIntermediateExecutionPreflightObservation(capture.after)
        || validationDigest(capture) !== validationDigest(details.execution_preflight))
        throw new Error('Native execution preflight capture is missing, altered or unsupported.');
    return { before: capture.before, after: capture.after };
}

function validateNativeCaptureStart(options: {
    record: Record<string, unknown>; details: Record<string, unknown>; selection: IntermediateSelectionBinding;
    before: IntermediateExecutionPreflightObservation; terminalSequence: number;
    starts: ValidationEventSnapshot['events'];
}): void {
    const { before, starts } = options;
    const start = starts[0];
    if (starts.length !== 1 || validationDigest(start.details?.execution_preflight) !== validationDigest(before)
        || start.details?.command !== options.record.command || start.details?.artifact_path !== options.details.artifact_path
        || validationDigest(start.details?.selected_case_selection) !== validationDigest(options.selection.before)
        || start.details?.preflight_sha256 !== before.preflight_sha256
        || options.record.preflight_sha256 !== before.preflight_sha256
        || before.preflight_sequence >= Number(start.integrity?.task_sequence)
        || Number(start.integrity?.task_sequence) >= options.terminalSequence)
        throw new Error('Native execution preflight capture differs from its original START.');
}

function validateNativeCaptureAfter(options: {
    before: IntermediateExecutionPreflightObservation; after: IntermediateExecutionPreflightObservation;
    current: ValidationEventSnapshot; terminalSequence: number;
}): void {
    const { before, after } = options;
    const afterClassification = options.current.execution_preflight_lineage.find(entry => entry.sequence === after.preflight_sequence);
    if (
        after.preflight_sequence < before.preflight_sequence
        || after.preflight_sequence >= options.terminalSequence
        || afterClassification?.preflight_sha256 !== after.preflight_sha256
        || afterClassification.semantic_sha256 !== after.identity.preflight_semantic_sha256
        || before.identity.identity_sha256 !== after.identity.identity_sha256
        || !hasEquivalentIntermediatePreflightLineage({ identity: before.identity,
            currentIdentity: options.current.execution_preflight_identity, preflightSha256: before.preflight_sha256,
            originSequence: before.preflight_sequence, currentPreflightSequence: options.current.preflight_sequence,
            entries: options.current.execution_preflight_lineage }))
        throw new Error('Native execution does not belong to the current authenticated preflight lineage.');
}

function validateNativeExecutionPreflight(run: RecordedCommandRun, record: Record<string, unknown>,
    selection: IntermediateSelectionBinding, current: ValidationEventSnapshot): boolean {
    const capture = parseNativeExecutionCapture(record, run.details);
    if (!capture) return false;
    const terminalSequence = run.taskSequence;
    const starts = current.events.filter(event => event.event_type === 'INTERMEDIATE_COMMAND_STARTED'
        && event.details?.execution_id === record.execution_id);
    validateNativeCaptureStart({ record, details: run.details, selection, before: capture.before, terminalSequence, starts });
    validateNativeCaptureAfter({ ...capture, current, terminalSequence });
    return true;
}

/**
 * A carried adoption is bound to its source preflight; otherwise only the requested current
 * canonical preflight, or an authenticated equivalent native refresh of it, can bind.
 */
function bindCurrentPreflight(options: SelectedExecutionOptions, run: RecordedCommandRun, artifact: CommandArtifact,
    expected: PreflightCoverageBinding, selection: IntermediateSelectionBinding, current: ValidationEventSnapshot): boolean {
    const { policyCarry: carry, repoRoot, expectedScopeContentSha256: requestedScope } = options;
    let equivalentNativePreflight = false;
    if (!carry) {
        if (expected.preflightSha256 && expected.preflightSha256 !== current.preflight_sha256
            || expected.preflightPath && path.resolve(repoRoot, expected.preflightPath) !== path.resolve(current.preflight_path)
            || requestedScope && requestedScope !== current.scope_content_sha256)
            throw new Error('Selected execution requires the requested current canonical preflight and source binding.');
        equivalentNativePreflight = validateNativeExecutionPreflight(run, artifact.record, selection, current);
    }
    if ((!equivalentNativePreflight && artifact.binding.preflightSha256 !== (carry?.source_preflight_sha256 ?? current.preflight_sha256))
        || path.resolve(repoRoot, artifact.binding.preflightPath) !== path.resolve(repoRoot, carry?.source_preflight_path ?? current.preflight_path))
        throw new Error('Selected execution requires the current canonical preflight.');
    return equivalentNativePreflight;
}

export function bindSelectedExecution(options: SelectedExecutionOptions, run: RecordedCommandRun, artifact: CommandArtifact,
    expected: PreflightCoverageBinding): SelectedExecution {
    const { record } = artifact;
    // Authenticate the envelope first; report-output exceptions are applied only after report validation.
    assertCurrentIntermediateSelection(options.repoRoot, record.selected_case_binding, []);
    if (JSON.stringify(record.selected_case_binding) !== JSON.stringify(run.details.selected_case_binding)
        || typeof record.execution_id !== 'string' || !record.execution_id
        || record.execution_id !== run.details.execution_id) throw new Error('Selected execution event binding differs.');
    const binding = record.selected_case_binding;
    const current = readImmutableValidationEventSnapshot(options.repoRoot, options.taskId, options.inspection);
    if (options.expectedFailure) {
        const originalRed = authenticateOriginalRedExecution({ repoRoot: options.repoRoot, taskId: options.taskId, event: options.event,
            expectedScope: options.expectedScopeContentSha256, carry: options.policyCarry }, run, artifact, binding, current);
        return { binding, expectedScope: options.expectedScopeContentSha256, equivalentNativePreflight: false, originalRed };
    }
    const equivalentNativePreflight = bindCurrentPreflight(options, run, artifact, expected, binding, current);
    return { binding, expectedScope: current.scope_content_sha256, equivalentNativePreflight, originalRed: null };
}
