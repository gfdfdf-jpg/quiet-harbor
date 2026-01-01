import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { initGitRepo } from '../git-fixtures';
import { splitCommandLine } from '../../../../src/core/command-line';
import { collectOrderedTimelineEvents } from '../../../../src/gates/completion/completion-evidence';
import { validateProjectMemoryImpactForCompletion } from '../../../../src/gates/completion/completion-project-memory';
import { activateStartedFixtureTask, selectConfiguredTaskTests } from '../../task-test-selection-fixtures';
import * as taskTestFixtures from './next-step-full-suite-fixtures';
import { runProjectMemoryImpactCommand } from '../../../../src/cli/commands/gates';
import { runCliWithCapturedOutput } from '../../cli/commands/gate-test-helpers';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import { PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE } from '../../../../src/gates/project-memory-impact/project-memory-impact-next-step';
import {
    assessProjectMemoryImpact,
    getProjectMemoryImpactLifecycleEvidence,
    formatNextStepText,
    getWorkspaceSnapshot,
    resolveNextStep
} from './next-step-test-support';
import {
    buildProjectMemoryNextStepSummary,
    isProjectMemoryEvidenceCurrentForCloseout,
    readMissingDocImpactProjectMemoryAnswer
} from '../../../../src/gates/next-step/next-step-doc-closeout-readiness';
import {
    buildProjectMemoryImpactCommand
} from '../../../../src/gates/next-step/next-step-command-formatters';
import {
    TASK_ID,
    ALL_REVIEW_FLAGS,
    makeTempRepo,
    reviewsRoot,
    writeJson,
    writeProjectMemoryWorkflowConfig,
    seedProjectMemory,
    seedProjectMemoryImpact,
    fileSha256,
    appendEvent,
    seedStartedTask as seedBaseStartedTask,
    writeStrictDecompositionDecision,
    writePreflight,
    seedCompilePass,
    seedReviewGatePass,
    writeReviewEvidence,
    seedDocImpactPass} from './next-step-completion-fixtures';

const PROJECT_MEMORY_ORDER_VIOLATION =
    'Project memory impact evidence must be recorded after doc-impact-gate for the current completion cycle.';
const nodeRequire = createRequire(__filename);

function seedStartedTask(repoRoot: string, taskId: string): void {
    seedBaseStartedTask(repoRoot, taskId);
    writeStrictDecompositionDecision(repoRoot, taskId, {
        decision: 'single-cycle',
        taskProfile: 'balanced',
        expectedReviewTypes: ['none']
    });
}

function formatProjectMemorySummaryForTest(
    projectMemory: ReturnType<typeof buildProjectMemoryNextStepSummary>
): string {
    return formatNextStepText({
        schema_version: 1,
        task_id: TASK_ID,
        generated_utc: '2026-06-08T00:00:00.000Z',
        navigator_command: `node bin/garda.js next-step "${TASK_ID}" --repo-root "."`,
        status: 'BLOCKED',
        next_gate: 'project-memory-impact',
        title: 'Project memory formatter test.',
        reason: 'Project memory formatter test.',
        commands: [],
        missing_artifacts: [],
        present_artifacts: [],
        full_suite_validation: {
            enabled: true,
            placement: 'after_compile_before_reviews',
            command: 'npm test',
            config_path: 'garda-agent-orchestrator/live/config/workflow-config.json',
            timeout_forecast_note: null
        },
        project_memory: projectMemory,
        review: {
            review_execution_policy_mode: 'strict_sequential',
            review_execution_policy_source: 'preflight',
            review_finding_policy_id: 'custom',
            review_finding_policy_source: 'test-fixture',
            review_finding_policy_actions: {
                critical: 'fix_now',
                high: 'fix_now',
                medium: 'create_follow_up',
                low: 'create_follow_up',
                residual_risk: 'create_follow_up'
            },
            required_reviews: [],
            launchable_review_types: [],
            blocked_review_lanes: [],
            failed_review_type: null,
            ordinary_doc_review_skips: [],
            next_review_type: null,
            blocked_review_dependencies: [],
            trust_note: null
        },
        task_queue_status_contract: {
            visible_summary_line: 'Task status sync: formatter test.'
        },
        audit_status: 'BLOCKED',
        profile: null,
        markdown_working_plan: null,
        optional_skill_selection: null,
        warnings: [],
        invalidation_impact: null,
        review_cycle_block: null,
        final_report: null
    } as unknown as ReturnType<typeof resolveNextStep>);
}

describe('gates/next-step', () => {
    it('requires project-memory evidence after full-suite validation when review evidence was restarted', () => {
        const eventsRoot = path.resolve('runtime/task-events');
        const taskId = 'T-MEMORY-ORDER';
        const event = (event_type: string, sequence: number, details: Record<string, unknown> | null = null) =>
            ({ event_type, sequence, timestamp_utc: '', details });
        const timelineSnapshot = { timelinePath: path.join(eventsRoot, `${taskId}.jsonl`), errors: [], events: [
            event('REVIEW_CYCLE_RESTARTED', 1, { detection_source: 'review_evidence_only' }),
            event('PROJECT_MEMORY_IMPACT_ASSESSED', 2), event('FULL_SUITE_VALIDATION_PASSED', 3)
        ] };
        const input = { eventsRoot, taskId, docImpactPath: path.join(eventsRoot, 'missing-doc-impact.json'),
            evidenceCurrent: true, fullSuiteValidationEnabled: true, timelineSnapshot };
        assert.equal(isProjectMemoryEvidenceCurrentForCloseout(input), false);
        timelineSnapshot.events.push(event('PROJECT_MEMORY_IMPACT_ASSESSED', 4));
        assert.equal(isProjectMemoryEvidenceCurrentForCloseout(input), true);
        timelineSnapshot.events.push(event('FULL_SUITE_VALIDATION_WARNED', 5));
        assert.equal(isProjectMemoryEvidenceCurrentForCloseout(input), false);
        assert.equal(isProjectMemoryEvidenceCurrentForCloseout({ ...input, fullSuiteValidationEnabled: false }), true);
    });
    it('routes to project-memory-impact before completion when project memory maintenance is enabled', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });

        seedCompilePass(repoRoot, TASK_ID);

        seedReviewGatePass(repoRoot, TASK_ID);

        seedDocImpactPass(repoRoot, TASK_ID);



        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });



        assert.equal(result.next_gate, 'project-memory-impact');

        assert.equal(result.project_memory?.required, true);

        assert.equal(result.project_memory?.evidence_status, 'MISSING');

        assert.ok(result.commands[0].command.includes('gate project-memory-impact'));

        assert.ok(result.commands[0].command.includes('--preflight-path'));

        assert.ok(!result.commands[0].command.includes('gate completion-gate'));

    });



    it('retries project-memory-impact once for a missing impact event', t => {
        const repoRoot = makeTempRepo();
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check' });
        seedProjectMemory(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        seedCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedDocImpactPass(repoRoot, TASK_ID);
        const record = () => runProjectMemoryImpactCommand({ repoRoot, taskId: TASK_ID, preflightPath });
        const writer = nodeRequire('../../../../src/gate-runtime/timeline/task-events-io-write');
        const failure = t.mock.method(writer, 'appendTaskEventLineSync', () => { throw new Error('event file busy'); });
        assert.throws(record, /lifecycle event could not be appended/);
        failure.mock.restore();
        const retry = resolveNextStep({ repoRoot, taskId: TASK_ID });
        assert.equal(retry.next_gate, 'project-memory-impact', retry.reason);
        assert.equal(record().exitCode, 0);
        const resumed = resolveNextStep({ repoRoot, taskId: TASK_ID });
        assert.equal(resumed.next_gate, 'completion-gate', resumed.reason);
        const timeline = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events', `${TASK_ID}.jsonl`);
        const events = fs.readFileSync(timeline, 'utf8').trim().split('\n');
        assert.equal(events.filter(line => JSON.parse(line).event_type === 'PROJECT_MEMORY_IMPACT_ASSESSED').length, 1);
    });

    it('continues to completion after current project-memory-impact evidence exists', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });

        seedCompilePass(repoRoot, TASK_ID);

        seedReviewGatePass(repoRoot, TASK_ID);

        seedDocImpactPass(repoRoot, TASK_ID);

        seedProjectMemoryImpact(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');



        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });



        assert.equal(result.next_gate, 'completion-gate', result.reason);

        assert.equal(result.project_memory?.evidence_status, 'CURRENT');

        assert.equal(result.project_memory?.status, 'NO_UPDATE_NEEDED');

        assert.ok(result.commands[0].command.includes('gate completion-gate'));

    });

    it('records project memory in the mode validation expects when the stored record has another mode', () => {
        const repoRoot = makeTempRepo();
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'strict' });
        seedProjectMemory(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        seedCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedDocImpactPass(repoRoot, TASK_ID);
        const other = assessProjectMemoryImpact({ repoRoot, taskId: TASK_ID, preflightPath, modeOverride: 'check' });
        writeJson(other.artifactPath, other.artifact);

        const stale = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(stale.next_gate, 'project-memory-impact', stale.reason);
        assert.equal(stale.project_memory?.evidence_status, 'STALE');
        assert.match(stale.commands[0].command, /--mode "strict"/u);
        // `finish` runs the typed step; it has to record the same mode as the printed command.
        const step = readNextStepCommandExecution(stale.commands[0]);
        assert.equal(step?.boundary, 'mechanical');
        assert.equal(step?.operation?.operation_id === 'project-memory-impact' && step.operation.arguments.mode, 'strict');

        const recorded = runProjectMemoryImpactCommand({ repoRoot, taskId: TASK_ID, preflightPath, mode: 'strict' });
        assert.equal(recorded.exitCode, 0, recorded.outputLines.join('\n'));
        const current = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(current.project_memory?.evidence_status, 'CURRENT');
        assert.notEqual(current.next_gate, 'project-memory-impact', current.reason);
    });

    it('reuses the outer task timeline snapshot for closeout readiness', () => {
        const repoRoot = makeTempRepo();
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check' });
        seedProjectMemory(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        seedCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedDocImpactPass(repoRoot, TASK_ID);
        seedProjectMemoryImpact(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');

        const timelinePath = path.resolve(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${TASK_ID}.jsonl`
        );
        const mutableFs = nodeRequire('node:fs') as typeof fs;
        const originalOpenSync = mutableFs.openSync;
        const originalReadFileSync = mutableFs.readFileSync;
        let closeoutTimelinePhysicalReads = 0;
        mutableFs.openSync = ((
            file: fs.PathLike,
            flags: fs.OpenMode,
            mode?: fs.Mode
        ) => {
            if (
                path.resolve(String(file)) === timelinePath
                && String(new Error().stack || '').includes('next-step-doc-closeout-readiness')
            ) {
                closeoutTimelinePhysicalReads += 1;
            }
            return originalOpenSync(file, flags, mode);
        }) as typeof fs.openSync;
        mutableFs.readFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
            if (
                typeof file === 'string'
                && path.resolve(file) === timelinePath
                && String(new Error().stack || '').includes('next-step-doc-closeout-readiness')
            ) {
                closeoutTimelinePhysicalReads += 1;
            }
            return originalReadFileSync(file as never, ...(args as never[]));
        }) as typeof fs.readFileSync;
        try {
            const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

            assert.equal(result.next_gate, 'completion-gate', result.reason);
        } finally {
            mutableFs.openSync = originalOpenSync;
            mutableFs.readFileSync = originalReadFileSync;
        }

        assert.equal(closeoutTimelinePhysicalReads, 0);
    });

    it('recovers a stale project-memory order-only completion failure without refreshing unchanged preflight or review evidence', () => {
        const repoRoot = makeTempRepo();
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check' });
        seedProjectMemory(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        seedCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedProjectMemoryImpact(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');
        seedDocImpactPass(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_FAILED', 'FAIL', {
            violations: [PROJECT_MEMORY_ORDER_VIOLATION]
        });

        const recovery = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(recovery.next_gate, 'doc-impact-gate', recovery.reason);
        assert.match(recovery.commands[0].command, /gate doc-impact-gate .*--project-memory-update-not-needed true/);

        // Recording the project-memory impact again after the documentation decision also still satisfies completion.
        seedProjectMemoryImpact(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');

        const resumed = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(resumed.next_gate, 'completion-gate', resumed.reason);
    });

    it('names the missing project-memory answer of a passed doc-impact instead of the recorded project-memory step', () => {
        const repoRoot = makeTempRepo();
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check' });
        seedProjectMemory(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        seedCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedProjectMemoryImpact(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');
        seedDocImpactPass(repoRoot, TASK_ID);

        const missing = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(missing.project_memory?.evidence_status, 'CURRENT');
        assert.equal(missing.next_gate, 'doc-impact-gate', missing.reason);
        assert.match(missing.reason, /gives no project-memory answer.*NO_UPDATE_NEEDED.*--project-memory-update-not-needed true/u);
        assert.equal(missing.commands.length, 1);
        assert.match(missing.commands[0].command, /--project-memory-update-not-needed true .*--repo-root "\."$/u);

        const docImpactPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-doc-impact.json`);
        const answered = { ...JSON.parse(fs.readFileSync(docImpactPath, 'utf8')) as Record<string, unknown>,
            project_memory_update_not_needed: true };
        writeJson(docImpactPath, answered);
        appendEvent(repoRoot, TASK_ID, 'DOC_IMPACT_ASSESSED', 'PASS', answered);
        const answeredStep = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(answeredStep.next_gate, 'completion-gate', answeredStep.reason);
    });

    it('repeats project-memory-impact when a task test passed after it, although doc-impact also gives no answer', () => {
        const repoRoot = taskTestFixtures.makeTempRepo();
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check', fullSuiteEnabled: true });
        // The command names its test file, so the selection needs no mapping review.
        const configPath = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config', 'workflow-config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { full_suite_validation: Record<string, unknown> };
        config.full_suite_validation.command = 'node --test tests/fixture-task-validation.test.cjs';
        writeJson(configPath, config);
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'fixture-task-validation.test.cjs'), '// fixture\n', 'utf8');
        seedProjectMemory(repoRoot);
        taskTestFixtures.seedStartedTask(repoRoot, TASK_ID);
        taskTestFixtures.writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        taskTestFixtures.seedCompilePass(repoRoot, TASK_ID);
        taskTestFixtures.seedReviewGatePass(repoRoot, TASK_ID);
        seedProjectMemoryImpact(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');
        activateStartedFixtureTask(repoRoot, TASK_ID);
        selectConfiguredTaskTests(repoRoot, TASK_ID);
        taskTestFixtures.seedFullSuiteValidation(repoRoot, TASK_ID);
        taskTestFixtures.seedDocImpactPass(repoRoot, TASK_ID);

        // An answer in doc-impact alone would still leave an assessment that completion refuses.
        const outdated = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(outdated.project_memory?.evidence_status, 'CURRENT');
        assert.equal(outdated.next_gate, 'project-memory-impact', outdated.reason);

        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');
        const repeated = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(repeated.next_gate, 'completion-gate', repeated.reason);

        const eventsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events');
        const docImpactPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-doc-impact.json`);
        const event = (event_type: string, sequence: number) => ({ event_type, sequence, timestamp_utc: '', details: null });
        const answerAfter = (events: string[], fullSuiteValidationEnabled: boolean) => readMissingDocImpactProjectMemoryAnswer({
            eventsRoot, taskId: TASK_ID, docImpactPath, evidenceCurrent: true, fullSuiteValidationEnabled,
            timelineSnapshot: { timelinePath: path.join(eventsRoot, `${TASK_ID}.jsonl`), errors: [], events: events.map(event) }
        }, 'NO_UPDATE_NEEDED');
        const testAfterMemory = ['PROJECT_MEMORY_IMPACT_ASSESSED', 'FULL_SUITE_VALIDATION_PASSED', 'DOC_IMPACT_ASSESSED'];
        assert.equal(answerAfter(testAfterMemory, true), null);
        assert.equal(answerAfter(testAfterMemory, false), '--project-memory-update-not-needed true', 'a scope that needs no task test');
        assert.equal(answerAfter(['FULL_SUITE_VALIDATION_PASSED', 'PROJECT_MEMORY_IMPACT_ASSESSED', 'DOC_IMPACT_ASSESSED'], true),
            '--project-memory-update-not-needed true');
    });

    it('rejects stale doc-impact binding before order-only recovery and fails closed', () => {
        const repoRoot = makeTempRepo();
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'check' });
        seedProjectMemory(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        seedCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedProjectMemoryImpact(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');
        seedDocImpactPass(repoRoot, TASK_ID);

        const docImpactPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-doc-impact.json`);
        const staleDocImpact = {
            ...JSON.parse(fs.readFileSync(docImpactPath, 'utf8')) as Record<string, unknown>,
            preflight_hash_sha256: '0'.repeat(64)
        };
        writeJson(docImpactPath, staleDocImpact);
        appendEvent(repoRoot, TASK_ID, 'DOC_IMPACT_ASSESSED', 'PASS', staleDocImpact);
        appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_FAILED', 'FAIL', {
            violations: [PROJECT_MEMORY_ORDER_VIOLATION]
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.notEqual(result.next_gate, 'project-memory-impact', result.reason);
        assert.match(result.commands[0]?.command || '', /classify-change|restart-review-cycle/);
    });

    it('labels accepted updated project-memory overflow as advisory when compact was not refreshed', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        const memoryRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'project-memory');

        fs.writeFileSync(path.join(memoryRoot, 'compact.md'), 'x'.repeat(13000), 'utf8');

        seedStartedTask(repoRoot, TASK_ID);

        initGitRepo(repoRoot);

        const changedFiles = ['src/gates/project-memory-impact.ts'];

        const impactedSourcePath = path.join(repoRoot, changedFiles[0]);

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        seedCompilePass(repoRoot, TASK_ID, undefined, changedFiles);

        seedReviewGatePass(repoRoot, TASK_ID);

        seedDocImpactPass(repoRoot, TASK_ID);

        const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);

        const impact = assessProjectMemoryImpact({
            repoRoot,
            taskId: TASK_ID,
            preflightPath,
            confirmUpdated: true,
            updatedMemoryFiles: [
                'garda-agent-orchestrator/live/docs/project-memory/commands.md',
                'garda-agent-orchestrator/live/docs/project-memory/compact.md',
                'garda-agent-orchestrator/live/docs/project-memory/decisions.md',
                'garda-agent-orchestrator/live/docs/project-memory/risks.md'
            ]
        });

        assert.ok(impact.updateEvidenceToWrite);

        writeJson(impact.updateArtifactPath, impact.updateEvidenceToWrite);

        writeJson(impact.artifactPath, impact.artifact);
        appendEvent(repoRoot, TASK_ID, 'PROJECT_MEMORY_IMPACT_ASSESSED');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'completion-gate', result.reason);

        assert.equal(result.project_memory?.evidence_status, 'CURRENT');

        assert.equal(result.project_memory?.status, 'UPDATED');

        assert.equal(result.project_memory?.compact_status, 'UPDATED_OVERFLOW_NOT_REFRESHED');

        assert.equal(result.project_memory?.compact_refreshed, false);

        assert.ok(result.project_memory?.visible_summary_line.includes('compact=UPDATED_OVERFLOW_NOT_REFRESHED'));

        assert.ok(result.project_memory?.visible_summary_line.includes('compact_refreshed=not_refreshed_update_accepted'));

        assert.equal(result.project_memory?.visible_summary_line.includes('compact=OVERFLOW; compact_refreshed=false'), false);

        assert.ok(result.known_non_blocking_signals.some((signal) => (
            signal.id === 'project_memory_updated_compact_overflow_accepted'
            && signal.action_required === false
        )));

        assert.ok(formatNextStepText(result).includes('compact=UPDATED_OVERFLOW_NOT_REFRESHED'));

        assert.ok(formatNextStepText(result).includes('Known non-blocking notes: Project memory compact overflow is accepted because current update evidence is valid'));

        assert.equal(formatNextStepText(result).includes('KnownNonBlockingSignals:'), false);

    });



    it('prints a project-memory confirmation command when missing evidence already has known affected files', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        initGitRepo(repoRoot);

        const changedFiles = ['src/gates/project-memory-impact.ts'];

        const impactedSourcePath = path.join(repoRoot, changedFiles[0]);

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        seedCompilePass(repoRoot, TASK_ID, undefined, changedFiles);

        seedReviewGatePass(repoRoot, TASK_ID);

        seedDocImpactPass(repoRoot, TASK_ID);



        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });



        assert.equal(result.next_gate, 'project-memory-impact');

        assert.equal(result.project_memory?.evidence_status, 'MISSING');

        assert.equal(result.project_memory?.update_needed, true);

        assert.equal(readNextStepCommandExecution(result.commands[0])?.operation, null, 'a memory update stays with the agent');

        assert.match(result.commands[0].command, /--mode "update"/);

        assert.match(result.commands[0].command, /--confirm-updated/);

        assert.doesNotMatch(result.commands[0].command, /--updated-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        assert.match(result.commands[0].command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        assert.match(result.commands[0].command, /--skip-unchanged-candidates-rationale /);

        const formatted = formatNextStepText(result);

        assert.match(formatted, /ProjectMemoryCommandSkippedFiles: .*garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md/);

    });

    it('records a necessary in-scope module-map edit after current accepted code review without a second approval', async t => {
        const repoRoot = makeTempRepo();
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });
        seedProjectMemory(repoRoot);
        seedBaseStartedTask(repoRoot, TASK_ID);
        writeStrictDecompositionDecision(repoRoot, TASK_ID, {
            decision: 'single-cycle', taskProfile: 'balanced', expectedReviewTypes: ['code']
        });
        initGitRepo(repoRoot);

        const changedFiles = ['src/cli/commands/project-memory-routing.ts'];
        const source = path.join(repoRoot, changedFiles[0]);
        fs.mkdirSync(path.dirname(source), { recursive: true });
        fs.writeFileSync(source, 'export const routeOwner = "accepted-scope";\n', 'utf8');
        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, { changedFiles });
        seedCompilePass(repoRoot, TASK_ID, undefined, changedFiles);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { includeLaunchArtifact: true });
        seedReviewGatePass(repoRoot, TASK_ID);

        const before = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(before.next_gate, 'project-memory-impact', before.reason);
        assert.equal(before.project_memory?.evidence_status, 'MISSING');
        assert.equal(assessProjectMemoryImpact({ repoRoot, taskId: TASK_ID, preflightPath }).artifact.require_user_approval_for_writes, false);
        const memoryDir = 'garda-agent-orchestrator/live/docs/project-memory/';
        const moduleMap = memoryDir + 'module-map.md';
        const candidates = before.project_memory?.affected_memory_files ?? [];
        assert.ok(candidates.includes(moduleMap));
        assert.match(formatNextStepText(before), /current authenticated task and preflight evidence verify their scope/u);

        const originalModuleMap = fs.readFileSync(path.join(repoRoot, moduleMap), 'utf8');
        const readOnly = await runCliWithCapturedOutput(['gate', 'project-memory-impact',
            '--task-id', TASK_ID, '--mode', 'check', '--preflight-path', preflightPath, '--repo-root', '.'], { cwd: repoRoot });
        assert.equal(readOnly.exitCode, 0, [...readOnly.logs, ...readOnly.errors].join('\n'));
        assert.match([...readOnly.logs, ...readOnly.errors].join('\n'), /check or read-only mode does not authorize edits/iu);
        assert.equal(fs.readFileSync(path.join(repoRoot, moduleMap), 'utf8'), originalModuleMap);

        const pending = ['gate', 'project-memory-impact', '--task-id', TASK_ID, '--mode', 'update',
            '--preflight-path', preflightPath, '--repo-root', '.'];
        const updatePath = path.join(reviewsRoot(repoRoot), '..', 'project-memory', `${TASK_ID}-update.json`);
        const assessment = await runCliWithCapturedOutput(pending, { cwd: repoRoot });
        assert.equal(assessment.exitCode, 3);
        assert.equal(fs.existsSync(updatePath), false);

        fs.appendFileSync(path.join(repoRoot, moduleMap), '\nThe project-memory routing module owns the accepted-scope projection.\n');
        const confirmation = [...pending, '--confirm-updated', '--updated-memory-file', moduleMap,
            ...candidates.filter(file => file !== moduleMap).flatMap(file => ['--skipped-memory-file', file]),
            '--skip-unchanged-candidates-rationale',
            'Reviewed command and compact guidance: this fixture changes module ownership only, not the existing commands or workflow.'];
        const first = await runCliWithCapturedOutput(confirmation, { cwd: repoRoot });
        assert.equal(first.exitCode, 0, [...first.logs, ...first.errors].join('\n'));
        const originalUpdate = fs.readFileSync(updatePath, 'utf8');
        assert.deepEqual(JSON.parse(originalUpdate).updated_memory_files, [moduleMap]);
        const repeated = await runCliWithCapturedOutput(pending, { cwd: repoRoot });
        assert.equal(repeated.exitCode, 0, [...repeated.logs, ...repeated.errors].join('\n'));
        assert.equal(fs.readFileSync(updatePath, 'utf8'), originalUpdate);
        assert.equal(getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK_ID, preflightPath }).evidence_status, 'CURRENT');

        const notCandidate = memoryDir + 'stack.md';
        assert.ok(!candidates.includes(notCandidate));
        // Test independent replay rejection of each receipt list, even with a correct file hash.
        const fixtureTail = 'plain text on the next line of a fixture filename';
        for (const kind of ['updated', 'skipped'] as const) {
            const forged = JSON.parse(originalUpdate);
            forged[`${kind}_memory_files`].push(notCandidate);
            forged[`${kind}_file_hashes`][notCandidate] = fileSha256(path.join(repoRoot, notCandidate));
            if (kind === 'skipped') forged.skipped_memory_files.push(memoryDir + 'invalid fixture name\n' + fixtureTail);
            fs.writeFileSync(updatePath, JSON.stringify(forged), 'utf8');
            try {
                const unaudited = await runCliWithCapturedOutput(pending, { cwd: repoRoot });
                assert.equal(unaudited.exitCode, 3, `Invalid persisted ${kind} list must fail independently`);
                assert.ok(unaudited.logs.some(line => line.includes('outside the affected project-memory scope')
                    && line.includes(notCandidate)), `Rejected persisted ${kind} path must be named`);
                assert.ok(!unaudited.logs.some(line => line.startsWith(fixtureTail)));
                assert.ok(!unaudited.logs.some(line => line.startsWith('  - ') && line.includes('invalid fixture name')));
                const remediation = unaudited.logs.find(line => line.startsWith('RemediationCommand: '));
                assert.ok(remediation);
                assert.ok(!remediation.includes(notCandidate));
                assert.doesNotMatch(remediation, /--updated-memory-file/u);
                assert.match(remediation, /--skipped-memory-file/u);
            } finally {
                fs.writeFileSync(updatePath, originalUpdate, 'utf8');
            }
        }
        const manualCommand = buildProjectMemoryImpactCommand('node bin/garda.js', TASK_ID,
            "garda-agent-orchestrator/runtime/reviews/Owner's status & notes.json",
            buildProjectMemoryNextStepSummary(repoRoot, getProjectMemoryImpactLifecycleEvidence({
                repoRoot, taskId: TASK_ID, preflightPath
            })));
        assert.equal(manualCommand, '');


        for (const option of ['--updated-memory-file', '--skipped-memory-file']) {
            const outOfScope = await runCliWithCapturedOutput([...confirmation, option, notCandidate], { cwd: repoRoot });
            assert.equal(outOfScope.exitCode, 3);
            assert.match([...outOfScope.logs, ...outOfScope.errors].join('\n'), /outside the affected project-memory scope/u);
            assert.equal(fs.readFileSync(updatePath, 'utf8'), originalUpdate);
        }
        const protectedFile = await runCliWithCapturedOutput([...confirmation, '--updated-memory-file',
            'garda-agent-orchestrator/live/docs/agent-rules/00-core.md'], { cwd: repoRoot });
        assert.equal(protectedFile.exitCode, 3);
        assert.match([...protectedFile.logs, ...protectedFile.errors].join('\n'), /Updated memory file must be under/u);
        assert.equal(fs.readFileSync(updatePath, 'utf8'), originalUpdate);

        // In each independent run the candidate content matches its receipt, but its identity is unverifiable.
        const alias = path.join(repoRoot, 'memory-identity-fixture.md');
        const candidatesToTest = [
            { kind: 'Updated', file: moduleMap, hashes: 'updated_file_hashes' },
            { kind: 'Skipped', file: memoryDir + 'commands.md', hashes: 'skipped_file_hashes' }
        ];
        for (const { kind, file, hashes } of candidatesToTest) {
            assert.ok(candidates.includes(file));
            const mapPath = path.join(repoRoot, file);
            fs.linkSync(mapPath, alias);
            try {
                assert.equal(fileSha256(mapPath), JSON.parse(originalUpdate)[hashes][file]);
                const replay = await runCliWithCapturedOutput(pending, { cwd: repoRoot });
                assert.equal(replay.exitCode, 3, `${kind} receipt must fail independently`);
                assert.ok(replay.logs.some(line => line.includes(`${kind} memory file cannot be verified within the repository`)
                    && line.includes(file)));
                const fresh = await runCliWithCapturedOutput(confirmation, { cwd: repoRoot });
                assert.equal(fresh.exitCode, 3);
                assert.ok(fresh.logs.some(line => line.includes('Memory file evidence cannot be verified within the repository')
                    && line.includes(file)));
                assert.equal(fs.readFileSync(updatePath, 'utf8'), originalUpdate);
            } finally {
                fs.unlinkSync(alias);
            }
        }

        fs.appendFileSync(preflightPath, '\n', 'utf8');
        const stale = await runCliWithCapturedOutput(pending, { cwd: repoRoot });
        assert.equal(stale.exitCode, 3);
        assert.match([...stale.logs, ...stale.errors].join('\n'), /different impact fingerprint/u);
        assert.equal(fs.readFileSync(updatePath, 'utf8'), originalUpdate);
    });

    it('prints changed project-memory candidates as updated files in the confirmation command', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        const changedFiles = ['src/cli/commands/project-memory-routing.ts'];

        const impactedSourcePath = path.join(repoRoot, changedFiles[0]);

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        initGitRepo(repoRoot);

        const memoryRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'project-memory');

        fs.appendFileSync(path.join(memoryRoot, 'compact.md'), '\nCurrent command-builder behavior: changed compact evidence.\n', 'utf8');

        fs.appendFileSync(path.join(memoryRoot, 'module-map.md'), '\nCurrent command-builder behavior: changed module map evidence.\n', 'utf8');

        const evidence = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK_ID, preflightPath });

        const summary = buildProjectMemoryNextStepSummary(repoRoot, evidence);

        const command = buildProjectMemoryImpactCommand(
            'node bin/garda.js',
            TASK_ID,
            'garda-agent-orchestrator/runtime/reviews/T-001-preflight.json',
            summary
        );

        assert.equal(summary.evidence_status, 'MISSING');

        assert.deepEqual(summary.command_updated_memory_files, [
            'garda-agent-orchestrator/live/docs/project-memory/compact.md',
            'garda-agent-orchestrator/live/docs/project-memory/module-map.md'
        ]);

        assert.match(command, /--updated-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/compact\.md"/);

        assert.match(command, /--updated-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/module-map\.md"/);

        assert.doesNotMatch(command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/compact\.md"/);

        assert.doesNotMatch(command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/module-map\.md"/);

        assert.match(command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        const formatted = formatProjectMemorySummaryForTest(summary);

        assert.match(formatted, /ProjectMemoryCommandUpdatedFiles: .*garda-agent-orchestrator\/live\/docs\/project-memory\/compact\.md/);

        assert.match(formatted, /ProjectMemoryCommandUpdatedFiles: .*garda-agent-orchestrator\/live\/docs\/project-memory\/module-map\.md/);

        assert.match(formatted, /ProjectMemoryCommandSkippedFiles: .*garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md/);

    });

    it('treats directly scoped ignored project-memory files as updated command inputs instead of skipped candidates', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        const changedFiles = [
            'src/gates/project-memory-impact.ts',
            'garda-agent-orchestrator/live/docs/project-memory/commands.md'
        ];

        const impactedSourcePath = path.join(repoRoot, 'src', 'gates', 'project-memory-impact.ts');

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        const memoryCommandsPath = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'project-memory', 'commands.md');

        fs.appendFileSync(memoryCommandsPath, '\nIgnored-scope command guidance changed.\n', 'utf8');

        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        const evidence = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK_ID, preflightPath });

        const summary = buildProjectMemoryNextStepSummary(repoRoot, evidence, { taskId: TASK_ID, preflightPath });

        const command = buildProjectMemoryImpactCommand(
            'node bin/garda.js',
            TASK_ID,
            'garda-agent-orchestrator/runtime/reviews/T-001-preflight.json',
            summary
        );

        const formatted = formatProjectMemorySummaryForTest(summary);

        assert.deepEqual(summary.command_updated_memory_files, [
            'garda-agent-orchestrator/live/docs/project-memory/commands.md'
        ]);

        assert.match(command, /--updated-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        assert.doesNotMatch(command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        assert.match(command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/compact\.md"/);

        assert.match(formatted, /ProjectMemoryCommandUpdatedFiles: .*garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md/);

        assert.match(formatted, /ProjectMemoryCommandSkippedFiles: .*garda-agent-orchestrator\/live\/docs\/project-memory\/compact\.md/);

    });

    it('canonicalizes unprefixed scoped project-memory files before building updated command inputs', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        const changedFiles = [
            'src/gates/project-memory-impact.ts',
            'live/docs/project-memory/commands.md'
        ];

        const impactedSourcePath = path.join(repoRoot, 'src', 'gates', 'project-memory-impact.ts');

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        const memoryCommandsPath = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'project-memory', 'commands.md');

        fs.appendFileSync(memoryCommandsPath, '\nUnprefixed ignored-scope command guidance changed.\n', 'utf8');

        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        const evidence = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK_ID, preflightPath });

        const summary = buildProjectMemoryNextStepSummary(repoRoot, evidence, { taskId: TASK_ID, preflightPath });

        const command = buildProjectMemoryImpactCommand(
            'node bin/garda.js',
            TASK_ID,
            'garda-agent-orchestrator/runtime/reviews/T-001-preflight.json',
            summary
        );

        assert.deepEqual(summary.command_updated_memory_files, [
            'garda-agent-orchestrator/live/docs/project-memory/commands.md'
        ]);

        assert.match(command, /--updated-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        assert.doesNotMatch(command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

    });

    it('does not reuse stale lifecycle updates when the freshly assessed memory artifact is blocked', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        const changedFiles = ['src/gates/project-memory-impact.ts'];

        const impactedSourcePath = path.join(repoRoot, changedFiles[0]);

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        const initialImpact = assessProjectMemoryImpact({ repoRoot, taskId: TASK_ID, preflightPath });

        writeJson(initialImpact.artifactPath, initialImpact.artifact);

        const confirmedImpact = assessProjectMemoryImpact({
            repoRoot,
            taskId: TASK_ID,
            preflightPath,
            confirmUpdated: true,
            updatedMemoryFiles: initialImpact.artifact.affected_memory_files
        });

        assert.ok(confirmedImpact.updateEvidenceToWrite);

        writeJson(confirmedImpact.updateArtifactPath, confirmedImpact.updateEvidenceToWrite);

        writeJson(confirmedImpact.artifactPath, confirmedImpact.artifact);

        const lifecycleEvidence = getProjectMemoryImpactLifecycleEvidence({
            repoRoot,
            taskId: TASK_ID,
            preflightPath
        });

        assert.equal(lifecycleEvidence.evidence_status, 'CURRENT');

        assert.equal(lifecycleEvidence.status, 'UPDATED');

        const updatedMemoryPath = path.join(repoRoot, initialImpact.artifact.affected_memory_files[0]);

        fs.appendFileSync(updatedMemoryPath, '\nChanged after lifecycle evidence was read.\n', 'utf8');
        fs.renameSync(path.join(repoRoot, '.git'), path.join(repoRoot, '.git-unavailable'));

        const summary = buildProjectMemoryNextStepSummary(
            repoRoot,
            lifecycleEvidence,
            { taskId: TASK_ID, preflightPath }
        );

        assert.deepEqual(summary.command_updated_memory_files, []);

        assert.deepEqual(summary.command_skipped_memory_files, initialImpact.artifact.affected_memory_files);

        assert.ok(summary.command_update_inference_error);

    });

    it('does not print an accepting project-memory confirmation command when update inference fails', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        const changedFiles = ['src/cli/commands/project-memory-routing.ts'];

        const impactedSourcePath = path.join(repoRoot, changedFiles[0]);

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        const evidence = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK_ID, preflightPath });
        fs.renameSync(path.join(repoRoot, '.git'), path.join(repoRoot, '.git-unavailable'));

        const summary = buildProjectMemoryNextStepSummary(repoRoot, evidence);

        const command = buildProjectMemoryImpactCommand(
            'node bin/garda.js',
            TASK_ID,
            'garda-agent-orchestrator/runtime/reviews/T-001-preflight.json',
            summary
        );

        assert.equal(summary.evidence_status, 'MISSING');

        assert.ok(summary.command_update_inference_error);

        assert.doesNotMatch(command, /--confirm-updated/);

        assert.doesNotMatch(command, /--skipped-memory-file/);

        assert.match(command, /gate project-memory-impact/);

        const formatted = formatProjectMemorySummaryForTest(summary);

        assert.match(formatted, /ProjectMemoryCommandUpdateInference: /);

        assert.doesNotMatch(formatted, /ProjectMemoryCommandSkippedFiles:/);

    });

    it('does not reuse blocked project-memory evidence files as updated command inputs', () => {

        const repoRoot = makeTempRepo();

        const summary = buildProjectMemoryNextStepSummary(repoRoot, {
            enabled: true,
            required: true,
            mode: 'update',
            evidence_status: 'BLOCKED',
            status: 'BLOCKED',
            outcome: 'FAIL',
            update_needed: true,
            affected_memory_files: [
                'garda-agent-orchestrator/live/docs/project-memory/compact.md'
            ],
            updated_memory_files: [
                'garda-agent-orchestrator/live/docs/project-memory/compact.md'
            ],
            compact_status: 'OVERFLOW',
            compact_refreshed: false,
            artifact_path: 'garda-agent-orchestrator/runtime/reviews/T-001-project-memory-impact.json',
            update_artifact_path: 'garda-agent-orchestrator/runtime/reviews/T-001-project-memory-update.json',
            visible_summary_line: 'Project memory: enabled; mode=update; evidence=BLOCKED',
            violations: ['Synthetic blocked evidence for formatter regression.']
        } as ReturnType<typeof getProjectMemoryImpactLifecycleEvidence>);

        const command = buildProjectMemoryImpactCommand(
            'node bin/garda.js',
            TASK_ID,
            'garda-agent-orchestrator/runtime/reviews/T-001-preflight.json',
            summary
        );

        const formatted = formatProjectMemorySummaryForTest(summary);

        assert.equal(summary.command_updated_memory_files.length, 0);

        assert.ok(summary.command_update_inference_error);

        assert.doesNotMatch(command, /--confirm-updated/);

        assert.doesNotMatch(command, /--updated-memory-file/);

        assert.match(formatted, /ProjectMemoryCommandUpdateInference: /);

        assert.doesNotMatch(formatted, /ProjectMemoryCommandSkippedFiles:/);

    });

    it('does not print an accepting command when project-memory diff includes non-candidate files', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        const changedFiles = ['src/cli/commands/project-memory-routing.ts'];

        const impactedSourcePath = path.join(repoRoot, changedFiles[0]);

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        const preflightPath = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        initGitRepo(repoRoot);

        const memoryRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'project-memory');

        fs.appendFileSync(path.join(memoryRoot, 'compact.md'), '\nCurrent command-builder behavior: changed compact evidence.\n', 'utf8');

        fs.appendFileSync(path.join(memoryRoot, 'risks.md'), '\nCurrent command-builder behavior: changed non-candidate risk evidence.\n', 'utf8');

        const evidence = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK_ID, preflightPath });

        const summary = buildProjectMemoryNextStepSummary(repoRoot, evidence);

        const command = buildProjectMemoryImpactCommand(
            'node bin/garda.js',
            TASK_ID,
            'garda-agent-orchestrator/runtime/reviews/T-001-preflight.json',
            summary
        );

        const formatted = formatProjectMemorySummaryForTest(summary);

        assert.equal(summary.evidence_status, 'MISSING');

        assert.ok(summary.command_update_inference_error);

        assert.match(summary.command_update_inference_error, /non-candidate files/);

        assert.doesNotMatch(command, /--confirm-updated/);

        assert.doesNotMatch(command, /--updated-memory-file/);

        assert.doesNotMatch(command, /--skipped-memory-file/);

        assert.match(formatted, /ProjectMemoryCommandUpdateInference: .*non-candidate files/);

    });

    it('routes to project-memory-impact before doc-impact when internal-only doc-impact would claim project-memory-updated', async () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'update' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        initGitRepo(repoRoot);

        const changedFiles = ['src/gates/project-memory-impact.ts'];

        const impactedSourcePath = path.join(repoRoot, changedFiles[0]);

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { changedFiles });

        seedCompilePass(repoRoot, TASK_ID, undefined, changedFiles);

        seedReviewGatePass(repoRoot, TASK_ID);



        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });



        assert.equal(result.next_gate, 'project-memory-impact', result.reason);

        assert.equal(result.project_memory?.evidence_status, 'MISSING');

        assert.match(result.commands[0].command, /gate project-memory-impact/);

        assert.doesNotMatch(result.commands[0].command, /gate doc-impact-gate/);

        const runGate = async (command: string) => {
            const run = await runCliWithCapturedOutput(splitCommandLine(command).slice(2), { cwd: repoRoot });
            assert.equal(run.exitCode, 0, [...run.logs, ...run.errors].join('\n'));
        };
        const suggested = result.commands[0].command;
        assert.match(suggested, /--skipped-memory-file/u);
        assert.ok(suggested.includes(PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE));
        const unresolved = await runCliWithCapturedOutput(splitCommandLine(suggested).slice(2), { cwd: repoRoot });
        assert.equal(unresolved.exitCode, 3);
        assert.match([...unresolved.logs, ...unresolved.errors].join('\n'), /rationale must be concrete, not a placeholder/u);
        assert.equal(fs.existsSync(path.join(reviewsRoot(repoRoot), '..', 'project-memory', `${TASK_ID}-update.json`)), false);
        await runGate(suggested.replace(PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE,
            'Reviewed the seeded maps; this fixture only adds a boolean source marker and changes no documented ownership or contract.'));
        const docs = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(docs.next_gate, 'doc-impact-gate', docs.reason);
        assert.equal(docs.project_memory?.status, 'NO_UPDATE_NEEDED');
        assert.match(docs.commands[0].command, /--project-memory-update-not-needed true/u);
        assert.doesNotMatch(docs.commands[0].command, /--project-memory-updated true/u);
        await runGate(docs.commands[0].command);
        const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
        const evidence = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK_ID, preflightPath });
        assert.equal(evidence.evidence_status, 'CURRENT');
        assert.deepEqual(evidence.updated_memory_files, []);
        const timelinePath = path.join(reviewsRoot(repoRoot), '..', 'task-events', `${TASK_ID}.jsonl`);
        const errors: string[] = [];
        const orderedEvents = collectOrderedTimelineEvents(timelinePath, errors);
        assert.deepEqual(errors, []);
        const docImpactEvidence = JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-doc-impact.json`), 'utf8'));
        assert.equal(docImpactEvidence.project_memory_update_not_needed, true);
        const input = { evidence, orderedEvents, timelinePath, fullSuiteValidationEnabled: false };
        assert.deepEqual(validateProjectMemoryImpactForCompletion({ ...input, docImpactEvidence }), []);
        assert.match(validateProjectMemoryImpactForCompletion({ ...input, docImpactEvidence: {
            project_memory_updated: true
        } }).join('\n'), /did not record UPDATED/u);

    });



    it('prints a ready-to-run project-memory confirmation command when current evidence is blocked', () => {

        const repoRoot = makeTempRepo();

        writeProjectMemoryWorkflowConfig(repoRoot, { enabled: true, mode: 'strict' });

        seedProjectMemory(repoRoot);

        seedStartedTask(repoRoot, TASK_ID);

        initGitRepo(repoRoot);

        const impactedSourcePath = path.join(repoRoot, 'src', 'gates', 'project-memory-impact.ts');

        fs.mkdirSync(path.dirname(impactedSourcePath), { recursive: true });

        fs.writeFileSync(impactedSourcePath, 'export const impacted = true;\n', 'utf8');

        const preflightPath = writePreflight(
            repoRoot,
            TASK_ID,
            { ...ALL_REVIEW_FLAGS },
            { changedFiles: ['src/gates/project-memory-impact.ts'] }
        );

        const snapshot = getWorkspaceSnapshot(repoRoot, 'explicit_changed_files', true, ['src/gates/project-memory-impact.ts']);

        writeJson(path.join(reviewsRoot(repoRoot), `${TASK_ID}-compile-gate.json`), {

            timestamp_utc: new Date().toISOString(),

            task_id: TASK_ID,

            event_source: 'compile-gate',

            status: 'PASSED',

            outcome: 'PASS',

            preflight_path: preflightPath.replace(/\\/g, '/'),

            preflight_hash_sha256: fileSha256(preflightPath),

            scope_detection_source: snapshot.detection_source,

            scope_include_untracked: snapshot.include_untracked,

            scope_changed_files: snapshot.changed_files,

            scope_changed_files_count: snapshot.changed_files_count,

            scope_changed_lines_total: snapshot.changed_lines_total,

            scope_changed_files_sha256: snapshot.changed_files_sha256,

            scope_content_sha256: snapshot.scope_content_sha256,

            scope_sha256: snapshot.scope_sha256

        });

        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS');

        seedReviewGatePass(repoRoot, TASK_ID);

        seedDocImpactPass(repoRoot, TASK_ID);

        const impact = assessProjectMemoryImpact({ repoRoot, taskId: TASK_ID, preflightPath });

        writeJson(impact.artifactPath, impact.artifact);



        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });



        assert.equal(result.next_gate, 'project-memory-impact');

        assert.equal(result.project_memory?.evidence_status, 'BLOCKED');

        assert.match(result.commands[0].command, /--mode "strict"/);

        assert.match(result.commands[0].command, /--preflight-path /);

        assert.match(result.commands[0].command, /--confirm-updated/);

        assert.doesNotMatch(result.commands[0].command, /--updated-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        assert.match(result.commands[0].command, /--skipped-memory-file "garda-agent-orchestrator\/live\/docs\/project-memory\/commands\.md"/);

        assert.match(result.commands[0].command, /--skip-unchanged-candidates-rationale /);

    });



});
