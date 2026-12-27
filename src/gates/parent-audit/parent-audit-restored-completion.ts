import { appendMandatoryTaskEvent } from '../../gate-runtime/task-events';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isTaskQueueDoneStatus } from '../../core/active-task-state';
import { isPlainRecord } from '../../core/records';
import { readParentEvents, withParentAuditMutation } from './parent-audit-auth';
import { parentEventHash, readParentQueue } from './parent-audit-contract';
import { assertFullSuiteRepairParentWipPreserved } from './parent-audit-full-suite-wip';
import { inspectParentCompletion } from './parent-audit-state';

export function hasRestoredParentAcceptanceEvidence(root: string, taskId: string): boolean {
    const inspection = inspectParentCompletion(root, taskId);
    if (!inspection?.ready || !isTaskQueueDoneStatus(readParentQueue(root).entries.get(taskId)?.status ?? null)) return false;
    const events = readParentEvents(root, taskId);
    return assertFullSuiteRepairParentWipPreserved(root, inspection.contract, events)
        && events.some(event => Boolean(parentEventHash(event)) && event.event_type === 'DECOMPOSED_PARENT_COMPLETED'
            && event.outcome === 'INFO' && isPlainRecord(event.details)
            && event.details.reason === 'restored_full_suite_parent_accepted'
            && event.details.previous_status === 'DONE' && event.details.new_status === 'DONE'
            && event.details.contract_sha256 === inspection.contractSha256);
}

/** The parent row became DONE after its accepted aggregate audit, but the process stopped before recording the completion. */
export function completeInterruptedAuditedParent(root: string, taskId: string): void {
    withParentAuditMutation(root, taskId, () => {
        const inspection = inspectParentCompletion(root, taskId);
        if (!inspection?.ready || !inspection.result
            || !isTaskQueueDoneStatus(readParentQueue(root).entries.get(taskId)?.status ?? null)) {
            throw new Error('Interrupted parent completion requires its accepted aggregate audit and a DONE row.');
        }
        const events = readParentEvents(root, taskId);
        if (events.some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED')) return;
        const bundle = joinOrchestratorPath(root, ''), change = { previous_status: 'DECOMPOSED', new_status: 'DONE' };
        const last = events.at(-1);
        if (!(last?.event_type === 'STATUS_CHANGED' && isPlainRecord(last.details)
            && last.details.reason === 'decomposed_explicit_children_done')) {
            appendMandatoryTaskEvent(bundle, taskId, 'STATUS_CHANGED', 'INFO', 'Task status changed: DECOMPOSED -> DONE.',
                { ...change, reason: 'decomposed_explicit_children_done' }, { actor: 'orchestrator' });
        }
        appendMandatoryTaskEvent(bundle, taskId, 'DECOMPOSED_PARENT_COMPLETED', 'INFO',
            'Decomposed parent completed because every explicit child task is DONE.',
            { ...change, reason: 'explicit_children_done' }, { actor: 'orchestrator' });
    });
}

/** A restored repair parent completes its own implementation before SOURCE acceptance.
 * Publish aggregate acceptance separately; its earlier DONE row is not that proof. */
export function completeRestoredParentAcceptance(root: string, taskId: string): void {
    withParentAuditMutation(root, taskId, () => {
        const inspection = inspectParentCompletion(root, taskId);
        const events = readParentEvents(root, taskId);
        if (!inspection?.ready || !isTaskQueueDoneStatus(readParentQueue(root).entries.get(taskId)?.status ?? null)
            || !assertFullSuiteRepairParentWipPreserved(root, inspection.contract, events)) {
            throw new Error('Restored parent completion requires accepted native parent SOURCE, repair children, WIP and original validations.');
        }
        if (events.some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED')) return;
        appendMandatoryTaskEvent(joinOrchestratorPath(root, ''), taskId, 'DECOMPOSED_PARENT_COMPLETED', 'INFO',
            'Restored task-test parent and its repair children have native SOURCE and accepted parent obligations.',
            { previous_status: 'DONE', new_status: 'DONE', reason: 'restored_full_suite_parent_accepted',
                contract_sha256: inspection.contractSha256 }, { actor: 'orchestrator' });
    });
}
