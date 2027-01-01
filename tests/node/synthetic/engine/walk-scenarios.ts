import assert from 'node:assert/strict';
import { runGit } from '../../cli/commands/gate-test-helpers';
import { partialRecheckWalk, plannedDocumentWalk, relatedDocumentWalk, relatedFindingWalk } from './walk-closeout-scenarios';
import { NATIVE_RECOVERY_WALK_SCENARIOS } from './walk-native-recovery-scenarios';
import { UNKNOWN_STACK_CONTRACT_SCENARIOS } from './walk-unknown-stack-contract';
import { STACK_WALK_SCENARIOS, STACK_REVIEW_VARIANTS, stackScenario } from './walk-stack-scenarios';
import { STACK_MANIFESTS } from './walk-stack-fixtures';
import { COMMON_REVIEW_MATRIX } from './common-review-matrix';
import { nativeReviewMatrixScenario } from './review-matrix-native';
import type { WalkEdit, WalkResult, WalkScenario } from './navigator-walk';
import { TEST_SELECTION_WALK_SCENARIOS } from './walk-test-selection-scenarios';
import { OPAQUE_RUNNER_WALK_SCENARIOS } from './walk-opaque-runner-scenarios';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isTaskQueueActiveStatus } from '../../../../src/core/active-task-state';
import { readTaskQueueEntries } from '../../../../src/core/task-queue-read';
import { parseCanonicalActiveTaskQueue, replaceTaskMdTableCell } from '../../../../src/core/task-md-table';
import { serializeTaskPlan, validateTaskPlan } from '../../../../src/schemas/task-plan';
import { readTaskWorkspaceSnapshot } from '../../../../src/gates/workspace/task-workspace-scope';
import { canOperatorApproveSharedWork } from '../../../../src/gates/workspace/active-implementation-ownership';
import { readTaskFileClaims } from '../../../../src/gates/workspace/task-file-claims';
import { readTaskQueueStatusToken } from '../../../../src/core/task-queue/task-queue-status';
import { COVERAGE_WALK_SCENARIOS } from './walk-coverage-scenarios';
import { RECOVERY_COVERAGE_WALK_SCENARIOS } from './walk-recovery-coverage-scenarios';
import { parentScenario, PARENT_COVERAGE_WALK_SCENARIOS } from './walk-parent-coverage-scenarios';
import { LAUNCH_COVERAGE_WALK_SCENARIOS } from './walk-launch-coverage-scenarios';
import { FULL_SUITE_CHILD_WALK_SCENARIOS } from './walk-full-suite-child-scenarios';
import { EVIDENCE_EDGE_WALK_SCENARIOS } from './walk-evidence-edge-scenarios';
import { REUSE_COVERAGE_WALK_SCENARIOS } from './walk-reuse-coverage-scenarios';
import { FINAL_COVERAGE_WALK_SCENARIOS } from './walk-final-coverage-scenarios';
import { BOUNDARY_COVERAGE_WALK_SCENARIOS } from './walk-boundary-coverage-scenarios';
import { OWNER_COVERAGE_WALK_SCENARIOS } from './walk-owner-coverage-scenarios';
import { PUBLICATION_COVERAGE_WALK_SCENARIOS } from './walk-publication-coverage-scenarios';
import { ROUTE_CLOSURE_WALK_SCENARIOS } from './walk-route-closure-scenarios';
import { LIVE_COVERAGE_WALK_SCENARIOS } from './walk-live-coverage-scenarios';
import { SPLIT_PREFLIGHT_REFRESH_WALK_SCENARIO } from './walk-decomposition-field-scenarios';
import { legacySourceRoute, narrowLegacyFailure } from './walk-legacy-task-contract';
import { STACK_COMPACT_REVIEW_SCENARIOS, STACK_DEEP_REVIEW_SCENARIOS, POST_PASS_REVIEW_SCENARIOS } from './walk-stack-review-scenarios';
import { FIELD_CASE_SCENARIOS } from './walk-field-cases';

const FOREIGN_FILE = 'src/other.ts';
const FOREIGN_WORK = 'export const other = 1;\n';
const FOREIGN_PROGRESS = '// the other agent goes on\n';
const RESUMED_BESIDE_FOREIGN_ROUTE = legacySourceRoute('src/gates/next-step/next-step-unfinished-tasks.ts',
    'Enter task mode again with the files of this task.');

function addForeignTask(root: string): void {
    fs.appendFileSync(path.join(root, 'TASK.md'), '| T-FOREIGN | IN_PROGRESS | P1 | app | Other work | another-agent | 2026-10-30 | balanced | Preserve it. |\n');
    if (!isTaskQueueActiveStatus(readTaskQueueEntries(root).get('T-FOREIGN')?.status ?? null))
        throw new Error('foreign-active-task fixture must establish a canonical active queue row before native entry');
}

/** The finished task reviewed only its own files, asked nobody and left the work of the other task alone. */
function keepsForeignWork(root: string, result: WalkResult): void {
    const foreignWork = fs.readFileSync(path.join(root, FOREIGN_FILE), 'utf8').split(FOREIGN_PROGRESS);
    if (foreignWork.shift() !== FOREIGN_WORK || foreignWork.some(Boolean)) throw new Error('The work of T-FOREIGN changed');
    const preflight = JSON.parse(fs.readFileSync(path.join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json'), 'utf8')) as
        { changed_files: string[] };
    if (preflight.changed_files.includes(FOREIGN_FILE)) throw new Error('T-WALK took a file of T-FOREIGN');
    if (result.steps.some(step => /--allow-active-task|--operator-confirmed/u.test(step.command ?? ''))) throw new Error('T-WALK asked the operator');
}

async function stagePeer(root: string, run: Parameters<NonNullable<WalkScenario['prepare']>>[2]): Promise<void> {
    addForeignTask(root);
    await run(['enter-task-mode', '--task-id', 'T-FOREIGN', '--provider', 'Codex', '--entry-mode', 'EXPLICIT_TASK_EXECUTION',
        '--requested-depth', '2', '--task-summary', 'Other work', '--planned-changed-file', FOREIGN_FILE, '--repo-root', '.']);
    fs.writeFileSync(path.join(root, FOREIGN_FILE), FOREIGN_WORK);
    runGit(root, ['add', '--', FOREIGN_FILE]);
    fs.appendFileSync(path.join(root, FOREIGN_FILE), FOREIGN_PROGRESS);
}

function checkPeerLayers(root: string): void {
    assert.equal(runGit(root, ['show', ':' + FOREIGN_FILE]).stdout.replace(/\r\n/gu, '\n'), FOREIGN_WORK);
    assert.equal(fs.readFileSync(path.join(root, FOREIGN_FILE), 'utf8'), FOREIGN_WORK + FOREIGN_PROGRESS);
    assert.equal(runGit(root, ['ls-tree', '--name-only', 'HEAD', '--', FOREIGN_FILE]).stdout, '');
}

function parentBesidePeer(): WalkScenario {
    const parent = parentScenario(false);
    return {
        ...parent, id: 'parent-waits-for-staged-task',
        disturbanceReason: 'A separate task changes the index and worktree after the last child commits, before aggregate acceptance.',
        expectedGates: ['child-task', 'await-project-workspace', 'parent-audit'],
        async prepare(root, steps, run) {
            const previous = parent.inspectTask!(steps);
            await parent.prepare!(root, steps, run);
            if (steps.length && previous === 'T-WALK-2' && parent.inspectTask!(steps) === 'T-WALK') await stagePeer(root, run);
        },
        async act(root, gate, steps, run) {
            if (gate !== 'await-project-workspace') return parent.act!(root, gate, steps, run);
            const wait = steps.at(-1)!;
            assert.equal(wait.status, 'READY');
            assert.ok(wait.reason?.includes('T-FOREIGN') && wait.reason.includes(FOREIGN_FILE));
            checkPeerLayers(root);
            runGit(root, ['restore', '--staged', '--', FOREIGN_FILE]);
            fs.unlinkSync(path.join(root, FOREIGN_FILE));
            return true;
        },
        inspectResult(root, result) {
            const waits = result.steps.filter(step => step.gate === 'await-project-workspace');
            assert.equal(waits.length, 1);
            assert.ok(result.steps.slice(result.steps.indexOf(waits[0]) + 1).some(step => step.gate === 'parent-audit' && step.exitCode === 0));
            assert.ok(result.events.some(event => event.type === 'DECOMPOSED_PARENT_COMPLETED'));
            assert.match(readTaskQueueEntries(root).get('T-WALK')?.status ?? '', /\bDONE\b/u);
        }
    };
}

const strictSplit = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-strict-split')!;

const SOURCE_EDIT: WalkEdit = { path: 'src/app.ts', append: 'export const changed = true;\n' };
const TEST_EDIT: WalkEdit = { path: 'tests/app.test.ts', append: '// covered\n' };
const BASE_EDITS = [SOURCE_EDIT, TEST_EDIT];
const SOURCE_FIX: WalkEdit = { path: 'src/app.ts', append: '// fixed\n' };
const TEST_FIX: WalkEdit = { path: 'tests/app.test.ts', append: '// fixed\n' };
const LARGE_SOURCE_FIX: WalkEdit = { path: 'src/app.ts', append: '// fixed\n'.repeat(260) };
const SECURITY_EDIT: WalkEdit = { path: 'src/auth/session.ts', append: 'export const session = "s";\n' };
const SECURITY_FIX: WalkEdit = { path: 'src/auth/session.ts', append: '// fixed\n' };
const NEW_TEST_FIX: WalkEdit = { path: 'tests/extra.test.ts', append: '// new coverage\n' };
const DOCUMENT_FIX: WalkEdit = { path: 'docs/guide.md', append: 'Fixed wording.\n' };
const FOUR_LANE_EDITS: WalkEdit[] = [
    SOURCE_EDIT,
    { path: 'src/db/orders.sql', append: 'select 1;\n' },
    SECURITY_EDIT,
    { path: 'src/cache/CacheStore.ts', append: 'export const store = new Map();\n' },
    TEST_EDIT
];

// A newly required scope check changes the criteria binding even if the lane
// was already enabled by the profile. Require the reason, not just FULL counts.
const inspectChangedCriteria: NonNullable<WalkScenario['inspectResult']> = (_root, result) => {
    for (const lane of ['code', 'security', 'test']) {
        if (!result.steps.some(step => step.gate === 'build-review-context' && step.exitCode === 0
            && step.output.includes(`requires FULL review for '${lane}': task criteria changed after the authenticated review baseline`))) {
            throw new Error('Missing changed-criteria review decision for ' + lane);
        }
    }
};

// Keep these native controls in full and sweep runs even when the separate cross-stack matrix is omitted.
function reviewControls(): WalkScenario[] {
    const stack = STACK_MANIFESTS.find(item => item.id === 'go')!;
    const controls = ['failed-code-production', 'source-line-limit-241', 'report-correction-same-reviewer', 'test-small-test']
        .map(id => nativeReviewMatrixScenario(stack, COMMON_REVIEW_MATRIX.find(row => row.id === id)!, 'strict_sequential'));
    const symbolic = stackScenario(stack, 2, 'generic');
    symbolic.id = 'free-symbolic-go';
    symbolic.profile = 'free';
    symbolic.enforceReviewExpectations = true;
    symbolic.expectedReviews = {};
    symbolic.expectedModes = [];
    const inspect = symbolic.inspectResult;
    symbolic.inspectResult = async (root, result) => {
        await inspect?.(root, result);
        assert.ok(result.events.some(event => event.type === 'TASK_MODE_ENTERED' && event.details.task_profile === 'free'),
            'Symbolic selection must exercise the free profile');
    };
    return [...controls, symbolic];
}

// Hand-written from the operator's review rules: a review repeats when it failed or when the fix reached its scope,
// a small fix without a protected signal repeats in DELTA, a larger one restarts from the first review in FULL,
// reviews the fix did not reach stay accepted, and documents never trigger a review.
export const WALK_SCENARIOS: readonly WalkScenario[] = [
    ...FIELD_CASE_SCENARIOS,
    ...STACK_COMPACT_REVIEW_SCENARIOS,
    ...POST_PASS_REVIEW_SCENARIOS,
    ...STACK_DEEP_REVIEW_SCENARIOS,
    ...TEST_SELECTION_WALK_SCENARIOS,
    ...OPAQUE_RUNNER_WALK_SCENARIOS,
    ...OWNER_COVERAGE_WALK_SCENARIOS,
    ...PUBLICATION_COVERAGE_WALK_SCENARIOS,
    ...BOUNDARY_COVERAGE_WALK_SCENARIOS,
    ...FINAL_COVERAGE_WALK_SCENARIOS,
    ...COVERAGE_WALK_SCENARIOS,
    ...RECOVERY_COVERAGE_WALK_SCENARIOS,
    ...PARENT_COVERAGE_WALK_SCENARIOS,
    parentBesidePeer(),
    ...LAUNCH_COVERAGE_WALK_SCENARIOS,
    ...FULL_SUITE_CHILD_WALK_SCENARIOS,
    ...EVIDENCE_EDGE_WALK_SCENARIOS,
    ...REUSE_COVERAGE_WALK_SCENARIOS,
    ...ROUTE_CLOSURE_WALK_SCENARIOS,
    ...LIVE_COVERAGE_WALK_SCENARIOS, SPLIT_PREFLIGHT_REFRESH_WALK_SCENARIO,
    ...NATIVE_RECOVERY_WALK_SCENARIOS,
    // These are invalid operator inputs, not fabricated gate-owned lifecycle evidence. The routing
    // contract requires an exact repair handoff before any lifecycle command may execute.
    ...[
        { id: 'task-id-case-mismatch', gate: 'task-id-casing', guidance: /Use the exact TASK.md task id/iu,
            change: (text: string) => text.replace('T-WALK', 'T-Walk') },
        { id: 'invalid-required-review-declaration', gate: 'task-metadata-validation', guidance: /Correct the task notes/iu,
            change: (text: string) => text.replace('Synthetic navigator walk.', 'Required reviews: imaginary-lane.') },
        { id: 'split-required-without-owned-latch', gate: 'split-required-latch', guidance: /operator repairs or resets the task/iu,
            change: (text: string) => {
                const queue = parseCanonicalActiveTaskQueue(text);
                const row = queue.rows.find(entry => entry.taskId === 'T-WALK');
                if (!row || queue.diagnostics?.length || readTaskQueueStatusToken(row.status) !== 'TODO')
                    throw new Error('split-required fixture needs one canonical TODO task before its invalid-input mutation');
                const changed = replaceTaskMdTableCell(row.rawLine, 1, ' SPLIT_REQUIRED ');
                if (!changed) throw new Error('split-required fixture could not replace the canonical status cell');
                const lines = text.split(/\r?\n/u);
                lines[row.lineIndex] = changed;
                return lines.join(text.includes('\r\n') ? '\r\n' : '\n');
            } }
    ].map((handoff): WalkScenario => ({
        id: handoff.id, edits: BASE_EDITS, expectedReviews: {}, expectedModes: [],
        expectedBlockedGate: handoff.gate, expectedGuidance: handoff.guidance,
        ...(handoff.gate === 'task-id-casing' ? { expectedTerminalStatus: 'READY' as const } : {}),
        setup: root => {
            const file = path.join(root, 'TASK.md');
            const original = fs.readFileSync(file, 'utf8');
            const changed = handoff.change(original);
            if (changed === original) throw new Error(handoff.id + ' fixture mutation did not change its input');
            fs.writeFileSync(file, changed);
        }
    })),
    { id: 'quality-checklist-rework', edits: BASE_EDITS, qualityRework: true,
        fix: [{ path: 'src/app.ts', append: '// The status change is intentionally isolated from other renderers.\n' }],
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'], expectedFailingGates: ['quality-checklist'] },
    // A finished task stays DONE, whatever happens to its files later.
    { id: 'post-done-document-drift', edits: BASE_EDITS, disturbances: [{ kind: 'after-done-edit', edit: SOURCE_FIX }],
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'] },
    ...(['after_compile_before_reviews', 'before_test_review', 'before_completion'] as const).map((fullSuitePlacement): WalkScenario => ({
        id: 'barrier-' + fullSuitePlacement, fullSuitePlacement, edits: BASE_EDITS,
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL']
    })),
    ...(['fast', 'balanced'] as const).map((profile): WalkScenario => ({
        id: 'profile-' + profile, profile, edits: BASE_EDITS,
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL']
    })),
    { id: 'profile-strict-decomposition', profile: 'strict', edits: BASE_EDITS,
        expectedTerminalStatus: 'READY', expectedBlockedGate: 'record-strict-decomposition-decision', expectedGuidance: /decomposition|decision/iu,
        expectedReviews: {}, expectedModes: [] },
    { id: 'document-only', profile: 'docs-only', edits: [DOCUMENT_FIX], expectedReviews: {}, expectedModes: [] },
    { id: 'invalid-workflow-config', edits: BASE_EDITS,
        setup: root => fs.writeFileSync(path.join(root, 'garda-agent-orchestrator/live/config/workflow-config.json'), '{broken\n'),
        expectedBlockedGate: 'workflow-config-validation', expectedGuidance: /workflow validate/iu,
        expectedReviews: {}, expectedModes: [] },
    { id: 'foreign-active-task', edits: BASE_EDITS, foreignTask: true,
        disturbanceReason: 'The evidence of another unfinished task is read as well; the cost budgets are measured for one task.',
        setup: root => {
            addForeignTask(root);
            fs.writeFileSync(path.join(root, FOREIGN_FILE), FOREIGN_WORK);
        },
        // The other agent works at the same time, so its file differs before every step of this task.
        prepare: async root => fs.appendFileSync(path.join(root, FOREIGN_FILE), FOREIGN_PROGRESS),
        inspectResult: (root, result) => {
            keepsForeignWork(root, result);
            const timeline = fs.readFileSync(path.join(root, 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl'), 'utf8');
            const finished = timeline.trim().split('\n').map(line => JSON.parse(line)).find(event => event.event_type === 'COMPLETION_GATE_PASSED');
            const files = Object.keys(finished.details.finished_files);
            if (files.includes(FOREIGN_FILE) || !BASE_EDITS.every(edit => files.includes(edit.path))) throw new Error('Wrong finished files: ' + files.join(', '));
        },
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'] },
    { id: 'foreign-active-task-same-file', edits: BASE_EDITS, foreignTask: true, foreignFile: SOURCE_EDIT.path,
        disturbanceReason: 'The evidence of another unfinished task is read as well; the cost budgets are measured for one task.',
        setup: root => {
            addForeignTask(root);
            const reviews = path.join(root, 'garda-agent-orchestrator/runtime/reviews');
            fs.mkdirSync(reviews, { recursive: true });
            fs.writeFileSync(path.join(reviews, 'T-WALK-task-plan.json'), serializeTaskPlan(validateTaskPlan({
                schema_version: 1, task_id: 'T-WALK', status: 'approved', goal: 'Change the status source', risk_level: 'low',
                scope_files: BASE_EDITS.map(edit => edit.path), steps: [{ id: 'one', title: 'Change the status source' }]
            })));
        },
        expectedTerminalStatus: 'READY', expectedBlockedGate: 'enter-task-mode',
        expectedGuidance: /T-FOREIGN: src\/app\.ts\. Continue with T-FOREIGN[\s\S]*next-step "T-FOREIGN"/u,
        expectedReviews: {}, expectedModes: [] },
    { id: 'foreign-active-task-resumed', edits: BASE_EDITS,
        disturbanceReason: 'Another task starts in the same worktree after this one entered without naming its files.',
        setup: addForeignTask, expectedRoutes: [RESUMED_BESIDE_FOREIGN_ROUTE], inspectResult: keepsForeignWork,
        prepare: async (root, steps, run) => {
            const entries = steps.filter(step => step.gate === 'enter-task-mode' && step.exitCode === 0);
            if (steps.at(-1)?.gate !== 'enter-task-mode' || entries.length !== 1) return;
            await run(['enter-task-mode', '--task-id', 'T-FOREIGN', '--provider', 'Codex', '--entry-mode', 'EXPLICIT_TASK_EXECUTION',
                '--requested-depth', '2', '--task-summary', 'Other work', '--planned-changed-file', FOREIGN_FILE, '--repo-root', '.']);
            fs.writeFileSync(path.join(root, FOREIGN_FILE), FOREIGN_WORK);
        },
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'] },
    { id: 'dirty-workspace', edits: BASE_EDITS,
        setup: root => fs.appendFileSync(path.join(root, 'src/app.ts'), '// existing work by operator\n'),
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'] },
    ...(['strict_sequential', 'parallel_all', 'test_after_code', 'code_first_optional'] as const).flatMap(mode =>
        ['independent', 'chain', 'fanout'].map((graph): WalkScenario => {
            const order = ['code', 'db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency', 'test'];
            return { id: 'graph-' + mode + '-' + graph, mode, edits: BASE_EDITS, requiredLanes: ['performance'],
                dependencyGraph: { preparation_order: order, dependencies: Object.fromEntries(order.map(lane => {
                    const required = ['code', 'performance', 'test'], index = required.indexOf(lane);
                    return [lane, graph === 'chain' && index > 0 ? [required[index - 1]] : graph === 'fanout' && index > 0 ? ['code'] : []];
                })) },
                expectedReviews: { code: 1, performance: 1, test: 1 }, expectedModes: ['code:FULL', 'performance:FULL', 'test:FULL'] };
        })),
    ...[2, 2_000, 20_000].map((trackedFiles): WalkScenario => ({
        id: 'project-size-' + trackedFiles, trackedFiles, edits: BASE_EDITS,
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL']
    })),
    ...(['parallel_all', 'test_after_code', 'code_first_optional'] as const).flatMap((mode): WalkScenario[] => [
        { id: mode + '-test-failed-fixed-in-test', mode, edits: BASE_EDITS, failures: { test: 1 }, fix: [TEST_FIX],
            expectedReviews: { code: 1, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'test:DELTA'] },
        { id: mode + '-test-failed-document-fix', mode, edits: BASE_EDITS, failures: { test: 1 }, fix: [DOCUMENT_FIX],
            expectedReviews: { code: 1, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'test:FULL'] }
    ]),
    {
        // The failed TEST review repeats in DELTA from its own last review when CODE starts the next restart (sample T-014-2-F1).
        id: 'test-then-code-failure-keeps-performance', edits: BASE_EDITS, requiredLanes: ['performance'],
        failureAttempts: { test: [1], code: [2] }, fix: [SOURCE_FIX],
        expectedReviews: { code: 3, performance: 1, test: 2 },
        expectedModes: ['code:FULL', 'performance:FULL', 'test:FULL', 'code:DELTA', 'code:DELTA', 'test:DELTA']
    },
    {
        id: 'custom-trigger-reopens-passed-lane', edits: BASE_EDITS, customLane: true,
        requiredLanes: ['custom-quality'],
        reviewOrder: ['code', 'db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency', 'custom-quality', 'test'],
        failures: { test: 1 }, fix: [SOURCE_FIX], expectedReviews: { code: 2, 'custom-quality': 2, test: 2 },
        expectedModes: ['code:FULL', 'custom-quality:FULL', 'test:FULL', 'code:DELTA', 'custom-quality:DELTA', 'test:DELTA']
    },
    ...['db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency'].map((lane): WalkScenario => ({
        id: lane + '-failed-small-production-fix', edits: BASE_EDITS, requiredLanes: [lane],
        // API was absent from the later task-selection calibration. Keep the original route budgets;
        // name these two independently measured fixture input states instead of widening every task.
        get counterState() {
            if (lane !== 'api') return undefined;
            const source = path.join(process.cwd(), SOURCE_FIX.path);
            return fs.existsSync(source) && fs.readFileSync(source, 'utf8').includes(SOURCE_FIX.append!)
                ? 'native-api-selected-remediation' : 'native-api-selected-initial';
        },
        failures: { [lane]: 1 }, fix: [SOURCE_FIX],
        expectedReviews: { code: 2, [lane]: 2, test: 1 },
        expectedModes: ['code:FULL', lane + ':FULL', 'code:DELTA', lane + ':DELTA', 'test:FULL']
    })),
    {
        id: 'parallel-test-passed-before-production-fix', mode: 'parallel_all', requiredLanes: ['performance'],
        reviewOrder: ['code', 'test', 'db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency'],
        edits: BASE_EDITS, failures: { performance: 1 }, fix: [SOURCE_FIX],
        expectedReviews: { code: 2, test: 2, performance: 2 },
        expectedModes: ['code:FULL', 'test:FULL', 'performance:FULL', 'code:DELTA', 'test:DELTA', 'performance:DELTA']
    },
    {
        id: 'parallel-test-failed-production-fix', mode: 'parallel_all', edits: BASE_EDITS,
        failures: { test: 1 }, fix: [SOURCE_FIX], expectedReviews: { code: 2, test: 2 },
        expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA']
    },
    ...(['test_after_code', 'code_first_optional'] as const).map((mode): WalkScenario => ({
        id: mode + '-test-failed-production-fix', mode, edits: BASE_EDITS,
        failures: { test: 1 }, fix: [SOURCE_FIX], expectedReviews: { code: 2, test: 2 },
        expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA']
    })),
    ...[
        { id: 'security-word-adds-owner', append: '// permission boundary fixed\n' },
        { id: 'security-word-across-diff-pages', append: '// ' + 'x'.repeat(16377) + ' permission boundary fixed\n' },
        { id: 'redacted-secret-adds-owner', append: 'export const apiKey = "password_abcdefghijklmnop";\n' }
    ].map((fix): WalkScenario => ({
        id: fix.id, edits: BASE_EDITS, failures: { test: 1 }, fix: [{ path: 'src/app.ts', append: fix.append }],
        expectedReviews: { code: 2, security: 1, test: 2 },
        expectedModes: ['code:FULL', 'test:FULL', 'code:FULL', 'security:FULL', 'test:FULL'],
        inspectResult: inspectChangedCriteria
    })),
    ...(['code_first_optional', 'test_after_code'] as const).map((mode): WalkScenario => ({
        id: mode + '-source-fix-keeps-performance', mode, edits: BASE_EDITS, requiredLanes: ['performance'],
        failures: { test: 1 }, fix: [SOURCE_FIX], expectedReviews: { code: 2, performance: 1, test: 2 },
        expectedModes: ['code:FULL', 'performance:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA']
    })),
    {
        id: 'security-word-repeats-passed-security', edits: BASE_EDITS, requiredLanes: ['security'],
        failures: { test: 1 }, fix: [{ path: 'src/app.ts', append: '// permission boundary fixed\n' }],
        expectedReviews: { code: 2, security: 2, test: 2 },
        expectedModes: ['code:FULL', 'security:FULL', 'test:FULL', 'code:FULL', 'security:FULL', 'test:FULL'],
        inspectResult: inspectChangedCriteria
    },
    {
        id: 'parallel-infra-fix-keeps-test', mode: 'parallel_all', requiredLanes: ['infra'],
        reviewOrder: ['code', 'test', 'db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency'],
        edits: [...BASE_EDITS, { path: 'Dockerfile', append: '# initial edit\n' }],
        failures: { infra: 1 }, fix: [{ path: 'Dockerfile', append: '# fixed\n' }],
        expectedReviews: { code: 1, test: 1, infra: 2 },
        expectedModes: ['code:FULL', 'test:FULL', 'infra:FULL', 'infra:FULL']
    },
    {
        id: 'second-failure-keeps-unaffected-lanes', edits: FOUR_LANE_EDITS,
        failures: { performance: 2 }, fix: [SOURCE_FIX],
        expectedModes: ['code:FULL', 'db:FULL', 'security:FULL', 'performance:FULL', 'code:DELTA', 'performance:DELTA', 'code:DELTA', 'performance:DELTA', 'test:FULL'], expectedReviews: { code: 3, db: 1, security: 1, performance: 3, test: 1 }
    },
    {
        id: 'long-production-remediation', edits: BASE_EDITS, failures: { test: 6 }, fix: [SOURCE_FIX],
        expectedReviews: { code: 7, test: 7 },
        expectedModes: ['code:FULL', 'test:FULL', ...Array.from({ length: 6 }, (_, index) =>
            index === 3 ? ['code:FULL', 'test:FULL'] : ['code:DELTA', 'test:DELTA']).flat()]
    },
    { id: 'clean-pass', edits: BASE_EDITS, expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 } },
    {
        id: 'security-refactor-pass', edits: [...BASE_EDITS, SECURITY_EDIT,
            { path: 'tests/helpers/render.ts', append: '// shared fixture change\n' }], requiredLanes: ['security', 'refactor'],
        expectedModes: ['code:FULL', 'security:FULL', 'refactor:FULL', 'test:FULL'],
        expectedReviews: { code: 1, security: 1, refactor: 1, test: 1 }
    },
    {
        // This edited leaf is outside NODE_WALK_FIXTURE's auth-case matrix evidence.
        // Keep already-passed security/refactor lanes while the failed test reviews its delta.
        id: 'leaf-test-fix-keeps-security-refactor', counterState: 'leaf-test-review-reuse', edits: BASE_EDITS, requiredLanes: ['security', 'refactor'],
        failures: { test: 1 }, fix: [TEST_FIX],
        expectedModes: ['code:FULL', 'security:FULL', 'refactor:FULL', 'test:FULL', 'test:DELTA'],
        expectedReviews: { code: 1, security: 1, refactor: 1, test: 2 }
    },
    {
        id: 'test-failed-fixed-in-test', edits: BASE_EDITS, failures: { test: 1 }, fix: [TEST_FIX],
        expectedModes: ['code:FULL', 'test:FULL', 'test:DELTA'], expectedReviews: { code: 1, test: 2 }
    },
    {
        id: 'reply-only-test-failed-fixed-in-source', edits: BASE_EDITS, failures: { test: 1 }, fix: [SOURCE_FIX],
        returnReviewOnStdin: true, wallClockReports: true, reviewerSelfCheck: true,
        expectedReviews: { code: 2, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA']
    },
    ...['db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency'].map((lane): WalkScenario => ({
        id: 'reply-only-' + lane + '-failed-small-production-fix', edits: BASE_EDITS, requiredLanes: [lane],
        returnReviewOnStdin: true, wallClockReports: true,
        failures: { [lane]: 1 }, fix: [SOURCE_FIX],
        expectedReviews: { code: 2, [lane]: 2, test: 1 },
        expectedModes: ['code:FULL', lane + ':FULL', 'code:DELTA', lane + ':DELTA', 'test:FULL']
    })),
    {
        id: 'test-failed-fixed-in-source', edits: BASE_EDITS, failures: { test: 1 }, fix: [SOURCE_FIX],
        expectedReviews: { code: 2, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA']
    },
    {
        id: 'performance-failed-small-fix', edits: FOUR_LANE_EDITS, failures: { performance: 1 }, fix: [SOURCE_FIX],
        expectedReviews: { code: 2, db: 1, security: 1, performance: 2, test: 1 },
        expectedModes: ['code:FULL', 'db:FULL', 'security:FULL', 'performance:FULL', 'code:DELTA', 'performance:DELTA', 'test:FULL']
    },
    {
        id: 'performance-failed-large-fix', edits: FOUR_LANE_EDITS, failures: { performance: 1 }, fix: [LARGE_SOURCE_FIX],
        expectedReviews: { code: 2, db: 1, security: 1, performance: 2, test: 1 },
        expectedModes: ['code:FULL', 'db:FULL', 'security:FULL', 'performance:FULL', 'code:FULL', 'performance:FULL', 'test:FULL']
    },
    {
        id: 'test-failed-new-test-file', edits: BASE_EDITS, failures: { test: 1 }, fix: [NEW_TEST_FIX],
        expectedReviews: { code: 1, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'test:DELTA']
    },
    {
        id: 'test-failed-production-scope-expansion', edits: BASE_EDITS, failures: { test: 1 },
        fix: [{ path: 'src/extra.ts', append: 'export const extra = true;\n' }],
        expectedReviews: { code: 2, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'code:FULL', 'test:FULL']
    },
    {
        id: 'test-failed-manifest-under-tests', edits: BASE_EDITS, failures: { test: 1 },
        fix: [{ path: 'tests/package.json', append: '{"private":true}\n' }],
        expectedReviews: { code: 2, dependency: 1, test: 2 },
        expectedModes: ['code:FULL', 'test:FULL', 'code:FULL', 'dependency:FULL', 'test:FULL']
    },
    {
        id: 'control-plane-source-is-ordinary-code',
        edits: [{ path: 'src/gates/check.ts', append: 'export const check = true;\n' }, TEST_EDIT],
        failures: { test: 1 }, fix: [{ path: 'src/gates/check.ts', append: '// fixed\n' }],
        expectedReviews: { code: 2, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA']
    },
    {
        id: 'test-failed-document-fix', edits: BASE_EDITS, failures: { test: 1 }, fix: [DOCUMENT_FIX],
        expectedModes: ['code:FULL', 'test:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 2 }
    },
    {
        id: 'code-failed-source-and-document-fix', edits: BASE_EDITS, failures: { code: 1 },
        fix: [SOURCE_FIX, { ...DOCUMENT_FIX, append: DOCUMENT_FIX.append.repeat(450) }],
        expectedReviews: { code: 2, test: 1 }, expectedModes: ['code:FULL', 'code:DELTA', 'test:FULL']
    },
    {
        id: 'code-failed-source-and-test-document-fix', edits: BASE_EDITS, failures: { code: 1 },
        fix: [SOURCE_FIX, { path: 'tests/README.md', append: DOCUMENT_FIX.append.repeat(450) }],
        expectedReviews: { code: 2, test: 1 }, expectedModes: ['code:FULL', 'code:DELTA', 'test:FULL']
    },
    {
        id: 'test-failed-twice-fixed-in-source', edits: BASE_EDITS, failures: { test: 2 }, fix: [SOURCE_FIX],
        expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA', 'code:DELTA', 'test:DELTA'], expectedReviews: { code: 3, test: 3 }
    },
    {
        id: 'test-failed-large-fix-in-source', edits: BASE_EDITS, failures: { test: 1 }, fix: [LARGE_SOURCE_FIX],
        expectedReviews: { code: 2, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'code:FULL', 'test:FULL']
    },
    {
        id: 'test-failed-fixed-in-security-file', edits: [SECURITY_EDIT, TEST_EDIT], failures: { test: 1 }, fix: [SECURITY_FIX],
        expectedReviews: { code: 2, security: 2, test: 2 },
        expectedModes: ['code:FULL', 'security:FULL', 'test:FULL', 'code:DELTA', 'security:FULL', 'test:DELTA']
    },
    {
        id: 'code-failed-fixed-in-source', edits: BASE_EDITS, failures: { code: 1 }, fix: [SOURCE_FIX],
        expectedModes: ['code:FULL', 'code:DELTA', 'test:FULL'], expectedReviews: { code: 2, test: 1 }
    },
    {
        id: 'test-failed-twice', edits: BASE_EDITS, failures: { test: 2 }, fix: [TEST_FIX],
        expectedModes: ['code:FULL', 'test:FULL', 'test:DELTA', 'test:DELTA'], expectedReviews: { code: 1, test: 3 }
    },
    {
        id: 'security-failed-fixed-in-source',
        edits: [SECURITY_EDIT, TEST_EDIT], failures: { security: 1 }, fix: [SECURITY_FIX],
        expectedReviews: { code: 2, security: 2, test: 1 },
        expectedModes: ['code:FULL', 'security:FULL', 'code:DELTA', 'security:FULL', 'test:FULL']
    },
    {
        id: 'compile-fails-once', edits: BASE_EDITS, disturbances: [{ kind: 'fail-compile' }],
        expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 }, expectedFailingGates: ['compile-gate']
    },
    narrowLegacyFailure({
        id: 'full-suite-fails-once', edits: BASE_EDITS, disturbances: [{ kind: 'fail-full-suite' }],
        expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 }, expectedFailingGates: ['full-suite-validation']
    }),
    {
        id: 'finished-commands-repeat', edits: BASE_EDITS,
        disturbances: [{ kind: 'repeat-command', gate: 'compile-gate' }, { kind: 'repeat-command', gate: 'record-review-result' }],
        expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 }
    },
    {
        id: 'source-edit-after-reviews', edits: BASE_EDITS,
        disturbances: [{ kind: 'late-edit', gate: 'required-reviews-check', edit: SOURCE_FIX }],
        expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA'], expectedReviews: { code: 2, test: 2 }
    },
    {
        // A write after REVIEW_GATE_PASSED: next-step asks the agent to revert it and keep closing (decision 3).
        id: 'source-edit-before-completion', edits: BASE_EDITS,
        disturbances: [{ kind: 'late-edit', gate: 'completion-gate', edit: SOURCE_FIX }],
        expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 }
    },
    {
        // The same write, kept because the user approved the new review cycle. Operator decision 5: the approved cycle
        // follows the rules of a change before the gate, so the small source fix repeats code and test in DELTA.
        id: 'source-edit-before-completion-user-approves', edits: BASE_EDITS, approveReviewRestart: true,
        disturbances: [{ kind: 'late-edit', gate: 'completion-gate', edit: SOURCE_FIX }],
        expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA'], expectedReviews: { code: 2, test: 2 }
    },
    {
        id: 'reviewer-report-broken', edits: BASE_EDITS, disturbances: [{ kind: 'broken-report', lane: 'test' }],
        expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 }, expectedFailingGates: ['record-review-result']
    },
    {
        // The report leaves one mandatory category out: it is no result, and the same open reviewer completes it.
        id: 'reviewer-report-missing-category', edits: BASE_EDITS,
        disturbances: [{ kind: 'missing-report-category', lane: 'code', category: 'CATEGORY-INPUT-VALIDATION' }],
        expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 }, expectedFailingGates: ['record-review-result'],
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            const refused = result.steps.find(step => step.gate === 'record-review-result' && step.exitCode)?.output ?? '';
            assert.match(refused, /'CATEGORY-INPUT-VALIDATION' is omitted\. Read the changed code and its tests and answer it with path:line evidence: does the changed code check/u);
        }
    },
    {
        id: 'reviewer-report-unreachable', edits: BASE_EDITS, disturbances: [{ kind: 'broken-report', lane: 'test' }],
        unreachableReviewer: true,
        expectedModes: ['code:FULL', 'test:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 2 },
        expectedFailingGates: ['record-review-result']
    },
    {
        id: 'reviewer-too-fast', edits: BASE_EDITS, disturbances: [{ kind: 'fast-reviewer', lane: 'test' }],
        expectedModes: ['code:FULL', 'test:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 2 }, expectedFailingGates: ['record-review-result', 'complete-reviewer-launch']
    },
    ...UNKNOWN_STACK_CONTRACT_SCENARIOS,
    ...STACK_WALK_SCENARIOS,
    ...STACK_REVIEW_VARIANTS,
    relatedFindingWalk, plannedDocumentWalk, relatedDocumentWalk, partialRecheckWalk,
    {
        ...COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-no-op')!,
        id: 'recorded-audit-beside-staged-task',
        disturbanceReason: 'A writer starts after a zero-change audit is recorded, before its completion gate.',
        expectedRoutes: [legacySourceRoute('src/gates/next-step/next-step-unfinished-tasks.ts', 'Keep the recorded audit')],
        expectedBlockedGate: 'enter-task-mode', expectedTerminalStatus: 'READY',
        expectedGuidance: /Pause T-WALK until T-FOREIGN finish.*Do not add files, reset or re-enter the audit/u,
        async prepare(root, steps, run) {
            const last = steps.at(-1);
            if (last?.gate !== 'load-rule-pack' || !last.command?.includes('POST_PREFLIGHT')) return;
            await run(['record-no-op', '--task-id', 'T-WALK', '--classification', 'AUDIT_ONLY',
                '--reason', 'The existing status behavior was verified without changing any files.',
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json', '--repo-root', '.']);
            await stagePeer(root, run);
        },
        inspectResult(root, result) {
            assert.match(result.steps.at(-1)?.command ?? '', /next-step "T-FOREIGN"/u);
            assert.equal(result.events.filter(event => event.type === 'NO_OP_RECORDED').length, 1);
            assert.ok(fs.existsSync(path.join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-no-op.json')));
            checkPeerLayers(root);
        }
    },
    {
        ...plannedDocumentWalk, id: 'planned-document-beside-foreign-task',
        disturbanceReason: 'Another task edits its own source while the reviewed task adds its planned documentation.',
        prepare: async (root, steps, run) => {
            await plannedDocumentWalk.prepare!(root, steps, run);
            if (steps.at(-1)?.gate !== 'required-reviews-check' || steps.at(-1)?.exitCode !== 0) return;
            addForeignTask(root);
            await run(['enter-task-mode', '--task-id', 'T-FOREIGN', '--provider', 'Codex', '--entry-mode', 'EXPLICIT_TASK_EXECUTION',
                '--requested-depth', '2', '--task-summary', 'Other work', '--planned-changed-file', FOREIGN_FILE, '--repo-root', '.']);
            fs.writeFileSync(path.join(root, FOREIGN_FILE), FOREIGN_WORK);
        },
        inspectResult: async (root, result) => {
            keepsForeignWork(root, result);
            await plannedDocumentWalk.inspectResult!(root, result);
        }
    },
    ...[false, true].map((late): WalkScenario => ({
        ...plannedDocumentWalk, id: late ? 'late-document-beside-staged-task' : 'planned-document-beside-staged-task',
        disturbanceReason: late ? 'Reserve a future guide after review while a peer holds staged and unstaged work.'
            : 'A peer stages a new file, then edits it again before the documentation update and the task commit.',
        async prepare(root, steps, run) {
            if (!late) await plannedDocumentWalk.prepare!(root, steps, run);
            const entry = ['enter-task-mode', '--task-id', 'T-WALK', '--repo-root', '.', '--provider', 'Codex',
                '--entry-mode', 'EXPLICIT_TASK_EXECUTION', '--requested-depth', '2', '--task-summary', 'Add a sample after review'];
            if (late && !steps.length) await run(entry);
            if (steps.at(-1)?.gate !== 'required-reviews-check' || steps.at(-1)?.exitCode !== 0) return;
            await stagePeer(root, run);
            if (late) {
                assert.ok(!fs.existsSync(path.join(root, 'guide/README.md')));
                const before = readTaskFileClaims(root, 'T-WALK').claims;
                await run([...entry, '--upgrade-existing-task-mode',
                    ...[...plannedDocumentWalk.edits.map(edit => edit.path), 'guide/README.md'].flatMap(file => ['--planned-changed-file', file])]);
                const { claims } = readTaskFileClaims(root, 'T-WALK');
                assert.deepEqual(claims.filter(c => c.path !== 'guide/README.md'), before);
                assert.ok(claims.some(c => c.path === 'guide/README.md' && c.proven && c.kind === 'declared'));
                assert.equal(canOperatorApproveSharedWork(root, ['T-WALK'], ['guide/README.md']), false);
                // Reclassification reads the original empty plan, even after reservation.
                const scope = readTaskWorkspaceSnapshot(root, 'T-WALK', 'git_auto', true, []);
                assert.deepEqual([...scope.changed_files].sort(), plannedDocumentWalk.edits.map(edit => edit.path).sort());
            }
        },
        async inspectResult(root, result) {
            keepsForeignWork(root, result);
            checkPeerLayers(root);
            if (late) {
                const reviewed = result.events.findIndex(event => event.type === 'REVIEW_GATE_PASSED');
                assert.ok(reviewed >= 0);
                assert.deepEqual(result.events.slice(reviewed + 1).filter(event => [
                    'TASK_MODE_ENTERED', 'IMPLEMENTATION_STARTED', 'COMPILE_GATE_FAILED', 'COMPILE_GATE_PASSED',
                    'FULL_SUITE_VALIDATION_FAILED', 'FULL_SUITE_VALIDATION_PASSED',
                    'TASK_TEST_SELECTION_RECORDED', 'REVIEWER_DELEGATION_STARTED', 'REVIEW_CYCLE_RESTARTED'
                ].includes(event.type)).map(event => event.type), []);
            }
            await plannedDocumentWalk.inspectResult!(root, result);
        },
        afterCommit: checkPeerLayers
    })),
    {
        ...strictSplit, id: 'split-waits-for-staged-task',
        disturbanceReason: 'A peer still has staged and unstaged work when the parent must suspend its own files.',
        async prepare(root, steps, run) {
            await strictSplit.prepare!(root, steps, run);
            if (steps.at(-1)?.gate === 'load-rule-pack' && steps.at(-1)?.exitCode === 0
                && steps.some(step => step.gate === 'implementation')) await stagePeer(root, run);
        },
        async act(root, gate, steps) {
            if (gate !== 'await-split-workspace') return false;
            const wait = steps.at(-1)!;
            assert.equal(wait.status, 'READY');
            assert.ok(wait.reason?.includes('T-FOREIGN') && wait.reason.includes(FOREIGN_FILE));
            checkPeerLayers(root);
            for (const edit of strictSplit.edits) assert.ok(fs.readFileSync(path.join(root, edit.path), 'utf8').includes(edit.append!));
            // The peer withdraws only its own new file in the disposable fixture.
            runGit(root, ['restore', '--staged', '--', FOREIGN_FILE]);
            fs.unlinkSync(path.join(root, FOREIGN_FILE));
            return true;
        },
        inspectResult(root, result) {
            assert.equal(result.steps.filter(step => step.gate === 'await-split-workspace').length, 1);
            const last = result.steps.at(-1);
            assert.equal((last?.effectResult ?? last)?.gate, 'strict-decomposition-split-routing');
            assert.ok(result.events.some(event => event.type === 'SPLIT_REQUIRED_WIP_CAPTURED'));
            assert.equal(runGit(root, ['status', '--porcelain', '--', ...strictSplit.edits.map(edit => edit.path)]).stdout, '');
        }
    },
    ...reviewControls()
];
