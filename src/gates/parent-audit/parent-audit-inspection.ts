import { isTaskQueueActiveStatus, isTaskQueueDoneStatus } from '../../core/active-task-state';
import { assertFullSuiteRepairParentWipPreserved } from './parent-audit-full-suite-wip';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { withTaskTimelineReadSnapshot } from '../../gate-runtime/task-events';
import { captureTaskTimelineReadSnapshotSha256, assertTaskTimelineReadSnapshotCurrent } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import { isDeepStrictEqual } from 'node:util';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { extractExplicitLinkedChildTaskIds } from '../next-step/next-step-task-queue';
import { inspectCompletionGateFinalizationLock } from '../locks/finalization-lock';
import { readReadyFinalReportSummary } from '../next-step/next-step-closeout-status-readers';
import { buildTaskAuditSummary } from '../task-audit/task-audit-summary-reader';
import { buildPostDoneWorkspaceDriftBlocker } from '../task-audit/task-audit-summary-drift';
import { readParentAuditProofRecord } from '../task-audit/task-audit-summary-decomposed-parent-proofs';
import { parentRecordDigest, readParentEvents } from './parent-audit-auth';
import { parentEventHash, readParentCompletionContract, readParentCompletionContractSnapshot, readParentQueue, readParentRecordedReview, requiresParentCompletionContract } from './parent-audit-contract';
import { readAcceptedParentAuditResult, readParentValidations } from './parent-audit-evidence';
import { readParentAuditFollowUp } from './parent-audit-follow-up';
import type { ParentAuditReads, ParentCompletionContract } from './parent-audit-types';
import { mergeNativeChildSources } from '../task-audit/task-audit-summary-decomposed-parent-proofs';
import type { ParentCompletionInspection } from './parent-audit-types';
import type { NativeParentObligationProofs } from '../task-audit/task-audit-summary-parent-obligation-proofs';
import type { ParentAuditEventReference, DecomposedParentRequiredProof } from '../task-audit/task-audit-summary-types';

export interface NativeParentProof {
    childCompletions: ParentAuditEventReference[];
    childCompletionScope: string[];
    nativeParentPublication: ParentAuditEventReference | null;
    nativeStatusPublished: boolean;
}
export type ParentInspection = ParentCompletionInspection & Partial<NativeParentProof> & { sourceParentPublication?: ParentAuditEventReference };
export type ParentAutoCloseInspection = Pick<ParentInspection, 'ready' | 'violations' | 'sourceParentPublication'> & Partial<NativeParentProof>;
export interface NativeAutoCloseContext { finalizingChildId?: string; requireChildCompletion?: boolean; sourceOnly?: boolean; }
export type ParentInspectionContext = NativeAutoCloseContext & { acceptedSiblingWorktreePaths?: ReadonlySet<string> };
type ParentGitSource = ReturnType<ParentAuditReads['graph']['captureParentSource']>;

const inspecting = new Set<string>();

function completionLockIdentity(lock: ReturnType<typeof inspectCompletionGateFinalizationLock>) {
    return lock ? [lock.active, lock.stale, lock.owner_metadata_status, lock.owner_alive,
        lock.owner_pid, lock.owner_hostname, lock.owner_created_at_utc] : null;
}

/** Observe existing task audit and current native completion without treating either as Git SOURCE. */
function readNativeChildCompletion(reads: ParentAuditReads, root: string, taskId: string, finalizingChildId?: string) {
    const reviewsRoot = joinOrchestratorPath(root, 'runtime/reviews');
    const eventsRoot = joinOrchestratorPath(root, 'runtime/task-events');
    const finalCloseoutPath = joinOrchestratorPath(root, `runtime/reviews/${taskId}-final-closeout.json`);
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
        const timeline = joinOrchestratorPath(root, `runtime/task-events/${taskId}.jsonl`);
        const digest = captureTaskTimelineReadSnapshotSha256(timeline);
        const queue = readParentQueue(root);
        if (!isTaskQueueDoneStatus(queue.entries.get(taskId)?.status ?? null)) throw new Error('Child has not completed: ' + taskId);
        const getLock = () => inspectCompletionGateFinalizationLock(reviewsRoot, taskId);
        const lock = getLock();
        const ownFinalization = finalizingChildId === taskId && lock?.active === true && !lock.stale
            && lock.owner_metadata_status === 'ok' && lock.owner_alive === true
            && lock.owner_pid === process.pid && lock.owner_hostname?.toLowerCase() === hostname().toLowerCase();
        if (lock && (lock.active || lock.stale) && !ownFinalization) throw new Error('Child completion finalization is unresolved: ' + taskId);
        const events = readParentEvents(root, taskId);
        const completed = events.filter(event => event.event_type === 'COMPLETION_GATE_PASSED').at(-1);
        const sha256 = parentEventHash(completed);
        const sequence = isPlainRecord(completed?.integrity) ? Number(completed.integrity.task_sequence) : -1;
        if (!sha256 || !Number.isSafeInteger(sequence) || sequence < 0 || completed?.task_id !== taskId
            || completed.schema_version !== 2 || completed.actor !== 'gate' || completed.outcome !== 'PASS') {
            throw new Error('Child has no authenticated native completion: ' + taskId);
        }
        assertCompletionPublicationNotRevoked(events, completed, 'Child');
        const audit = buildTaskAuditSummary({ repoRoot: root, taskId, eventsRoot, reviewsRoot, ignoreActiveCompletionFinalizationLock: ownFinalization }, reads);
        const grouped = isPlainRecord(completed.details) && completed.details.grouped_follow_up_closeout === true;
        const cleanAudit = audit.status === 'PASS' && !audit.blockers.length;
        const potentialSiblingDrift = audit.status === 'BLOCKED' && audit.blockers.length > 0
            && audit.blockers.every(blocker => blocker.gate === 'post-done-drift');
        if (audit.task_id !== taskId || audit.point_in_time_snapshot.status !== 'STABLE'
            || !audit.gates.some(gate => gate.gate === 'completion-gate' && gate.status === 'PASS')
            || (!cleanAudit && !potentialSiblingDrift)
            || !readReadyFinalReportSummary(root, reviewsRoot, taskId, audit, eventsRoot, grouped ? sha256 : undefined, !cleanAudit)) {
            throw new Error('Child has no current, audited native closeout: ' + taskId);
        }

        const assertCurrent = () => withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
            if (!queue.bytes.equals(readParentQueue(root).bytes)
                || !isDeepStrictEqual(completionLockIdentity(getLock()), completionLockIdentity(lock))) {
                throw new Error('Child completion authority changed during qualification: ' + taskId);
            }
            assertTaskTimelineReadSnapshotCurrent(timeline, digest);
        });
        assertCurrent();
        const binding: ParentAuditEventReference = { taskId, sequence, sha256 };
        const preflightPath = joinOrchestratorPath(root, `runtime/reviews/${taskId}-preflight.json`);
        return {
            binding,
            assertCurrent,
            auditedFiles: audit.changed_files,
            validateSiblingDrift(allowedFiles: string[]) {
                if (cleanAudit) return;
                // The ready report and its cycle are verified above. Only the other
                // accepted children can account for changes outside this child's files.
                const hash = audit.final_closeout.cycle_binding?.preflight_sha256;
                const preflight = hash && readParentAuditProofRecord(root, preflightPath, hash);
                if (!preflight || preflight.task_id !== taskId || !Array.isArray(preflight.changed_files)) {
                    throw new Error('Child closeout scope is not authenticated: ' + taskId);
                }
                const blocker = buildPostDoneWorkspaceDriftBlocker(root, audit.changed_files, preflight.changed_files,
                    preflight, finalCloseoutPath, undefined, undefined, allowedFiles);
                if (blocker) throw new Error(taskId + ': ' + blocker.reason);
                assertCurrent();
            }
        };
    });
}

function readParentCompletionReference(taskId: string, event: Record<string, unknown>): ParentAuditEventReference | null {
    const sha256 = parentEventHash(event);
    const sequence = isPlainRecord(event.integrity) ? Number(event.integrity.task_sequence) : -1;
    if (!sha256 || !Number.isSafeInteger(sequence) || sequence < 0 || event.task_id !== taskId
        || event.schema_version !== 2 || event.actor !== 'orchestrator' || event.outcome !== 'INFO'
        || !isPlainRecord(event.details) || event.details.new_status !== 'DONE'
        || !['explicit_children_done', 'restored_full_suite_parent_accepted'].includes(String(event.details.reason))) {
        return null;
    }
    return { taskId, sequence, sha256 };
}

function parentCompletionReference(taskId: string, event: Record<string, unknown>): ParentAuditEventReference {
    const reference = readParentCompletionReference(taskId, event);
    if (!reference) throw new Error('Parent has invalid native completion publication: ' + taskId);
    return reference;
}

function nativeParentReceipt(taskId: string, event: Record<string, unknown> | undefined): ParentAuditEventReference | null {
    if (!isPlainRecord(event?.details) || event.details.native_child_completions === undefined) return null;
    if (!Array.isArray(event.details.native_child_completions)) throw new Error('Parent has invalid native child completion references: ' + taskId);
    return parentCompletionReference(taskId, event);
}

function disjointSiblingPaths(allowed: ReadonlySet<string> | undefined,
    childSources: ParentCompletionInspection['childSources']): ReadonlySet<string> | undefined {
    if (!allowed?.size) return undefined;
    const normalize = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
    const sourceFiles = new Set<string>();
    for (const source of childSources) {
        const audit = source.postCommitAudit ?? source.noOpAcceptanceAudit;
        const closeout = isPlainRecord(audit?.final_closeout) ? audit.final_closeout : null;
        const summary = isPlainRecord(closeout?.implementation_summary) ? closeout.implementation_summary : null;
        const files = audit?.changed_files ?? summary?.changed_files;
        if (!Array.isArray(files) || files.some(value => typeof value !== 'string')) return undefined;
        for (const file of files) sourceFiles.add(normalize(file));
    }
    return new Set([...allowed].filter(file => !sourceFiles.has(normalize(file))));
}

export function assertCompletionPublicationNotRevoked(events: readonly Record<string, unknown>[],
    completion: Record<string, unknown>, subject: 'Child' | 'Parent'): void {
    // A changed queue display is recoverable; a later canonical revocation is not.
    if (events.slice(events.lastIndexOf(completion) + 1).some(event =>
        ['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type))
        || (event.event_type === 'STATUS_CHANGED'
            && (!isPlainRecord(event.details) || event.details.new_status !== 'DONE')))) {
        throw new Error(subject + ' completion was revoked by a later native lifecycle event.');
    }
}

function lastParentCompletion(events: readonly Record<string, unknown>[]) {
    const completion = [...events].reverse().find(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED');
    if (completion) assertCompletionPublicationNotRevoked(events, completion, 'Parent');
    return completion;
}

/** Qualify exact child closures first; evaluate shared workspace drift once over all proven leaf scopes. */
function inspectCompletedChildren(reads: ParentAuditReads, root: string, taskId: string, contract: ParentCompletionContract | null,
    events: readonly Record<string, unknown>[], context: NativeAutoCloseContext): NativeParentProof {
    const queue = readParentQueue(root);
    const eventsRoot = joinOrchestratorPath(root, 'runtime/task-events');
    const visited = new Set<string>();
    const leaves = new Map<string, ReturnType<typeof readNativeChildCompletion>>();
    const legacyParents = new Set<string>();
    const rechecks: Array<() => void> = [];
    const readGroup = (id: string, frozen: ParentCompletionContract | null, timeline: readonly Record<string, unknown>[]): NativeParentProof => {
        if (visited.has(id)) throw new Error('Cyclic parent acceptance graph.');
        visited.add(id);
        try {
            const row = queue.entries.get(id);
            if (!row || (!frozen && requiresParentCompletionContract(root, id, row.notes))) {
                throw new Error('Register and satisfy the explicit parent completion contract before DONE.');
            }
            const linked = frozen?.child_task_ids ?? extractExplicitLinkedChildTaskIds(row.notes, queue.entries.keys(), id);
            if (!linked.length) throw new Error('Parent has no explicit child links: ' + id);
            const followUpTaskId = frozen ? readParentAuditFollowUp(root, id)?.follow_up_task_id : undefined;
            const required = followUpTaskId ? [...linked, followUpTaskId] : linked;
            const children = required.map(childId => {
                const childRow = queue.entries.get(childId);
                if (!childRow || !isTaskQueueDoneStatus(childRow.status)) throw new Error('Child has not completed: ' + childId);
                const leaf = leaves.get(childId);
                if (leaf) return { binding: leaf.binding, scope: leaf.auditedFiles };
                return withTaskTimelineReadSnapshot(eventsRoot, childId, () => {
                    const snapshot = readParentCompletionContractSnapshot(root, childId);
                    const childEvents = snapshot?.events ?? readParentEvents(root, childId);
                    const publication = lastParentCompletion(childEvents);
                    const nested = nativeParentReceipt(childId, publication);
                    if (publication && (nested || snapshot)) {
                        const file = path.join(eventsRoot, childId + '.jsonl');
                        const digest = captureTaskTimelineReadSnapshotSha256(file);
                        rechecks.push(() => withTaskTimelineReadSnapshot(eventsRoot, childId,
                            () => assertTaskTimelineReadSnapshotCurrent(file, digest)));
                        if (nested) return { binding: nested, scope: readGroup(childId, snapshot?.contract ?? null, childEvents).childCompletionScope };
                        legacyParents.add(childId);
                        return { binding: parentCompletionReference(childId, publication), scope: [] as string[] };
                    }
                    if (snapshot || publication) throw new Error('Nested child has no current native parent completion: ' + childId);
                    const proof = readNativeChildCompletion(reads, root, childId, context.finalizingChildId);
                    leaves.set(childId, proof);
                    rechecks.push(proof.assertCurrent);
                    return { binding: proof.binding, scope: proof.auditedFiles };
                });
            });
            const childCompletions = children.map(child => child.binding);
            const childCompletionScope = [...new Set(children.flatMap(child => child.scope))].sort();
            const parentCompletion = lastParentCompletion(timeline);
            const nativeParentPublication = nativeParentReceipt(id, parentCompletion);
            if (parentCompletion && (!nativeParentPublication
                || !isDeepStrictEqual((parentCompletion.details as Record<string, unknown>).native_child_completions, childCompletions))) {
                throw new Error('Parent completion no longer refers to the current native child cycles.');
            }
            if (frozen) {
                reads.graph.assertParentWipPreserved(root, frozen);
                if (frozen.original_commands.length && !readParentValidations(reads.graph, root, frozen).every(proof => proof?.status === 'PASSED')) {
                    throw new Error('Original parent validation remains unresolved.');
                }
                if (!automaticFailuresResolved(reads, root, frozen, childCompletions)) {
                    throw new Error('Original parent validation remains unresolved.');
                }
            }
            const latestStatus = [...timeline].reverse().find(event => event.event_type === 'STATUS_CHANGED');
            const nativeStatusPublished = latestStatus?.schema_version === 2 && latestStatus.actor === 'orchestrator'
                && latestStatus.outcome === 'INFO' && !!parentEventHash(latestStatus)
                && isPlainRecord(latestStatus.details) && latestStatus.details.new_status === 'DONE'
                && latestStatus.details.reason === 'decomposed_explicit_children_done';
            return { childCompletions, childCompletionScope, nativeParentPublication, nativeStatusPublished };
        } finally { visited.delete(id); }
    };
    const proof = readGroup(taskId, contract, events);
    for (const leaf of leaves.values()) leaf.validateSiblingDrift(proof.childCompletionScope);
    // Qualify previous SOURCE acceptances independently after the exact native sibling scope is known.
    const siblingFiles = new Set(proof.childCompletionScope);
    for (const id of legacyParents) {
        const legacy = inspectParentCompletion(reads, root, id, { sourceOnly: true, acceptedSiblingWorktreePaths: siblingFiles });
        if (!legacy?.ready) throw new Error('Nested child SOURCE acceptance is not current: ' + id
            + (legacy?.violations.length ? ': ' + legacy.violations.join(' ') : ''));
    }
    for (const recheck of rechecks) recheck();
    if (!queue.bytes.equals(readParentQueue(root).bytes)) throw new Error('Child graph changed during native completion qualification.');
    return proof;
}

export function inspectParentAutoClose(reads: ParentAuditReads, root: string, taskId: string, context: NativeAutoCloseContext): ParentAutoCloseInspection {
    const registered = inspectParentCompletion(reads, root, taskId, context);
    if (registered) return registered;
    try {
        const eventsRoot = joinOrchestratorPath(root, 'runtime/task-events');
        return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => ({
            ...inspectCompletedChildren(reads, root, taskId, null, readParentEvents(root, taskId), context),
            ready: true, violations: [] as string[]
        }));
    } catch (error: unknown) {
        return { ready: false, violations: [error instanceof Error ? error.message : String(error)] };
    }
}

export function inspectParentCompletion(reads: ParentAuditReads, root: string, taskId: string, context: ParentInspectionContext): ParentInspection | null {
    if (!readParentCompletionContract(root, taskId)) return null;
    return reads.proofs.withNativeParentReadScope(root, taskId, scope => withTaskTimelineReadSnapshot(joinOrchestratorPath(root, 'runtime/task-events'), taskId, () => {
        const timeline = joinOrchestratorPath(root, `runtime/task-events/${taskId}.jsonl`);
        const snapshotSha256 = captureTaskTimelineReadSnapshotSha256(timeline), queue = readParentQueue(root).bytes;
        const snapshot = inspectParentCompletionSnapshot(reads, root, taskId, context), result = snapshot?.inspection ?? null;
        if (snapshot && result) {
            const assertCurrent = () => {
                assertTaskTimelineReadSnapshotCurrent(timeline, snapshotSha256);
                if (!queue.equals(readParentQueue(root).bytes)) throw new Error('Parent queue changed during qualification.');
            };
            assertCurrent();
            scope.rechecks.push(() => withTaskTimelineReadSnapshot(joinOrchestratorPath(root, 'runtime/task-events'), taskId, assertCurrent));
            if (result.ready || result.implementationPending) scope.proofRechecks.push(() => withTaskTimelineReadSnapshot(joinOrchestratorPath(root, 'runtime/task-events'), taskId,
                () => assertParentInspectionCurrent(reads, root, taskId, snapshot, context)));
        }
        return result;
    }), result => result?.ready === true || result?.implementationPending === true);
}

function assertParentInspectionCurrent(reads: ParentAuditReads, root: string, taskId: string,
    snapshot: NonNullable<ReturnType<typeof inspectParentCompletionSnapshot>>, context: ParentInspectionContext): void {
    const result = snapshot.inspection, authenticated = readParentCompletionContractSnapshot(root, taskId);
    const contract = authenticated?.contract;
    if (!contract || !isDeepStrictEqual(contract, result.contract)) throw new Error('Parent completion contract changed during qualification.');
    if (result.childCompletions) {
        const current = inspectCompletedChildren(reads, root, taskId, contract, authenticated!.events, context);
        if (!isDeepStrictEqual(result.childCompletions, current.childCompletions)
            || !isDeepStrictEqual(result.childCompletionScope, current.childCompletionScope)) {
            throw new Error('Parent child closeout proof changed during qualification.');
        }
        return;
    }
    if (result.implementationPending) {
        if (!restoredImplementationPending(root, contract, authenticated!.events)
            || !isDeepStrictEqual(reads.graph.readAcceptedParentChildren(root, contract), result.childSources)) {
            throw new Error('Restored parent implementation prerequisites changed during qualification.');
        }
        return;
    }
    reads.graph.assertParentWipPreserved(root, contract);
    const siblingFiles = snapshot.sourceSiblingFiles;
    if (!contract.policy.audit_enabled) {
        if (!readParentValidations(reads.graph, root, contract, siblingFiles).every(proof => proof?.status === 'PASSED')
            || !automaticFailuresResolved(reads, root, contract, result.childSources, siblingFiles)) {
            throw new Error('Parent original failure resolution changed during qualification.');
        }
    } else if (!isDeepStrictEqual(readAcceptedParentAuditResult(reads.graph, root, contract), result.result)
        || (readParentAuditFollowUp(root, taskId)?.follow_up_task_id ?? null) !== result.followUpTaskId) {
        throw new Error('Parent aggregate result or correction changed during qualification.');
    }
    if (!isDeepStrictEqual(reads.graph.captureParentSource(root, siblingFiles), snapshot.source)) throw new Error('Parent Git source changed during qualification.');
}

/** A phase choice, never a PASS proof. Only a native restore can resume the
 * parent's ordinary gates. Once SOURCE is recorded, aggregate acceptance owns
 * continuation again; a handwritten DONE row cannot provide either authority. */
function restoredImplementationPending(root: string, contract: ParentCompletionContract, events: readonly Record<string, unknown>[]): boolean {
    if (events.some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED')) return false;
    const restored = events.reduce((latest, event, index) => event.event_type === 'FULL_SUITE_REPAIR_WIP_RESTORED' && event.outcome === 'PASS' ? index : latest, -1);
    if (restored < 0 || events.some((event, index) => index > restored && event.event_type === 'TASK_SOURCE_COMMIT_ACCEPTED')) return false;
    // SOURCE already ended the implementation phase above. Only a candidate
    // resumed implementation needs another queue-status read; aggregate audit
    // still validates its canonical queue and every SOURCE/validation proof.
    const entry = readParentQueue(root).entries.get(contract.task_id);
    if (!isTaskQueueActiveStatus(entry?.status ?? null) && !isTaskQueueDoneStatus(entry?.status ?? null)) return false;
    return assertFullSuiteRepairParentWipPreserved(root, contract, events);
}

function readCurrentChildValidationEvents(root: string, taskId: string): Record<string, unknown>[] {
    const events = readParentEvents(root, taskId);
    const boundary = events.reduce((latest, event, index) => event.event_type === 'TASK_MODE_ENTERED'
        || event.event_type === 'REVIEW_CYCLE_RESTARTED' || String(event.event_type).startsWith('COMPILE_GATE_') ? index : latest, -1);
    return events.slice(boundary + 1);
}

function automaticFailuresResolved(reads: ParentAuditReads, root: string, contract: ParentCompletionContract, children: ReadonlyArray<{ taskId: string }>,
    acceptedSiblingWorktreePaths?: ReadonlySet<string>): boolean {
    const success: Record<string, string[]> = {
        COMPILE_GATE: ['COMPILE_GATE_PASSED'], REVIEW_GATE: ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE'],
        DOC_IMPACT: ['DOC_IMPACT_ASSESSED'], PROJECT_MEMORY_IMPACT: ['PROJECT_MEMORY_IMPACT_ASSESSED']
    };
    return contract.unresolved_failures.every(gate => {
        if (gate.startsWith('REVIEW_RECORDED:')) return children.every(child => {
            const latest = [...readCurrentChildValidationEvents(root, child.taskId)].reverse().map(readParentRecordedReview)
                .find(review => review?.reviewType === gate.slice('REVIEW_RECORDED:'.length));
            return latest?.passed === true;
        });
        if (gate === 'FULL_SUITE_VALIDATION') {
            if (contract.original_commands.length > 0) return readParentValidations(reads.graph, root, contract, acceptedSiblingWorktreePaths).every(proof => proof?.status === 'PASSED');
            return children.every(child => {
                const latest = [...readCurrentChildValidationEvents(root, child.taskId)].reverse().find(event =>
                    /^FULL_SUITE_VALIDATION_(?:PASSED|FAILED|BLOCKED|WARNED|SKIPPED)$/u.test(String(event.event_type)));
                return latest?.event_type === 'FULL_SUITE_VALIDATION_PASSED' && latest.outcome === 'PASS';
            });
        }
        const events = success[gate];
        return Boolean(events) && children.every(child => {
            const current = [...readParentEvents(root, child.taskId)].reverse().find(event =>
                events.includes(String(event.event_type)) || event.event_type === gate + '_FAILED' || event.event_type === gate + '_BLOCKED');
            return current?.outcome === 'PASS';
        });
    });
}

function inspectParentCompletionSnapshot(reads: ParentAuditReads, root: string, taskId: string, context: ParentInspectionContext): {
    inspection: ParentInspection; source: ParentGitSource | null; sourceSiblingFiles?: ReadonlySet<string>
} | null {
    const key = root + '\0' + taskId;
    if (inspecting.has(key)) throw new Error('Cyclic parent acceptance graph.');
    const authenticated = readParentCompletionContractSnapshot(root, taskId);
    if (!authenticated) return null;
    const contract = authenticated.contract;
    inspecting.add(key);
    try {
        const inspection: ParentInspection = { contract, contractSha256: parentRecordDigest(contract), childSources: [],
            ready: false, result: null, followUpTaskId: null, violations: [] };
        let source: ParentGitSource | null = null;
        try {
            if (restoredImplementationPending(root, contract, authenticated.events)) {
                inspection.childSources = reads.graph.readAcceptedParentChildren(root, contract);
                inspection.implementationPending = true;
                return { inspection, source };
            }
            const completed = lastParentCompletion(authenticated.events);
            const publishedNative = !!nativeParentReceipt(taskId, completed);
            if (completed && !publishedNative) {
                // Older SOURCE inspections still qualify their own evidence. Only a strictly
                // authenticated publication can be reused as a receipt or admit sibling paths.
                inspection.sourceParentPublication = readParentCompletionReference(taskId, completed) ?? undefined;
            }
            if (!context.sourceOnly && (!completed || publishedNative)) {
                try {
                    Object.assign(inspection, inspectCompletedChildren(reads, root, taskId, contract, authenticated.events, context));
                    inspection.ready = true;
                    return { inspection, source };
                } catch (error: unknown) {
                    if (context.requireChildCompletion || publishedNative) {
                        throw error;
                    }
                    // Compatibility for already registered aggregate SOURCE workflows.
                }
            }
            if (context.requireChildCompletion) throw new Error('Previously published parent acceptance keeps its original SOURCE obligations.');
            // Only a previously signed SOURCE parent may consume the exact scope of a peer's native closeout.
            const siblingFiles = inspection.sourceParentPublication && context.sourceOnly && !assertFullSuiteRepairParentWipPreserved(root, contract, authenticated.events)
                ? context.acceptedSiblingWorktreePaths : undefined;
            if (!siblingFiles) source = reads.graph.captureParentSource(root);
            inspection.childSources = reads.graph.readAcceptedParentChildren(root, contract, siblingFiles);
            reads.graph.assertParentWipPreserved(root, contract);
            if (!contract.policy.audit_enabled) {
                const disjoint = disjointSiblingPaths(siblingFiles, inspection.childSources);
                source ??= reads.graph.captureParentSource(root, disjoint);
                inspection.ready = readParentValidations(reads.graph, root, contract, disjoint).every(proof => proof?.status === 'PASSED')
                    && automaticFailuresResolved(reads, root, contract, inspection.childSources, disjoint);
                return { inspection, source, sourceSiblingFiles: disjoint };
            }
            inspection.result = readAcceptedParentAuditResult(reads.graph, root, contract);
            if (!inspection.result) return { inspection, source };
            const followUp = readParentAuditFollowUp(root, taskId);
            if (inspection.result.follow_up_task_id !== (followUp?.follow_up_task_id ?? null)) throw new Error('Aggregate result and grouped correction link differ.');
            if (followUp) {
                inspection.followUpTaskId = followUp.follow_up_task_id;
                if (!isTaskQueueDoneStatus(readParentQueue(root).entries.get(followUp.follow_up_task_id)?.status ?? null)) return { inspection, source };
                inspection.childSources = mergeNativeChildSources([inspection.childSources,
                    reads.graph.readAcceptedParentChildren(root, { ...contract, child_task_ids: [followUp.follow_up_task_id] }, siblingFiles)]);
            }
            const disjoint = disjointSiblingPaths(siblingFiles, inspection.childSources);
            source ??= reads.graph.captureParentSource(root, disjoint);
            inspection.ready = true;
            return { inspection, source, sourceSiblingFiles: disjoint };
        } catch (error: unknown) {
            inspection.violations.push(error instanceof Error ? error.message : String(error));
            return { inspection, source };
        }
    } finally { inspecting.delete(key); }
}

export function readRegisteredParentObligations(reads: ParentAuditReads, root: string, taskId: string, ownLifecycleAudit = false,
    acceptedSiblingWorktreePaths?: ReadonlySet<string>): NativeParentObligationProofs | null {
    // The existing SOURCE consumers call this without an opt-in. A completed
    // parent's lifecycle report must never satisfy an enclosing SOURCE check.
    const registered = inspectParentCompletion(reads, root, taskId, { sourceOnly: !ownLifecycleAudit, acceptedSiblingWorktreePaths });
    if (!registered && !ownLifecycleAudit) return null;
    const events = readParentEvents(root, taskId), { entries } = readParentQueue(root), entry = entries.get(taskId);
    const completion = lastParentCompletion(events);
    const boundReceipt = ownLifecycleAudit ? nativeParentReceipt(taskId, completion) : null;
    if (!registered && !boundReceipt) return null;
    const inspection = registered ?? inspectParentAutoClose(reads, root, taskId, { requireChildCompletion: true });
    const reference = (event: Record<string, unknown> | undefined): ParentAuditEventReference | null => {
        const hash = parentEventHash(event), integrity = event?.integrity as Record<string, unknown> | undefined;
        return hash && Number.isSafeInteger(integrity?.task_sequence)
            ? { taskId, sequence: Number(integrity!.task_sequence), sha256: hash } : null;
    };
    const decomposition = registered && (events.find(event => parentEventHash(event) === registered.contract.decomposition_sha256)
        || events.find(event => event.event_type === 'PARENT_AUDIT_RECORD_PUBLISHED'
            && (event.details as Record<string, unknown> | undefined)?.kind === 'contract'));
    const nativeCompletion = !!boundReceipt || inspection.childCompletions !== undefined;
    const required: DecomposedParentRequiredProof[] = [nativeCompletion ? 'native-child-completion' : 'source-qualified-child-acceptance'];
    if (registered) required.push('authenticated-decomposition', 'preserved-parent-wip');
    if (!nativeCompletion && registered?.contract.policy.audit_enabled) required.push('aggregate-parent-review');
    const children = inspection.childCompletions?.map(child => child.taskId) ?? (registered
        ? [...registered.contract.child_task_ids, ...(registered.followUpTaskId ? [registered.followUpTaskId] : [])]
        : extractExplicitLinkedChildTaskIds(entry?.notes ?? null, entries.keys(), taskId));
    const historicalFailures = registered?.contract.unresolved_failures ?? [];
    const facts = { taskId, taskStatus: entry?.status ?? null, childTaskIds: children,
        completedChildTaskIds: children.filter(id => isTaskQueueDoneStatus(entries.get(id)?.status ?? null)),
        childGraphComplete: inspection.ready, decomposition: reference(decomposition ?? undefined),
        completion: nativeCompletion ? boundReceipt : reference(completion), childCompletions: inspection.childCompletions,
        historicalFailures, fullSuiteRequired: false, projectMemoryRequired: false };
    const violations = [...inspection.violations];
    if (!inspection.ready) violations.push('Parent awaits its accepted aggregate result or grouped correction.');
    if (!isTaskQueueDoneStatus(facts.taskStatus) || !facts.completion) violations.push('Parent awaits gate-owned DONE publication.');
    return { status: violations.length ? 'BLOCKED' : 'QUALIFIED',
        implementationPending: registered?.implementationPending === true,
        native: { facts, requirements: { status: 'REQUIRES_PROOF', childTaskIds: children, requiredProofs: required,
            historicalFailures, violations }, childSources: registered?.childSources ?? [] },
        qualifiedProofs: violations.length ? [] : required, violations };
}
