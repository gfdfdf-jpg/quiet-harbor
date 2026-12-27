import * as path from 'node:path';
import { MAX_BOUNDARY_SOURCE_REFERENCES } from '../../core/trust-boundary-source-evidence';
import { asBoundValidationIdentity, readValidationFile, validationDigest } from '../../core/project-validation-identity';
import type { ValidationFileIdentity } from '../../core/project-validation-contract';
import { MAX_RETAINED_VALIDATION_OUTPUT_BYTES } from '../../core/validation-report-evidence';
import { isPlainRecord } from '../../core/records';
import type { QualityValidationObligation } from '../quality-checklist/quality-checklist-validation-phases';
import { readPreservedNativeCaseSource } from '../review-remediation/test-only-review-preservation';
import { retainedNativeCaseOutput, type NativeCaseExecution } from './native-case-output';

export const MAX_CONTROL_BYTES = 8 * 1024 * 1024;
const MAX_QUOTE_CHARS = 4096;
const MAX_REASON_CHARS = 8192;
const HASH = /^[a-f0-9]{64}$/u;

export interface NativeCaseResolution {
    binding_sha256: string; execution_sha256: string; output_sha256: string;
    outcome: 'PASSED' | 'FAILED' | 'SKIPPED' | 'UNRESOLVED';
    failure_kind?: 'ASSERTION' | 'TESTED_CODE_EXCEPTION' | 'PROCESS' | 'DEPENDENCY' | 'UNKNOWN';
    evidence_quote: string; reasoning: string;
}

export const nativeCaseResolutionJsonSchema = {
    type: 'object', additionalProperties: false,
    required: ['binding_sha256', 'execution_sha256', 'output_sha256', 'outcome', 'evidence_quote', 'reasoning'],
    properties: {
        binding_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        execution_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        output_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
        outcome: { type: 'string', enum: ['PASSED', 'FAILED', 'SKIPPED', 'UNRESOLVED'] },
        failure_kind: { type: 'string', enum: ['ASSERTION', 'TESTED_CODE_EXCEPTION', 'PROCESS', 'DEPENDENCY', 'UNKNOWN'] },
        evidence_quote: { type: 'string', maxLength: MAX_QUOTE_CHARS },
        reasoning: { type: 'string', minLength: 1, maxLength: MAX_REASON_CHARS }
    } satisfies Record<keyof NativeCaseResolution, unknown>
} as const;

function withinCharacterLimit(value: string, maximum: number): boolean {
    const characters = value[Symbol.iterator]();
    let count = 0;
    while (!characters.next().done) if (++count > maximum) return false;
    return true;
}

function resolutionShape(value: unknown): value is NativeCaseResolution {
    if (!isPlainRecord(value)
        || Object.keys(value).some(key => !Object.hasOwn(nativeCaseResolutionJsonSchema.properties, key))) return false;
    return ['binding_sha256', 'execution_sha256', 'output_sha256'].every(key =>
        typeof value[key] === 'string' && HASH.test(value[key] as string))
        && typeof value.outcome === 'string'
        && ['PASSED', 'FAILED', 'SKIPPED', 'UNRESOLVED'].includes(value.outcome)
        && (value.failure_kind === undefined || value.outcome === 'FAILED'
            && ['ASSERTION', 'TESTED_CODE_EXCEPTION', 'PROCESS', 'DEPENDENCY', 'UNKNOWN'].includes(String(value.failure_kind)))
        && typeof value.evidence_quote === 'string' && withinCharacterLimit(value.evidence_quote, MAX_QUOTE_CHARS)
        && typeof value.reasoning === 'string' && !!value.reasoning.trim() && withinCharacterLimit(value.reasoning, MAX_REASON_CHARS);
}

/** Evidence read once for a batch of resolutions and compared again when the batch ends. */
interface InspectedCaseEvidence {
    outputs: Map<string, { text: string; relative: string; digest: string }>;
    sources: Map<string, ValidationFileIdentity>;
    records: Map<string, string>;
    recordTaskIds: Map<string, string>;
    retainedSources: Array<{ taskId: string; binding: QualityValidationObligation; digest: string }>;
}

function readOriginalCodeSource(repoRoot: string, taskId: string, binding: QualityValidationObligation) {
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews');
    return readPreservedNativeCaseSource({ repoRoot, taskId, reviewType: 'code',
        reviewsRoot, preflightPath: path.join(reviewsRoot, `${taskId}-preflight.json`) }, binding);
}

/** Authenticates the record and the source of one case, then looks for the quotation in its retained output. */
function retainedOutputHasQuotation(repoRoot: string, reviewType: string | undefined, binding: QualityValidationObligation,
    execution: NativeCaseExecution, quotation: string, inspected: InspectedCaseEvidence): boolean {
    const { outputs, sources, records, recordTaskIds, retainedSources } = inspected;
    const record = path.relative(path.resolve(repoRoot),
        path.resolve(repoRoot, execution.record_path)).replace(/\\/gu, '/');
    if (!records.has(record)) records.set(record,
        readValidationFile(repoRoot, record, MAX_CONTROL_BYTES).identity.sha256);
    if (records.get(record) !== execution.record_sha256) throw new Error('Native case execution record changed.');
    const source = binding.source_identity;
    const expected = validationDigest(source);
    // A content-only binding (RED/GREEN) compares path and bytes; other bindings compare the whole file identity.
    let live: ValidationFileIdentity | null = sources.get(source.path) ?? null;
    if (!live) {
        try { live = readValidationFile(repoRoot, source.path, MAX_CONTROL_BYTES).identity; }
        catch { live = null; }
    }
    if (live && validationDigest(asBoundValidationIdentity(live, source)) === expected) sources.set(source.path, live);
    else {
        if (reviewType === 'code' && !recordTaskIds.has(record)) {
            const retainedRecord = readValidationFile(repoRoot, record, MAX_CONTROL_BYTES);
            if (retainedRecord.identity.sha256 !== execution.record_sha256)
                throw new Error('Native historical case execution record changed.');
            recordTaskIds.set(record, String(JSON.parse(retainedRecord.bytes.toString('utf8')).task_id ?? ''));
        }
        const taskId = recordTaskIds.get(record) ?? '';
        // Only CODE can substitute verified original bytes for a changed current source.
        const historical = reviewType === 'code' && taskId ? readOriginalCodeSource(repoRoot, taskId, binding) : null;
        if (historical !== expected) throw new Error('Native case source identity changed.');
        retainedSources.push({ taskId, binding, digest: historical });
    }
    const key = validationDigest(execution);
    if (!outputs.has(key)) outputs.set(key, { ...retainedNativeCaseOutput(repoRoot, execution), digest: execution.output_sha256 });
    return outputs.get(key)!.text.includes(quotation);
}

function appendInspectionDriftViolations(repoRoot: string, inspected: InspectedCaseEvidence, violations: string[]): void {
    for (const output of inspected.outputs.values()) {
        try {
            if (readValidationFile(repoRoot, output.relative, MAX_RETAINED_VALIDATION_OUTPUT_BYTES).identity.sha256 !== output.digest)
                violations.push('Native case output changed during batched resolution inspection.');
        } catch (error) { violations.push(`Native case output recheck rejected: ${String(error)}`); }
    }
    for (const [relative, identity] of inspected.sources) {
        try {
            if (validationDigest(readValidationFile(repoRoot, relative, MAX_CONTROL_BYTES).identity) !== validationDigest(identity))
                violations.push('Native case source changed during batched resolution inspection.');
        } catch (error) { violations.push(`Native case source recheck rejected: ${String(error)}`); }
    }
    for (const retained of inspected.retainedSources) {
        if (readOriginalCodeSource(repoRoot, retained.taskId, retained.binding) !== retained.digest)
            violations.push('Native original source snapshot changed during batched resolution inspection.');
    }
    for (const [relative, digest] of inspected.records) {
        try {
            if (readValidationFile(repoRoot, relative, MAX_CONTROL_BYTES).identity.sha256 !== digest)
                violations.push('Native case execution record changed during batched resolution inspection.');
        } catch (error) { violations.push(`Native case execution recheck rejected: ${String(error)}`); }
    }
}

/** Binding/quotation validation does not interpret a report format or decide case semantics. */
export function getNativeCaseResolutionViolations(options: {
    obligations: readonly QualityValidationObligation[];
    entries: readonly { obligation_id: string; case_resolution?: unknown }[];
    repoRoot?: string; requirePassed?: boolean; requireExpectedRed?: boolean; reviewType?: string;
}): string[] {
    const nativeBindings = options.obligations.filter(binding => binding.case_execution);
    if (nativeBindings.length > MAX_BOUNDARY_SOURCE_REFERENCES) return ['Native case obligations exceed their bound.'];
    if (nativeBindings.length === 0) return [];
    if ((options.requirePassed || options.requireExpectedRed) && !options.repoRoot)
        return ['Native case terminal closure requires actual retained source, record and output inspection.'];
    const violations: string[] = [];
    const inspected: InspectedCaseEvidence = { outputs: new Map(), sources: new Map(), records: new Map(),
        recordTaskIds: new Map(), retainedSources: [] };
    const entriesById = new Map<string, typeof options.entries[number][]>();
    const expectedExecutions = new Set<string>(), caseFailures = new Set<string>();
    for (const entry of options.entries) {
        const matches = entriesById.get(entry.obligation_id) ?? [];
        matches.push(entry); entriesById.set(entry.obligation_id, matches);
    }
    for (const binding of nativeBindings) {
        const execution = binding.case_execution;
        if (!execution) continue;
        const id = `VALIDATION-${binding.id.toUpperCase()}`;
        const matches = entriesById.get(id) ?? [];
        const resolution = matches[0]?.case_resolution;
        if (matches.length !== 1 || !resolutionShape(resolution)) {
            if (matches.length === 1 && isPlainRecord(resolution) && typeof resolution.evidence_quote === 'string'
                && !withinCharacterLimit(resolution.evidence_quote, MAX_QUOTE_CHARS)) {
                violations.push(`${id}: evidence_quote has ${Array.from(resolution.evidence_quote).length} characters; the limit is ${MAX_QUOTE_CHARS}.`);
            } else violations.push(`${id}: current independent case resolution is missing or malformed.`);
            continue;
        }
        if (resolution.binding_sha256 !== validationDigest(binding) || resolution.execution_sha256 !== execution.record_sha256
            || resolution.output_sha256 !== execution.output_sha256 || binding.execution !== 'OBSERVED')
            violations.push(`${id}: independent case resolution has foreign source/execution/output bindings.`);
        if (options.requirePassed && resolution.outcome !== 'PASSED')
            violations.push(`${id}: selected case remains ${resolution.outcome}; source coverage is not result closure.`);
        if (options.requirePassed && execution.expected_failure)
            violations.push(`${id}: expected-red evidence cannot close final GREEN validation.`);
        if (options.requireExpectedRed) {
            expectedExecutions.add(execution.record_sha256);
            if (!execution.expected_failure || !Number.isSafeInteger(execution.exit_code) || Number(execution.exit_code) <= 0)
                violations.push(`${id}: expected-red semantics require an actual authenticated nonzero execution.`);
            if (resolution.outcome === 'FAILED' && (resolution.failure_kind === 'ASSERTION'
                || resolution.failure_kind === 'TESTED_CODE_EXCEPTION')) caseFailures.add(execution.record_sha256);
            else if (resolution.outcome !== 'PASSED')
                violations.push(`${id}: ${resolution.outcome}/${resolution.failure_kind ?? 'UNKNOWN'} is not a resolved assertion result.`);
        }
        if (resolution.outcome === 'UNRESOLVED') continue;
        if (!resolution.evidence_quote.trim()) {
            violations.push(`${id}: a resolved outcome requires actual retained output evidence.`); continue;
        }
        if (!options.repoRoot) continue; // Structural schema/unit inspection; native consumers supply repoRoot.
        try {
            if (!retainedOutputHasQuotation(options.repoRoot, options.reviewType, binding, execution, resolution.evidence_quote, inspected))
                violations.push(`${id}: the independent quotation is absent from actual retained output. Use one contiguous excerpt of the retained output.`);
        } catch (error) { violations.push(`${id}: retained case evidence rejected: ${String(error)}`); }
    }
    if (options.requireExpectedRed && [...expectedExecutions].some(execution => !caseFailures.has(execution)))
        violations.push('Expected-red review must independently identify an actual assertion failure or exception from tested code in each retained failing execution.');
    if (options.repoRoot) appendInspectionDriftViolations(options.repoRoot, inspected, violations);
    return violations;
}
