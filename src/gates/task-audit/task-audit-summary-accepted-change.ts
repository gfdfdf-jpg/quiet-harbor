import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { supportingDocsConflict } from '../next-step/next-step-preflight-workspace-readiness';
import { assertTaskRequiredReviewSelection } from '../preflight/classify-change-task-required-reviews';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { readPublishedCloseout, type PublishedCloseoutPaths } from './task-audit-published-closeout';
import { readRecoverableCloseoutContentHash } from './task-audit-summary-closeout-recovery';
import { readDocImpactSummary, safeReadJson, type BlockerEntry, type TaskQueueMetadata } from './task-audit-summary-collectors';
import type { FileOrderedEvents } from './task-audit-summary-cycle';
import { ACCEPTED_CONTENT_GATE, buildAcceptedContentBlocker, buildAuditedChangedFiles } from './task-audit-summary-drift';
import { checkUnpublishedCommitScope } from './task-audit-summary-staged-scope';
import type { TaskAuditEvent } from './task-audit-summary-lifecycle';
import { readPreflightSummary } from './task-audit-summary-preflight-collection';
import { normalizeDomainScopeFingerprints, supportingDocuments } from '../scope/domain-scope-fingerprints';
import type { FinalCloseoutArtifact } from './task-audit-summary-types';

/** The classified change together with the documents the audit accepted for it. */
export function readAuditedChange(repoRoot: string, reviewsRoot: string, taskId: string, taskMetadata: TaskQueueMetadata | null, completed = false) {
    const preflight = readPreflightSummary(reviewsRoot, taskId);
    let selectionBlocker: BlockerEntry | null = null;
    if (preflight.raw && taskMetadata) {
        try { assertTaskRequiredReviewSelection(taskId, taskMetadata.notes, preflight.requiredReviews, preflight.raw); }
        catch (error: unknown) {
            selectionBlocker = { gate: 'required-reviews-check', reason: error instanceof Error ? error.message : String(error) };
        }
    }
    const fullSuiteValidation = safeReadJson(path.join(reviewsRoot, `${taskId}-full-suite-validation.json`));
    const impact = safeReadJson(path.join(reviewsRoot, `${taskId}-doc-impact.json`));
    const docsSummary = readDocImpactSummary(impact);
    const reverted = impact?.outcome === 'PASS' && preflight.sha256 && impact.preflight_hash_sha256 === preflight.sha256
        && Array.isArray(impact.reverted_supporting_docs)
        ? impact.reverted_supporting_docs : [];
    const supporting = reverted.length && isPlainRecord(preflight.raw?.metrics) ? supportingDocuments(repoRoot,
        normalizeDomainScopeFingerprints(preflight.raw.metrics.domain_scope_fingerprints)) : [];
    const files = preflight.changedFiles.filter(file => !reverted.includes(file) || !supporting.includes(file));
    const { changedFiles, violations } = buildAuditedChangedFiles(repoRoot, files, docsSummary);
    if (!completed && supportingDocsConflict(repoRoot, preflight.raw, impact)) {
        violations.push('The supporting documents changed. Refresh doc-impact for the current files.');
    }
    return { preflight, selectionBlocker, fullSuiteValidation, docsSummary, changedFiles, docViolations: violations };
}

export function resolveCloseoutPaths(reviewsRoot: string, taskId: string): PublishedCloseoutPaths {
    return {
        json: path.join(reviewsRoot, `${taskId}-final-closeout.json`),
        markdown: path.join(reviewsRoot, `${taskId}-final-closeout.md`),
        report: path.join(reviewsRoot, `${taskId}-final-user-report.md`),
        ledger: path.join(path.dirname(reviewsRoot), 'task-ledger', `${taskId}.json`)
    };
}

interface AcceptedContentOptions {
    repoRoot: string; taskId: string; change: ReturnType<typeof readAuditedChange>; closeoutPaths: PublishedCloseoutPaths;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest; acceptedEvents: FileOrderedEvents | null;
}

/** Compares the files with the published closeout, or with the content `acceptedEvents` prove was accepted. */
function inspectAcceptedContent(options: AcceptedContentOptions): { blocker: BlockerEntry | null; recoveredContentHash: string | null } {
    const { repoRoot, taskId, acceptedEvents } = options;
    const finalCloseoutJsonPath = options.closeoutPaths.json;
    const { preflight, changedFiles } = options.change;
    let recoveredContentHash: string | null = null;
    const blocker = buildAcceptedContentBlocker(
        repoRoot,
        changedFiles,
        preflight.changedFiles,
        preflight.raw,
        finalCloseoutJsonPath,
        options.workspaceSnapshotRequest,
        acceptedEvents ? () => {
            recoveredContentHash = readRecoverableCloseoutContentHash({
                repoRoot, taskId, auditedFiles: changedFiles, finalCloseoutJsonPath, preflight, events: acceptedEvents
            });
            return recoveredContentHash;
        } : undefined
    );
    return { blocker, recoveredContentHash };
}

/** Whether a completed task with a closeout still has the content it was accepted with, and which closeout it keeps if not. */
export function inspectMaterializedCloseout(options: AcceptedContentOptions & {
    events: readonly TaskAuditEvent[]; completionPassed: boolean; isolatedTaskCommit?: boolean; lazyReports: boolean;
}): {
    hasMaterializedCloseout: boolean; blocker: BlockerEntry | null; recoveredContentHash: string | null;
    readKeptCloseout: () => FinalCloseoutArtifact | null;
} {
    const { closeoutPaths } = options;
    const hasMaterializedCloseout = fs.existsSync(closeoutPaths.json) || fs.existsSync(closeoutPaths.markdown);
    if (options.completionPassed && options.isolatedTaskCommit && !hasMaterializedCloseout) {
        const { preflight } = options.change;
        const reason = checkUnpublishedCommitScope(options.repoRoot, preflight.changedFiles, preflight.raw);
        return { hasMaterializedCloseout, readKeptCloseout: () => null, recoveredContentHash: null,
            blocker: reason ? { gate: ACCEPTED_CONTENT_GATE, reason } : null };
    }
    const inspectAccepted = () => options.completionPassed && hasMaterializedCloseout ? inspectAcceptedContent(options) : null;
    const accepted = options.lazyReports ? null : inspectAccepted();
    // Later work on its files changes nothing about a finished task: the closeout published for the accepted content stays.
    // Only the commit of the task needs that content still in place.
    let keptCloseout: FinalCloseoutArtifact | null | undefined;
    const readKeptCloseout = (): FinalCloseoutArtifact | null => {
        if (keptCloseout === undefined) {
            keptCloseout = !options.isolatedTaskCommit && (accepted ?? inspectAccepted())?.blocker
                ? readPublishedCloseout(closeoutPaths, options.taskId, options.events) : null;
        }
        return keptCloseout;
    };
    return { hasMaterializedCloseout, readKeptCloseout, recoveredContentHash: accepted?.recoveredContentHash ?? null,
        blocker: accepted?.blocker && !readKeptCloseout() ? accepted.blocker : null };
}
