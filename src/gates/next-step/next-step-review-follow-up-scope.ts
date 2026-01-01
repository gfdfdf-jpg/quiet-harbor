import * as fs from 'node:fs';
import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { validationDigest } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { readTaskQueueEntries, type TaskQueueEntry } from '../../core/task-queue-read';
import { withReviewArtifactReadSnapshot } from '../../gate-runtime/review-artifacts';
import { inspectTaskEventFile } from '../../gate-runtime/timeline/task-events-integrity';
import { extractParentFollowUpArtifactPaths } from '../review/review-follow-up-artifact-identity';
import { readReviewArtifactJsonRecord, recordString, resolveFollowUpArtifactPath } from '../review/review-follow-up-history';
import { checkGroupedPublicationRegistry } from '../review/review-follow-up-lineage';
import {
    buildTaskQueueFollowUpFingerprintIndex,
    extractGroupedReviewFollowUpCycleId,
    extractGroupedReviewFollowUpSnapshotHash,
    sha256JsonPayload,
    type TaskQueueFollowUpFingerprintIndex
} from '../review/review-follow-up-queue';
import { joinOrchestratorPath } from '../shared/helpers';
import { resolveAuthenticatedReviewFollowUpArtifactScope } from './next-step-review-follow-up-artifact-scope';
import { discoverGroupedFollowUpArtifactPaths } from './next-step-review-grouped-discovery';
import {
    resolveCurrentReviewFollowUpMaterializationBinding,
    type CurrentReviewFollowUpMaterializationBinding
} from './next-step-review-materialization-binding';
import { withNextStepReviewEvidenceSnapshot } from './next-step-review-timeline-evidence';

export interface AuthenticatedReviewFollowUpScope {
    status: 'not_applicable' | 'valid' | 'invalid';
    files: string[];
    diagnostics: string[];
    itemsByReview?: ReadonlyMap<string, Record<string, unknown>[]>;
}

/** A follow-up child of a parent task with the TASK.md registries that claim its provenance. */
interface FollowUpChild {
    repoRoot: string;
    parentTaskId: string;
    taskId: string;
    taskQueueEntries: ReadonlyMap<string, TaskQueueEntry>;
    taskQueueIndex: TaskQueueFollowUpFingerprintIndex;
    parentLinkedArtifactPaths: readonly string[];
}

type GroupedLaneBindings = NonNullable<ReturnType<TaskQueueFollowUpFingerprintIndex['groupedByTask']['get']>>;
type GroupedCycleIdentity = { snapshotHash: string; cycleId: string; groupFingerprint: string };

function invalidScope(...diagnostics: string[]): AuthenticatedReviewFollowUpScope {
    return { status: 'invalid', files: [], diagnostics };
}

function hasNoNativeFollowUpPublicationArtifacts(repoRoot: string, parentTaskId: string): boolean {
    const reviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const prefix = `${parentTaskId}-`;
    try {
        return !fs.readdirSync(reviewsRoot).some(name => name.startsWith(prefix) && (
            /^[a-z][a-z0-9_-]*-findings-follow-ups\.json$/u.test(name.slice(prefix.length))
            || name === `${prefix}grouped-publication-journal.json`
            || name === `${prefix}grouped-publication.lock`
        ));
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
}

/** A child without any follow-up provenance is an ordinary task only while the parent publication lineage agrees. */
function unclaimedChildIsOrdinary(
    repoRoot: string,
    parentTaskId: string,
    taskQueueEntries: ReadonlyMap<string, TaskQueueEntry>
): boolean {
    if (checkGroupedPublicationRegistry(repoRoot, parentTaskId, [...taskQueueEntries.values()])) return true;
    const parentTimeline = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${parentTaskId}.jsonl`));
    return inspectTaskEventFile(parentTimeline, parentTaskId).status === 'MISSING'
        && hasNoNativeFollowUpPublicationArtifacts(repoRoot, parentTaskId);
}

function resolvePerFindingScope(child: FollowUpChild): AuthenticatedReviewFollowUpScope {
    const { repoRoot, parentTaskId, taskId, parentLinkedArtifactPaths: artifactPaths } = child;
    if (!checkGroupedPublicationRegistry(repoRoot, parentTaskId, [...child.taskQueueEntries.values()])) {
        return invalidScope('Invalid grouped follow-up publication lineage.');
    }
    if (artifactPaths.length !== 1) {
        return invalidScope(
            `Per-finding review follow-up task '${taskId}' must resolve exactly one parent-bound materialization artifact; ` +
            `found ${artifactPaths.length}.`
        );
    }
    const followUpArtifactPath = resolveFollowUpArtifactPath(repoRoot, artifactPaths[0]);
    const followUpArtifact = followUpArtifactPath ? readReviewArtifactJsonRecord(followUpArtifactPath) : null;
    const materializationPolicy = isPlainRecord(followUpArtifact?.materialization_policy)
        ? followUpArtifact.materialization_policy
        : null;
    const summary = isPlainRecord(followUpArtifact?.summary) ? followUpArtifact.summary : null;
    const reviewType = recordString(followUpArtifact, 'review_type');
    const expectedFollowUpCount = typeof summary?.follow_up_obligation_count === 'number'
        && Number.isSafeInteger(summary.follow_up_obligation_count)
        && summary.follow_up_obligation_count > 0
        ? summary.follow_up_obligation_count
        : null;
    if (
        !followUpArtifactPath
        || !followUpArtifact
        || materializationPolicy?.mode !== 'per_finding'
        || !reviewType
        || expectedFollowUpCount === null
    ) {
        return invalidScope(`Per-finding review follow-up task '${taskId}' has incomplete materialization provenance.`);
    }
    const currentMaterializationBinding = resolveCurrentReviewFollowUpMaterializationBinding(
        repoRoot,
        path.dirname(followUpArtifactPath),
        parentTaskId
    );
    if (!currentMaterializationBinding || currentMaterializationBinding.mode !== 'per_finding') {
        return invalidScope(
            `Per-finding review follow-up task '${taskId}' does not match the current parent materialization mode and cycle.`
        );
    }
    const resolved = resolveAuthenticatedReviewFollowUpArtifactScope({
        repoRoot,
        taskQueueEntries: child.taskQueueEntries,
        taskQueueIndex: child.taskQueueIndex,
        parentTaskId,
        childTaskId: taskId,
        reviewType,
        followUpArtifactPath,
        expectedFollowUpCount,
        materializationMode: 'per_finding',
        currentMaterializationBinding
    });
    if (resolved.diagnostics.length > 0) return { status: 'invalid', files: [], diagnostics: resolved.diagnostics };
    return resolved.files.length === 0
        ? invalidScope('Authenticated per-finding follow-up artifact contains no usable evidence scope.')
        : { status: 'valid', files: resolved.files, diagnostics: [], itemsByReview: new Map([[reviewType, resolved.items ?? []]]) };
}

function readGroupedCycleIdentity(
    parentTaskId: string,
    childNotes: string,
    groupedFingerprint: string | undefined
): GroupedCycleIdentity | null {
    const snapshotHash = extractGroupedReviewFollowUpSnapshotHash(childNotes);
    const cycleId = extractGroupedReviewFollowUpCycleId(childNotes);
    if (!groupedFingerprint || !snapshotHash || !cycleId) return null;
    const recomputedGroupFingerprint = sha256JsonPayload({
        schema_version: 1,
        parent_task_id: parentTaskId,
        snapshot_hash: snapshotHash,
        cycle_id: cycleId,
        materialization_mode: 'grouped_by_parent'
    });
    return groupedFingerprint === recomputedGroupFingerprint
        ? { snapshotHash, cycleId, groupFingerprint: groupedFingerprint }
        : null;
}

function isCurrentGroupedCycle<T extends CurrentReviewFollowUpMaterializationBinding>(
    binding: T | null,
    cycle: GroupedCycleIdentity
): binding is T {
    return binding?.mode === 'grouped_by_parent'
        && binding.snapshotHash === cycle.snapshotHash
        && binding.cycleId === cycle.cycleId
        && binding.groupFingerprint === cycle.groupFingerprint;
}

function resolveExistingArtifactPaths(repoRoot: string, artifactPaths: readonly (string | null)[]): string[] {
    return artifactPaths
        .map((artifactPath) => resolveFollowUpArtifactPath(repoRoot, artifactPath))
        .filter((artifactPath): artifactPath is string => Boolean(artifactPath))
        .map((artifactPath) => path.resolve(artifactPath))
        .sort();
}

function resolveGroupedScope(
    child: FollowUpChild,
    laneBindings: GroupedLaneBindings,
    cycle: GroupedCycleIdentity
): AuthenticatedReviewFollowUpScope {
    const { repoRoot, parentTaskId, taskId, parentLinkedArtifactPaths } = child;
    const resolvedParentArtifactPaths = resolveExistingArtifactPaths(repoRoot, parentLinkedArtifactPaths);
    const resolvedLaneArtifactPaths = resolveExistingArtifactPaths(
        repoRoot, [...laneBindings.values()].map((binding) => binding.artifactPath)
    );
    const firstLaneArtifactPath = resolvedLaneArtifactPaths[0] || null;
    const currentBinding = firstLaneArtifactPath
        ? resolveCurrentReviewFollowUpMaterializationBinding(
            repoRoot,
            path.dirname(firstLaneArtifactPath),
            parentTaskId
        )
        : null;
    if (!isCurrentGroupedCycle(currentBinding, cycle)) {
        return invalidScope(
            `Grouped review follow-up task '${taskId}' does not match the current parent materialization snapshot and cycle.`
        );
    }
    const discoveredArtifacts = discoverGroupedFollowUpArtifactPaths({
        repoRoot,
        reviewsRoot: path.dirname(firstLaneArtifactPath as string),
        parentTaskId,
        childTaskId: taskId,
        snapshotHash: currentBinding.snapshotHash
    });
    const expectedArtifactPaths = [...new Set([
        ...resolvedParentArtifactPaths,
        ...discoveredArtifacts.paths
    ])].sort();
    if (
        resolvedParentArtifactPaths.length !== parentLinkedArtifactPaths.length
        || resolvedLaneArtifactPaths.length !== laneBindings.size
        || discoveredArtifacts.diagnostics.length > 0
        || JSON.stringify(expectedArtifactPaths) !== JSON.stringify(resolvedLaneArtifactPaths)
    ) {
        return invalidScope(
            `Grouped review follow-up task '${taskId}' lane set does not match the complete child materialization registry.`,
            ...discoveredArtifacts.diagnostics
        );
    }
    return collectGroupedLaneScopes(child, laneBindings, cycle);
}

function collectGroupedLaneScopes(
    child: FollowUpChild,
    laneBindings: GroupedLaneBindings,
    cycle: GroupedCycleIdentity
): AuthenticatedReviewFollowUpScope {
    const { repoRoot, parentTaskId } = child;
    const diagnostics: string[] = [];
    const scopeFiles: string[] = [];
    const itemsByReview = new Map<string, Record<string, unknown>[]>();
    for (const [reviewType, binding] of countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:1519', [...laneBindings.entries()]).sort(([left], [right]) => (countNextStepWork('visit:next-step-review-artifact-readers:event:1519'), left.localeCompare(right)))) {
        countNextStepWork('visit:next-step-review-artifact-readers:event:1519');
        const followUpArtifactPath = resolveFollowUpArtifactPath(repoRoot, binding.artifactPath);
        if (!followUpArtifactPath) {
            diagnostics.push(`Grouped ${reviewType} follow-up artifact path is missing, unsafe, or unreadable.`);
            continue;
        }
        const currentMaterializationBinding = resolveCurrentReviewFollowUpMaterializationBinding(
            repoRoot,
            path.dirname(followUpArtifactPath),
            parentTaskId
        );
        if (!isCurrentGroupedCycle(currentMaterializationBinding, cycle)) {
            diagnostics.push(
                `Grouped ${reviewType} follow-up does not match the current parent materialization snapshot and cycle.`
            );
            continue;
        }
        const resolved = resolveAuthenticatedReviewFollowUpArtifactScope({
            repoRoot,
            taskQueueEntries: child.taskQueueEntries,
            taskQueueIndex: child.taskQueueIndex,
            parentTaskId,
            childTaskId: child.taskId,
            reviewType,
            followUpArtifactPath,
            expectedFollowUpCount: binding.itemCount,
            materializationMode: 'grouped_by_parent',
            currentMaterializationBinding
        });
        diagnostics.push(...resolved.diagnostics);
        scopeFiles.push(...resolved.files);
        if (resolved.items) itemsByReview.set(reviewType, resolved.items);
    }
    if (diagnostics.length > 0) {
        return { status: 'invalid', files: [], diagnostics };
    }
    const files = [...new Set(scopeFiles)].sort();
    return files.length === 0
        ? invalidScope('Authenticated grouped follow-up artifacts contain no usable evidence scope.')
        : { status: 'valid', files, diagnostics: [], itemsByReview };
}

/** Compare the parent publication under the append lock without taking a second review read barrier. */
export function readFollowUpPublicationSha256(repoRoot: string, taskId: string): string | null {
    const parent = taskId.replace(/-F[1-9][0-9]*$/u, '');
    const registry = checkGroupedPublicationRegistry(repoRoot, parent);
    if (!registry) return null;
    const grouped = registry.get(taskId);
    if (grouped) return validationDigest(grouped);
    const rows = readTaskQueueEntries(repoRoot);
    const fingerprint = buildTaskQueueFollowUpFingerprintIndex(rows, parent)?.perFindingByTask.get(taskId);
    if (!fingerprint) return null;
    const paths = extractParentFollowUpArtifactPaths(rows.get(parent)?.notes ?? '', taskId);
    const artifact = paths.length === 1 && resolveFollowUpArtifactPath(repoRoot, paths[0]);
    if (!artifact) return null;
    const binding = resolveCurrentReviewFollowUpMaterializationBinding(repoRoot, path.dirname(artifact), parent);
    if (binding?.mode !== 'per_finding') return null;
    return validationDigest([fingerprint, binding.cycleId, binding.snapshotHash, paths[0], validationDigest(fs.readFileSync(artifact))]);
}

function resolveAuthenticatedGroupedReviewFollowUpScopeUnlocked(
    repoRoot: string,
    taskEntry: TaskQueueEntry | null
): AuthenticatedReviewFollowUpScope {
    const taskId = String(taskEntry?.taskId || '').trim();
    const parentTaskId = taskId.replace(/-F[1-9][0-9]*$/u, '');
    if (!taskId || parentTaskId === taskId) {
        return { status: 'not_applicable', files: [], diagnostics: [] };
    }
    const taskQueueEntries = readTaskQueueEntries(repoRoot);
    const taskQueueIndex = buildTaskQueueFollowUpFingerprintIndex(taskQueueEntries, parentTaskId);
    if (!taskQueueIndex) {
        return invalidScope('TASK.md follow-up index is unavailable.');
    }
    const laneBindings = taskQueueIndex.groupedByTask.get(taskId);
    const hasLaneBindings = laneBindings !== undefined && laneBindings.size > 0;
    const groupedFingerprint = taskQueueIndex.groupedFingerprintByTask.get(taskId);
    const perFindingFingerprint = taskQueueIndex.perFindingByTask.get(taskId);
    const parentLinkedArtifactPaths = extractParentFollowUpArtifactPaths(
        taskQueueEntries.get(parentTaskId)?.notes || '',
        taskId
    );
    const childClaimsReviewFollowUp = [taskEntry?.notes, taskQueueEntries.get(taskId)?.notes]
        .some(notes => /(?:^|\s)review_follow_up_/iu.test(notes || ''));
    if (
        !perFindingFingerprint
        && !groupedFingerprint
        && !hasLaneBindings
        && !childClaimsReviewFollowUp
        && parentLinkedArtifactPaths.length === 0
    ) {
        return unclaimedChildIsOrdinary(repoRoot, parentTaskId, taskQueueEntries)
            ? { status: 'not_applicable', files: [], diagnostics: [] }
            : invalidScope('Grouped child registry is missing or inconsistent with its publication lineage.');
    }
    if (perFindingFingerprint && (groupedFingerprint || hasLaneBindings)) {
        return invalidScope(`Review follow-up task '${taskId}' has ambiguous grouped and per-finding provenance.`);
    }
    const child: FollowUpChild = {
        repoRoot, parentTaskId, taskId, taskQueueEntries, taskQueueIndex, parentLinkedArtifactPaths
    };
    if (perFindingFingerprint) {
        return resolvePerFindingScope(child);
    }
    if (!hasLaneBindings) {
        return invalidScope(`Review follow-up task '${taskId}' is missing authenticated grouped lane bindings in TASK.md.`);
    }
    const cycle = readGroupedCycleIdentity(parentTaskId, taskEntry?.notes || '', groupedFingerprint);
    return cycle
        ? resolveGroupedScope(child, laneBindings, cycle)
        : invalidScope(`Grouped review follow-up task '${taskId}' has an invalid snapshot, cycle, or group fingerprint binding.`);
}

export function resolveAuthenticatedGroupedReviewFollowUpScope(
    repoRoot: string,
    taskEntry: TaskQueueEntry | null
): AuthenticatedReviewFollowUpScope {
    const taskId = String(taskEntry?.taskId || '').trim();
    const parentTaskId = taskId.replace(/-F[1-9][0-9]*$/u, '');
    const resolveWithinArtifactSnapshot = () => withReviewArtifactReadSnapshot(
        path.resolve(repoRoot),
        () => resolveAuthenticatedGroupedReviewFollowUpScopeUnlocked(repoRoot, taskEntry)
    );
    if (!taskId || parentTaskId === taskId) {
        return resolveWithinArtifactSnapshot();
    }
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    return withNextStepReviewEvidenceSnapshot(eventsRoot, parentTaskId, resolveWithinArtifactSnapshot);
}
