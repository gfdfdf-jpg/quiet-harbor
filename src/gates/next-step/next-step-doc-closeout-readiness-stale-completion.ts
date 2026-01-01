import * as path from 'node:path';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { readCloseoutLinkageRecovery } from '../completion/completion-linkage-recovery';
import {
    docImpactClaimsProjectMemoryEvidence,
    PROJECT_MEMORY_AFTER_DOC_IMPACT_VIOLATION
} from '../completion/completion-project-memory';
import { getClassificationConfig, isSafeOrdinaryDocumentationPath } from '../preflight/classify-change';
import { PROJECT_MEMORY_IMPACT_ASSESSED_EVENT } from '../project-memory-impact/project-memory-impact';
import { describePathList, stringSha256 } from '../scope/docs-only-delta-readiness';
import { normalizePath } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import type { PreflightCycleReadinessOptions } from './next-step-doc-closeout-readiness';
import {
    collectCloseoutTimelineEvents,
    readPassedDocImpactArtifact,
    type NextStepCloseoutTimelineSnapshot
} from './next-step-doc-closeout-readiness-evidence';
import type { PreflightWorkspaceReadiness } from './next-step-preflight-workspace-readiness';
import { findLatestTimelineEvent } from './next-step-timeline-readers';

type CloseoutEventsReader = () => readonly TimelineEventEntry[];

function getProjectMemoryOrderOnlyRecoveryReason(
    taskId: string,
    preflightPath: string,
    preflightSha256: string | null,
    docImpactPath: string,
    readEvents: CloseoutEventsReader
): string | null {
    const docImpact = readPassedDocImpactArtifact(docImpactPath);
    if (
        !preflightSha256
        || !docImpact
        || docImpactClaimsProjectMemoryEvidence(docImpact)
    ) {
        return null;
    }
    const events = readEvents();
    const latestPreflight = findLatestTimelineEvent(
        events,
        'PREFLIGHT_CLASSIFIED'
    );
    const latestCompletionFailure = findLatestTimelineEvent(
        events,
        'COMPLETION_GATE_FAILED'
    );
    const latestProjectMemoryImpact = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === PROJECT_MEMORY_IMPACT_ASSESSED_EVENT
    );
    const latestDocImpact = findLatestTimelineEvent(
        events,
        'DOC_IMPACT_ASSESSED'
    );
    if (
        !latestPreflight
        || !latestDocImpact
        || !latestCompletionFailure
        || !docImpactTimelineDetailsMatchArtifact(
            latestDocImpact.details,
            docImpact,
            taskId,
            preflightPath,
            preflightSha256
        )
        || latestDocImpact.sequence < latestPreflight.sequence
        || latestDocImpact.sequence >= latestCompletionFailure.sequence
    ) {
        return null;
    }
    const violations = Array.isArray(latestCompletionFailure?.details?.violations)
        ? latestCompletionFailure.details.violations.map((entry) => String(entry))
        : [];
    const orderMismatchStillPresent = Boolean(
        latestCompletionFailure
        && latestProjectMemoryImpact
        && latestDocImpact
        && latestProjectMemoryImpact.sequence <= latestDocImpact.sequence
        && latestCompletionFailure.sequence > latestDocImpact.sequence
    );
    const orderMismatchRecovered = Boolean(
        latestCompletionFailure
        && latestProjectMemoryImpact
        && latestProjectMemoryImpact.sequence > latestCompletionFailure.sequence
    );
    if (
        violations.length !== 1
        || violations[0] !== PROJECT_MEMORY_AFTER_DOC_IMPACT_VIOLATION
        || !latestProjectMemoryImpact
        || !latestDocImpact
        || !latestCompletionFailure
        || (!orderMismatchStillPresent && !orderMismatchRecovered)
    ) {
        return null;
    }
    return orderMismatchRecovered
        ? 'a newer project-memory assessment repaired the sole project-memory-after-doc-impact completion violation'
        : 'the latest completion failure contains only the recoverable project-memory-after-doc-impact ordering violation';
}

/** Gate evidence events that show the agent reran an evidence step after a completion failure. */
const CORRECTED_STEP_EVIDENCE_EVENTS: ReadonlySet<string> = new Set([
    'DOC_IMPACT_ASSESSED',
    PROJECT_MEMORY_IMPACT_ASSESSED_EVENT,
    'COMPILE_GATE_PASSED',
    'REVIEW_RECORDED',
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'FULL_SUITE_VALIDATION_PASSED',
    'FULL_SUITE_VALIDATION_WARNED',
    'FULL_SUITE_VALIDATION_SKIPPED'
]);

/**
 * A completion failure on a workspace that still matches the classified preflight's scope fingerprints exactly is not a
 * scope change: reclassifying would only re-record the same scope. The preflight therefore stays current when the failed
 * step is known, either because next-step itself detects the contradicting closeout evidence (it then routes to that
 * step) or because the agent already reran an evidence step after the failure (completion runs again). Without either,
 * nothing names the step to correct and the previous refresh route stays, so completion is never retried unchanged.
 */
function getUnchangedScopeCompletionFailureRecoveryReason(
    preflightWorkspaceReadiness: PreflightWorkspaceReadiness,
    readCloseoutEvidenceConflicts: () => readonly string[],
    readEvents: CloseoutEventsReader
): string | null {
    if (preflightWorkspaceReadiness.scopeFingerprintMatched !== true) {
        return null;
    }
    const events = readEvents();
    const latestPreflight = findLatestTimelineEvent(events, 'PREFLIGHT_CLASSIFIED');
    const latestFailure = findLatestTimelineEvent(events, 'COMPLETION_GATE_FAILED');
    if (!latestPreflight || !latestFailure || latestFailure.sequence < latestPreflight.sequence) {
        return null;
    }
    if (events.some((entry) => entry.sequence > latestFailure.sequence && CORRECTED_STEP_EVIDENCE_EVENTS.has(entry.event_type))) {
        return 'the workspace still matches the classified preflight scope fingerprints and an evidence step was rerun after the completion failure';
    }
    return readCloseoutEvidenceConflicts().length > 0
        ? 'the workspace still matches the classified preflight scope fingerprints and the contradicting closeout evidence names the step to rerun'
        : null;
}

function docImpactTimelineDetailsMatchArtifact(
    details: Record<string, unknown> | null,
    docImpact: Record<string, unknown>,
    taskId: string,
    preflightPath: string,
    preflightSha256: string
): boolean {
    if (!details) {
        return false;
    }
    const expectedDocsUpdated = Array.isArray(docImpact.docs_updated)
        ? docImpact.docs_updated.map((entry) => normalizePath(entry)).filter(Boolean).sort()
        : [];
    const actualDocsUpdated = Array.isArray(details.docs_updated)
        ? details.docs_updated.map((entry) => normalizePath(entry)).filter(Boolean).sort()
        : [];
    return String(details.task_id || '').trim() === taskId
        && normalizePath(String(details.preflight_path || '').trim()) === normalizePath(preflightPath)
        && String(details.preflight_hash_sha256 || '').trim().toLowerCase() === preflightSha256
        && String(details.decision || '').trim().toUpperCase() === String(docImpact.decision || '').trim().toUpperCase()
        && String(details.status || '').trim().toUpperCase() === String(docImpact.status || '').trim().toUpperCase()
        && String(details.outcome || '').trim().toUpperCase() === String(docImpact.outcome || '').trim().toUpperCase()
        && details.behavior_changed === docImpact.behavior_changed
        && details.changelog_updated === docImpact.changelog_updated
        && details.internal_changelog_updated === docImpact.internal_changelog_updated
        && details.project_memory_updated === docImpact.project_memory_updated
        && details.project_memory_update_not_needed === docImpact.project_memory_update_not_needed
        && stringSha256(actualDocsUpdated.join('\n')) === stringSha256(expectedDocsUpdated.join('\n'));
}

/** The documents a doc-impact record of this preflight names, when all are ordinary and no behavior changed. */
function readOrdinaryDocsOnlyUpdates(
    repoRoot: string,
    docImpact: Record<string, unknown>,
    taskId: string,
    preflightPath: string,
    preflightSha256: string
): string[] {
    if (String(docImpact.task_id || '').trim() !== taskId) {
        return [];
    }
    const evidencePreflightPath = normalizePath(String(docImpact.preflight_path || '').trim());
    const expectedPreflightPath = normalizePath(preflightPath);
    if (!evidencePreflightPath || evidencePreflightPath !== expectedPreflightPath) {
        return [];
    }
    const evidencePreflightHash = String(docImpact.preflight_hash_sha256 || '').trim().toLowerCase();
    if (!evidencePreflightHash || evidencePreflightHash !== preflightSha256) {
        return [];
    }
    const decision = String(docImpact.decision || '').trim().toUpperCase();
    const status = String(docImpact.status || '').trim().toUpperCase();
    const outcome = String(docImpact.outcome || '').trim().toUpperCase();
    if (
        decision !== 'DOCS_UPDATED'
        || status !== 'PASSED'
        || outcome !== 'PASS'
        || docImpact.behavior_changed !== false
    ) {
        return [];
    }
    const docsUpdated = Array.isArray(docImpact.docs_updated)
        ? [...new Set(docImpact.docs_updated.map((entry) => normalizePath(entry)).filter(Boolean))].sort()
        : [];
    if (docsUpdated.length === 0) {
        return [];
    }
    const classificationConfig = getClassificationConfig(repoRoot);
    if (docsUpdated.some((entry) => !isSafeOrdinaryDocumentationPath(entry, classificationConfig))) {
        return [];
    }
    return docsUpdated;
}

function getPassedOrdinaryDocsOnlyDocImpactUpdatedFiles(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    preflightSha256: string | null,
    docImpactPath: string,
    readEvents: CloseoutEventsReader
): string[] {
    const docImpact = safeReadJson(docImpactPath);
    if (!docImpact || !preflightSha256) {
        return [];
    }
    const docsUpdated = readOrdinaryDocsOnlyUpdates(repoRoot, docImpact, taskId, preflightPath, preflightSha256);
    if (docsUpdated.length === 0) {
        return [];
    }
    const events = readEvents();
    if (events.length === 0) {
        return [];
    }
    const latestPreflight = findLatestTimelineEvent(
        events,
        'PREFLIGHT_CLASSIFIED'
    );
    const latestDocImpactAssessed = findLatestTimelineEvent(
        events,
        'DOC_IMPACT_ASSESSED'
    );
    const latestCompletionFailure = findLatestTimelineEvent(
        events,
        'COMPLETION_GATE_FAILED'
    );
    if (
        !latestPreflight
        || !latestDocImpactAssessed
        || !latestCompletionFailure
        || !docImpactTimelineDetailsMatchArtifact(
            latestDocImpactAssessed.details,
            docImpact,
            taskId,
            preflightPath,
            preflightSha256
        )
        || latestDocImpactAssessed.sequence < latestPreflight.sequence
        || latestDocImpactAssessed.sequence < latestCompletionFailure.sequence
    ) {
        return [];
    }
    return docsUpdated;
}

export function buildStaleCompletionFailureDocCloseoutAllowance(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    preflightPath: string,
    preflightSha256: string | null,
    preflightWorkspaceReadiness: PreflightWorkspaceReadiness,
    docImpactPath: string,
    timelineSnapshot?: NextStepCloseoutTimelineSnapshot,
    readCloseoutEvidenceConflicts: () => readonly string[] = () => []
): PreflightCycleReadinessOptions {
    if (!preflightWorkspaceReadiness.ready) {
        return {};
    }
    if (readCloseoutLinkageRecovery(repoRoot, taskId, preflightPath,
        timelineSnapshot?.timelinePath || path.join(eventsRoot, `${taskId}.jsonl`))) {
        return {
            allowStaleCompletionFailureForDocCloseout: true,
            staleCompletionFailureDocCloseoutReason: 'canonical follow-up linkage is corrected and all original validation bindings remain unchanged'
        };
    }
    const readEvents = () => collectCloseoutTimelineEvents(eventsRoot, taskId, timelineSnapshot);
    const projectMemoryOrderRecoveryReason = getProjectMemoryOrderOnlyRecoveryReason(
        taskId,
        preflightPath,
        preflightSha256,
        docImpactPath,
        readEvents
    );
    if (projectMemoryOrderRecoveryReason) {
        return {
            allowStaleCompletionFailureForDocCloseout: true,
            staleCompletionFailureDocCloseoutReason: projectMemoryOrderRecoveryReason
        };
    }
    const unchangedScopeRecoveryReason = getUnchangedScopeCompletionFailureRecoveryReason(
        preflightWorkspaceReadiness,
        readCloseoutEvidenceConflicts,
        readEvents
    );
    if (unchangedScopeRecoveryReason) {
        return {
            allowStaleCompletionFailureForDocCloseout: true,
            staleCompletionFailureDocCloseoutReason: unchangedScopeRecoveryReason
        };
    }
    if (readPassedDocImpactArtifact(docImpactPath)) {
        const docImpactUpdatedFiles = getPassedOrdinaryDocsOnlyDocImpactUpdatedFiles(
            repoRoot,
            taskId,
            preflightPath,
            preflightSha256,
            docImpactPath,
            readEvents
        );
        if (docImpactUpdatedFiles.length > 0) {
            return {
                allowStaleCompletionFailureForDocCloseout: true,
                staleCompletionFailureDocCloseoutReason:
                    `latest doc-impact evidence records ordinary documentation updates ${describePathList(docImpactUpdatedFiles)} with behavior_changed=false`
            };
        }
        return {};
    }
    const acceptedDeltaFiles = [
        ...(preflightWorkspaceReadiness.acceptedDocsOnlyDeltaFiles || []),
        ...(preflightWorkspaceReadiness.acceptedCloseoutOnlyDeltaFiles || [])
    ];
    if (acceptedDeltaFiles.length > 0) {
        return {
            allowStaleCompletionFailureForDocCloseout: true,
            staleCompletionFailureDocCloseoutReason:
                `current workspace drift is limited to ordinary documentation/closeout updates ${describePathList(acceptedDeltaFiles)}`
        };
    }
    return {};
}
