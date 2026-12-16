import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { bindContainedDestination, createContainedFile, removeBoundContainedPath, type ContainedDestination } from '../../core/contained-filesystem';
import { readTaskQueueStatusToken } from '../../core/active-task-state';
import {
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    replaceTaskMdTableCell,
    type CanonicalActiveTaskQueueRow
} from '../../core/task-md-table';
import { parseTaskQueueEntriesFromContent, type TaskQueueEntry } from '../../core/task-queue-read';
import { writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import { appendMandatoryTaskEvent, assertValidTaskId, inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { assertTaskTimelineReadSnapshotCurrent, captureTaskTimelineReadSnapshotSha256,
    withTaskTimelineFileReadSnapshot } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import { isPathRealpathInsideRoot } from '../../core/orchestrator-paths';
import { isCanonicalTaskId } from '../../core/task-ids';
import { isPlainRecord } from '../../core/records';
import { withTaskQueueStatusSyncLock } from '../../cli/commands/gate-flows/task/task-queue-sync';
import { isWorkPackageContractSplitRequiredGuardKind, readCurrentSplitPublicationSource, readSplitRequiredLatchEvidence,
    resolveSplitRequiredArtifactPath } from '../next-step/next-step-split-required-latch';
import {
    extractExplicitLinkedChildTaskIds,
    formatDecomposedTaskProvenanceNote
} from '../next-step/next-step-task-queue';
import { joinOrchestratorPath, normalizePath, stringSha256 } from '../shared/helpers';
import { isStrictDecompositionWipSuspensionRequired } from '../next-step/next-step-strict-decomposition-wip';
import { readStaleRetainedWip } from '../split-required/split-required-wip-decomposition';
import { getStrictDecompositionDecisionEvidence, resolveStrictDecompositionDecisionArtifactPath } from './strict-decomposition-decision';
import { describeUnreadableTaskQueue, readContainedBoundedBytes, readContainedBoundedText,
    readContainedTaskQueueText } from './strict-decomposition-plan';
import {
    normalizeStrictDecompositionWorkPackageContract,
    readStrictDecompositionWorkPackageContractFile,
    validateStrictDecompositionWorkPackageFindingSources,
    type StrictDecompositionWorkPackage,
    type StrictDecompositionWorkPackageContract
} from './strict-decomposition-work-package-contract';

export const DECOMPOSITION_CHILDREN_MATERIALIZED_EVENT = 'DECOMPOSITION_CHILDREN_MATERIALIZED';
export const DECOMPOSITION_CHILDREN_ARTIFACT_SUFFIX = '-decomposition-children.json';

export type DecompositionChildrenSource = 'strict-decomposition-decision' | 'split-required-latch';

export interface MaterializeDecompositionChildrenOptions {
    repoRoot: string;
    taskId: unknown;
    workPackageContractPath?: unknown;
    cliPrefix: string;
}

export interface MaterializeDecompositionChildrenResult {
    status: 'MATERIALIZED' | 'ALREADY_MATERIALIZED' | 'BLOCKED';
    outputLines: string[];
    childTaskIds: string[];
    artifactPath: string | null;
}

interface ResolvedSplitSource {
    source: DecompositionChildrenSource;
    sourceEventSha256: string;
    sourceArtifactSha256: string;
    sourceArtifactPath: string;
    childrenAlreadyLinked?: boolean;
    contract: StrictDecompositionWorkPackageContract;
    wipSuspensionRequired: boolean;
    /** The latch WIP was captured at another HEAD, so children start from the current HEAD without restoring it. */
    staleParentWip?: boolean;
}

const AUTO_SPLIT_CHILD_NOTES_PATTERN = /^Parent: (\S+) \(work package \d+ of \d+; contract sha256 [0-9a-f]+\)\./u;

/**
 * The parent of a row that a split-required latch (auto-split) created, read from the generated row notes and the
 * parent's materialization artifact; null for any other row, including strict-decomposition children.
 */
export function readAutoSplitParentTaskId(reviewsRoot: string, taskId: string, notes: string | null | undefined): string | null {
    const parentTaskId = AUTO_SPLIT_CHILD_NOTES_PATTERN.exec(String(notes || '').trim())?.[1] ?? '';
    if (!isCanonicalTaskId(parentTaskId)) return null;
    try {
        const artifact: unknown = JSON.parse(fs.readFileSync(
            path.join(reviewsRoot, `${parentTaskId}${DECOMPOSITION_CHILDREN_ARTIFACT_SUFFIX}`), 'utf8'));
        return isPlainRecord(artifact) && artifact.task_id === parentTaskId && artifact.source === 'split-required-latch'
            && Array.isArray(artifact.child_task_ids) && artifact.child_task_ids.includes(taskId) ? parentTaskId : null;
    } catch {
        return null;
    }
}

const MAX_TITLE_LENGTH = 180;
const MAX_NOTES_FRAGMENT_LENGTH = 600;
const hashBytes = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const REQUIRED_REVIEWS_SENTENCE_PATTERN = /(^|[.!?]\s+|;\s*|\r?\n[ \t]*)(required\s+reviews\b|reviews(?=\s*:))/giu;

function sanitizeCell(value: string, maxLength: number): string {
    const text = value.replace(/[|\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength - 3).trimEnd()}...` : text;
}

function asSentence(value: string): string {
    const text = sanitizeCell(value, MAX_NOTES_FRAGMENT_LENGTH);
    return /[.!?]$/u.test(text) ? text : `${text}.`;
}

function readExpectedTaskSummary(repoRoot: string, taskId: string): string | null {
    const taskModePath = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-task-mode.json`));
    if (!isPathRealpathInsideRoot(taskModePath, repoRoot, { allowMissing: true })) return null;
    const source = readContainedBoundedText(repoRoot, path.relative(repoRoot, taskModePath), 1024 * 1024);
    if (source.status === 'missing') return '';
    if (source.status !== 'read') return null;
    try {
        const taskMode: unknown = JSON.parse(source.text);
        const summary = taskMode && typeof taskMode === 'object' ? (taskMode as Record<string, unknown>).task_summary : null;
        if (typeof summary === 'string' && summary.trim()) return summary.trim();
    } catch {
        // The recorded split still binds its own summary when task-mode evidence is unavailable.
    }
    return '';
}

function unionReviewTypes(rawContract: unknown): string[] {
    const packages = rawContract && typeof rawContract === 'object'
        ? (rawContract as Record<string, unknown>).work_packages
        : null;
    if (!Array.isArray(packages)) return [];
    const types = packages.flatMap((entry) => (
        entry && typeof entry === 'object' && Array.isArray((entry as Record<string, unknown>).required_review_types)
            ? ((entry as Record<string, unknown>).required_review_types as unknown[]).map((type) => String(type).trim().toLowerCase())
            : []
    ));
    return [...new Set(types)];
}

function resolveSplitSource(
    repoRoot: string,
    taskId: string,
    parent: TaskQueueEntry,
    contractPath: unknown
): ResolvedSplitSource | string {
    const hasContractPath = String(contractPath || '').trim().length > 0;
    const reviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const source = readCurrentSplitPublicationSource(repoRoot, eventsRoot, taskId).source;
    if (!source) return `No authenticated split decision exists for ${taskId}. The current timeline does not record this split-required artifact.`;
    if (source.kind === 'strict-decomposition-decision') {
        const strictPath = resolveStrictDecompositionDecisionArtifactPath(repoRoot, taskId);
        if (!isPathRealpathInsideRoot(strictPath, repoRoot, { allowMissing: true })) {
            return `The ${taskId} strict decision artifact must stay inside the original repository.`;
        }
        const taskSummary = readExpectedTaskSummary(repoRoot, taskId);
        if (taskSummary === null) return `The ${taskId} task-mode evidence must be readable inside the original repository.`;
        const input = readContainedBoundedBytes(repoRoot, path.relative(repoRoot, strictPath), 1024 * 1024);
        if (input.status !== 'read' || !source.artifactSha256 || hashBytes(input.bytes) !== source.artifactSha256) {
            return `The current STRICT_DECOMPOSITION_DECISION_RECORDED event of ${taskId} does not record this split-required artifact. `
                + 'Check the source artifact and rerun next-step.';
        }
        const decision = getStrictDecompositionDecisionEvidence(repoRoot, taskId, strictPath, taskSummary, '', taskSummary,
            input.bytes);
        if (decision.evidence_status !== 'PASS' || decision.decision !== 'split-required') {
            return `The ${taskId} authenticated split decision is invalid. Check its evidence and rerun next-step.`;
        }
        if (hasContractPath) {
            return 'The authenticated split-required decision already binds its work-package contract; omit --work-package-contract-path.';
        }
        const contract: StrictDecompositionWorkPackageContract = JSON.parse(input.bytes.toString('utf8')).work_package_contract;
        return { source: 'strict-decomposition-decision', sourceEventSha256: source.eventSha256,
            sourceArtifactSha256: source.artifactSha256, sourceArtifactPath: strictPath, contract,
            wipSuspensionRequired: isStrictDecompositionWipSuspensionRequired({ repoRoot, taskId, evidence: decision }) };
    }
    if (readTaskQueueStatusToken(parent.status) !== 'SPLIT_REQUIRED') {
        return `The current latch of ${taskId} requires a SPLIT_REQUIRED parent row. Rerun next-step.`;
    }
    const latchPath = resolveSplitRequiredArtifactPath(reviewsRoot, taskId);
    if (!source.artifactSha256
        || source.artifactPath !== normalizePath(latchPath) || !isPathRealpathInsideRoot(latchPath, repoRoot)) {
        return `The SPLIT_REQUIRED latch of ${taskId} cannot source child rows without current contained, authenticated evidence.`;
    }
    if (source.phase === 'resumed') return `The ${taskId} split latch has already been cleared. Rerun next-step for the parent.`;
    const latch = readSplitRequiredLatchEvidence({ reviewsRoot, eventsRoot, taskId,
        publicationSource: { repoRoot, eventSha256: source.eventSha256, artifactSha256: source.artifactSha256 } });
    if (latch.artifact_sha256 !== source.artifactSha256 || latch.guard_kind !== source.guardKind) {
        return `The SPLIT_REQUIRED latch of ${taskId} differs from its current authenticated publication source.`;
    }
    if (!latch.valid || !isWorkPackageContractSplitRequiredGuardKind(latch.guard_kind)) {
        return `The SPLIT_REQUIRED latch of ${taskId} cannot source child rows: ${latch.valid ? `guard kind ${latch.guard_kind} has its own repair materialization` : latch.reason}.`;
    }
    if (!hasContractPath) {
        return `The SPLIT_REQUIRED latch of ${taskId} names no children; pass --work-package-contract-path with the root-cause work-package contract.`;
    }
    const rawContract = readStrictDecompositionWorkPackageContractFile(repoRoot, contractPath);
    const contract = normalizeStrictDecompositionWorkPackageContract(
        taskId,
        rawContract,
        unionReviewTypes(rawContract) as StrictDecompositionWorkPackage['required_review_types'],
        String(parent.profile || 'strict').trim().toLowerCase()
    );
    const sourceViolations = validateStrictDecompositionWorkPackageFindingSources(repoRoot, taskId, contract);
    if (sourceViolations.length > 0) {
        return `WorkPackageContract finding sources are invalid: ${sourceViolations.join(' ')}`;
    }
    // A latch captures its WIP when the latch is recorded; its rows add no suspension of their own.
    const staleParentWip = readStaleRetainedWip({ repoRoot, taskId, guardKind: latch.guard_kind as 'scope_budget' | 'review_cycle',
        preflightPath: path.join(reviewsRoot, `${taskId}-preflight.json`) }) !== null;
    return { source: 'split-required-latch', sourceEventSha256: source.eventSha256,
        sourceArtifactSha256: source.artifactSha256, sourceArtifactPath: latchPath,
        childrenAlreadyLinked: source.phase === 'children-linked', contract, wipSuspensionRequired: false, staleParentWip };
}

const STALE_PARENT_WIP_NOTE = 'Parent WIP: stale (HEAD moved after its capture), not restored; start from the current HEAD.';

function buildChildNotes(parentTaskId: string, pkg: StrictDecompositionWorkPackage, index: number, total: number, contractSha: string,
    staleParentWip: boolean): string {
    return [
        `Parent: ${parentTaskId} (work package ${index + 1} of ${total}; contract sha256 ${contractSha.slice(0, 12)}).`,
        ...(staleParentWip ? [STALE_PARENT_WIP_NOTE] : []),
        `Root cause area: ${pkg.root_cause_area}.`,
        `Obligations: ${pkg.scope_obligations.map(asSentence).join(' ')}`,
        `Verify: ${pkg.validation_contract.map(asSentence).join(' ')}`,
        ...(pkg.required_review_types.length > 0 ? [`Required reviews: ${pkg.required_review_types.join(', ')}.`] : [])
    ].join(' ');
}

/** Generated notes must carry exactly the package's review declaration and no child-list marker of their own. */
function findChildNotesViolation(childTaskId: string, notes: string, pkg: StrictDecompositionWorkPackage, knownTaskIds: string[]): string | null {
    const declarations = [...notes.matchAll(REQUIRED_REVIEWS_SENTENCE_PATTERN)].length;
    if (declarations !== (pkg.required_review_types.length > 0 ? 1 : 0)) {
        return `work package ${childTaskId} text would add another review declaration to its TASK.md notes`;
    }
    if (extractExplicitLinkedChildTaskIds(notes, knownTaskIds, childTaskId).length > 0) {
        return `work package ${childTaskId} text would read as a child-task list in its TASK.md notes`;
    }
    return null;
}

function buildChildRows(params: {
    parentRow: CanonicalActiveTaskQueueRow;
    contract: StrictDecompositionWorkPackageContract;
    contractSha: string;
    knownTaskIds: string[];
    today: string;
    staleParentWip: boolean;
}): { rows: string[]; violations: string[] } {
    const packages = params.contract.work_packages;
    const violations: string[] = [];
    const titles = new Set<string>();
    const rows = packages.map((pkg, index) => {
        const title = sanitizeCell(pkg.objective, MAX_TITLE_LENGTH);
        if (titles.has(title.toLowerCase())) violations.push(`work package ${pkg.task_id} repeats the title of another package`);
        titles.add(title.toLowerCase());
        const notes = buildChildNotes(params.parentRow.taskId, pkg, index, packages.length, params.contractSha, params.staleParentWip);
        const violation = findChildNotesViolation(pkg.task_id, notes, pkg, params.knownTaskIds);
        if (violation) violations.push(violation);
        const cells = [pkg.task_id, 'TODO', params.parentRow.priority, params.parentRow.area, title,
            params.parentRow.owner, params.today, pkg.profile, notes];
        return `| ${cells.join(' | ')} |`;
    });
    return { rows, violations };
}

function findInsertionLineIndex(parentRow: CanonicalActiveTaskQueueRow, rows: readonly CanonicalActiveTaskQueueRow[]): number {
    const prefix = `${parentRow.taskId.toLowerCase()}-`;
    return rows.reduce((lineIndex, row) => (
        row.taskId.toLowerCase().startsWith(prefix) ? Math.max(lineIndex, row.lineIndex) : lineIndex
    ), parentRow.lineIndex);
}

function assessExistingRows(
    taskEntries: Map<string, TaskQueueEntry>,
    parentTaskId: string,
    childTaskIds: string[]
): 'none' | 'complete' | string {
    const parentNotes = taskEntries.get(parentTaskId)?.notes || '';
    const linked = extractExplicitLinkedChildTaskIds(parentNotes, taskEntries.keys(), parentTaskId);
    const existing = childTaskIds.filter((childTaskId) => taskEntries.has(childTaskId));
    if (existing.length === childTaskIds.length && linked.length === childTaskIds.length
        && childTaskIds.every((childTaskId) => linked.includes(childTaskId))) {
        return 'complete';
    }
    if (existing.length === 0 && linked.length === 0 && !/\bdecomposition\s+source\s*:/iu.test(parentNotes)) {
        return 'none';
    }
    return `TASK.md already holds part of this decomposition (existing child rows: ${existing.join(', ') || 'none'}; `
        + `linked children: ${linked.join(', ') || 'none'}). Complete or remove the partial rows and links by hand, then rerun this command.`;
}

function blocked(cliPrefix: string, taskId: string, reason: string): MaterializeDecompositionChildrenResult {
    return {
        status: 'BLOCKED',
        outputLines: [
            'DECOMPOSITION_CHILDREN_BLOCKED',
            `TaskId: ${taskId}`,
            `Reason: ${reason}`,
            `NextStep: ${cliPrefix} next-step "${taskId}" --repo-root "."`
        ],
        childTaskIds: [],
        artifactPath: null
    };
}

interface MaterializationContext {
    repoRoot: string;
    taskId: string;
    taskPath: string;
    artifactPath: string;
    cliPrefix: string;
    workPackageContractPath: unknown;
}

function readMatchingPublicationSource(context: MaterializationContext, resolved: ResolvedSplitSource) {
    const eventsRoot = joinOrchestratorPath(context.repoRoot, 'runtime/task-events');
    const current = readCurrentSplitPublicationSource(context.repoRoot, eventsRoot, context.taskId).source;
    return current?.kind === resolved.source && current.eventSha256 === resolved.sourceEventSha256
        && current.artifactSha256 === resolved.sourceArtifactSha256 ? current : null;
}

function matchesPublicationSourceBytes(context: MaterializationContext, resolved: ResolvedSplitSource): boolean {
    const input = readContainedBoundedBytes(context.repoRoot, path.relative(context.repoRoot, resolved.sourceArtifactPath), 1024 * 1024);
    return input.status === 'read' && hashBytes(input.bytes) === resolved.sourceArtifactSha256;
}

function resolveMaterializationTimeline(context: MaterializationContext): string {
    return joinOrchestratorPath(context.repoRoot, path.join('runtime', 'task-events', `${context.taskId}.jsonl`));
}

function findMaterializationReceipt(context: MaterializationContext, sourceEventSha256: string): {
    authenticated: boolean;
    receipt: Record<string, unknown> | null;
} {
    const timeline = resolveMaterializationTimeline(context);
    if (!isPathRealpathInsideRoot(timeline, context.repoRoot)) return { authenticated: false, receipt: null };
    let afterSource = false;
    let receipt: Record<string, unknown> | null = null;
    const inspection = inspectTaskEventFile(timeline, context.taskId, { onIntegrityEvent: event => {
        if (isPlainRecord(event.integrity) && event.integrity.event_sha256 === sourceEventSha256) afterSource = true;
        if (afterSource && event.event_type === DECOMPOSITION_CHILDREN_MATERIALIZED_EVENT && event.actor === 'gate'
            && event.outcome === 'INFO') receipt = isPlainRecord(event.details) ? event.details : null;
    } });
    const authenticated = afterSource && isAuthenticatedTaskHistoryStatus(inspection.status) && inspection.violations.length === 0;
    return { authenticated, receipt: authenticated ? receipt : null };
}

function hasMatchingMaterializationArtifact(context: MaterializationContext, resolved: ResolvedSplitSource,
    contractSha: string): boolean {
    const { receipt } = findMaterializationReceipt(context, resolved.sourceEventSha256);
    if (receipt?.source !== resolved.source || receipt.work_package_contract_sha256 !== contractSha
        || receipt.artifact_path !== normalizePath(context.artifactPath)) return false;
    const artifact = readContainedBoundedBytes(context.repoRoot, path.relative(context.repoRoot, context.artifactPath), 1024 * 1024);
    if (artifact.status !== 'read' || hashBytes(artifact.bytes) !== receipt.artifact_sha256) return false;
    const parsed: unknown = JSON.parse(artifact.bytes.toString('utf8'));
    return isPlainRecord(parsed) && parsed.task_id === context.taskId && parsed.source === resolved.source
        && parsed.source_artifact_sha256 === resolved.sourceArtifactSha256 && parsed.work_package_contract_sha256 === contractSha;
}

function isExactMaterializationRetry(context: MaterializationContext, resolved: ResolvedSplitSource,
    contractSha: string): boolean {
    const timeline = resolveMaterializationTimeline(context);
    if (!isPathRealpathInsideRoot(timeline, context.repoRoot)) return false;
    try {
        return withTaskTimelineFileReadSnapshot(timeline, () => {
            const current = readMatchingPublicationSource(context, resolved);
            if (!current || (current.kind === 'split-required-latch' && current.phase === 'resumed')) return false;
            const timelineSha256 = captureTaskTimelineReadSnapshotSha256(timeline);
            if (!hasMatchingMaterializationArtifact(context, resolved, contractSha)
                || !matchesPublicationSourceBytes(context, resolved)) return false;
            assertTaskTimelineReadSnapshotCurrent(timeline, timelineSha256);
            return true;
        });
    } catch {
        // A replaced journal or unreadable receipt provides no exact-retry evidence.
        return false;
    }
}

function buildQueueChange(original: string, parentTaskId: string, contract: StrictDecompositionWorkPackageContract,
    contractSha: string, childTaskIds: string[], staleParentWip: boolean): string | { next: string } {
    const parsed = parseCanonicalActiveTaskQueue(original);
    if (!parsed.found) return parsed.unavailableReason || 'Canonical Active Queue table not found.';
    const parentRow = parsed.rows.find((row) => row.taskId === parentTaskId);
    if (!parentRow) return `TASK.md has no ${parentTaskId} row.`;
    const collisions = childTaskIds.filter((childTaskId) => parsed.rows.some((row) => row.taskId === childTaskId));
    if (collisions.length > 0) return `TASK.md already has rows ${collisions.join(', ')}.`;
    const knownTaskIds = [...parsed.rows.map((row) => row.taskId), ...childTaskIds];
    const today = new Date().toISOString().slice(0, 10);
    const childRows = buildChildRows({ parentRow, contract, contractSha, knownTaskIds, today, staleParentWip });
    if (childRows.violations.length > 0) return `The work-package contract cannot become TASK.md rows: ${childRows.violations.join('; ')}.`;
    const provenance = formatDecomposedTaskProvenanceNote({ source: 'orchestrator', childTaskIds, recordedOn: today });
    const parentNotes = parentRow.notes.trim() ? `${parentRow.notes.trim()} ${provenance}` : provenance;
    const linked = extractExplicitLinkedChildTaskIds(parentNotes, knownTaskIds, parentTaskId);
    if (linked.length !== childTaskIds.length || childTaskIds.some((childTaskId) => !linked.includes(childTaskId))) {
        return `The parent notes would not link exactly ${childTaskIds.join(', ')} (parsed: ${linked.join(', ') || 'none'}).`;
    }
    const updatedParentLine = replaceTaskMdTableCell(parentRow.rawLine, 8, ` ${parentNotes} `);
    if (!updatedParentLine) return 'Failed to replace the TASK.md parent notes cell.';
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const lines = original.split(/\r?\n/u);
    lines[parentRow.lineIndex] = updatedParentLine;
    lines.splice(findInsertionLineIndex(parentRow, parsed.rows) + 1, 0, ...childRows.rows);
    return { next: formatActiveTaskQueueTable(lines.join(newline)) };
}

/** Publish against the current signed source while holding the existing queue and canonical event locks. */
function recordMaterialization(context: MaterializationContext, resolved: ResolvedSplitSource, contractSha: string,
    childTaskIds: string[], original: string, next: string): void {
    const artifact = {
        schema_version: 1,
        event_source: 'materialize-decomposition-children',
        task_id: context.taskId,
        recorded_at_utc: new Date().toISOString(),
        source: resolved.source,
        source_artifact_sha256: resolved.sourceArtifactSha256,
        work_package_contract_sha256: contractSha,
        child_task_ids: childTaskIds,
        task_queue_sha256_before: stringSha256(original),
        task_queue_sha256_after: stringSha256(next)
    };
    const serialized = Buffer.from(`${JSON.stringify(artifact, null, 2)}\n`);
    const artifactSha256 = hashBytes(serialized);
    const publication: { artifact?: ContainedDestination } = {};
    const staleSourceMessage = `The ${context.taskId} authenticated split source changed before publication. Rerun next-step.`;
    try {
        appendMandatoryTaskEvent(joinOrchestratorPath(context.repoRoot, ''), context.taskId, DECOMPOSITION_CHILDREN_MATERIALIZED_EVENT, 'INFO',
            'Decomposition child rows materialized.', {
                artifact_path: normalizePath(context.artifactPath),
                artifact_sha256: artifactSha256,
                source: resolved.source,
                child_task_ids: childTaskIds,
                work_package_contract_sha256: contractSha
            }, {
                withCanonicalAppend: append => {
                    const current = readMatchingPublicationSource(context, resolved);
                    if (!current || (current.kind === 'split-required-latch' && current.phase !== 'open')
                        || !matchesPublicationSourceBytes(context, resolved)) throw new Error(staleSourceMessage);
                    writeTaskQueueFile(context.taskPath, next);
                    createContainedFile(context.repoRoot, context.artifactPath, serialized);
                    publication.artifact = bindContainedDestination(context.repoRoot, context.artifactPath);
                    append();
                },
                validateBeforeCanonicalAppend: () => {
                    if (!matchesPublicationSourceBytes(context, resolved)) throw new Error(staleSourceMessage);
                }
            });
    } catch (error) {
        const { authenticated, receipt } = findMaterializationReceipt(context, resolved.sourceEventSha256);
        if (receipt?.artifact_sha256 !== artifactSha256) {
            rollbackOwnQueueChange(context, original, next);
            if (authenticated && publication.artifact) {
                const written = readContainedBoundedBytes(context.repoRoot, path.relative(context.repoRoot, context.artifactPath), 1024 * 1024);
                if (written.status === 'read' && written.bytes.equals(serialized)) {
                    try { removeBoundContainedPath(publication.artifact); } catch { /* Leave a replaced or unreadable artifact untouched. */ }
                }
            }
        }
        throw error;
    }
}

/** Undo only this command's own change: the queue still holds exactly what it wrote, because the lock was never released. */
function rollbackOwnQueueChange(context: MaterializationContext, original: string, next: string): void {
    const current = readContainedTaskQueueText(context.repoRoot);
    if (current.status === 'read' && current.text === next) writeTaskQueueFile(context.taskPath, original);
}

function alreadyMaterialized(context: MaterializationContext, childTaskIds: string[]): MaterializeDecompositionChildrenResult {
    return {
        status: 'ALREADY_MATERIALIZED',
        outputLines: ['DECOMPOSITION_CHILDREN_ALREADY_MATERIALIZED', `TaskId: ${context.taskId}`, `Children: ${childTaskIds.join(', ')}`,
            `NextStep: ${context.cliPrefix} next-step "${context.taskId}" --repo-root "."`],
        childTaskIds,
        artifactPath: fs.existsSync(context.artifactPath) ? normalizePath(context.artifactPath) : null
    };
}

/** Eligibility, the queue write and its evidence share one queue-lock hold, so no other writer can interleave. */
function materializeUnderLock(context: MaterializationContext): MaterializeDecompositionChildrenResult {
    const queue = readContainedTaskQueueText(context.repoRoot);
    if (queue.status !== 'read') return blocked(context.cliPrefix, context.taskId, describeUnreadableTaskQueue());
    const original = queue.text;
    const taskEntries = parseTaskQueueEntriesFromContent(original);
    const parent = taskEntries.get(context.taskId);
    if (!parent) return blocked(context.cliPrefix, context.taskId, `TASK.md has no ${context.taskId} row.`);
    const token = readTaskQueueStatusToken(parent.status);
    if (token === 'DONE' || token === 'BLOCKED') {
        return blocked(context.cliPrefix, context.taskId, `${context.taskId} is ${token}; a terminal row cannot gain decomposition children.`);
    }
    const resolved = resolveSplitSource(context.repoRoot, context.taskId, parent, context.workPackageContractPath);
    if (typeof resolved === 'string') return blocked(context.cliPrefix, context.taskId, resolved);
    const childTaskIds = resolved.contract.work_packages.map((pkg) => pkg.task_id);
    const contractSha = stringSha256(JSON.stringify(resolved.contract)) || '';
    const existing = assessExistingRows(taskEntries, context.taskId, childTaskIds);
    if (existing === 'complete') {
        if (isExactMaterializationRetry(context, resolved, contractSha)) return alreadyMaterialized(context, childTaskIds);
        return blocked(context.cliPrefix, context.taskId, 'The existing child rows lack publication evidence for the current authenticated source and work-package contract.');
    }
    if (existing !== 'none') return blocked(context.cliPrefix, context.taskId, existing);
    if (resolved.childrenAlreadyLinked) return blocked(context.cliPrefix, context.taskId,
        'The current latch already recorded linked children. Restore its queue links through the parent navigator.');
    if (resolved.wipSuspensionRequired) {
        return blocked(context.cliPrefix, context.taskId, `The ${context.taskId} implementation WIP is not suspended yet, and child links would let `
            + 'navigation skip its suspension. Run next-step, which captures and suspends it, then rerun this command.');
    }
    const change = buildQueueChange(original, context.taskId, resolved.contract, contractSha, childTaskIds,
        resolved.staleParentWip === true);
    if (typeof change === 'string') return blocked(context.cliPrefix, context.taskId, change);
    recordMaterialization(context, resolved, contractSha, childTaskIds, original, change.next);
    return {
        status: 'MATERIALIZED',
        outputLines: [
            'DECOMPOSITION_CHILDREN_MATERIALIZED',
            `TaskId: ${context.taskId}`,
            `Source: ${resolved.source}`,
            `Children: ${childTaskIds.join(', ')}`,
            `TaskPath: ${normalizePath(context.taskPath)}`,
            `ArtifactPath: ${normalizePath(context.artifactPath)}`,
            `NextStep: ${context.cliPrefix} next-step "${context.taskId}" --repo-root "."`
        ],
        childTaskIds,
        artifactPath: normalizePath(context.artifactPath)
    };
}

/** Creates the child rows and the parent provenance note of an authenticated split, so next-step can mark the parent DECOMPOSED. */
export function materializeDecompositionChildren(options: MaterializeDecompositionChildrenOptions): MaterializeDecompositionChildrenResult {
    const repoRoot = path.resolve(options.repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const context: MaterializationContext = {
        repoRoot, taskId, cliPrefix: options.cliPrefix, workPackageContractPath: options.workPackageContractPath,
        taskPath: path.join(repoRoot, TASK_QUEUE_FILENAME),
        artifactPath: joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}${DECOMPOSITION_CHILDREN_ARTIFACT_SUFFIX}`))
    };
    return withTaskQueueStatusSyncLock<MaterializeDecompositionChildrenResult>(context.taskPath,
        (message) => blocked(options.cliPrefix, taskId, `TASK.md lock could not be acquired: ${message}`),
        () => materializeUnderLock(context));
}
