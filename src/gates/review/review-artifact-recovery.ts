import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { joinOrchestratorPath, isPathRealpathInsideRoot } from '../../core/orchestrator-paths';
import { readReviewArtifactFileSha256, withReviewArtifactLock, writeArtifactFileAtomically } from '../../gate-runtime/review-artifacts';
import { readInvocationVerifiedTaskEventTimeline, readTaskTimelineRouteQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { routePreparedAfter } from '../../gate-runtime/timeline/task-route-query';
import { isAuthenticatedReviewRestartBoundary, isAuthenticatedReviewRestartEvent } from '../../gate-runtime/review/review-restart-boundary';
import { getCanonicalReviewContextPath } from '../review-context/review-context-paths';
import { canPreservePendingReview, readAuthenticatedRestartLane, taskEventSequence,
    type RestartLaneRequest } from '../review-remediation/review-remediation-restart-lane';
import { applyReviewContextEvent, createReviewContextPin, sameReviewContextPath, type ReviewContextRecoveryState } from './review-context-pins';
import type { ReviewDependencyTimelineEvent } from './review-dependencies';

export { sameReviewContextPath } from './review-context-pins';

const reviewTimelineSources = new WeakMap<object, string>();

/** Source association is only a lookup hint; replay authority always comes from the verified native timeline. */
export function rememberReviewTimelineSource(events: object, timelinePath: string): void {
    reviewTimelineSources.set(events, timelinePath);
}

interface CompileReplay {
    firstSequence: number;
    latestSequence: number;
    timestamps: readonly string[];
}

function compileReplayKey(event: Readonly<Record<string, unknown>>, nativeEnvelope = true): string | null {
    const details = event.details && typeof event.details === 'object' && !Array.isArray(event.details)
        ? event.details as Record<string, unknown> : null;
    const declaration = details?.compile_declaration && typeof details.compile_declaration === 'object'
        ? details.compile_declaration as Record<string, unknown> : null;
    const notApplicable = details?.compile_command_source === 'task_local' && declaration?.kind === 'not_applicable'
        && typeof declaration.reason === 'string' && declaration.reason.trim().length >= 20;
    if (event.event_type !== 'COMPILE_GATE_PASSED'
        || ((nativeEnvelope || event.actor != null) && event.actor !== 'gate') || event.outcome !== 'PASS'
        || details?.status !== 'PASSED' || details.exit_code !== 0
        || typeof details.preflight_path !== 'string' || !details.preflight_path.trim()
        || !Array.isArray(details.command_descriptors) || !notApplicable && !details.command_descriptors.length
        || !Array.isArray(details.compile_commands) || !notApplicable && !details.compile_commands.length) return null;
    const hashes = ['preflight_hash_sha256', 'scope_changed_files_sha256', 'scope_sha256', 'scope_content_sha256']
        .map(key => details[key]);
    if (hashes.some(value => typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value))) return null;
    return JSON.stringify([details.preflight_path, ...hashes, details.command_descriptors,
        details.compile_commands, details.workflow_config_path, details.commands_path,
        ...(declaration ? [declaration] : [])]);
}

function preservesCompiledReview(event: Readonly<Record<string, unknown>>, scope: RestartLaneRequest): boolean {
    const details = event.details;
    if (!isAuthenticatedReviewRestartEvent(event, scope.taskId)
        || isAuthenticatedReviewRestartBoundary(event, scope.taskId, scope.reviewType)
        || !isPlainRecord(details) || details.detection_source !== 'review_evidence_only'
        || details.detected_changed_files_count !== 0 || !Array.isArray(details.invalidated_review_types)
        || !Array.isArray(details.preserved_review_types) || !details.preserved_review_types.includes(scope.reviewType)) return false;
    const restart = readAuthenticatedRestartLane({ ...scope, event, index: taskEventSequence(event) - 1 });
    return !!restart && canPreservePendingReview({
        ...scope, preflightPath: typeof details.preflight_path === 'string' ? details.preflight_path : undefined
    }, restart, details);
}

/**
 * Rebuilding task evidence for exactly the same reviewed tree/policy/commands does not start a review cycle.
 * Only a preserved review may cross an evidence-only restart after both compiles.
 * Called only after a changed evidence binding or a missing current routing match, never on ordinary navigation.
 */
export function readAuthenticatedCompileReplay(timelinePath: string, taskId: string,
    reviewType?: string): CompileReplay | null {
    let key: string | null = null;
    let preflightSha256 = '';
    let passes: Array<{ sequence: number; timestamp: string }> = [];
    const inspection = inspectTaskEventFile(timelinePath, taskId, { onIntegrityEvent: event => {
        countNextStepWork('visit:compile_replay_verified_event');
        const type = String(event.event_type || '');
        if (reviewType && passes.length > 1 && type === 'REVIEW_CYCLE_RESTARTED'
            && preservesCompiledReview(event, { reviewType, preflightSha256, taskId,
                reviewsRoot: path.resolve(path.dirname(timelinePath), '../reviews') })) return;
        if (/^(?:TASK_(?:RESET|MODE_)|PREFLIGHT_|COHERENT_CYCLE_RESTARTED|REVIEW_CYCLE_RESTARTED|COMPILE_GATE_FAILED)/u.test(type)
            || event.outcome === 'FAIL') {
            key = null;
            passes = [];
        }
        if (type !== 'COMPILE_GATE_PASSED') return;
        const nextKey = compileReplayKey(event);
        const integrity = event.integrity as Record<string, unknown> | undefined;
        const sequence = Number(integrity?.task_sequence);
        const timestamp = String(event.timestamp_utc || '').trim();
        if (!nextKey || !Number.isInteger(sequence) || sequence < 1 || !timestamp) {
            key = null;
            passes = [];
            return;
        }
        if (key !== nextKey) passes = [];
        key = nextKey;
        preflightSha256 = String((event.details as Record<string, unknown>).preflight_hash_sha256);
        passes.push({ sequence, timestamp });
    } });
    // onIntegrityEvent visits signed events only, so a legacy-prefixed history is a genuine PASS here.
    return isAuthenticatedTaskHistoryStatus(inspection.status) && passes.length > 1 ? {
        firstSequence: passes[0].sequence,
        latestSequence: passes[passes.length - 1].sequence,
        timestamps: passes.map(pass => pass.timestamp)
    } : null;
}

/** CLI readers use ordinal sequences; map the verified replay boundary back to that same source array. */
export function resolveReviewCompileFloorSequence(
    events: readonly ReviewDependencyTimelineEvent[], latestSequence: number | null, reviewType?: string
): number | null {
    const source = reviewTimelineSources.get(events);
    if (!source || latestSequence == null) return latestSequence;
    const compiles = events.filter(event => (countNextStepWork('visit:compile_replay_candidate'), event.event_type === 'COMPILE_GATE_PASSED'));
    if (compiles.length < 2) return latestSequence;
    const latest = compiles[compiles.length - 1];
    const previous = compiles[compiles.length - 2];
    const key = compileReplayKey(latest as unknown as Record<string, unknown>, false);
    if (!key || key !== compileReplayKey(previous as unknown as Record<string, unknown>, false)) return latestSequence;
    const taskId = String(latest.task_id || latest.details?.task_id || '').trim();
    if (!taskId) return latestSequence;
    const replay = readAuthenticatedCompileReplay(source, taskId, reviewType);
    return replay && replay.latestSequence === latest.integrity?.task_sequence
        ? compiles.find(event => event.integrity?.task_sequence === replay.firstSequence)?.sequence ?? latestSequence
        : latestSequence;
}

/** Missing launch-control authority cannot be reconstructed, so a review-evidence-only restart retires its attempt. */
export const LOST_LAUNCH_CONTROL_RECOVERY = 'Run next-step: it repeats only this review with a fresh reviewer through '
    + 'restart-review-cycle --review-evidence-only, and finished reviews of other lanes stay valid. '
    + 'Do not reconstruct missing or corrupt launch-control or lane-reservation evidence.';

/**
 * A started launch can be failed using its authenticated control evidence even if its prompt was lost. The reviewer
 * already read its inputs, so this is lost evidence of this review only: next-step closes the attempt through the
 * failed-launch recovery, or through a review-evidence-only restart if the launch-control evidence is lost as well.
 */
export function reviewerPromptRecovery(gateName: string): string {
    if (gateName === 'complete-reviewer-launch') {
        return 'Run next-step: it closes this authenticated started attempt through record-reviewer-launch-failed and '
            + 'repeats only this review with a fresh attempt. Do not restore or reconstruct the lost reviewer input.';
    }
    if (gateName === 'prepare-reviewer-launch' || gateName === 'record-reviewer-delegation-started') {
        return 'Run build-review-context to rebuild current review inputs, then run next-step to prepare a fresh reviewer attempt.';
    }
    if (gateName === 'record-review-result' || gateName === 'record-review-receipt'
        || gateName === 'record-review-invocation' || gateName === 'required-reviews-check') {
        return 'Run next-step to recover the affected review through authenticated review-evidence-only recovery. '
            + 'Do not reconstruct lost receipt-bound evidence by hand or restart unrelated passed reviews.';
    }
    return 'Run restart-coherent-cycle to rebuild ordered evidence and run fresh reviews. Do not restore review bindings from unauthenticated content.';
}

export function reviewArtifactReadRecovery(label: string): string {
    if (/^(?:Reviewer launch (?:artifact|input artifact|lane reservation)|ReviewerLaunchArtifactPath)$/u.test(label)) return LOST_LAUNCH_CONTROL_RECOVERY;
    if (label === 'Review context artifact') {
        return 'Run next-step to recover through fresh ordered reviews. Do not reconstruct authenticated review context by hand.';
    }
    return '';
}

/**
 * These lost receipt-bound objects require fresh ordered reviews, not an unrelated upstream rebind. A present file
 * whose bytes the receipt or review context does not authenticate is lost too: it is never trusted or repaired.
 */
export function findLostReviewGateEvidence(violations: readonly string[]): string | null {
    return violations.find(violation => /^Review findings disposition (?:snapshot|artifact) '[^']+' (?:is missing|is not valid JSON|sha256 mismatch: expected [0-9a-f]{64}, found [0-9a-f]{64})\.$/u.test(violation)
        || /^Review findings disposition snapshot '[^']+' does not match the receipt-bound artifact sha256\.$/u.test(violation)
        || /^required-reviews-check (?:requires a (?:readable|hashable) reviewer prompt artifact|cannot continue because reviewer prompt artifact is stale) for /u.test(violation)) ?? null;
}

interface ContextCopyOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    contextPath: string;
}

function hasCanonicalParent(file: string, repoRoot: string): boolean {
    try {
        const root = path.resolve(repoRoot);
        const realRoot = fs.realpathSync(root);
        let existing = path.dirname(file);
        for (;;) {
            try { fs.lstatSync(existing); break; } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
                const parent = path.dirname(existing);
                if (parent === existing) return false;
                existing = parent;
            }
        }
        const actual = path.resolve(fs.realpathSync(existing));
        const expected = path.resolve(realRoot, path.relative(root, existing));
        return process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
    } catch { return false; }
}

function copyPaths(options: ContextCopyOptions, sha256: string): { context: string; copy: string; legacy: string } | null {
    if (!/^[a-f0-9]{64}$/u.test(sha256) || !/^[a-z0-9][a-z0-9_-]*$/iu.test(options.reviewType)
        || !/^[a-z0-9][a-z0-9_-]*$/iu.test(options.taskId)) return null;
    const reviewsRoot = joinOrchestratorPath(options.repoRoot, 'runtime/reviews');
    const context = getCanonicalReviewContextPath(reviewsRoot, options.taskId, options.reviewType);
    const copy = joinOrchestratorPath(options.repoRoot, `runtime/tmp/.review-context-cache/${options.taskId}/${sha256}`);
    const legacy = joinOrchestratorPath(options.repoRoot, `runtime/tmp/.review-context-cache/${sha256}`);
    if (path.resolve(options.contextPath) !== path.resolve(context)
        || !isPathRealpathInsideRoot(context, options.repoRoot, { allowMissing: true })
        || !isPathRealpathInsideRoot(context, reviewsRoot, { allowMissing: true })
        || !isPathRealpathInsideRoot(copy, options.repoRoot, { allowMissing: true })
        || !isPathRealpathInsideRoot(legacy, options.repoRoot, { allowMissing: true })
        || !hasCanonicalParent(context, options.repoRoot) || !hasCanonicalParent(copy, options.repoRoot)
        || !hasCanonicalParent(legacy, options.repoRoot)) return null;
    return { context, copy, legacy };
}

function matchingBytes(file: string, sha256: string): Buffer | null {
    try {
        const bytes = fs.readFileSync(file);
        return crypto.createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : null;
    } catch { return null; }
}

/** Keep bytes, not authority: a later authenticated event must independently pin their digest. */
export function preserveReviewContextCopy(options: ContextCopyOptions, text: string): void {
    const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    const paths = copyPaths(options, sha256);
    if (!paths) return;
    if (!matchingBytes(paths.copy, sha256)) {
        fs.mkdirSync(path.dirname(paths.copy), { recursive: true });
        writeArtifactFileAtomically(paths.copy, text);
    }
}

/** Inspect a copy only against a digest supplied by the authenticated task timeline. */
export function canRestoreReviewContextCopy(options: ContextCopyOptions, expectedSha256: string): boolean {
    const paths = copyPaths(options, expectedSha256);
    return Boolean(paths && !matchingBytes(paths.context, expectedSha256)
        && (matchingBytes(paths.copy, expectedSha256) || matchingBytes(paths.legacy, expectedSha256)));
}

/** Read cached bytes under an externally authenticated digest without changing the live context. */
export function readPreservedReviewContextCopy(options: ContextCopyOptions, expectedSha256: string): Buffer | null {
    const paths = copyPaths(options, expectedSha256);
    return paths ? matchingBytes(paths.copy, expectedSha256) || matchingBytes(paths.legacy, expectedSha256) : null;
}

/** Recheck the digest and destination under the artifact lock immediately before writing. */
export function restoreReviewContextCopy(options: ContextCopyOptions, expectedSha256: string, damagedSha256: string | null): boolean {
    const paths = copyPaths(options, expectedSha256);
    if (!paths) return false;
    return withReviewArtifactLock(paths.context, () => {
        const currentPaths = copyPaths(options, expectedSha256);
        if (!currentPaths) return false;
        let currentSha256: string | null = null;
        try {
            currentSha256 = crypto.createHash('sha256').update(fs.readFileSync(currentPaths.context)).digest('hex');
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
        if (currentSha256 !== damagedSha256 || currentSha256 === expectedSha256) return false;
        const bytes = matchingBytes(currentPaths.copy, expectedSha256) || matchingBytes(currentPaths.legacy, expectedSha256);
        if (!bytes || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) return false;
        writeArtifactFileAtomically(currentPaths.context, bytes.toString('utf8'));
        return true;
    }).result;
}

/** A prepare retry may restore inputs only when the verified lane history proves no handoff has occurred. */
export function canRestoreReviewerInputsBeforeHandoff(options: {
    repoRoot: string; taskId: string; reviewType: string; contextPath: string; contextSha256: string;
}): boolean {
    const timeline = joinOrchestratorPath(options.repoRoot, `runtime/task-events/${options.taskId}.jsonl`);
    let prepared = false;
    let handedOff = false;
    const inspection = inspectTaskEventFile(timeline, options.taskId, { onIntegrityEvent: event => {
        const type = String(event.event_type || '');
        if (['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'].includes(type)
            || isAuthenticatedReviewRestartBoundary(event as Record<string, unknown>, options.taskId, options.reviewType)) {
            prepared = false; handedOff = false; return;
        }
        const details = event.details && typeof event.details === 'object' && !Array.isArray(event.details)
            ? event.details as Record<string, unknown> : {};
        if (String(details.review_type || details.reviewType || '').trim().toLowerCase() !== options.reviewType) return;
        if (type === 'REVIEW_PHASE_STARTED' && event.actor === 'gate' && event.outcome === 'INFO'
            && sameReviewContextPath(path.resolve(options.repoRoot, String(details.output_path || '')), options.contextPath)) {
            prepared = true;
        } else if (type === 'REVIEWER_DELEGATION_ROUTED' && event.actor === 'orchestrator' && event.outcome === 'INFO'
            && /^[0-9a-f]{64}$/u.test(options.contextSha256) && details.review_context_sha256 === options.contextSha256
            && !handedOff) {
            prepared = true;
        } else if (['REVIEWER_DELEGATION_STARTED', 'REVIEWER_LAUNCH_COMPLETED', 'REVIEWER_INVOCATION_ATTESTED', 'REVIEW_RECORDED']
            .includes(type)) {
            handedOff = true;
        }
    } });
    return ['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspection.status) && prepared && !handedOff;
}

/** Find only copies pinned by the current lane's verified native events; never use the copy as its own authority. */
export function findReviewContextRecoveryCandidates(options: {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    states: readonly ReviewContextRecoveryState[];
}): Array<{ state: ReviewContextRecoveryState; sha256: string; copyAvailable: boolean; launchPrepared: boolean }> {
    const timeline = path.join(options.eventsRoot, `${options.taskId}.jsonl`);
    const query = readTaskTimelineRouteQuery(timeline, options.taskId);
    // A lane that has never prepared a context is ordinary planned work, not evidence loss.
    const states = query ? options.states.filter(state => routePreparedAfter(query, state.reviewType, state.contextPath, 0)) : options.states;
    if (!states.length) return [];
    const pins = new Map(states.map(state => [state.reviewType, createReviewContextPin()]));
    const subject = { repoRoot: options.repoRoot, taskId: options.taskId, states };
    const accept = (event: Readonly<Record<string, unknown>>): void => applyReviewContextEvent(pins, event, subject);
    const verified = readInvocationVerifiedTaskEventTimeline(timeline, options.taskId);
    if (verified) {
        // Verified events and onIntegrityEvent are the signed chain only; an unsigned legacy prefix is never read.
        if (!isAuthenticatedTaskHistoryStatus(verified.result.status)) return [];
        for (const entry of verified.events) accept(entry.event);
    } else {
        const inspection = inspectTaskEventFile(timeline, options.taskId, { onIntegrityEvent: accept });
        if (!isAuthenticatedTaskHistoryStatus(inspection.status)) return [];
    }
    const candidates = states.flatMap(state => {
        const pin = pins.get(state.reviewType)!;
        const sha256 = pin.expectedSha256;
        if (!sha256) return [];
        const damaged = readReviewArtifactFileSha256(state.contextPath) !== sha256;
        return damaged || pin.invalidated
            ? [{ state, sha256, damaged, launchPrepared: pin.launchPrepared,
                restoreAllowed: !pin.handedOff || pin.postRunSha256 === sha256 }] : [];
    });
    if (!candidates.length || path.resolve(options.eventsRoot) !== path.resolve(joinOrchestratorPath(options.repoRoot, 'runtime/task-events'))) return [];
    return candidates.map(({ state, sha256, damaged, launchPrepared, restoreAllowed }) => ({ state, sha256, launchPrepared,
        copyAvailable: damaged && restoreAllowed
            && canRestoreReviewContextCopy({ ...options, reviewType: state.reviewType, contextPath: state.contextPath }, sha256) }));
}

export function findRestorableReviewContexts(
    options: Parameters<typeof findReviewContextRecoveryCandidates>[0]
): Array<{ state: ReviewContextRecoveryState; sha256: string }> {
    return findReviewContextRecoveryCandidates(options).filter(candidate => candidate.copyAvailable);
}
