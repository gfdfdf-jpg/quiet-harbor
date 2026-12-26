import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { isTaskQueueDecomposedStatus } from '../../core/active-task-state';
import { resolveLocalCommitAvailability } from '../../core/auth/local-commit-availability';
import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { inspectCompletionGateFinalizationLock } from '../locks/finalization-lock';
import type { ParentAuditReads } from '../parent-audit/parent-audit-types';
import { getReviewHistoryIntegrityViolations } from '../review-attempts/review-history-integrity';
import {
    buildReviewIntegrityAttestation,
    resolveEventsRoot,
    resolveReviewsRoot,
    type BlockerEntry,
    type EvidenceArtifact,
    type FinalReportContract,
    type TaskQueueMetadata
} from './task-audit-summary-collectors';
import { NO_COMMIT_CONFIRMATION_MESSAGE, NO_COMMIT_REQUIRED_MESSAGE } from './task-audit-summary-commit-presentation';
import type { AuditTimeline } from './task-audit-summary-cycle';
import { buildLifecycleGateOutcomes, getLifecycleGates } from './task-audit-summary-lifecycle';
import type { NativeParentObligationProofs } from './task-audit-summary-parent-obligation-proofs';
import { describeFinalizationInFlight } from './task-audit-summary-point-in-time';
import type { FinalCloseoutArtifact, PointInTimeSnapshot, TaskAuditSummaryOptions, TaskAuditSummaryResult } from './task-audit-summary-types';

const AGGREGATE_STARTUP_GATES = new Set([
    'enter-task-mode', 'load-rule-pack', 'handshake-diagnostics', 'shell-smoke-preflight'
]);

type ChildAuditReader = (childTaskId: string) => TaskAuditSummaryResult;

/** Returns null when the task is not a decomposed parent, so ordinary implementation gates apply. */
function readAggregateProof(repoRoot: string, taskId: string, parentMarker: boolean, reads: ParentAuditReads,
    auditChild: ChildAuditReader): { proof: NativeParentObligationProofs | null; blockers: BlockerEntry[] } | null {
    let proof: NativeParentObligationProofs | null = null;
    const blockers: BlockerEntry[] = [];
    try {
        proof = (parentMarker ? reads.readRegisteredParentObligations(repoRoot, taskId, true) : null)
            ?? reads.proofs.readNativeParentObligationProofs(repoRoot, taskId, auditChild, reads);
    }
    catch (error: unknown) { blockers.push({ gate: 'decomposed-parent-obligations', reason: error instanceof Error ? error.message : String(error) }); }
    // The proof reader authenticates the restore archive, child SOURCE, graph,
    // queue and final snapshot rechecks. This selects ordinary implementation
    // gates, not a successful aggregate audit. SOURCE closes this phase; the
    // unchanged parent-audit authority then enforces aggregate acceptance.
    if (proof?.implementationPending) return null;
    const canonicalParentMarker = Boolean(proof?.native.facts.decomposition || proof?.native.facts.completion);
    if (!parentMarker && !canonicalParentMarker && proof && !isTaskQueueDecomposedStatus(proof.native.facts.taskStatus)) return null;
    if (!proof && blockers.length === 0) return null;
    blockers.push(...(proof?.violations || []).map(reason => (countNextStepWork('visit:task-audit-summary:157'), ({ gate: 'decomposed-parent-obligations', reason }))));
    return { proof, blockers };
}

function buildAggregateCloseout(options: {
    taskId: string; generated: string; auditStatus: TaskAuditSummaryResult['status']; reviewsRoot: string;
    proof: NativeParentObligationProofs | null; activeProfile: string | null;
    reviewIntegrity: FinalCloseoutArtifact['review_integrity_attestation']; contract: FinalReportContract;
}): FinalCloseoutArtifact {
    const { taskId, reviewsRoot, proof, contract } = options;
    const ready = options.auditStatus === 'PASS';
    const childCompletions = proof?.native.facts.childCompletions;
    return {
        schema_version: 1, event_source: 'task-audit-summary', task_id: taskId, generated_utc: options.generated,
        audit_status: options.auditStatus, status: contract.status, blocker: contract.blocker, artifact_state: ready ? 'PENDING' : 'NOT_READY',
        artifact_paths: { json: path.join(reviewsRoot, taskId + '-final-closeout.json'),
            markdown: path.join(reviewsRoot, taskId + '-final-closeout.md'), final_user_report: path.join(reviewsRoot, taskId + '-final-user-report.md') },
        implementation_summary: { requested_depth: null, effective_depth: null, path_mode: 'DECOMPOSED_PARENT',
            review_verdicts: {}, docs_updated: false, changed_files_count: 0, changed_lines_total: 0,
            scope_category: 'decomposed-parent', active_profile: options.activeProfile },
        review_integrity_attestation: options.reviewIntegrity,
        workflow: { mandatory_full_suite_enabled: proof?.native.requirements.requiredProofs.includes('full-suite-composition') === true,
            visible_summary_line: childCompletions ? 'Authenticated native child closeouts; no direct parent review execution is claimed.'
                : 'Native original command composition and child SOURCE acceptance; no direct parent review execution is claimed.' },
        docs: { decision: childCompletions ? 'NATIVE_CHILD_COMPLETION' : 'AGGREGATE_SOURCE_PROVENANCE', behavior_changed: false, changelog_updated: false, docs_updated: [] },
        aggregate_acceptance: {
            status: ready ? 'ACCEPTED' : 'INCOMPLETE',
            child_task_ids: [...(proof?.native.facts.childTaskIds || [])],
            accepted_children: childCompletions ? childCompletions.map(child => ({
                task_id: child.taskId, basis: 'native-completion' as const, completion_event_sha256: child.sha256
            })) : (proof?.native.childSources || []).map(source => ({
                task_id: source.taskId, basis: source.noOpAcceptanceAudit ? 'audited-no-op' as const : 'commit' as const,
                commit_sha: source.commitSha
            }))
        },
        token_economy: null, commit_command_template: contract.commit_command_template,
        commit_command_suggestion: contract.commit_command_suggestion, commit_question: contract.commit_question
    };
}

/** Aggregate audit of a decomposed parent, or null when the task is audited as ordinary implementation. */
export function buildNativeAggregateAudit(options: TaskAuditSummaryOptions, reads: ParentAuditReads, timeline: AuditTimeline,
    taskMetadata: TaskQueueMetadata | null, inspectReviewHistory: boolean, auditChild: ChildAuditReader): TaskAuditSummaryResult | null {
    const repoRoot = path.resolve(options.repoRoot), taskId = options.taskId;
    const eventsRoot = resolveEventsRoot(repoRoot, options.eventsRoot), reviewsRoot = resolveReviewsRoot(repoRoot, options.reviewsRoot);
    const events = timeline.fileOrderedEvents;
    const parentMarker = timeline.navigationQuery?.hasParentMarker ?? events.some(event => (countNextStepWork('visit:task-audit-summary:145'), event.event_type === 'DECOMPOSED_PARENT_COMPLETED'
        || (event.event_type === 'STRICT_DECOMPOSITION_DECISION_RECORDED'
            && (event.details as Record<string, unknown> | undefined)?.decision === 'split-required')));
    if (!taskMetadata && !parentMarker) return null;
    const aggregate = readAggregateProof(repoRoot, taskId, parentMarker, reads, auditChild);
    if (!aggregate) return null;
    const { proof, blockers } = aggregate;
    if (eventsRoot !== resolveEventsRoot(repoRoot) || reviewsRoot !== resolveReviewsRoot(repoRoot)) {
        blockers.push({ gate: 'decomposed-parent-obligations', reason: 'Native aggregate proof requires canonical event and review roots.' });
    }
    const timelinePath = path.join(eventsRoot, taskId + '.jsonl'), inspection = inspectTaskEventFile(timelinePath, taskId);
    const integrityPassed = ['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspection.status) && !inspection.violations.length;
    if (!integrityPassed) {
        blockers.push({ gate: 'integrity', reason: 'Native aggregate timeline integrity is ' + inspection.status + '.' });
    } else if (inspectReviewHistory) {
        blockers.push(...getReviewHistoryIntegrityViolations({ repoRoot, reviewsRoot, taskId, timelineEvents: events, includeSuperseded: true })
            .map(reason => ({ gate: 'review-history-integrity', reason })));
    }
    if (proof?.status !== 'QUALIFIED' && blockers.length === 0) {
        blockers.push({ gate: 'decomposed-parent-obligations', reason: 'Original native parent obligations are not qualified.' });
    }
    const reviewIntegrity = buildReviewIntegrityAttestation({ requiredReviews: {}, reviewsRoot, taskId,
        scopeCategory: 'decomposed-parent', reviewTrustSummary: null, repoRoot, timelineEvents: events });
    const lock = options.ignoreActiveCompletionFinalizationLock ? null : inspectCompletionGateFinalizationLock(reviewsRoot, taskId);
    const point: PointInTimeSnapshot = lock && (lock.active || lock.stale)
        ? describeFinalizationInFlight(lock, lock.remediation, lock.remediation)
        : { status: 'STABLE', gate: null, message: null, recommended_action: null, lock_path: null };
    const status = blockers.length ? 'BLOCKED' : point.status === 'FINALIZATION_IN_FLIGHT' ? 'INCOMPLETE' : 'PASS';
    const generated = new Date().toISOString(), ready = status === 'PASS';
    const entryIndex = events.map(event => (countNextStepWork('visit:task-audit-summary:180'), event.event_type)).lastIndexOf('TASK_MODE_ENTERED');
    const startup = buildLifecycleGateOutcomes(
        getLifecycleGates(false, false).filter(gate => (countNextStepWork('visit:task-audit-summary:182'), AGGREGATE_STARTUP_GATES.has(gate.gate))),
        entryIndex < 0 ? [] : countNextStepArrayCopy('visit:task-audit-summary:copy:183', events.slice(entryIndex)), null, repoRoot
    );
    const contract: FinalReportContract = { status: ready ? 'READY' : 'NOT_READY',
        blocker: ready ? null : blockers.map(blocker => (countNextStepWork('visit:task-audit-summary:186'), blocker.reason)).join(' ') || point.message,
        required_order: ['verbatim Garda final user report', 'short agent-authored summary of what changed'],
        implementation_summary_requirements: [proof?.native.facts.childCompletions ? 'required native child closeouts' : 'native aggregate proof and child source provenance'],
        commit_command_template: 'No commit command required.', commit_command_suggestion: NO_COMMIT_REQUIRED_MESSAGE,
        commit_question: NO_COMMIT_CONFIRMATION_MESSAGE,
        ...(resolveLocalCommitAvailability(repoRoot).enabled ? { local_commit_enabled: true } : {}) };
    const evidence: EvidenceArtifact[] = (proof?.native.childSources || []).map(source => (countNextStepWork('visit:task-audit-summary:191'), ({
        kind: 'child-source:' + source.taskId, path: source.artifactPath, exists: true, sha256: source.artifactSha256
    })));
    if (fs.existsSync(timelinePath)) evidence.push({ kind: 'native-parent-timeline', path: timelinePath, exists: true,
        sha256: createHash('sha256').update(fs.readFileSync(timelinePath)).digest('hex') });
    return {
        task_id: taskId, generated_utc: generated, status, events_count: events.length,
        first_event_utc: typeof events[0]?.timestamp_utc === 'string' ? events[0].timestamp_utc : null,
        last_event_utc: typeof events.at(-1)?.timestamp_utc === 'string' ? String(events.at(-1)!.timestamp_utc) : null,
        integrity_status: inspection.status,
        gates: [...startup.gates, ...(proof?.native.requirements.requiredProofs || []).map(name => (countNextStepWork('visit:task-audit-summary:201'), ({ gate: 'decomposed-parent:' + name,
            status: proof!.qualifiedProofs.includes(name) ? 'PASS' as const : 'MISSING' as const })))],
        changed_files: [], changed_files_count: 0, changed_lines_total: 0, required_reviews: {},
        scope_category: 'decomposed-parent', profile_review_decisions: null, evidence, blockers,
        point_in_time_snapshot: point, final_report_contract: contract,
        final_closeout: buildAggregateCloseout({ taskId, generated, auditStatus: status, reviewsRoot, proof,
            activeProfile: taskMetadata?.profile || null, reviewIntegrity, contract })
    };
}
