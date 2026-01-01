import NATIVE_COUNTER_SHAPES from '../native-counter-input-shapes.json';
import { repairCounterVariant } from './walk-recorded-work';
import {
    hasPreservedDeltaCounterInputs, hasTwoSourceApiCounterInputs, PRESERVED_DELTA_COUNTER_STATE,
    TWO_SOURCE_API_INITIAL_STATE, TWO_SOURCE_API_REMEDIATION_STATE
} from './walk-preserved-delta-counter-state';
import { isPlainRecord } from '../../../../src/core/records';
import { readTaskEvents } from './walk-closeout';
import { STACK_COUNTER_STATE_IDS } from './walk-stack-fixtures';
import { NextStepEffectPlanStaleError } from '../../../../src/gates/next-step/next-step-effects';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { plannedEffects } from './walk-progress';
import { walkFixtureByteNormalizer } from './walk-byte-normalization';
import { DEFAULT_BUNDLE_NAME } from '../../../../src/core/constants';
import { WALK_TASK_ID, type WalkScenario, type WalkStep, type WalkResult } from './walk-types';

/** Diagnostic bookkeeping must preserve the native integrity refusal, never turn it into a stand parser exception. */
export function inspectWalkTaskEvents(repoRoot: string, taskId = WALK_TASK_ID): { events: WalkResult['events']; error?: string } {
    try { return { events: readTaskEvents(repoRoot, taskId) }; }
    catch (error) { return { events: [], error: 'Cannot inspect task events for ' + taskId + ': ' + String(error) }; }
}

/** Outside navigator measurement. Parent acceptance can authenticate several child timelines too. */
export function inspectWalkTimelineInput(repoRoot: string, work: Record<string, number>): NonNullable<WalkStep['timelineInput']> {
    const files = Object.keys(work).filter(key => key.startsWith('timeline_capture:') && key.endsWith('.jsonl'))
        .map(key => key.slice('timeline_capture:'.length));
    const envelopes = Object.keys(work).filter(key => key.startsWith('timeline_payload_read:') && key.endsWith('-task-mode.json'))
        .map(key => key.slice('timeline_payload_read:'.length));
    const input: NonNullable<WalkStep['timelineInput']> = { events: 0, bytes: 0, files: [], envelopeBytes: 0, envelopeFiles: [], tasks: [] };
    const directory = path.resolve(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime/task-events');
    const reviews = path.resolve(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime/reviews');
    const normalize = walkFixtureByteNormalizer(repoRoot);
    try {
        for (const file of [...new Set([...files, ...envelopes])].sort()) {
            const envelope = envelopes.includes(file);
            if (path.dirname(path.resolve(file)) !== (envelope ? reviews : directory)) throw new Error('Timeline input outside fixture runtime: ' + file);
            // An absent timeline is an observed input before task entry, not an unreadable payload.
            if (!fs.existsSync(file) && !work['timeline_payload_read:' + file]) continue;
            const bytes = fs.readFileSync(file);
            const size = work.timeline_bytes_normalized !== undefined && !work.timeline_bytes_normalization_failed
                ? normalize(bytes) : bytes.length;
            const relative = path.relative(repoRoot, file).replace(/\\/gu, '/');
            if (envelope) { input.envelopeFiles!.push(relative); input.envelopeBytes! += size; }
            else {
                input.files.push(relative);
                const lines = bytes.toString('utf8').split('\n').filter(line => line.trim());
                input.events += lines.length;
                try {
                    input.tasks!.push({ file: relative, events: lines.map(line => {
                        const event = JSON.parse(line) as { event_type: string; details?: Record<string, unknown> };
                        return { type: event.event_type, details: event.details ?? {} };
                    }) });
                } catch (error) { input.tasks!.push({ file: relative, events: [], error: String(error) }); }
                input.bytes += size;
            }
        }
    } catch (error) { input.error = String(error); }
    return input;
}

export function scenarioDisturbanceLabels(scenario: WalkScenario): string[] {
    return [...scenario.disturbances?.map(entry => JSON.stringify(entry)) ?? [],
        ...scenario.disturbanceReason ? [scenario.disturbanceReason] : []];
}

export function isWalkEffectReinspection(error: unknown): boolean {
    return error instanceof NextStepEffectPlanStaleError;
}

/** Native v4 selectors/receipts add measured proof inputs. Existing budgets stay as the strict unadmitted fallback. */
export function measuredNativeCounterState(admitted: string | undefined, events: WalkResult['events'], nativeBundlePrepared = false, taskId = WALK_TASK_ID): string | undefined {
    if (admitted === 'native-api-selected-remediation' && hasPreservedDeltaCounterInputs(events, taskId)) return PRESERVED_DELTA_COUNTER_STATE;
    if (admitted?.startsWith('native-api-selected-') && hasTwoSourceApiCounterInputs(events, taskId))
        return admitted === 'native-api-selected-initial' ? TWO_SOURCE_API_INITIAL_STATE : TWO_SOURCE_API_REMEDIATION_STATE;
    if (admitted?.startsWith('native-api-selected-')) return admitted;
    const currentEntry = events.some(event => event.type === 'TASK_MODE_ENTERED'
        && event.details.profile_policy_snapshot_required === true
        && typeof event.details.profile_policy_snapshot_hash === 'string'
        && /^[a-f0-9]{64}$/u.test(event.details.profile_policy_snapshot_hash));
    let id: string;
    if (admitted) id = 'native-v4-' + admitted;
    else if (currentEntry) {
        const preflight = [...events].reverse().find(event => event.type === 'PREFLIGHT_CLASSIFIED'
            && isPlainRecord(event.details.required_reviews));
        const lanes = preflight ? Object.entries(preflight.details.required_reviews as Record<string, unknown>)
            .filter(([, value]) => value === true).map(([name]) => name).sort() : null;
        id = 'native-v4-task--' + (lanes === null ? 'preflight-pending' : lanes.join('+') || 'no-reviews');
    } else if (nativeBundlePrepared && !events.some(event => event.type === 'TASK_MODE_ENTERED')) id = 'native-v4-pre-entry';
    else return admitted;
    // The manifest lists independently measured input sets, never thresholds selected from observed work.
    return NATIVE_COUNTER_SHAPES.shapes.some(shape => shape.id === id) ? id : admitted;
}

const ENTRY_BOUNDARIES = new Set(['TASK_MODE_ENTERED', 'TASK_DISCARDED', 'TASK_RESET', 'TASK_MODE_RESET']);

// As in grouped-completion-evidence, a new completion supersedes its predecessor's publication.
const PUBLICATION_BOUNDARIES = new Set([...ENTRY_BOUNDARIES, 'PREFLIGHT_CLASSIFIED',
    'COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED', 'REVIEW_RECORDED', 'REVIEW_GATE_FAILED',
    'REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE', 'COMPLETION_GATE_FAILED', 'COMPLETION_GATE_PASSED']);

/** Native and in-process replays share the printed plan and the pre-command event prefix. */
export function walkCounterVariant(step: Pick<WalkStep, 'gate' | 'reason' | 'counterState' | 'taskId' | 'timelineInput'>,
    events: WalkResult['events']): WalkStep['counterVariant'] {
    if (step.counterState === 'native-v4-task--code+test'
        && (step.gate === 'materialize-review-follow-up-tasks' || step.gate === 'task-audit-summary')) {
        const expected = step.gate === 'task-audit-summary' ? 'REVIEW_FOLLOW_UP_CHILD_PUBLISHED' : 'REVIEW_FOLLOW_UP_PUBLICATION_AUTHORIZED';
        const latest = [...events].reverse().find(event => event.type === expected || PUBLICATION_BOUNDARIES.has(event.type));
        if (latest?.type === expected) return 'review-follow-up';
    }
    if (step.counterState === 'native-v4-task-local-full-suite-child-tree') {
        const repair = [...events].reverse().find(event =>
            ENTRY_BOUNDARIES.has(event.type) || event.type === 'FULL_SUITE_REPAIR_TASK_MATERIALIZED' || event.type === 'FULL_SUITE_REPAIR_WIP_RESTORED');
        const variant = repairCounterVariant(step, repair, WALK_TASK_ID);
        if (variant) return variant;
    }
    if (step.gate === 'next-step-effect' && plannedEffects(step.reason).includes('quality-checklist')) {
        const latest = [...events].reverse().find(event => ENTRY_BOUNDARIES.has(event.type)
            || event.type === 'REVIEW_CYCLE_RESTARTED' && event.details.authoritative_review_decision !== undefined
            || event.type === 'REVIEW_RECORDED' || event.type === 'QUALITY_CHECKLIST_RECORDED');
        // A restart can re-record preserved lanes before it publishes the authoritative repair lane.
        if (latest?.type === 'REVIEW_CYCLE_RESTARTED') {
            const decision = latest.details.authoritative_review_decision;
            if (latest.details.status === 'PASSED' && isPlainRecord(decision) && decision.status === 'READY'
                && decision.current_review_type === 'test' && decision.category === 'leaf_test') return 'failed-test-checklist';
        }
        if (latest?.type === 'REVIEW_RECORDED' && latest.details.review_type === 'test') {
            const failed = latest.details.cadence_failed ?? /^(?:TEST )?REVIEW FAILED$/u.test(
                String(latest.details.review_verdict ?? latest.details.verdict_token ?? latest.details.status));
            if (failed === true) return 'failed-test-checklist';
        }
    }
    return undefined;
}

/** A fixture's calibration applies only after native admission, never from its scenario label alone. */
export function admittedCounterState(state: string | undefined, events: WalkResult['events'], taskId = WALK_TASK_ID,
    parentEvents: WalkResult['events'] = [], declaredRecipeAdmitted = false): string | undefined {
    if (state === 'native-api-selected-initial' || state === 'native-api-selected-remediation') {
        const admitted = events.some(event => {
            const required = event.details.required_reviews;
            return event.type === 'PREFLIGHT_CLASSIFIED' && Number(event.details.changed_files_count) > 0
                && isPlainRecord(required) && ['code', 'api', 'test'].every(lane => required[lane] === true)
                && Object.values(required).filter(value => value === true).length === 3;
        });
        const restarted = events.some(event => event.type === 'REVIEW_CYCLE_RESTARTED');
        return admitted ? restarted ? 'native-api-selected-remediation' : 'native-api-selected-initial' : undefined;
    }
    if (state === 'stack-decomposition-planning') return taskId === WALK_TASK_ID && events.some(event =>
        event.type === 'TASK_MODE_ENTERED' && event.details.task_profile === 'strict'
        && typeof event.details.planned_source_visibility_sha256 === 'string'
        && /^[a-f0-9]{64}$/u.test(event.details.planned_source_visibility_sha256)) ? state : undefined;
    if (state === 'matrix-test-review-reuse' && !events.some(event =>
        event.type === 'PREFLIGHT_CLASSIFIED' && event.details.changed_files_count !== 0))
        return events.some(event => event.type === 'TASK_MODE_ENTERED' && event.details.task_profile === 'balanced'
            && event.details.profile_policy_snapshot_required === true
            && typeof event.details.profile_policy_snapshot_hash === 'string'
            && /^[a-f0-9]{64}$/u.test(event.details.profile_policy_snapshot_hash)
            && typeof event.details.planned_source_visibility_sha256 === 'string'
            && /^[a-f0-9]{64}$/u.test(event.details.planned_source_visibility_sha256)) ? state : undefined;
    if (state === 'leaf-test-review-reuse' || state === 'matrix-test-review-reuse'
        || state === 'stack-four-lane-task' || state === 'stack-four-lane-cmake-task') {
        const admitted = events.some(event => {
        const required = event.details.required_reviews;
        return event.type === 'PREFLIGHT_CLASSIFIED' && isPlainRecord(required)
            && ['code', 'security', 'refactor', 'test'].every(lane => required[lane] === true);
        });
        return admitted ? state === 'stack-four-lane-cmake-task' ? 'stack-four-lane-task' : state
            : state === 'stack-four-lane-cmake-task' && events.some(event => event.type === 'TASK_MODE_ENTERED')
                ? 'stack-fixture-cmake-planning' : undefined;
    }
    if (state === 'task-test-failure-repair') {
        const failure = events.findIndex(event => event.type === 'FULL_SUITE_VALIDATION_FAILED'
            && event.details.status === 'FAILED' && typeof event.details.exit_code === 'number'
            && event.details.exit_code !== 0);
        return failure >= 0 && events.slice(0, failure).some(event => event.type === 'COMPILE_GATE_PASSED')
            ? state : undefined;
    }
    if (state === 'stack-retained-broad-failure' || state === 'full-suite-out-of-scope-narrow') {
        const failure = events.findIndex(event => event.type === 'FULL_SUITE_VALIDATION_FAILED'
            && event.details.status === 'FAILED' && typeof event.details.output_artifact_path === 'string');
        return failure >= 0 && events.slice(failure + 1).some(event => event.type === 'TASK_TEST_SELECTION_RECORDED')
            ? 'stack-retained-broad-failure' : undefined;
    }
    if (state === 'stack-fixture-unknown-quartz-gate-tour'
        && events.some(event => event.type === 'FULL_SUITE_VALIDATION_FAILED'
            && event.details.status === 'FAILED' && typeof event.details.output_artifact_path === 'string')
        && events.some(event => event.type === 'OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED'
            && Array.isArray(event.details.bindings) && event.details.bindings.length > 0)) {
        return 'retained-task-test-failure';
    }
    if (state === 'task-local-expected-red') return events.some(event =>
        event.type === 'TEST_FIRST_EXPECTED_FAILURE_RECORDED'
        || event.type === 'PREFLIGHT_CLASSIFIED' && Number(event.details.changed_files_count) > 0
            && isPlainRecord(event.details.required_reviews) && event.details.required_reviews.test === true
            && event.details.required_reviews.code === false
            && typeof event.details.scope_sha256 === 'string' && /^[a-f0-9]{64}$/u.test(event.details.scope_sha256))
        ? state : undefined;
    const stackChild = state === 'stack-four-lane-native-child-tree' || state === 'stack-five-lane-native-child-tree';
    const taskRepairChild = state === 'task-local-full-suite-child-tree';
    if (taskRepairChild && taskId === WALK_TASK_ID
        && events.some(event => event.type === 'FULL_SUITE_VALIDATION_FAILED' && event.details.status === 'FAILED')
        && events.some(event => event.type === 'TASK_TEST_SELECTION_RECORDED'
            && isPlainRecord(event.details.task_test_selection_authority)
            && isPlainRecord(event.details.task_test_selection_authority.validation_plan))) return state;
    const authorityState = stackChild ? 'native-child-tree' : taskRepairChild ? 'full-suite-child-tree'
        : state === 'task-local-expected-red' ? 'test-first-recorded-red' : state;
    if (state && STACK_COUNTER_STATE_IDS.has(state)) return events.some(event => event.type === 'TASK_MODE_ENTERED') ? state : undefined;
    // A recipe is admitted by workflow set before task entry, rather than by a task timeline event.
    if (state === 'declared-recipe-reviewed' || state === 'declared-recipe-docs-only'
        || state === 'declared-recipe-task-local-reviewed' || state === 'declared-recipe-task-local-docs-only')
        return declaredRecipeAdmitted ? state : undefined;
    // Inspecting a not-yet-entered child already authenticates its admitted parent's evidence.
    // Its own TASK_MODE_ENTERED is later; it is not the boundary that introduces these inputs.
    const parentAdmission = authorityState === 'native-child-tree' ? 'STRICT_DECOMPOSITION_DECISION_RECORDED'
        : authorityState === 'full-suite-child-tree' ? 'FULL_SUITE_REPAIR_TASK_MATERIALIZED' : undefined;
    if (taskId !== WALK_TASK_ID && parentAdmission && parentEvents.some(event => event.type === parentAdmission)) return state;
    if ((stackChild || taskRepairChild) && taskId !== WALK_TASK_ID) return undefined; // A real parent handoff is mandatory.
    const admission: Record<string, string> = {
        'test-selection-module': 'TASK_MODE_ENTERED',
        'field-onlinesample-t022-1-closeout': 'TASK_MODE_ENTERED',
        'test-first-recorded-red': 'TEST_FIRST_EXPECTED_FAILURE_RECORDED',
        'optional-skill-activation': 'SKILL_SELECTED',
        'strict-split-decision': 'STRICT_DECOMPOSITION_DECISION_RECORDED',
        'failed-review-path-candidate': 'REVIEW_RECORDED',
        'native-child-tree': taskId === WALK_TASK_ID ? 'STRICT_DECOMPOSITION_DECISION_RECORDED' : 'TASK_MODE_ENTERED',
        'full-suite-child-tree': taskId === WALK_TASK_ID ? 'FULL_SUITE_REPAIR_TASK_MATERIALIZED' : 'TASK_MODE_ENTERED'
    };
    return state && authorityState && admission[authorityState] && events.some(event => event.type === admission[authorityState]) ? state : undefined;
}
