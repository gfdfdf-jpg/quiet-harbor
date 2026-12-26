import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DeclaredTestRoleRefresh } from '../../core/declared-test-role-refresh';
import { readIntermediateExecutionClassification } from '../../core/intermediate-execution-preflight-identity';
import { readValidationFile } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { isTaskEntryRulePackLoadedEvent } from './pre-preflight-cycle-anchor';
import { computeTaskCriteriaBinding, resolvePreflightTaskIntent } from '../review-context/review-context-task-criteria-binding';
import { normalizePath } from '../shared/helpers';
import type { ClassifyChangeResult } from './classify-change-result';

const MAX_PREFLIGHT_BYTES = 8 * 1024 * 1024;
const REVIEWED_CYCLE_EVENTS = new Set(['REVIEW_PHASE_STARTED', 'REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'COMPLETION_GATE_FAILED', 'COMPLETION_GATE_PASSED']);
const ENTRY_EVENTS = new Set(['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED']);
const SCOPE_FIELDS = ['detection_source', 'changed_files', 'authorized_files', 'project_validation'] as const;
/** Their scope hash names the staged content, which says nothing about the files a compile or a check reads. */
const STAGED_SOURCES = new Set<unknown>(['git_staged_only', 'git_staged_plus_untracked']);
const SCOPE_METRICS = ['scope_sha256', 'scope_content_sha256', 'changed_files_sha256', 'changed_lines_total'] as const;

type TimelineRecord = Readonly<Record<string, unknown>>;

/**
 * The classification the current task entry stands on, when nothing but implementation, compile and focused runs followed
 * it. A new startup prefix, a failed classification, a review or a second task entry each start their own cycle.
 */
function readStandingClassification(taskId: string, preflightPath: string): TimelineRecord | null {
    let standing: TimelineRecord | null = null;
    let implementationStarted = false;
    let ownCycle = true;
    const timelinePath = path.join(path.dirname(preflightPath), '..', 'task-events', `${taskId}.jsonl`);
    const inspection = inspectTaskEventFile(timelinePath, taskId, { onIntegrityEvent: event => {
        const type = String(event.event_type);
        const details = isPlainRecord(event.details) ? event.details : null;
        if (type === 'PREFLIGHT_CLASSIFIED') standing = event;
        else if (type === 'IMPLEMENTATION_STARTED') implementationStarted = true;
        else if (REVIEWED_CYCLE_EVENTS.has(type)) ownCycle = false;
        else if (ENTRY_EVENTS.has(type)) {
            standing = null;
            if (implementationStarted) ownCycle = false;
        } else if (type === 'PREFLIGHT_FAILED' || type === 'HANDSHAKE_DIAGNOSTICS_RECORDED' || type === 'SHELL_SMOKE_PREFLIGHT_RECORDED'
            || isTaskEntryRulePackLoadedEvent({ event_type: type, sequence: 0, details })) standing = null;
    } });
    return isAuthenticatedTaskHistoryStatus(inspection.status) && ownCycle ? standing : null;
}

function hasOtherRoles(previous: Record<string, unknown>, current: Record<string, unknown>): boolean {
    const declared = (preflight: Record<string, unknown>): string[] => Array.isArray(preflight.declared_test_paths)
        ? preflight.declared_test_paths.map(String).sort() : [];
    const testReview = (preflight: Record<string, unknown>): boolean =>
        isPlainRecord(preflight.required_reviews) && preflight.required_reviews.test === true;
    return !isDeepStrictEqual(declared(previous), declared(current)) || testReview(previous) !== testReview(current);
}

/** The standing classification with its unchanged bytes and task criteria: the only one whose roles alone may be refreshed. */
export function readRoleRefreshSource({ repoRoot, taskId, preflightPath }: { repoRoot: string; taskId: string; preflightPath: string }):
    { preflight: Record<string, unknown>; refresh: DeclaredTestRoleRefresh } | null {
    if (path.basename(preflightPath) !== `${taskId}-preflight.json`) return null;
    try {
        const classified = readStandingClassification(taskId, preflightPath);
        const details = isPlainRecord(classified?.details) ? classified.details : null;
        const binding = readIntermediateExecutionClassification(details?.intermediate_execution_preflight);
        if (!details || !binding || binding.preflight_sha256 !== details.output_sha256
            || normalizePath(details.output_path) !== normalizePath(preflightPath)) return null;
        const retained = readValidationFile(repoRoot, path.relative(repoRoot, preflightPath).replace(/\\/gu, '/'), MAX_PREFLIGHT_BYTES);
        const preflight: unknown = JSON.parse(retained.bytes.toString('utf8'));
        return isPlainRecord(preflight) && !STAGED_SOURCES.has(preflight.detection_source)
            && retained.identity.sha256 === binding.preflight_sha256
            && computeTaskCriteriaBinding({ repoRoot, taskId, preflight }).sha256 === details.task_criteria_sha256
            ? { preflight, refresh: { schema_version: 1, source_preflight_sha256: binding.preflight_sha256,
                source_semantic_sha256: binding.semantic_sha256 } }
            : null;
    } catch {
        // Unreadable or changed evidence proves nothing: the classification then opens an ordinary cycle.
        return null;
    }
}

/** Proves that a new classification changes only file roles and reviews; null when anything it was based on changed. */
export function resolveDeclaredTestRoleRefresh({ result, ...location }: {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    result: ClassifyChangeResult;
}): DeclaredTestRoleRefresh | null {
    const source = readRoleRefreshSource(location);
    if (!source) return null;
    const previous = source.preflight;
    const current = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
    const previousMetrics = isPlainRecord(previous.metrics) ? previous.metrics : {};
    const currentMetrics = isPlainRecord(current.metrics) ? current.metrics : {};
    return SCOPE_FIELDS.every(field => isDeepStrictEqual(previous[field], current[field]))
        && SCOPE_METRICS.every(field => previousMetrics[field] != null && previousMetrics[field] === currentMetrics[field])
        && resolvePreflightTaskIntent(previous) === resolvePreflightTaskIntent(current)
        && hasOtherRoles(previous, current) ? source.refresh : null;
}
