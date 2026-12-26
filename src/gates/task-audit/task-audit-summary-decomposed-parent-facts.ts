import * as path from 'node:path';
import { isTaskQueueDecomposedStatus, isTaskQueueDoneStatus } from '../../core/active-task-state';
import { assertTransactionPath, MAX_TRANSACTION_FILE_BYTES, readTransactionBytes } from '../../core/file-transaction-journal';
import { readInvocationFileContent, readInvocationPathObservation } from '../../core/invocation-file-observation';
import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isPlainRecord } from '../../core/records';
import { parseTaskQueueEntriesFromContent } from '../../core/task-queue-read';
import { resolveFullSuiteValidationRequirementForOrderedTaskEvents } from '../../gate-runtime/lifecycle-event-types';
import { assertValidTaskId, inspectTaskEventFile, readTaskTimelineJsonlEntries, withTaskTimelineReadSnapshot } from '../../gate-runtime/task-events';
import { readTaskTimelineNavigationQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { assertTaskTimelineReadSnapshotCurrent, captureTaskTimelineReadSnapshotSha256 } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import { extractExplicitLinkedChildTaskIds } from '../next-step/next-step-task-queue';
import { PROJECT_MEMORY_IMPACT_BLOCKED_EVENT } from '../project-memory-impact';
import { getStrictDecompositionDecisionEvidence } from '../task-mode/strict-decomposition-decision';
import { deriveDecomposedParentAuditRequirements } from './task-audit-summary-decomposed-parent';
import { mergeNativeChildSources, readNativeChildSourceAcceptance, type NativeChildSourceAcceptance } from './task-audit-summary-decomposed-parent-proofs';
import { BASE_LIFECYCLE_GATES } from './task-audit-summary-lifecycle-gates';
import type { TaskAuditEvent } from './task-audit-summary-ordered-events';
import type { DecomposedParentAuditFacts, DecomposedParentAuditRequirements, ParentAuditEventReference } from './task-audit-summary-types';

export interface NativeDecomposedParentFacts {
    facts: DecomposedParentAuditFacts;
    requirements: DecomposedParentAuditRequirements;
    childSources: NativeChildSourceAcceptance[];
}

function readNativeParentInput(root: string, file: string): Buffer {
    const bytes = readTransactionBytes(root, file);
    if (!bytes) throw new Error('Native parent input is missing.');
    return bytes;
}

interface NativeParentQueueScope {
    captured: boolean;
    bytes: Buffer | null;
}

// Parent qualification is synchronous. Nested audits share the same initial
// canonical queue, and its checkpoints always use the live transaction reader.
const nativeParentQueueScopes = new Map<string, NativeParentQueueScope>();

export function withNativeParentQueueReadScope<T>(repoRoot: string, read: () => T): T {
    const root = path.resolve(repoRoot);
    if (nativeParentQueueScopes.has(root)) return read();
    nativeParentQueueScopes.set(root, { captured: false, bytes: null });
    try { return read(); }
    finally { nativeParentQueueScopes.delete(root); }
}

/** Initial parent evidence shares invocation bytes; qualification checkpoints stay live. */
export function readNativeParentArtifactInput(root: string, file: string): Buffer | null {
    const observed = readInvocationPathObservation(file);
    if (!observed) return readTransactionBytes(root, file);
    // Keep the transaction reader's no-link, regular-file, link-count and size
    // rules even when the invocation already holds descriptor-verified bytes.
    assertTransactionPath(root, file);
    if ('error' in observed.stat) {
        const error = observed.stat.error as NodeJS.ErrnoException;
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
    const stat = observed.stat.value;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_TRANSACTION_FILE_BYTES) {
        throw new Error('Invalid or oversized transaction file.');
    }
    return readInvocationFileContent(file, MAX_TRANSACTION_FILE_BYTES)!.copyBytes();
}

export function readNativeParentQueueInput(repoRoot: string): Buffer | null {
    const root = path.resolve(repoRoot), scope = nativeParentQueueScopes.get(root);
    const file = path.join(root, TASK_QUEUE_FILENAME);
    if (!scope) return readNativeParentArtifactInput(root, file);
    if (!scope.captured) {
        scope.bytes = readNativeParentArtifactInput(root, file);
        scope.captured = true;
    }
    return scope.bytes === null ? null : Buffer.from(scope.bytes);
}

export function assertNativeParentQueueCurrent(repoRoot: string): void {
    const root = path.resolve(repoRoot), scope = nativeParentQueueScopes.get(root);
    if (!scope?.captured) return;
    const current = readTransactionBytes(root, path.join(root, TASK_QUEUE_FILENAME));
    if (scope.bytes === null ? current !== null : current === null || !current.equals(scope.bytes)) {
        throw new Error('Original parent inputs changed during qualification.');
    }
}

function nativeParentReference(event: TaskAuditEvent | undefined, taskId: string): ParentAuditEventReference | null {
    if (!event || event.schema_version !== 2 || event.event_source !== 'task-events'
        || event.task_id !== taskId || !isPlainRecord(event.integrity)) return null;
    const sequence = event.integrity.task_sequence, sha256 = event.integrity.event_sha256;
    return Number.isSafeInteger(sequence) && Number(sequence) > 0
        && typeof sha256 === 'string' && /^[a-f0-9]{64}$/u.test(sha256)
        ? { taskId, sequence: Number(sequence), sha256 } : null;
}

/** Read-only selection: requirements and child source facts never grant parent acceptance. */
export function readNativeDecomposedParentFacts(repoRoot: string, taskId: string,
    observeChildSources?: (childTaskId: string) => readonly NativeChildSourceAcceptance[]
): NativeDecomposedParentFacts | null {
    const root = path.resolve(repoRoot), id = assertValidTaskId(taskId);
    const queuePath = path.join(root, TASK_QUEUE_FILENAME), queueBytes = readNativeParentQueueInput(root);
    if (!queueBytes) throw new Error('Native parent input is missing.');
    const entries = parseTaskQueueEntriesFromContent(queueBytes.toString('utf8')), parent = entries.get(id);
    if (!parent) throw new Error('Native parent task is missing from the canonical queue.');
    const children = extractExplicitLinkedChildTaskIds(parent.notes, entries.keys(), id);
    const eventsRoot = joinOrchestratorPath(root, 'runtime/task-events'), timeline = path.join(eventsRoot, id + '.jsonl');
    return withTaskTimelineReadSnapshot(eventsRoot, id, () => {
        // Preserve canonical queue read/parse, parent existence and explicit-child extraction above.
        // A verified marker absence only skips the history scans for this ordinary leaf.
        const query = readTaskTimelineNavigationQuery(timeline, id);
        if (query && !query.hasParentMarker && !isTaskQueueDecomposedStatus(parent.status)) return null;
        const events = readTaskTimelineJsonlEntries(timeline).map(entry => (countNextStepWork('visit:task-audit-summary-lifecycle:582'), entry.record)).filter(isPlainRecord);
        const decomposition = countNextStepArrayCopy('visit:task-audit-summary-lifecycle:copy:594', countNextStepArrayCopy('visit:task-audit-summary-lifecycle:copy:594', [...events]).reverse()).find(event => (countNextStepWork('visit:task-audit-summary-lifecycle:583'), event.event_type === 'STRICT_DECOMPOSITION_DECISION_RECORDED'));
        const completion = countNextStepArrayCopy('visit:task-audit-summary-lifecycle:copy:595', countNextStepArrayCopy('visit:task-audit-summary-lifecycle:copy:595', [...events]).reverse()).find(event => (countNextStepWork('visit:task-audit-summary-lifecycle:584'), event.event_type === 'DECOMPOSED_PARENT_COMPLETED'));
        const hasSplit = events.some(event => (countNextStepWork('visit:task-audit-summary-lifecycle:585'), event.event_type === 'STRICT_DECOMPOSITION_DECISION_RECORDED'
            && isPlainRecord(event.details) && event.details.decision === 'split-required'));
        const inspection = inspectTaskEventFile(timeline, id);
        const nativeTimelineIntact = ['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspection.status) && inspection.violations.length === 0;
        const ordinaryTimeline = nativeTimelineIntact || ['MISSING', 'EMPTY', 'LEGACY_ONLY'].includes(inspection.status);
        if (!hasSplit && !completion && !isTaskQueueDecomposedStatus(parent.status) && ordinaryTimeline) return null;
        const failedGates = new Map(BASE_LIFECYCLE_GATES.flatMap(gate => gate.fail_events.map(type => (countNextStepWork('visit:task-audit-summary-lifecycle:591'), [type, gate.gate] as const))));
        failedGates.set('FULL_SUITE_VALIDATION_FAILED', 'full-suite-validation');
        failedGates.set(PROJECT_MEMORY_IMPACT_BLOCKED_EVENT, 'project-memory-impact');
        const facts: DecomposedParentAuditFacts = {
            taskId: id, taskStatus: parent.status, childTaskIds: children,
            completedChildTaskIds: children.filter(child => (countNextStepWork('visit:task-audit-summary-lifecycle:596'), isTaskQueueDoneStatus(entries.get(child)?.status ?? null))),
            childGraphComplete: false, decomposition: nativeParentReference(decomposition, id),
            completion: nativeParentReference(completion, id),
            historicalFailures: countNextStepArrayCopy('visit:task-audit-summary-lifecycle:copy:610', [...new Set(events.filter(event => (countNextStepWork('visit:task-audit-summary-lifecycle:599'), event.outcome === 'FAIL'))
                .map(event => (countNextStepWork('visit:task-audit-summary-lifecycle:599'), failedGates.get(String(event.event_type)) || String(event.event_type))))]),
            fullSuiteRequired: events.some(event => (countNextStepWork('visit:task-audit-summary-lifecycle:601'), ['FULL_SUITE_VALIDATION_PASSED', 'FULL_SUITE_VALIDATION_WARNED', 'FULL_SUITE_VALIDATION_FAILED'].includes(String(event.event_type))))
                || resolveFullSuiteValidationRequirementForOrderedTaskEvents(events.map(event => (countNextStepWork('visit:task-audit-summary-lifecycle:602'), String(event.event_type))), true).required,
            projectMemoryRequired: null
        };
        const result: NativeDecomposedParentFacts = { facts, requirements: deriveDecomposedParentAuditRequirements(facts), childSources: [] };
        try {
            const snapshot = captureTaskTimelineReadSnapshotSha256(timeline);
            if (!nativeTimelineIntact) {
                throw new Error('Native parent timeline is not intact.');
            }
            const artifactPath = joinOrchestratorPath(root, 'runtime/reviews/' + id + '-strict-decomposition-decision.json');
            const artifactBytes = readNativeParentInput(root, artifactPath);
            const decision = getStrictDecompositionDecisionEvidence(root, id, artifactPath, '', parent.profile || '');
            const details = decomposition?.details, done = completion?.details;
            const proposed = decision.proposed_child_task_ids;
            if (decision.evidence_status !== 'PASS' || decision.decision !== 'split-required'
                || !facts.decomposition || !facts.completion || facts.completion.sequence <= facts.decomposition.sequence
                || !isPlainRecord(details) || !isPlainRecord(done)
                || path.resolve(root, String(details.artifact_path)) !== path.resolve(artifactPath)
                || details.decision !== decision.decision || details.task_profile !== decision.task_profile
                || details.task_summary_sha256 !== decision.task_summary_sha256
                || details.work_package_contract_sha256 !== decision.work_package_contract_sha256
                || JSON.stringify(details.proposed_child_task_ids) !== JSON.stringify(proposed)
                || proposed.length !== children.length || children.some(child => (countNextStepWork('visit:task-audit-summary-lifecycle:624'), !proposed.includes(child)))
                || !['INFO', 'PASS'].includes(String(completion?.outcome)) || !['INFO', 'PASS'].includes(String(decomposition?.outcome))
                || done.previous_status !== 'DECOMPOSED' || done.new_status !== 'DONE' || done.reason !== 'explicit_children_done') {
                throw new Error('Native decomposition, completion and explicit child graph do not match.');
            }
            const laterEntry = events.some(event => (countNextStepWork('visit:task-audit-summary-lifecycle:629'), ['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type))
                && Number(isPlainRecord(event.integrity) ? event.integrity.task_sequence : 0) > facts.completion!.sequence));
            if (laterEntry) throw new Error('Native parent completion is stale for its current cycle.');
            facts.childGraphComplete = children.every(child => (countNextStepWork('visit:task-audit-summary-lifecycle:632'), entries.has(child) && isTaskQueueDoneStatus(entries.get(child)?.status ?? null)));
            result.requirements = deriveDecomposedParentAuditRequirements(facts);
            if (result.requirements.status !== 'REQUIRES_PROOF') return result;
            result.childSources = mergeNativeChildSources(children.map(child => (countNextStepWork('visit:task-audit-summary-lifecycle:635'), observeChildSources
                ? observeChildSources(child) : [readNativeChildSourceAcceptance(root, child)])));
            if (!readNativeParentInput(root, artifactPath).equals(artifactBytes)
                || !readNativeParentInput(root, queuePath).equals(queueBytes)) throw new Error('Canonical parent inputs changed during selection.');
            assertTaskTimelineReadSnapshotCurrent(timeline, snapshot);
        } catch (error: unknown) {
            result.requirements.status = 'BLOCKED';
            result.requirements.violations.push(error instanceof Error ? error.message : String(error));
        }
        return result;
    });
}
