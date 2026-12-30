import * as fs from 'node:fs';
import * as path from 'node:path';
import { isTaskQueueDecomposedStatus, isTaskQueueDoneStatus } from '../../core/active-task-state';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isPlainRecord } from '../../core/records';
import {
    extractExplicitLinkedChildTaskIds, readDecomposedTaskProvenance, resolveDecomposedParentCompletionState, type TaskQueueEntry
} from '../next-step/next-step-task-queue';
import { transitionDecomposedParentsToDone } from '../next-step/next-step-task-queue-transitions';
import { createNextStepEffectPlanner, type NextStepEffectController } from '../next-step/next-step-effects';
import type { NextStepDecisionRoutePayload } from '../next-step/next-step-decision-route-groups';
import { attachNextStepCommandExecution } from '../next-step/next-step-command-execution';
import { buildNavigatorCommand, quoteCommandValue, toRepoDisplayPath } from '../next-step/next-step-command-formatters';
import { INHERITED_GIT_PROOF_REFUSAL } from '../task-audit/task-audit-summary-decomposed-parent-proofs';
import { hasBoundParentCompletionPolicy, hasFullSuiteRepairParentHandoff, readParentCompletionContract, registerParentCompletionContract, requiresParentCompletionContract } from './parent-audit-contract';
import { parentRecordDigest, parentRecordVersionPath, readParentRecord, readParentEvents } from './parent-audit-auth';
import { inspectParentCompletion } from './parent-audit-state';
import { ParentReviewSourceChanged } from './parent-audit-evidence';
import { readParentValidations } from './parent-audit-validation';
import { readParentQueue } from './parent-audit-queue';
import { waitForProjectOwners } from '../next-step/next-step-workspace-wait';
import type { ParentInspection } from './parent-audit-inspection';
import type { ParentCompletionContract, ParentReviewInput } from './parent-audit-types';
import { assertParentReviewInputCurrent, hasCurrentParentReviewObservation, parentReviewerControllerTool, type ParentReviewerStart } from './parent-audit-inputs';
import { assertFullSuiteRepairParentWipPreserved } from './parent-audit-full-suite-wip';
import { completeInterruptedAuditedParent, completeRestoredParentAcceptance } from './parent-audit-restored-completion';

import { PARENT_SOURCE_PREREQUISITES_REASON } from './parent-audit-source-prerequisites-reason';

export { PARENT_SOURCE_PREREQUISITES_REASON };

interface ParentNavigationOptions {
    repoRoot: string; taskId: string; taskEntry: TaskQueueEntry | null; taskEntries: Map<string, TaskQueueEntry>;
    cliPrefix: string; eventsRoot: string; reviewsRoot?: string; effects?: NextStepEffectController;
}
type ParentRouteBuilder = ReturnType<typeof parentRouteBuilder>;

function parentAuditCommand(cliPrefix: string, taskId: string, phase: string, argumentsText = ''): string {
    return `${cliPrefix} gate parent-audit --task-id "${taskId}" --phase ${phase}${argumentsText} --repo-root "."`;
}

function parentRouteBuilder(cliPrefix: string, taskId: string) {
    return (title: string, reason: string, phase: string | null, args = '') => ({
        status: 'DECOMPOSED' as const, nextGate: phase ? 'parent-audit' : null, title, reason,
        commands: phase ? [{ label: title, command: parentAuditCommand(cliPrefix, taskId, phase, args) }] : [],
        missingArtifacts: [], finalReport: null
    });
}

/** An unfinished child has its own route, except a nested parent whose leaves are done but not yet accepted. */
function resolveUnfinishedChildRoute(options: Pick<ParentNavigationOptions, 'repoRoot' | 'taskEntries' | 'cliPrefix'>,
    unfinished: string, route: ParentRouteBuilder): NextStepDecisionRoutePayload | null {
    const { repoRoot: root, taskEntries: entries, cliPrefix } = options;
    const nested = entries.get(unfinished);
    const descendants = extractExplicitLinkedChildTaskIds(nested?.notes ?? null, entries.keys(), unfinished);
    if (isTaskQueueDecomposedStatus(nested?.status ?? null) && descendants.length >= 2
        && descendants.every(id => isTaskQueueDoneStatus(entries.get(id)?.status ?? null))
        && (readParentCompletionContract(root, unfinished) || requiresParentCompletionContract(root, unfinished, nested?.notes ?? null))) return {
        ...route('Complete the nested parent acceptance first.', 'Its leaves are DONE, but its own frozen audit or SOURCE obligations still precede outer-parent acceptance.', null),
        nextGate: 'child-task', commands: [{ label: 'Continue nested parent', command: `${cliPrefix} next-step "${unfinished}" --repo-root "."` }]
    };
    return null;
}

/** The parent has no frozen completion contract yet: freeze it, or name what its registration still needs. */
function resolveUnregisteredParentRoute(options: Pick<ParentNavigationOptions, 'repoRoot' | 'taskId' | 'taskEntry' | 'effects'>,
    children: string[], route: ParentRouteBuilder): NextStepDecisionRoutePayload | null {
    const { repoRoot: root, taskId, taskEntry: entry } = options;
    const source = readDecomposedTaskProvenance(entry?.notes ?? null);
    const file = joinOrchestratorPath(root, `runtime/reviews/${taskId}-strict-decomposition-decision.json`);
    let decision: unknown = null;
    try {
        decision = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    } catch {
        return { ...route('Restore unreadable parent decomposition evidence.',
            `Cannot read native parent decision '${path.relative(root, file)}': its JSON is corrupt or the file is unreadable. `
                + 'Restore its original authenticated bytes, or ask the operator to repair/reset the parent task. '
                + 'Do not regenerate decomposition evidence or qualify child SOURCE from unauthenticated data.', null),
            status: 'BLOCKED' as const, decision: 'operator' };
    }
    if (source.source === 'manual-agent' || source.source === 'manual-operator' || hasBoundParentCompletionPolicy(root, taskId)) {
        if (!fs.existsSync(path.join(root, '.git'))) return { ...route('Restore native parent SOURCE prerequisites.',
            PARENT_SOURCE_PREREQUISITES_REASON, null), status: 'BLOCKED' as const };
        const effects = options.effects ?? createNextStepEffectPlanner();
        effects.run({ kind: 'register-parent-completion-contract', summary: `Freeze the parent-completion contract for ${taskId}`,
            input: { task_id: taskId, child_task_ids: children, provenance: source.source, policy: isPlainRecord(decision) ? decision.parent_completion_policy : null },
            preview: () => null, execute: () => { registerParentCompletionContract(root, taskId); return null; } });
        return route('Register parent completion contract.', 'Freeze origin and completion policy before accepted-child aggregation.', null);
    }
    if ((isPlainRecord(decision) && decision.decision === 'split-required')
        || readParentEvents(root, taskId).some(event => event.event_type === 'SPLIT_REQUIRED_LATCHED')) {
        return route('Select retained-parent compatibility behavior.',
            'This retained parent predates explicit completion policy. Record its audit choice once; the old global runner declaration is not an execution obligation.',
            'register', ' --audit-enabled "<true|false>" --compatibility-reason "<original parent intent and selected audit behavior>"');
    }
    if (requiresParentCompletionContract(root, taskId, entry?.notes ?? null)) return {
        ...route('Restore native parent decomposition evidence.',
            'The recorded parent requires an explicit completion contract; restore its native split evidence before registration and SOURCE qualification.', null),
        status: 'BLOCKED' as const, decision: 'operator'
    };
    return null;
}

/** Inherited Git overrides need only a clean process; any other evidence failure needs the operator. */
function resolveParentViolationsRoute(options: Pick<ParentNavigationOptions, 'repoRoot' | 'taskId' | 'taskEntries' | 'cliPrefix'
    | 'reviewsRoot' | 'eventsRoot'>, contract: ParentCompletionContract, violations: string[], route: ParentRouteBuilder): NextStepDecisionRoutePayload {
    const { repoRoot: root, taskId, taskEntries: entries, cliPrefix } = options;
    const blocked = { ...route('Resolve parent acceptance evidence.', violations.join(' '), null), status: 'BLOCKED' as const };
    // Child qualification can prefix the proof refusal with the child ID.
    // Other evidence failures still require the existing operator decision.
    if (violations.every(reason => reason === INHERITED_GIT_PROOF_REFUSAL
        || reason.endsWith(': ' + INHERITED_GIT_PROOF_REFUSAL))) {
        const retry = buildNavigatorCommand(cliPrefix, taskId)
            + (options.reviewsRoot && path.relative(joinOrchestratorPath(root, 'runtime/reviews'), options.reviewsRoot)
                ? ` --reviews-root ${quoteCommandValue(toRepoDisplayPath(root, options.reviewsRoot))}` : '')
            + (path.relative(joinOrchestratorPath(root, 'runtime/task-events'), options.eventsRoot)
                ? ` --events-root ${quoteCommandValue(toRepoDisplayPath(root, options.eventsRoot))}` : '');
        return {
            ...blocked, nextGate: 'git-observation',
            title: 'Retry parent acceptance from a clean Git environment.',
            reason: blocked.reason + ' Start a fresh process in this workspace without inherited Git repository overrides '
                + '(including GIT_CONFIG_*), then retry next-step. Keep the existing task history and Git configuration.',
            commands: [{ label: 'Retry next-step from the clean process', command: retry }]
        };
    }
    const unstartedChild = contract.child_task_ids.find(id => {
        if (!isTaskQueueDoneStatus(entries.get(id)?.status ?? null)) return false;
        // A reopen is appropriate only with a missing or empty task history.
        try { return readParentEvents(root, id).length === 0; } catch { return false; }
    });
    if (!unstartedChild) return { ...blocked, decision: 'operator' };
    const child = quoteCommandValue(unstartedChild);
    const reopen = `${cliPrefix} gate task-reset --task-id ${child} --reopen`;
    return {
        ...blocked, decision: 'operator' as const,
        reason: `${blocked.reason} Child ${unstartedChild} is marked DONE without a native task history. `
            + `Preview the child reopen with ${reopen} --dry-run --repo-root ".". Preserve the listed plans and evidence. `
            + 'Isolate any existing workspace changes from the child. After explicit operator approval, reopen the child and return to the parent navigator.',
        commands: [attachNextStepCommandExecution({ label: 'Reopen the unaccepted child after operator approval',
            command: `${reopen} --one-action --confirm --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --repo-root "."`
        }, 'operator')]
    };
}

/** A DONE child can still own an unfinished follow-up. Match the queue writer's traversal. */
function pendingDescendant(entries: Map<string, TaskQueueEntry>, taskId: string, cliPrefix: string,
    route: ParentRouteBuilder): NextStepDecisionRoutePayload | null {
    const pending = resolveDecomposedParentCompletionState(entries, taskId).unfinishedRoute;
    if (!pending) return null;
    return {
        ...route('Continue the unfinished child task.', `Complete ${pending.taskId} before closing ${taskId}.`, null),
        nextGate: 'child-task', commands: [{ label: 'Continue child task', command: buildNavigatorCommand(cliPrefix, pending.taskId) }]
    };
}

/** Publishes an accepted parent that its row or history does not show yet; null when nothing is left to publish. */
function resolveAcceptedParentRoute(options: ParentNavigationOptions,
    contract: ParentCompletionContract, inspection: ParentInspection, route: ParentRouteBuilder): NextStepDecisionRoutePayload | null {
    const { repoRoot: root, taskId, taskEntry: entry } = options;
    const alreadyDone = isTaskQueueDoneStatus(entry?.status ?? null);
    const events = alreadyDone ? readParentEvents(root, taskId) : [];
    const unpublished = alreadyDone && !events.some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED');
    const restoredParentAwaitingPublication = unpublished && assertFullSuiteRepairParentWipPreserved(root, contract, events);
    const auditedParentAwaitingPublication = unpublished && !restoredParentAwaitingPublication && !!inspection.result;
    if (!alreadyDone || restoredParentAwaitingPublication || auditedParentAwaitingPublication || (inspection.childCompletions && !inspection.nativeParentPublication)) {
        const effects = options.effects ?? createNextStepEffectPlanner();
        const nativeChildren = inspection.childCompletions;
        const publicationFailure = effects.run({ kind: 'complete-accepted-parent', summary: nativeChildren ? `Complete accepted parent ${taskId}` : `Complete source-qualified parent ${taskId}`,
            input: { task_id: taskId, contract_sha256: inspection.contractSha256, result_sha256: inspection.result ? parentRecordDigest(inspection.result) : null,
                source_ids: inspection.childSources.map(item => [item.taskId, item.artifactSha256]),
                ...(nativeChildren ? { native_child_completions: nativeChildren } : {}) },
            preview: () => null, execute: (): string | null => {
                try {
                    if (restoredParentAwaitingPublication) { completeRestoredParentAcceptance(root, taskId); return null; }
                    if (auditedParentAwaitingPublication) { completeInterruptedAuditedParent(root, taskId); return null; }
                    const result = transitionDecomposedParentsToDone({ repoRoot: root, eventsRoot: options.eventsRoot, rootTaskId: taskId, taskIds: [taskId],
                        nativeAutoClose: nativeChildren ? { requireChildCompletion: true } : undefined });
                    if (!['updated', 'already_synced'].includes(result.outcome)) return result.error_message || 'Parent completion publication failed.';
                    return null;
                } catch (error) { return error instanceof Error ? error.message : String(error); }
            } });
        if (publicationFailure) {
            try {
                const pending = pendingDescendant(readParentQueue(root).entries, taskId, options.cliPrefix, route);
                if (pending) return pending;
            } catch { /* Preserve the original publication failure if the queue is unreadable. */ }
            return { ...route('Accepted parent status publication failed.',
                `Authenticated child acceptance remains required. Parent status publication failed: ${publicationFailure}. `
                    + 'Repair TASK.md permissions or its task-queue lock if obstructed, then rerun next-step to retry authenticated publication. '
                    + 'Do not hand-edit status cells or skip parent acceptance.', null),
                status: 'BLOCKED' as const, nextGate: 'task-status-sync' };
        }
        return route('Complete accepted parent.', nativeChildren ? 'All required native child closeouts are accepted.'
            : 'All required child SOURCE and aggregate correction obligations are accepted.', null);
    }
    return null;
}

/** Original declared validations that still need a result, and failures that a parent without an audit cannot resolve itself. */
function resolveParentValidationRoute(options: Pick<ParentNavigationOptions, 'repoRoot' | 'taskId' | 'cliPrefix'>,
    contract: ParentCompletionContract, route: ParentRouteBuilder): NextStepDecisionRoutePayload | null {
    const { repoRoot: root, taskId, cliPrefix } = options;
    const validations = readParentValidations(root, contract), missing = validations.findIndex(item => item === null);
    if (missing >= 0) return route('Run an original declared parent validation.', 'This command was actually executed before decomposition; current combined-source evidence is required.', 'validate', ` --command-index ${missing}`);
    if (contract.policy.audit_enabled) return null;
    const blocked = { ...route('Resolve original parent failures.',
        'Automatic completion preserves actual pre-split failures. Accepted children must provide native resolution; failed original validations require a correction before completion.', null), status: 'BLOCKED' as const };
    const failed = validations.findIndex(item => item?.status === 'FAILED');
    if (failed < 0) return { ...blocked, decision: 'operator' };
    const output = path.relative(root, validations[failed]!.output_path!);
    return {
        ...blocked, decision: 'operator' as const,
        reason: `${blocked.reason} Inspect the retained validation output at "${output}". `
            + 'Once the operator confirms the cause has been corrected, run the same frozen validation on the current qualified SOURCE.',
        commands: [attachNextStepCommandExecution({ label: 'Rerun original validation after correction',
            command: parentAuditCommand(cliPrefix, taskId, 'validate', ` --command-index ${failed}`) }, 'operator')]
    };
}

/** The one aggregate review: prepare its input, launch a fresh reviewer, then accept the returned output. */
function resolveAggregateReviewRoute(root: string, taskId: string, route: ParentRouteBuilder): NextStepDecisionRoutePayload {
    const input = readParentRecord<ParentReviewInput>(root, taskId, 'review-input');
    const started = readParentRecord<ParentReviewerStart>(root, taskId, 'review-start');
    if (!input || (started?.attempt_id === input.attempt_id && started.status === 'FAILED')) return route('Prepare one aggregate review.', 'Audit the frozen parent requirements and the combined child diff with a fresh independent reviewer.', 'prepare');
    const active = started?.attempt_id === input.attempt_id;
    try {
        if (!active || !hasCurrentParentReviewObservation(root, taskId)) assertParentReviewInputCurrent(root, input);
    }
    catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        if (active && !(error instanceof ParentReviewSourceChanged)) return route('Restore aggregate review evidence.', reason, null);
        return route('Refresh the aggregate input.', 'The previous immutable preparation is retained; prepare a current attempt before launching: ' + reason, 'prepare');
    }
    if (!active) return route('Launch a fresh independent aggregate reviewer.',
        `Launch a fresh subagent with exactly ReviewerLaunchInputArtifactPath: ${parentRecordVersionPath(root, input)}. After actual launch, record its identity. Input SHA256: ${parentRecordDigest(input)}.`,
        'started', ` --reviewer-identity "agent:<actual-new-reviewer-id>" --input-sha256 "${parentRecordDigest(input)}" --controller-tool "${parentReviewerControllerTool(input.runtime_identity.provider)}"`);
    return route('Accept the returned aggregate review.', `Wait for actual reviewer ${started.reviewer_identity} to return its JSON to ${input.output_path}.`,
        'complete', ` --reviewer-identity "${started.reviewer_identity}"`);
}

export function resolveParentAuditNavigation(options: ParentNavigationOptions): NextStepDecisionRoutePayload | null {
    const { repoRoot: root, taskId, taskEntry: entry, taskEntries: entries, cliPrefix } = options;
    if (!isTaskQueueDecomposedStatus(entry?.status ?? null) && !isTaskQueueDoneStatus(entry?.status ?? null)) return null;
    const children = extractExplicitLinkedChildTaskIds(entry?.notes ?? null, entries.keys(), taskId);
    if (children.length < 2 && (children.length !== 1 || !hasFullSuiteRepairParentHandoff(root, taskId))) return null;
    const route = parentRouteBuilder(cliPrefix, taskId);
    const unfinished = children.find(id => !isTaskQueueDoneStatus(entries.get(id)?.status ?? null));
    if (unfinished) return resolveUnfinishedChildRoute(options, unfinished, route);
    if (isTaskQueueDecomposedStatus(entry?.status ?? null)) {
        const pending = pendingDescendant(entries, taskId, cliPrefix, route);
        if (pending) return pending;
    }
    const contract = readParentCompletionContract(root, taskId);
    if (!contract) return resolveUnregisteredParentRoute(options, children, route);
    const inspection = inspectParentCompletion(root, taskId)!;
    if (inspection.violations.length) {
        const wait = inspection.violations.length === 1 && waitForProjectOwners(options, inspection.pendingWorkspaceFiles, children);
        return wait || resolveParentViolationsRoute(options, contract, inspection.violations, route);
    }
    if (inspection.implementationPending) return null; // Its ordinary gates and task-bound commit must run first.
    if (inspection.ready) return resolveAcceptedParentRoute(options, contract, inspection, route);
    if (inspection.followUpTaskId) return { ...route('Continue the grouped aggregate correction.', 'The one aggregate audit is completed. Accept this F-task to complete its parent; do not repeat the aggregate review.', null),
        nextGate: 'next-step', commands: [{ label: 'Continue grouped correction', command: `${cliPrefix} next-step "${inspection.followUpTaskId}" --repo-root "."` }] };
    return resolveParentValidationRoute(options, contract, route) ?? resolveAggregateReviewRoute(root, taskId, route);
}
