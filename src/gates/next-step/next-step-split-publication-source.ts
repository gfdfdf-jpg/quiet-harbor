import * as path from 'node:path';

import { isPathRealpathInsideRoot } from '../../core/orchestrator-paths';
import { isPlainRecord } from '../../core/records';
import { isCanonicalTaskId } from '../../core/task-ids';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { normalizePath } from '../shared/helpers';
import { hasFullSuiteRepairRestoreClearedEvidence } from './next-step-split-required-latch-clearance';
import { readSplitRequiredLatchEvidence, resolveSplitRequiredArtifactPath } from './next-step-split-required-latch-evidence';
import { isReviewCycleContinuationClearance } from './next-step-split-required-latch-continuation';
import { SPLIT_REQUIRED_STATUS } from './next-step-task-queue';

type SplitPublicationSource =
    | { kind: 'strict-decomposition-decision'; eventSha256: string; artifactSha256: string | null }
    | { kind: 'split-required-latch'; eventSha256: string; artifactSha256: string | null; artifactPath: string; guardKind: string;
        phase: 'open' | 'children-linked' | 'resumed' };

export function readCurrentSplitPublicationSource(repoRoot: string, eventsRoot: string, taskId: string): {
    authenticated: boolean;
    source: SplitPublicationSource | null;
} {
    if (!isCanonicalTaskId(taskId)) return { authenticated: false, source: null };
    const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
    if (!isPathRealpathInsideRoot(timeline, repoRoot, { allowMissing: true })) return { authenticated: false, source: null };
    const state: { source: SplitPublicationSource | null } = { source: null };
    let sawRepairRestore = false;
    const inspection = inspectTaskEventFile(timeline, taskId, {
        onIntegrityEvent: event => {
            const details = isPlainRecord(event.details) ? event.details : {};
            const eventSha256 = isPlainRecord(event.integrity) ? event.integrity.event_sha256 : null;
            if (typeof eventSha256 !== 'string' || !eventSha256) return;
            const sha = typeof details.artifact_sha256 === 'string' ? details.artifact_sha256.toLowerCase() : '';
            const artifactSha256 = /^[a-f0-9]{64}$/u.test(sha) ? sha : null;
            if (event.event_type === 'STRICT_DECOMPOSITION_DECISION_RECORDED' && event.actor === 'gate' && event.outcome === 'INFO') {
                if (details.decision === 'split-required') {
                    state.source = { kind: 'strict-decomposition-decision', eventSha256, artifactSha256 };
                } else if (state.source?.kind === 'strict-decomposition-decision'
                    || (details.decision !== 'atomic' && details.decision !== 'single-cycle')) {
                    state.source = null;
                }
            } else if (event.event_type === 'SPLIT_REQUIRED_LATCHED' && (event.actor === 'gate' || event.actor === 'orchestrator')
                && event.outcome === 'BLOCKED') {
                sawRepairRestore = false;
                if (details.status !== SPLIT_REQUIRED_STATUS) {
                    state.source = null;
                    return;
                }
                state.source = { kind: 'split-required-latch', eventSha256, artifactSha256, artifactPath: normalizePath(details.artifact_path),
                    guardKind: typeof details.guard_kind === 'string' ? details.guard_kind : '', phase: 'open' };
            } else if (state.source?.kind === 'split-required-latch' && event.actor === 'orchestrator') {
                if (event.event_type === 'SPLIT_REQUIRED_CLEARED' && event.outcome === 'INFO'
                    && details.previous_status === SPLIT_REQUIRED_STATUS) {
                    if (details.reason === 'child_tasks_linked' && details.new_status === 'DECOMPOSED') {
                        if (state.source.phase === 'open') state.source.phase = 'children-linked';
                    } else if (state.source.guardKind === 'review_cycle' && isReviewCycleContinuationClearance(details,
                        String(details.new_status || ''), state.source.artifactSha256, state.source.artifactPath)) {
                        state.source.phase = 'resumed';
                    }
                } else if (event.event_type === 'FULL_SUITE_REPAIR_WIP_RESTORED' && event.outcome === 'PASS'
                    && state.source.guardKind === 'full_suite_repair') {
                    sawRepairRestore = true;
                }
            }
        }
    });
    const authenticated = isAuthenticatedTaskHistoryStatus(inspection.status) && inspection.violations.length === 0;
    const source = state.source;
    if (authenticated && sawRepairRestore && source?.kind === 'split-required-latch' && source.guardKind === 'full_suite_repair'
        && source.artifactSha256) {
        const reviewsRoot = path.dirname(source.artifactPath);
        const latchPath = resolveSplitRequiredArtifactPath(reviewsRoot, taskId);
        if (normalizePath(latchPath) === source.artifactPath && isPathRealpathInsideRoot(latchPath, repoRoot)) {
            const publicationSource = { repoRoot, eventSha256: source.eventSha256, artifactSha256: source.artifactSha256 };
            const latchEvidence = readSplitRequiredLatchEvidence({ taskId, eventsRoot, reviewsRoot, publicationSource });
            if (hasFullSuiteRepairRestoreClearedEvidence({ taskId, eventsRoot, latchEvidence, publicationSource })) {
                source.phase = 'resumed';
            }
        }
    }
    return { authenticated, source: authenticated ? state.source : null };
}
