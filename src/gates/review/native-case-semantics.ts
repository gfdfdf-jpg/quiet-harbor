import * as path from 'node:path';
import type { TrustBoundarySourceEvidence } from '../../core/trust-boundary-analysis';
import { caseSourceCorrection, containsCaseIdentifier, MAX_BOUNDARY_SOURCE_REFERENCES, readBoundarySources } from '../../core/trust-boundary-source-evidence';
import { readValidationFile, validationDigest } from '../../core/project-validation-identity';
import type { ValidationReportEvidenceBinding } from '../../core/validation-report-contract';
import { isPlainRecord } from '../../core/records';
import { assertCurrentIntermediateSelection, intermediateSourcePathKey, isIntermediateSelection,
    latestMatchingIntermediateAttempt, selectionMatchesCase, type IntermediateSelection } from '../../core/intermediate-selected-cases';
import type { QualityValidationObligation } from '../quality-checklist/quality-checklist-validation-phases';
import { validationPaths } from '../project-validation/authority';
import { readImmutableValidationEventSnapshot, type ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { hasEquivalentIntermediatePreflightLineage } from '../../core/intermediate-execution-preflight-identity';
import { readTaskOwnedIntermediateExecutionEvidence, type NativeIntermediateExecutionEntry } from './focused-intermediate-evidence';
import { countNextStepWork } from '../../core/next-step-measurement';
import { filteredNodeTitles, omitsNamedCase } from './native-case-command-filter';
import { retainedNativeCaseOutput, withoutElapsedTimes, type NativeCaseExecution } from './native-case-output';
import { MAX_CONTROL_BYTES } from './native-case-resolution';
import { readReviewedSemanticBindings, type ReviewedSemanticBindingOptions } from './native-case-reviewed-bindings';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { readTaskTimelineValidationJsonLinesCompatible } from '../../gate-runtime/timeline/task-events-helpers';
import { verifiedIndexForEvents, verifiedEventPosition, selectVerifiedEvents,
    readVerifiedExecutionContextPosition, readVerifiedIntermediateStarts } from '../../gate-runtime/timeline/task-verified-event-index';

export { omitsNamedCase } from './native-case-command-filter';
export { retainedNativeCaseOutput, type NativeCaseExecution } from './native-case-output';
export { getNativeCaseResolutionViolations, nativeCaseResolutionJsonSchema, type NativeCaseResolution } from './native-case-resolution';
export { retainDocumentRecipeObligations } from './native-case-reviewed-bindings';

type ValidationEventSnapshot = ReturnType<typeof readImmutableValidationEventSnapshot>;
type NativeExecutionProof = ReturnType<typeof readTaskOwnedIntermediateExecutionEvidence>;

interface NativeCaseTimelineEvent extends Record<string, unknown> {
    event_type: string; task_id: string;
    details: Record<string, unknown>;
    integrity: { task_sequence: number };
}

/** Chronological attempt events of the current execution epoch, with late completions' original starts. */
function currentNativeAttemptEvents(snapshot: ValidationEventSnapshot): readonly NativeCaseTimelineEvent[] {
    const indexed = verifiedIndexForEvents(snapshot.events);
    if (!indexed || indexed.events !== snapshot.events) return snapshot.events as unknown as NativeCaseTimelineEvent[];
    const epoch = snapshot.execution_preflight_identity ? readVerifiedExecutionContextPosition(indexed) : null;
    // The shared native composition prepared by the canonical pass (REVIEW_RECORDED is ignored by the attempt
    // filter); its bounded epoch suffix is reused instead of merging the type lists again.
    const selected = selectVerifiedEvents(indexed, ['INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_STARTED',
        'TEST_FIRST_EXPECTED_FAILURE_RECORDED', 'REVIEW_RECORDED'], { fromPosition: epoch ?? undefined });
    const events = new Set(selected);
    if (epoch != null) for (const event of selected) {
        const details = event.details as Record<string, unknown> | undefined;
        if (typeof details?.execution_id !== 'string') continue;
        for (const start of readVerifiedIntermediateStarts(indexed, details.execution_id) ?? []) events.add(start);
    }
    return [...events].sort((a, b) => verifiedEventPosition(a)! - verifiedEventPosition(b)!) as unknown as NativeCaseTimelineEvent[];
}

export class NativeCaseExecutionUnavailableError extends Error {
    constructor(readonly violations: readonly string[]) {
        super(`Current selected case execution is missing or rejected: ${violations.join(' ')} `
            + 'Run gate run-intermediate-command --task-id "<task-id>" --command-source targeted-test '
            + '--command "<task-test-command>" --preflight-path "<current-preflight>" '
            + '--selected-case \'{"source":"<target>","case_id":"<case>","selector":"<exact selector>"}\'.');
    }
}

function attemptBelongsToCurrentLineage(snapshot: ValidationEventSnapshot,
    event: { details?: Record<string, unknown>; integrity?: { task_sequence?: number } }): boolean {
    const rawSha256 = String(event.details?.preflight_sha256 ?? '');
    if (rawSha256 === snapshot.preflight_sha256) return true;
    if (!snapshot.execution_preflight_identity) return false;
    const origin = snapshot.execution_preflight_lineage.filter(entry => entry.preflight_sha256 === rawSha256
        && entry.sequence < Number(event.integrity?.task_sequence)).at(-1);
    // Potential overlapping attempts can veto older success; this does not admit a successful observation.
    return !!origin && hasEquivalentIntermediatePreflightLineage({ identity: snapshot.execution_preflight_identity,
        currentIdentity: snapshot.execution_preflight_identity, preflightSha256: rawSha256,
        originSequence: origin.sequence, currentPreflightSequence: snapshot.preflight_sequence,
        entries: snapshot.execution_preflight_lineage });
}

interface NativeCaseObligationOptions extends ReviewedSemanticBindingOptions {
    sources: readonly TrustBoundarySourceEvidence[];
    inspection?: ValidationEvidenceInspection;
    preserveSemanticBinding?: boolean;
    onUnavailable?: (index: number, failure: string | null) => QualityValidationObligation;
}

/** A new capture has its own authenticated start, even for the same path and source. */
export function canRetainNativeReport(previous: ValidationReportEvidenceBinding | undefined,
    current: ValidationReportEvidenceBinding | undefined): boolean {
    return !current || (!!previous && validationDigest(previous) === validationDigest(current));
}

/** Evidence events of the task, newest first, and those of them that count as attempts of the current execution. */
function readNativeCaseEvents(taskId: string, absoluteTimelinePath: string, timelineBytes: Buffer, snapshot: ValidationEventSnapshot,
    proof: NativeExecutionProof): { events: NativeCaseTimelineEvent[]; attempts: NativeCaseTimelineEvent[] } {
    const captured = readInvocationVerifiedEventIndex(absoluteTimelinePath, taskId);
    // Preserve validation's whitespace-row rejection on the native fallback. Successful captures
    // share the original verified records, selecting only the evidence this reader actually uses.
    const indexed = captured && readTaskTimelineValidationJsonLinesCompatible(absoluteTimelinePath) ? captured : null;
    const events: NativeCaseTimelineEvent[] = indexed
        ? selectVerifiedEvents(indexed, ['INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_STARTED',
            'TEST_FIRST_EXPECTED_FAILURE_RECORDED', 'REVIEW_RECORDED']).slice().reverse() as unknown as NativeCaseTimelineEvent[]
        : timelineBytes.toString('utf8').split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as NativeCaseTimelineEvent).reverse();
    // Ordinary native lineage reads only the current execution epoch (plus late-completion starts);
    // a carried policy adoption keeps its own historical window over the complete selection.
    const attemptPool: readonly NativeCaseTimelineEvent[] = proof.carried_task_mode_sequence === undefined
        ? [...currentNativeAttemptEvents(snapshot)].reverse() : events;
    const attempts = attemptPool.filter(event => {
        countNextStepWork('visit:native_case_attempt_candidate');
        return ['INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_STARTED', 'TEST_FIRST_EXPECTED_FAILURE_RECORDED'].includes(event.event_type)
        && event.task_id === taskId && event.details?.command_source !== 'typecheck'
        // A carried adoption keeps its own boundary; otherwise an equivalent preflight lineage stays current.
        && (proof.carried_task_mode_sequence !== undefined || attemptBelongsToCurrentLineage(snapshot, event))
        && Number(event.integrity?.task_sequence) > (proof.carried_task_mode_sequence ?? proof.latest_task_mode_sequence ?? Infinity);
    });
    return { events, attempts };
}

function missingExecutionError(taskId: string, proof: NativeExecutionProof,
    events: readonly NativeCaseTimelineEvent[]): NativeCaseExecutionUnavailableError {
    const boundary = proof.carried_task_mode_sequence ?? proof.latest_task_mode_sequence;
    const hasCurrentAttempt = boundary != null && events.some(event =>
        ['INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_STARTED'].includes(event.event_type)
        && event.task_id === taskId && event.integrity?.task_sequence > boundary);
    // An older adoption has no carry authority. Its historical runs stay stale, while an unattempted
    // current check remains executable PENDING work rather than rejected current evidence.
    return new NativeCaseExecutionUnavailableError(boundary != null && !hasCurrentAttempt ? [] : proof.warnings);
}

/** Binds the execution to its captured start, its source identity and this case; an execution without a selection names only the file. */
function assertNativeSelection(repoRoot: string, attempts: readonly NativeCaseTimelineEvent[], entry: NativeIntermediateExecutionEntry,
    source: TrustBoundarySourceEvidence, validateCaseIdentifier: (selection?: IntermediateSelection) => void): void {
    if (!entry.selected_case_binding) {
        validateCaseIdentifier();
        return;
    }
    assertCurrentIntermediateSelection(repoRoot, entry.selected_case_binding, [source.source_identity.path]);
    const start = attempts.find(event => event.event_type === 'INTERMEDIATE_COMMAND_STARTED'
        && event.details.execution_id === entry.execution_id
        && Number(event.integrity?.task_sequence) < entry.event_task_sequence);
    const run = attempts.find(event => event.integrity?.task_sequence === entry.event_task_sequence);
    if (!start || start.details.command !== entry.command
        || start.details.artifact_path !== run?.details.artifact_path
        || validationDigest(start.details.selected_case_selection) !== validationDigest(entry.selected_case_binding.before)
        || validationDigest(start.details.report_evidence ?? null) !== validationDigest(entry.report_evidence ?? null)
        || !selectionMatchesCase(entry.selected_case_binding.before, source.source_identity.path, source.case_id)
        || !entry.selected_case_binding.before.sources.some(identity => validationDigest(identity) === validationDigest(source.source_identity)))
        throw new NativeCaseExecutionUnavailableError(['Selected execution source/start binding is missing or foreign.']);
    validateCaseIdentifier(entry.selected_case_binding.before);
}

function loadReviewedBindings(options: ReviewedSemanticBindingOptions, events: readonly NativeCaseTimelineEvent[]) {
    const reviewTypes = [...new Set(events.filter(event => event.event_type === 'REVIEW_RECORDED')
        .map(event => String(event.details?.review_type ?? '')).filter(Boolean))];
    const preflight = JSON.parse(readValidationFile(options.repoRoot,
        path.relative(options.repoRoot, options.preflightPath).replace(/\\/gu, '/')).bytes.toString('utf8'));
    return readReviewedSemanticBindings(options, reviewTypes,
        String(preflight.effective_review_snapshot?.inputs?.task_intent ?? preflight.task_intent ?? ''));
}

/** The reviewed record must still be intact; it is kept when a current rerun adds no new evidence. */
function canRetainReviewedExecution(options: ReviewedSemanticBindingOptions, execution: NativeCaseExecution,
    latest: NativeIntermediateExecutionEntry, validateCaseIdentifier: (selection?: IntermediateSelection) => void): boolean {
    const retained = readValidationFile(options.repoRoot, path.relative(options.repoRoot,
        path.resolve(options.repoRoot, execution.record_path)).replace(/\\/gu, '/'), MAX_CONTROL_BYTES);
    if (retained.identity.sha256 !== execution.record_sha256)
        throw new Error('Retained reviewed execution record changed.');
    const reviewedOutput = retainedNativeCaseOutput(options.repoRoot, execution);
    const record = JSON.parse(retained.bytes.toString('utf8')) as Record<string, unknown>;
    if (record.selected_case_binding !== undefined) {
        assertCurrentIntermediateSelection(options.repoRoot, record.selected_case_binding, []);
        const outputs = new Set(execution.report_evidence?.declarations.map(report => intermediateSourcePathKey(report.path)) ?? []);
        assertCurrentIntermediateSelection(options.repoRoot, record.selected_case_binding,
            record.selected_case_binding.before.sources.filter(input => !outputs.has(intermediateSourcePathKey(input.path))).map(input => input.path));
        validateCaseIdentifier(record.selected_case_binding.before);
    } else {
        validateCaseIdentifier();
    }
    // A focused capture can supply evidence missing from the previously reviewed attempt.
    return canRetainNativeReport(execution.report_evidence, latest.report_evidence)
        && (execution.scope_content_sha256 === options.scopeContentSha256
        || withoutElapsedTimes(reviewedOutput.text) === withoutElapsedTimes(retainedNativeCaseOutput(options.repoRoot, {
            ...execution, output_path: latest.output_artifact_path, output_sha256: latest.output_artifact_sha256,
            output_size_bytes: latest.output_artifact_size_bytes, output_encoding: latest.output_encoding ?? 'utf8',
            report_evidence: latest.report_evidence
        }).text));
}

function buildNativeCaseObligation(options: ReviewedSemanticBindingOptions, source: TrustBoundarySourceEvidence,
    selected: NativeIntermediateExecutionEntry, latestTaskModeSequence: number | null): QualityValidationObligation {
    const execution: NativeCaseExecution = { record_path: selected.artifact_path, record_sha256: selected.artifact_sha256,
        output_path: selected.output_artifact_path, output_sha256: selected.output_artifact_sha256,
        output_size_bytes: selected.output_artifact_size_bytes, output_encoding: selected.output_encoding ?? 'utf8',
        ...(selected.report_evidence ? { report_evidence: selected.report_evidence } : {}),
        event_task_sequence: selected.event_task_sequence, scope_content_sha256: options.scopeContentSha256 };
    // Retain the original obligation/coverage binding when the authenticated execution was carried.
    const bindingPreflight = selected.event_task_sequence <= (latestTaskModeSequence ?? -1)
        ? selected.preflight_sha256! : options.preflightSha256;
    const binding = { task_id: options.taskId, preflight_sha256: bindingPreflight,
        source_identity: source.source_identity, case_id: source.case_id, case_execution: execution };
    return { id: validationDigest(binding), recipe_id: 'native-task-command', target_id: source.case_id,
        selector: source.case_id, source_identity: source.source_identity, snapshot_sha256: bindingPreflight,
        execution: 'OBSERVED' as const, attempt_id: selected.artifact_sha256, result_status: 'UNRESOLVED',
        result_sha256: null, case_execution: { ...execution } };
}

function readCaseExecutionContext(options: NativeCaseObligationOptions) {
    const timelinePath = validationPaths(options.repoRoot, options.taskId).timeline;
    const timeline = readValidationFile(options.repoRoot, timelinePath, MAX_CONTROL_BYTES);
    const snapshot = readImmutableValidationEventSnapshot(options.repoRoot, options.taskId, options.inspection);
    if (snapshot.timeline_sha256 !== timeline.identity.sha256 || snapshot.preflight_sha256 !== options.preflightSha256)
        throw new Error('Native case canonical context changed during projection.');
    const root = path.join(options.repoRoot, path.dirname(timelinePath));
    const proof = readTaskOwnedIntermediateExecutionEvidence({ repoRoot: options.repoRoot, taskId: options.taskId,
        reviewsRoot: path.join(root, '../reviews'), eventsRoot: root, inspection: options.inspection,
        expectedPreflightPath: options.preflightPath, expectedPreflightSha256: options.preflightSha256,
        expectedScopeContentSha256: options.scopeContentSha256, maxTimelineBytes: MAX_CONTROL_BYTES,
        maxTimelineEvents: 10_000, maxEntries: MAX_BOUNDARY_SOURCE_REFERENCES,
        maxIntermediateCandidatesScanned: 1024 });
    const absoluteTimelinePath = path.resolve(options.repoRoot, timelinePath);
    const { events, attempts } = readNativeCaseEvents(options.taskId, absoluteTimelinePath, timeline.bytes, snapshot, proof);
    // A first batch may contain only failures. Project its attempts per case for the checklist.
    if (!proof.entries.length && (!options.onUnavailable || !attempts.length))
        throw missingExecutionError(options.taskId, proof, events);
    return { timelinePath, timeline, proof, events, attempts };
}

export function readNativeCaseObligations(options: NativeCaseObligationOptions): QualityValidationObligation[] {
    if (!options.sources.length) return [];
    const { timelinePath, timeline, proof, events, attempts } = readCaseExecutionContext(options);
    const { sources, violations } = readBoundarySources({ repoRoot: options.repoRoot,
        references: options.sources.map(source => ({ filePath: source.source_identity.path, caseId: source.case_id })),
        expectedSources: [...new Map(options.sources.map(source => [source.source_identity.path, source.source_identity])).values()] });
    if (violations.length) throw new Error(violations.join(' '));
    let reviewedBindings: ReturnType<typeof readReviewedSemanticBindings> | undefined;
    const knownCases = options.sources.map(item => ({ source: item.source_identity.path, case_id: item.case_id }));
    const provenPasses = new Map(proof.entries.flatMap(entry => entry.execution_id
        ? [[entry.execution_id, filteredNodeTitles(options.repoRoot, entry)] as const] : []));
    const obligations = options.sources.map((reference, index) => {
        const file = reference.source_identity.path;
        const { identity, text } = sources.get(file)!;
        const source = { ...reference, source_identity: identity };
        const tokenMatches = containsCaseIdentifier(text, source.case_id);
        const validateCaseIdentifier = (selection?: IntermediateSelection) => {
            if (tokenMatches) return;
            const claim = selection?.cases.find(item => item.source === file && item.case_id === source.case_id);
            throw new NativeCaseExecutionUnavailableError([caseSourceCorrection(file, source.case_id, claim?.selector)]);
        };
        const selectsCase = (selection: IntermediateSelection, command: unknown, id: unknown) => selectionMatchesCase(selection, file, source.case_id)
            && !omitsNamedCase(selection, command, file, source.case_id, knownCases, provenPasses.get(String(id)));
        // An authenticated PASS whose own selection did not bind this source/case neither proves nor refutes it,
        // even when its command bound the case elsewhere. Failed, cancelled and unfinished runs still supersede.
        const matchingAttempts = attempts.filter(event => {
            const binding = event.details?.selected_case_binding;
            const selection = event.details?.selected_case_selection ?? (isPlainRecord(binding) ? binding.before : undefined);
            return !isIntermediateSelection(selection) || selectsCase(selection, event.details?.command, event.details?.execution_id)
                || !provenPasses.has(String(event.details?.execution_id));
        });
        const latestRun = latestMatchingIntermediateAttempt(matchingAttempts, source.source_identity.path, source.case_id);
        const latest = proof.entries.find(entry => entry.command_source !== 'typecheck'
            && entry.event_task_sequence === latestRun?.integrity?.task_sequence);
        if (!latestRun || !latest) {
            const seq = latestRun?.integrity?.task_sequence;
            const detail = seq == null ? null : proof.warnings.find(message => message.includes(`seq=${seq} `));
            const failure = `The latest matching command for ${file} / ${source.case_id} is not an authenticated successful execution.`
                + (detail ? ` ${detail}` : '');
            if (options.onUnavailable) return options.onUnavailable(index, latestRun ? failure : null);
            throw new NativeCaseExecutionUnavailableError([failure]);
        }
        assertNativeSelection(options.repoRoot, attempts, latest, source, validateCaseIdentifier);
        if (options.preserveSemanticBinding && reviewedBindings === undefined) reviewedBindings = loadReviewedBindings(options, events);
        const reviewed = reviewedBindings?.bindings.find(binding => binding.target_id === source.case_id
            && validationDigest(binding.source_identity) === validationDigest(source.source_identity)
            && (binding.case_execution?.scope_content_sha256 === options.scopeContentSha256
                || reviewedBindings?.preservesDocuments && events.some(event =>
                    event.integrity?.task_sequence === binding.case_execution?.event_task_sequence
                    && event.details.command === latest.command && event.details.command_source === latest.command_source)));
        if (reviewed?.case_execution && canRetainReviewedExecution(options, reviewed.case_execution, latest, validateCaseIdentifier))
            return structuredClone(reviewed);
        // A successful rerun proves current execution, but does not invalidate an independent review
        // of the same unchanged source/case. Keep its retained semantic evidence, after checking latest.
        const anchor = options.preserveSemanticBinding && proof.carried_preflight_sha256
            ? proof.entries.find(entry => entry.preflight_sha256 === proof.carried_preflight_sha256
                && entry.command === latest.command && entry.command_source === latest.command_source
                && (!entry.selected_case_binding || selectsCase(entry.selected_case_binding.before, entry.command, entry.execution_id))) : undefined;
        const selected = anchor && canRetainNativeReport(anchor.report_evidence, latest.report_evidence) ? anchor : latest;
        assertNativeSelection(options.repoRoot, attempts, selected, source, validateCaseIdentifier);
        return buildNativeCaseObligation(options, source, selected, proof.latest_task_mode_sequence);
    });
    if (new Set(obligations.map(item => item.id)).size !== obligations.length)
        throw new Error('Native case source references are ambiguous.');
    if (readValidationFile(options.repoRoot, timelinePath, MAX_CONTROL_BYTES).identity.sha256 !== timeline.identity.sha256)
        throw new Error('Native case timeline changed during projection.');
    const preflightRelative = path.relative(path.resolve(options.repoRoot),
        path.resolve(options.repoRoot, options.preflightPath)).replace(/\\/gu, '/');
    if (readValidationFile(options.repoRoot, preflightRelative, MAX_CONTROL_BYTES).identity.sha256 !== options.preflightSha256)
        throw new Error('Native case preflight changed during projection.');
    return obligations;
}
