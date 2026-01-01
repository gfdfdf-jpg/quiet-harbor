import * as path from 'node:path';
import { readValidationFile } from '../../core/project-validation-identity';
import { MAX_RETAINED_VALIDATION_OUTPUT_BYTES, readRetainedValidationReports } from '../../core/validation-report-evidence';
import type { ValidationReportEvidenceBinding } from '../../core/validation-report-contract';
import { isPlainRecord } from '../../core/records';

export interface NativeCaseExecution {
    record_path: string; record_sha256: string; output_path: string; output_sha256: string;
    output_size_bytes: number; output_encoding: 'utf8' | 'base64-streams';
    event_task_sequence: number; scope_content_sha256: string;
    report_evidence?: ValidationReportEvidenceBinding;
    expected_failure?: true;
    exit_code?: number;
}

const ELAPSED_TIME = new RegExp([
    /(?<=\bduration_ms:? |\btime=")\d+(?:\.\d+)?/u,
    /(?<=\()\d+(?:\.\d+)?(?=\s?(?:ms|s)\))/u,
    /(?<=\b(?:passed|failed|finished|tests?|suites?) in |\btime(?: elapsed)?:\s+|^ok\s+\S+\s+)\d+(?:\.\d+)?(?=\s?(?:ms|s|sec|seconds)\b)/u
].map(pattern => pattern.source).join('|'), 'gimu');

/** Test runners print how long a case took, so two runs with the same result never print the same text. */
export function withoutElapsedTimes(text: string): string {
    return text.replace(ELAPSED_TIME, '0');
}

export function retainedNativeCaseOutput(repoRoot: string, execution: NativeCaseExecution): {
    text: string; relative: string; reports?: readonly string[];
} {
    const relative = path.relative(path.resolve(repoRoot), path.resolve(repoRoot, execution.output_path)).replace(/\\/gu, '/');
    const file = readValidationFile(repoRoot, relative, MAX_RETAINED_VALIDATION_OUTPUT_BYTES);
    if (file.identity.sha256 !== execution.output_sha256 || file.bytes.length !== execution.output_size_bytes)
        throw new Error('Native case output identity changed.');
    if (execution.output_encoding === 'utf8') {
        if (execution.report_evidence) throw new Error('Report evidence requires its retained capture envelope.');
        return { text: file.bytes.toString('utf8'), relative };
    }
    if (execution.output_encoding !== 'base64-streams') throw new Error('Unknown native output encoding.');
    const streams: unknown = JSON.parse(file.bytes.toString('utf8'));
    if (!isPlainRecord(streams)) throw new Error('Native output streams are malformed.');
    const decoded = ['stdout_base64', 'stderr_base64'].map(key => {
        if (typeof streams[key] !== 'string') throw new Error('Native output stream is missing.');
        const bytes = Buffer.from(streams[key] as string, 'base64');
        if (bytes.toString('base64') !== streams[key]) throw new Error('Native output encoding is not canonical.');
        return bytes.toString('utf8');
    });
    const reports = readRetainedValidationReports({ repoRoot, capture: streams.report_capture,
        declarations: execution.report_evidence?.declarations,
        expectedStartSha256: execution.report_evidence?.start_sha256 ?? null,
        evidenceDirectory: execution.report_evidence?.evidence_directory ?? path.posix.dirname(relative), executionViolations: [] });
    return { text: [...decoded, ...reports.texts].join('\n'), relative,
        ...(reports.texts.length ? { reports: reports.texts } : {}) };
}
