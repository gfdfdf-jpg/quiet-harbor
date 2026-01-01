import * as path from 'node:path';

import { readValidationFile } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { isPathRealpathInsideRoot, normalizePath, resolvePathInsideRepo } from '../shared/helpers';
import type { TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import { INTERMEDIATE_COMMAND_SOURCES, isPassedIntermediateCommandEvent, parseUtcTimestamp, readTaskSequence } from './focused-intermediate-events';

export const MAX_NATIVE_PREFLIGHT_BYTES = 8 * 1024 * 1024;

export interface Violation { violation: string }

/** What the signed timeline event states about one command run. */
export interface RecordedCommandRun {
    details: Record<string, unknown>;
    commandSource: string;
    command: string;
    artifactPathText: string;
    artifactSha256: string;
    taskSequence: number;
    timestampUtc: string;
}

export interface PreflightCoverageBinding {
    preflightPath: string;
    preflightSha256: string;
    coverageContractSha256: string;
}

export interface CommandArtifact {
    path: string;
    record: Record<string, unknown>;
    binding: PreflightCoverageBinding;
}

export interface RecordedCommandOutput {
    path: string;
    sha256: string;
    sizeBytes: number;
}

export function isSha256Hex(value: string): boolean {
    return /^[0-9a-f]{64}$/u.test(value);
}

function missingFieldNames(fields: Record<string, string>): string[] {
    return Object.entries(fields).filter(([, value]) => !value).map(([name]) => name);
}

function resolveRequiredArtifact(
    artifactPathText: string,
    repoRoot: string,
    requiredRoot: string
): string | null {
    try {
        const artifactPath = resolvePathInsideRepo(artifactPathText, repoRoot, {
            allowMissing: false,
            enforceInside: true
        });
        return artifactPath && isPathRealpathInsideRoot(artifactPath, requiredRoot)
            ? artifactPath
            : null;
    } catch {
        return null;
    }
}

function isExpectedFailureEvent(event: TaskAuditEvent, details: Record<string, unknown>): boolean {
    return event.event_type === 'TEST_FIRST_EXPECTED_FAILURE_RECORDED'
        && details.expected_failure === true && details.timed_out === false && details.cancelled === false
        && typeof details.exit_code === 'number' && Number.isSafeInteger(details.exit_code) && details.exit_code > 0
        && (details.recorded_status === 'PENDING_REVIEW' && event.outcome === 'PENDING'
            || details.recorded_status === 'EXPECTED_FAILURE' && event.outcome === 'PASS');
}

export function readRecordedCommandRun(event: TaskAuditEvent, expectedFailure: boolean): RecordedCommandRun | Violation {
    const details = isPlainRecord(event.details) ? event.details : {};
    const commandSource = String(details.command_source || '').trim();
    const command = String(details.command || '').trim();
    const artifactPathText = String(details.artifact_path || '').trim();
    const artifactSha256 = String(details.artifact_sha256 || '').trim().toLowerCase();
    const taskSequence = readTaskSequence(event);
    const timestampUtc = String(event.timestamp_utc || '').trim();
    if (!INTERMEDIATE_COMMAND_SOURCES.has(commandSource)) {
        return { violation: `unsupported command_source '${commandSource || 'missing'}'` };
    }
    const missingEventFields = missingFieldNames({ command, artifact_path: artifactPathText,
        artifact_sha256: isSha256Hex(artifactSha256) ? artifactSha256 : '' });
    if (missingEventFields.length) {
        return { violation: `evidence incomplete: missing or invalid event field(s) ${missingEventFields.join(', ')}` };
    }
    if (expectedFailure ? !isExpectedFailureEvent(event, details) : !isPassedIntermediateCommandEvent(event)) {
        return { violation: 'event is not a gate-owned PASSED command with exit_code=0'
            + (typeof details.exit_code === 'number' ? '' : '; missing event field exit_code') };
    }
    if (taskSequence == null || parseUtcTimestamp(timestampUtc) == null) {
        return { violation: 'event is missing valid task sequence or timestamp binding' };
    }
    return { details, commandSource, command, artifactPathText, artifactSha256, taskSequence, timestampUtc };
}

/** The event and its artifact state the same three fields. */
export function readPreflightCoverageBinding(source: Record<string, unknown>): PreflightCoverageBinding {
    return {
        preflightPath: normalizePath(String(source.preflight_path || '').trim()),
        preflightSha256: String(source.preflight_sha256 || '').trim().toLowerCase(),
        coverageContractSha256: String(source.coverage_contract_sha256 || '').trim().toLowerCase()
    };
}

export function readCommandArtifact(repoRoot: string, reviewsRoot: string,
    run: Pick<RecordedCommandRun, 'artifactPathText' | 'artifactSha256'>): CommandArtifact | Violation {
    const artifactPath = resolveRequiredArtifact(run.artifactPathText, repoRoot, reviewsRoot);
    if (!artifactPath) {
        return { violation: 'intermediate command artifact is missing, outside reviews root, or hash-mismatched' };
    }
    try {
        const artifact = readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, artifactPath)),
            MAX_NATIVE_PREFLIGHT_BYTES);
        if (artifact.identity.sha256 !== run.artifactSha256)
            return { violation: 'intermediate command artifact is hash-mismatched' };
        const parsed = JSON.parse(artifact.bytes.toString('utf8')) as unknown;
        if (!isPlainRecord(parsed)) {
            return { violation: 'intermediate command artifact must be a JSON object' };
        }
        return { path: artifactPath, record: parsed, binding: readPreflightCoverageBinding(parsed) };
    } catch {
        return { violation: 'intermediate command artifact is malformed JSON' };
    }
}

export function malformedHashViolation(event: PreflightCoverageBinding, artifact: PreflightCoverageBinding,
    expected: PreflightCoverageBinding): string | null {
    const malformed = [
        { label: 'event preflight_sha256', value: event.preflightSha256 },
        { label: 'event coverage_contract_sha256', value: event.coverageContractSha256 },
        { label: 'artifact preflight_sha256', value: artifact.preflightSha256 },
        { label: 'artifact coverage_contract_sha256', value: artifact.coverageContractSha256 },
        { label: 'expected preflight_sha256', value: expected.preflightSha256 },
        { label: 'expected coverage_contract_sha256', value: expected.coverageContractSha256 }
    ].find((binding) => binding.value && !isSha256Hex(binding.value));
    return malformed ? `${malformed.label} is not a valid SHA-256 hex binding` : null;
}

export function preflightCoverageViolation(repoRoot: string, event: PreflightCoverageBinding, artifact: PreflightCoverageBinding,
    expected: PreflightCoverageBinding, equivalentNativePreflight: boolean): string | null {
    if (
        ((artifact.preflightPath || event.preflightPath) && artifact.preflightPath !== event.preflightPath)
        || ((artifact.preflightSha256 || event.preflightSha256) && artifact.preflightSha256 !== event.preflightSha256)
        || ((artifact.coverageContractSha256 || event.coverageContractSha256)
            && artifact.coverageContractSha256 !== event.coverageContractSha256)
    ) {
        return 'artifact and event preflight or coverage binding is inconsistent';
    }
    if (
        (expected.preflightPath && path.resolve(repoRoot, artifact.preflightPath) !== path.resolve(repoRoot, expected.preflightPath))
        || (expected.preflightSha256 && artifact.preflightSha256 !== expected.preflightSha256 && !equivalentNativePreflight)
    ) {
        return 'focused evidence preflight binding does not match the current review context';
    }
    // A native run can precede the lane contract. Its authenticated START and preflight lineage prove execution only.
    if (expected.coverageContractSha256 && artifact.coverageContractSha256 !== expected.coverageContractSha256
        && (artifact.coverageContractSha256 || !equivalentNativePreflight)) {
        return artifact.coverageContractSha256
            ? 'focused evidence coverage binding does not match the current review context'
            : 'focused evidence lacks a coverage binding and authenticated native preflight capture';
    }
    return null;
}

function hasCompleteFailedInvocation(record: Record<string, unknown>, details: Record<string, unknown>): boolean {
    const invocation = Array.isArray(record.invocations) && record.invocations.length === 1 ? record.invocations[0] as unknown : null;
    return record.output_truncated === false && details.output_truncated === false
        && isPlainRecord(invocation) && invocation.exitCode === record.exit_code
        && invocation.executionError === undefined && invocation.terminationSignal == null
        && invocation.sinkError === undefined && invocation.outputTruncated === false;
}

/** The artifact repeats the event's command and result and names the retained output both of them bind. */
export function bindRecordedOutput(options: { repoRoot: string; reviewsRoot: string; taskId: string; expectedFailure: boolean },
    run: RecordedCommandRun, record: Record<string, unknown>): RecordedCommandOutput | Violation {
    const { details } = run;
    const outputSha256 = String(record.output_artifact_sha256 || '').trim().toLowerCase();
    const outputSizeBytes = record.output_artifact_size_bytes;
    const eventOutputPathText = String(details.output_artifact_path || '').trim();
    const outputPath = resolveRequiredArtifact(
        String(record.output_artifact || '').trim(),
        options.repoRoot,
        options.reviewsRoot
    );
    const eventOutputPath = eventOutputPathText
        ? resolveRequiredArtifact(eventOutputPathText, options.repoRoot, options.reviewsRoot)
        : null;
    if (options.expectedFailure && !hasCompleteFailedInvocation(record, details))
        return { violation: 'Expected-red requires a complete observed child invocation without termination or capture errors.' };
    if (
        record.schema_version !== 1
        || String(record.task_id || '').trim() !== options.taskId
        || String(record.command_source || '').trim() !== run.commandSource
        || String(record.command || '').trim() !== run.command
        || (options.expectedFailure ? record.status !== details.recorded_status || record.exit_code !== details.exit_code
            : String(record.status || '').trim().toUpperCase() !== 'PASSED' || record.exit_code !== 0)
        || record.termination_signal != null || details.termination_signal != null
        || record.output_truncated === true || details.output_truncated === true
        || record.output_sink_error !== undefined || details.output_sink_error !== undefined
        || !outputPath
        || !isSha256Hex(outputSha256)
        || typeof outputSizeBytes !== 'number'
        || !Number.isSafeInteger(outputSizeBytes)
        || outputSizeBytes < 0
        || !eventOutputPathText
        || String(details.output_artifact_sha256 || '').trim().toLowerCase() !== outputSha256
        || details.output_artifact_size_bytes !== outputSizeBytes
        || eventOutputPath !== outputPath
    ) {
        const missingOutputFields = missingFieldNames({ output_artifact: outputPath ?? '',
            output_artifact_sha256: isSha256Hex(outputSha256) ? outputSha256 : '',
            output_artifact_path: eventOutputPathText });
        return { violation: 'artifact task, command, status, output, or event binding is inconsistent'
            + (missingOutputFields.length ? `; missing or invalid field(s) ${missingOutputFields.join(', ')}` : '') };
    }
    return { path: outputPath, sha256: outputSha256, sizeBytes: outputSizeBytes };
}
