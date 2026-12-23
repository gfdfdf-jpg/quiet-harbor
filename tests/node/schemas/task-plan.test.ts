import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { getRepoRoot } from '../../../scripts/node-foundation/build';

import {
    TASK_PLAN_SCHEMA_VERSION,
    taskPlanSchema,
    validateTaskPlan,
    computeTaskPlanDigest,
    serializeTaskPlan,
    isApprovedPlan,
    detectPlanDrift
} from '../../../src/schemas/task-plan';
import type { TaskPlan } from '../../../src/schemas/task-plan';

import { validateAgainstSchema } from '../../../src/schemas/config-schemas';
import { DEFAULT_BUNDLE_NAME } from '../../../src/core/constants';
import { TASK_PLAN_READ_MAX_BYTES } from '../../../src/core/task-plan-read';
import { appendMandatoryTaskEvent } from '../../../src/gate-runtime/task-events';
import { runEnterTaskModeCommand } from '../../../src/cli/commands/gate-flows/task-mode/task-mode-flow';
import { readRequiredTaskPlanValidationCommands } from '../../../src/gates/diagnostics/task-plan-diagnostics';
import { getTaskModeEvidence } from '../../../src/gates/task-mode/task-mode-evidence';
import { initializeGitRepo, seedInitAnswers, seedTaskQueue } from '../cli/commands/gate-test-seed-helpers';


function minimalValidPlan(): Record<string, unknown> {
    return {
        schema_version: 1,
        task_id: 'T-099',
        status: 'draft',
        goal: 'Implement the widget',
        scope_files: ['src/widget.ts'],
        risk_level: 'low',
        steps: [
            { id: 'step-1', title: 'Create widget module' }
        ]
    };
}

function fullValidPlan(): Record<string, unknown> {
    return {
        schema_version: 1,
        task_id: 'T-100',
        status: 'approved',
        goal: 'Add optional planner support',
        scope_files: ['src/planner.ts', 'tests/planner.test.ts'],
        risk_level: 'medium',
        steps: [
            { id: 'design', title: 'Design schema', description: 'Draft the JSON schema', files: ['src/schema.ts'] },
            { id: 'implement', title: 'Implement validator', files: ['src/validator.ts'], depends_on: ['design'] },
            { id: 'test', title: 'Write tests', depends_on: ['implement'] }
        ],
        validation_strategy: {
            approach: 'Run npm test and verify schema validation',
            commands: ['npm test']
        },
        notes: 'Keep it opt-in.',
        created_by: 'planner-agent',
        created_at: '2026-04-08T12:00:00Z'
    };
}


test('taskPlanSchema is a valid JSON Schema object', () => {
    assert.equal(taskPlanSchema.$schema, 'http://json-schema.org/draft-07/schema#');
    assert.equal(taskPlanSchema.$id, 'garda-agent-orchestrator/task-plan.schema.json');
    assert.equal(taskPlanSchema.type, 'object');

    const required = taskPlanSchema.required as string[];
    assert.ok(required.includes('schema_version'));
    assert.ok(required.includes('task_id'));
    assert.ok(required.includes('status'));
    assert.ok(required.includes('goal'));
    assert.ok(required.includes('scope_files'));
    assert.ok(required.includes('risk_level'));
    assert.ok(required.includes('steps'));
});

test('taskPlanSchema validates minimal valid plan via validateAgainstSchema', () => {
    const result = validateAgainstSchema(minimalValidPlan(), taskPlanSchema);
    assert.ok(result.valid, `Errors: ${result.errors.map((e) => e.message).join('; ')}`);
});

test('taskPlanSchema validates full valid plan via validateAgainstSchema', () => {
    const result = validateAgainstSchema(fullValidPlan(), taskPlanSchema);
    assert.ok(result.valid, `Errors: ${result.errors.map((e) => e.message).join('; ')}`);
});

test('taskPlanSchema rejects missing required fields', () => {
    const result = validateAgainstSchema({}, taskPlanSchema);
    assert.equal(result.valid, false);
    assert.ok(result.errors.length >= 7);
});


test('validateTaskPlan accepts minimal valid plan', () => {
    const plan = validateTaskPlan(minimalValidPlan());
    assert.equal(plan.schema_version, 1);
    assert.equal(plan.task_id, 'T-099');
    assert.equal(plan.status, 'draft');
    assert.equal(plan.goal, 'Implement the widget');
    assert.deepEqual(plan.scope_files, ['src/widget.ts']);
    assert.equal(plan.risk_level, 'low');
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0].id, 'step-1');
});

test('validateTaskPlan accepts full valid plan with optional fields', () => {
    const plan = validateTaskPlan(fullValidPlan());
    assert.equal(plan.status, 'approved');
    assert.equal(plan.steps.length, 3);
    assert.deepEqual(plan.steps[1].depends_on, ['design']);
    assert.ok(plan.validation_strategy);
    assert.equal(plan.validation_strategy!.approach, 'Run npm test and verify schema validation');
    assert.deepEqual(plan.validation_strategy!.commands, ['npm test']);
    assert.equal(plan.notes, 'Keep it opt-in.');
    assert.equal(plan.created_by, 'planner-agent');
    assert.equal(plan.created_at, '2026-04-08T12:00:00Z');
});

test('required validation is opt-in and bound to the approved plan digest', () => {
    const existing = fullValidPlan();
    assert.equal(validateTaskPlan(existing).required_validation_commands, undefined);
    const commands = ['npm run check:app', 'npm run test:integration'];
    const withRequired = { ...existing, required_validation_commands: commands };
    assert.equal(validateAgainstSchema(withRequired, taskPlanSchema).valid, true);
    assert.deepEqual(validateTaskPlan(withRequired).required_validation_commands, commands);
    assert.notEqual(computeTaskPlanDigest(validateTaskPlan(withRequired)), computeTaskPlanDigest(validateTaskPlan(existing)));
    const exactCommands = ['  npm run check:app', 'npm run test:integration ', '  npm run check:app'];
    const exactPlan = { ...existing, required_validation_commands: exactCommands };
    assert.equal(validateAgainstSchema(exactPlan, taskPlanSchema).valid, true);
    const validatedExactPlan = validateTaskPlan(exactPlan);
    assert.deepEqual(validatedExactPlan.required_validation_commands, exactCommands);
    for (const changedCommands of [exactCommands.map(command => command.trim()), exactCommands.slice(0, 2)]) {
        const changedPlan = validateTaskPlan({ ...existing, required_validation_commands: changedCommands });
        assert.notEqual(computeTaskPlanDigest(validatedExactPlan), computeTaskPlanDigest(changedPlan));
    }
    const maxCommands = Array.from({ length: 8 }, (_, index) => 'npm run check:' + index);
    assert.equal(validateAgainstSchema({ ...existing, required_validation_commands: maxCommands }, taskPlanSchema).valid, true);
    assert.deepEqual(validateTaskPlan({ ...existing, required_validation_commands: maxCommands }).required_validation_commands, maxCommands);
    const tooManyCommands = { ...existing, required_validation_commands: [...maxCommands, 'npm run extra'] };
    assert.equal(validateAgainstSchema(tooManyCommands, taskPlanSchema).valid, false);
    assert.throws(() => validateTaskPlan(tooManyCommands), /required_validation_commands/u);
    const maxLength = 'x'.repeat(4095) + '\u{1f680}';
    assert.deepEqual(validateTaskPlan({ ...existing, required_validation_commands: [maxLength] }).required_validation_commands, [maxLength]);
    assert.equal(validateAgainstSchema({ ...existing, required_validation_commands: [maxLength] }, taskPlanSchema).valid, true);
    assert.equal(validateAgainstSchema({ ...existing, required_validation_commands: [maxLength + 'x'] }, taskPlanSchema).valid, false);
    assert.throws(() => validateTaskPlan({ ...existing, required_validation_commands: [maxLength + 'x'] }), /required_validation_commands/u);
    for (const invalid of ['npm test', [], [' '], ['npm test\nnode integration.cjs'],
        ['npm test\u0085next'], ['npm test\u2028next'], ['npm test\u2029next'], [1]]) {
        const invalidPlan = { ...existing, required_validation_commands: invalid };
        assert.equal(validateAgainstSchema(invalidPlan, taskPlanSchema).valid, false);
        assert.throws(() => validateTaskPlan(invalidPlan), /required_validation_commands/u);
    }
});

function taskPlanEntryFixture(t: TestContext) {
    const taskId = 'T-100';
    const taskSummary = 'Verify approved required validation compatibility';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-plan-validation-opt-in-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const bundle = path.join(root, DEFAULT_BUNDLE_NAME);
    const runtime = path.join(bundle, 'runtime');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'garda-agent-orchestrator' }));
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Rules\n');
    fs.writeFileSync(path.join(root, '.gitignore'), `${DEFAULT_BUNDLE_NAME}/runtime/\n`);
    seedInitAnswers(root);
    seedTaskQueue(root, taskId);
    initializeGitRepo(root);
    fs.mkdirSync(runtime, { recursive: true });
    const planPath = path.join(runtime, 'approved.json');
    const enter = (attachment?: string, artifactPath?: string) => runEnterTaskModeCommand({
        repoRoot: root, taskId, taskSummary, planPath: attachment, artifactPath, entryMode: 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: 2, provider: 'Codex', emitMetrics: false
    });
    const plan = (overrides: Record<string, unknown> = {}) => serializeTaskPlan(validateTaskPlan({
        ...fullValidPlan(), goal: taskSummary, ...overrides
    }));
    return { root, bundle, runtime, taskId, planPath, enter, plan };
}

test('only authenticated task entry can establish that a lost plan was advisory-only', t => {
    const command = 'npm run check:app';
    for (const optIn of [false, true]) {
        const { root, bundle, runtime, taskId, planPath, enter, plan } = taskPlanEntryFixture(t);
        const original = plan(optIn ? { required_validation_commands: [command] } : {});
        fs.writeFileSync(planPath, original);
        const result = enter(planPath);
        assert.equal(result.exitCode, 0, result.outputLines.join('\n'));

        const entry = getTaskModeEvidence(root, taskId);
        assert.equal(entry.evidence_status, 'PASS');
        assert.equal(entry.plan?.has_required_validation_commands, optIn);
        assert.deepEqual(readRequiredTaskPlanValidationCommands(root, taskId, entry), optIn ? [command] : []);

        // Neither the mutable artifact nor a raw caller parameter can establish an opt-out.
        assert.ok(entry.evidence_path);
        const artifact = JSON.parse(fs.readFileSync(entry.evidence_path, 'utf8'));
        artifact.plan.has_required_validation_commands = !optIn;
        fs.writeFileSync(entry.evidence_path, JSON.stringify(artifact));
        const hint = { plan: artifact.plan, markdown_working_plan: null };
        const reloaded = getTaskModeEvidence(root, taskId);
        assert.equal(reloaded.evidence_status, 'PASS');
        assert.equal(reloaded.plan?.has_required_validation_commands, optIn);
        for (const [replacement, expected] of [
            [plan({ required_validation_commands: ['npm run different'] }), /attachment_changed/u],
            ['{invalid json', /attachment_invalid/u],
            [JSON.stringify({ ...JSON.parse(original), required_validation_commands: [] }), /attachment_invalid/u]
        ] as const) {
            fs.writeFileSync(planPath, replacement);
            if (optIn) assert.throws(() => readRequiredTaskPlanValidationCommands(root, taskId, hint), expected);
            else assert.deepEqual(readRequiredTaskPlanValidationCommands(root, taskId, hint), []);
        }
        fs.writeFileSync(planPath, original);
        assert.deepEqual(readRequiredTaskPlanValidationCommands(root, taskId, hint), optIn ? [command] : []);
        fs.unlinkSync(planPath);
        if (optIn) assert.throws(() => readRequiredTaskPlanValidationCommands(root, taskId, hint), /attachment_missing/u);
        else assert.deepEqual(readRequiredTaskPlanValidationCommands(root, taskId, hint), []);

        if (optIn) {
            // Model a pre-feature authenticated entry with no frozen marker, rather than altering a reader argument.
            const native = fs.readFileSync(path.join(runtime, 'task-events', `${taskId}.jsonl`), 'utf8')
                .trim().split(/\r?\n/u).map(line => JSON.parse(line)).find(event => event.event_type === 'TASK_MODE_ENTERED');
            const details = { ...native.details };
            delete details.plan_has_required_validation_commands;
            appendMandatoryTaskEvent(bundle, taskId, 'TASK_MODE_ENTERED', 'PASS', 'Enter a legacy plan fixture.', details);
            const legacy = getTaskModeEvidence(root, taskId);
            assert.equal(legacy.evidence_status, 'PASS');
            assert.equal(legacy.plan?.has_required_validation_commands, undefined);
            assert.throws(() => readRequiredTaskPlanValidationCommands(root, taskId, hint), /attachment_missing/u);
            fs.writeFileSync(planPath, original);
            assert.deepEqual(readRequiredTaskPlanValidationCommands(root, taskId, hint), [command]);
        }
    }
});

test('required validation rejects unverified entry declarations and inconsistent opt-in', t => {
    for (const scenario of ['wrong-actor', 'failed-entry', 'invalid-marker', 'invalid-integrity', 'inconsistent-opt-in']) {
        const { root, bundle, runtime, taskId, planPath, enter, plan } = taskPlanEntryFixture(t);
        const inconsistent = scenario === 'inconsistent-opt-in';
        fs.writeFileSync(planPath, plan(inconsistent ? {} : { required_validation_commands: ['npm run check:app'] }));
        assert.equal(enter(planPath).exitCode, 0, scenario);
        const entry = getTaskModeEvidence(root, taskId);
        const journal = path.join(runtime, 'task-events', taskId + '.jsonl');
        const events = fs.readFileSync(journal, 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line));
        const native = events.find(event => event.event_type === 'TASK_MODE_ENTERED');
        const details = { ...native.details, plan_has_required_validation_commands: inconsistent ? true : scenario === 'invalid-marker' ? 'false' : false };
        if (scenario === 'invalid-integrity') {
            native.details = details;
            fs.writeFileSync(journal, events.map(event => JSON.stringify(event)).join('\n') + '\n');
        } else {
            appendMandatoryTaskEvent(bundle, taskId, 'TASK_MODE_ENTERED', scenario === 'failed-entry' ? 'FAIL' : 'PASS',
                'Record entry declaration test fixture.', details, { actor: scenario === 'wrong-actor' ? 'agent' : 'gate' });
        }
        if (inconsistent) {
            assert.throws(() => readRequiredTaskPlanValidationCommands(root, taskId, entry), /does not match the required validation/u, scenario);
        } else {
            fs.unlinkSync(planPath);
            assert.notEqual(getTaskModeEvidence(root, taskId).plan?.has_required_validation_commands, false, scenario);
            const expectedError = scenario === 'invalid-marker' ? /attachment_missing/u : /task-entry evidence/u;
            assert.throws(() => readRequiredTaskPlanValidationCommands(root, taskId, entry), expectedError, scenario);
        }
    }
});

test('missing entry fails closed while actual freeform and no-checks plans still resolve', t => {
    const none = { plan: null, markdown_working_plan: null };
    const freeform = taskPlanEntryFixture(t);
    assert.throws(() => readRequiredTaskPlanValidationCommands(freeform.root, freeform.taskId, none), /task-entry evidence/u);
    assert.equal(freeform.enter().exitCode, 0);
    assert.deepEqual(readRequiredTaskPlanValidationCommands(freeform.root, freeform.taskId, none), []);

    const freeformEntry = getTaskModeEvidence(freeform.root, freeform.taskId);
    const journal = path.join(freeform.runtime, 'task-events', `${freeform.taskId}.jsonl`);
    fs.unlinkSync(journal);
    assert.ok(freeformEntry.evidence_path && fs.existsSync(freeformEntry.evidence_path));
    assert.equal(getTaskModeEvidence(freeform.root, freeform.taskId).evidence_status, 'PASS',
        'the generic legacy artifact reader remains compatible');
    assert.throws(() => readRequiredTaskPlanValidationCommands(freeform.root, freeform.taskId, none), /verified TASK_MODE_ENTERED plan binding/u);

    const noChecks = taskPlanEntryFixture(t);
    const artifactPath = path.join(noChecks.runtime, 'alternate-mode.json');
    fs.writeFileSync(noChecks.planPath, noChecks.plan({ validation_strategy: undefined }));
    assert.equal(noChecks.enter(noChecks.planPath, artifactPath).exitCode, 0);
    const entry = getTaskModeEvidence(noChecks.root, noChecks.taskId, artifactPath);
    assert.equal(entry.plan?.has_required_validation_commands, false);
    assert.deepEqual(readRequiredTaskPlanValidationCommands(noChecks.root, noChecks.taskId, entry), []);
    assert.throws(() => readRequiredTaskPlanValidationCommands(noChecks.root, noChecks.taskId, none), /current task entry/u);
});

test('oversized explicit opt-in plan is rejected before task entry', t => {
    const { taskId, runtime, planPath, plan, enter } = taskPlanEntryFixture(t);
    const padding = ' '.repeat(TASK_PLAN_READ_MAX_BYTES);
    fs.writeFileSync(planPath, plan({ required_validation_commands: ['npm run check:app'] }) + padding);
    assert.throws(() => enter(planPath), /exceeds the .*byte limit/u);
    assert.equal(fs.existsSync(path.join(runtime, 'reviews', `${taskId}-task-mode.json`)), false);

    fs.writeFileSync(planPath, plan() + padding);
    assert.equal(enter(planPath).exitCode, 0, 'advisory-only explicit plans keep their previous admission compatibility');
});

test('validateTaskPlan rejects non-object input', () => {
    assert.throws(() => validateTaskPlan('string'), /must be a JSON object/);
    assert.throws(() => validateTaskPlan(null), /must be a JSON object/);
    assert.throws(() => validateTaskPlan(42), /must be a JSON object/);
});

test('validateTaskPlan rejects missing task_id', () => {
    const input = minimalValidPlan();
    delete input.task_id;
    assert.throws(() => validateTaskPlan(input), /task_id/);
});

test('validateTaskPlan rejects empty goal', () => {
    const input = minimalValidPlan();
    input.goal = '  ';
    assert.throws(() => validateTaskPlan(input), /goal/);
});

test('validateTaskPlan rejects invalid status', () => {
    const input = minimalValidPlan();
    input.status = 'completed';
    assert.throws(() => validateTaskPlan(input), /status/);
});

test('validateTaskPlan rejects invalid risk_level', () => {
    const input = minimalValidPlan();
    input.risk_level = 'critical';
    assert.throws(() => validateTaskPlan(input), /risk_level/);
});

test('validateTaskPlan rejects empty scope_files', () => {
    const input = minimalValidPlan();
    input.scope_files = [];
    assert.throws(() => validateTaskPlan(input), /scope_files/);
});

test('validateTaskPlan rejects empty steps', () => {
    const input = minimalValidPlan();
    input.steps = [];
    assert.throws(() => validateTaskPlan(input), /steps/);
});

test('validateTaskPlan rejects duplicate step ids', () => {
    const input = minimalValidPlan();
    input.steps = [
        { id: 'dup', title: 'First' },
        { id: 'dup', title: 'Second' }
    ];
    assert.throws(() => validateTaskPlan(input), /Duplicate step id/);
});

test('validateTaskPlan rejects unknown depends_on reference', () => {
    const input = minimalValidPlan();
    input.steps = [
        { id: 'a', title: 'Step A', depends_on: ['nonexistent'] }
    ];
    assert.throws(() => validateTaskPlan(input), /depends on unknown step/);
});

test('validateTaskPlan rejects a self-dependency with its cycle path', () => {
    const input = minimalValidPlan();
    input.steps = [{ id: 'a', title: 'Step A', depends_on: ['a'] }];
    assert.throws(() => validateTaskPlan(input), {
        message: 'Step dependency cycle: a -> a.'
    });
});

test('validateTaskPlan rejects two-step and longer dependency cycles', () => {
    for (const ids of [['a', 'b'], ['a', 'b', 'c', 'd']]) {
        const input = minimalValidPlan();
        input.steps = ids.map((id, index) => ({
            id,
            title: id,
            depends_on: [ids[(index + 1) % ids.length]]
        }));
        assert.throws(() => validateTaskPlan(input), {
            message: `Step dependency cycle: ${[...ids, ids[0]].join(' -> ')}.`
        });
    }
});

test('validateTaskPlan reports the first cycle in step and dependency order', () => {
    const input = minimalValidPlan();
    input.steps = [
        { id: 'root', title: 'Root', depends_on: ['leaf', 'b', 'a'] },
        { id: 'a', title: 'A', depends_on: ['a'] },
        { id: 'b', title: 'B', depends_on: ['c'] },
        { id: 'c', title: 'C', depends_on: ['b'] },
        { id: 'leaf', title: 'Leaf' }
    ];
    assert.throws(() => validateTaskPlan(input), {
        message: 'Step dependency cycle: b -> c -> b.'
    });
});

test('validateTaskPlan accepts independent steps and a branching DAG with forward references', () => {
    const input = minimalValidPlan();
    input.steps = [
        { id: 'root', title: 'Root', depends_on: ['a', 'b'] },
        { id: 'independent', title: 'Independent' },
        { id: 'a', title: 'A', depends_on: ['leaf'] },
        { id: 'b', title: 'B', depends_on: ['leaf'] },
        { id: 'leaf', title: 'Leaf' }
    ];
    assert.deepEqual(validateTaskPlan(input).steps, input.steps);
});

test('validateTaskPlan retains duplicate and unknown-reference error precedence over cycles', () => {
    const input = minimalValidPlan();
    input.steps = [
        { id: 'a', title: 'A', depends_on: ['a'] },
        { id: 'b', title: 'B', depends_on: ['missing'] }
    ];
    assert.throws(() => validateTaskPlan(input), {
        message: "Step 'b' depends on unknown step 'missing'."
    });
    input.steps = [
        { id: 'a', title: 'A', depends_on: ['a'] },
        { id: 'a', title: 'Duplicate A' }
    ];
    assert.throws(() => validateTaskPlan(input), { message: "Duplicate step id 'a'." });
});

test('validateTaskPlan handles deep acyclic plans and deep cycles without recursive stack overflow', () => {
    const input = minimalValidPlan();
    const steps = Array.from({ length: 15000 }, (_, index) => ({
        id: `step-${index}`,
        title: `Step ${index}`,
        depends_on: index === 14999 ? [] : [`step-${index + 1}`]
    }));
    input.steps = steps;
    assert.equal(validateTaskPlan(input).steps.length, steps.length);
    steps[14999].depends_on = ['step-14998'];
    assert.throws(() => validateTaskPlan(input), {
        message: 'Step dependency cycle: step-14998 -> step-14999 -> step-14998.'
    });
});

test('validateTaskPlan rejects unsupported schema_version', () => {
    const input = minimalValidPlan();
    input.schema_version = 999;
    assert.throws(() => validateTaskPlan(input), /Unsupported task-plan schema_version/);
});

test('validateTaskPlan rejects non-integer schema_version', () => {
    const input = minimalValidPlan();
    input.schema_version = 'one';
    assert.throws(() => validateTaskPlan(input), /schema_version/);
});

test('validateTaskPlan accepts superseded status', () => {
    const input = minimalValidPlan();
    input.status = 'superseded';
    const plan = validateTaskPlan(input);
    assert.equal(plan.status, 'superseded');
});

test('validateTaskPlan accepts high risk_level', () => {
    const input = minimalValidPlan();
    input.risk_level = 'high';
    const plan = validateTaskPlan(input);
    assert.equal(plan.risk_level, 'high');
});

test('validateTaskPlan normalizes whitespace in string fields', () => {
    const input = minimalValidPlan();
    input.task_id = '  T-099  ';
    input.goal = '  Implement the widget  ';
    const plan = validateTaskPlan(input);
    assert.equal(plan.task_id, 'T-099');
    assert.equal(plan.goal, 'Implement the widget');
});

test('validateTaskPlan preserves plan_sha256 when present', () => {
    const input = { ...fullValidPlan(), plan_sha256: 'abc123' };
    const plan = validateTaskPlan(input);
    assert.equal(plan.plan_sha256, 'abc123');
});


test('computeTaskPlanDigest returns a 64-char hex string', () => {
    const plan = validateTaskPlan(minimalValidPlan());
    const digest = computeTaskPlanDigest(plan);
    assert.equal(digest.length, 64);
    assert.match(digest, /^[0-9a-f]{64}$/);
});

test('computeTaskPlanDigest is stable across calls', () => {
    const plan = validateTaskPlan(minimalValidPlan());
    const d1 = computeTaskPlanDigest(plan);
    const d2 = computeTaskPlanDigest(plan);
    assert.equal(d1, d2);
});

test('computeTaskPlanDigest changes when plan content changes', () => {
    const planA = validateTaskPlan(minimalValidPlan());
    const planB = validateTaskPlan({ ...minimalValidPlan(), goal: 'Different goal' });
    assert.notEqual(computeTaskPlanDigest(planA), computeTaskPlanDigest(planB));
});

test('computeTaskPlanDigest excludes plan_sha256 from computation', () => {
    const plan = validateTaskPlan(minimalValidPlan());
    const d1 = computeTaskPlanDigest(plan);
    const planWithHash = { ...plan, plan_sha256: 'ignored' };
    const d2 = computeTaskPlanDigest(planWithHash);
    assert.equal(d1, d2);
});

test('computeTaskPlanDigest detects nested step title change', () => {
    const inputA = fullValidPlan();
    const inputB = JSON.parse(JSON.stringify(fullValidPlan()));
    (inputB.steps as Array<Record<string, string>>)[0].title = 'Completely different title';
    const planA = validateTaskPlan(inputA);
    const planB = validateTaskPlan(inputB);
    assert.notEqual(computeTaskPlanDigest(planA), computeTaskPlanDigest(planB));
});

test('computeTaskPlanDigest detects nested validation_strategy change', () => {
    const inputA = fullValidPlan();
    const inputB = JSON.parse(JSON.stringify(fullValidPlan()));
    (inputB.validation_strategy as Record<string, string>).approach = 'Different approach';
    const planA = validateTaskPlan(inputA);
    const planB = validateTaskPlan(inputB);
    assert.notEqual(computeTaskPlanDigest(planA), computeTaskPlanDigest(planB));
});

test('computeTaskPlanDigest detects step depends_on change', () => {
    const inputA = fullValidPlan();
    const inputB = JSON.parse(JSON.stringify(fullValidPlan()));
    (inputB.steps as Array<Record<string, unknown>>)[2].depends_on = ['design'];
    const planA = validateTaskPlan(inputA);
    const planB = validateTaskPlan(inputB);
    assert.notEqual(computeTaskPlanDigest(planA), computeTaskPlanDigest(planB));
});

test('serializeTaskPlan produces valid JSON with embedded plan_sha256', () => {
    const plan = validateTaskPlan(fullValidPlan());
    const json = serializeTaskPlan(plan);
    const parsed = JSON.parse(json);
    assert.equal(parsed.task_id, 'T-100');
    assert.ok(parsed.plan_sha256);
    assert.equal(parsed.plan_sha256.length, 64);
});

test('serializeTaskPlan JSON can be round-tripped through validateTaskPlan', () => {
    const plan = validateTaskPlan(fullValidPlan());
    const json = serializeTaskPlan(plan);
    const roundTripped = validateTaskPlan(JSON.parse(json));
    assert.equal(roundTripped.task_id, plan.task_id);
    assert.equal(roundTripped.status, plan.status);
    assert.equal(roundTripped.steps.length, plan.steps.length);
    assert.ok(roundTripped.plan_sha256);
});


test('isApprovedPlan returns true for approved status', () => {
    const plan = validateTaskPlan(fullValidPlan());
    assert.ok(isApprovedPlan(plan));
});

test('isApprovedPlan returns false for draft status', () => {
    const plan = validateTaskPlan(minimalValidPlan());
    assert.equal(isApprovedPlan(plan), false);
});

test('isApprovedPlan returns false for superseded status', () => {
    const plan = validateTaskPlan({ ...minimalValidPlan(), status: 'superseded' });
    assert.equal(isApprovedPlan(plan), false);
});


test('TASK_PLAN_SCHEMA_VERSION is 1', () => {
    assert.equal(TASK_PLAN_SCHEMA_VERSION, 1);
});


function approvedPlan(scopeFiles: string[]): TaskPlan {
    return validateTaskPlan({
        schema_version: 1,
        task_id: 'T-099',
        status: 'approved',
        goal: 'Test plan drift detection',
        scope_files: scopeFiles,
        risk_level: 'low',
        steps: [{ id: 'step-1', title: 'Implement' }]
    });
}

test('detectPlanDrift returns NO_PLAN when plan is null', () => {
    const result = detectPlanDrift({ plan: null, actualFiles: ['src/foo.ts'] });
    assert.equal(result.status, 'NO_PLAN');
    assert.equal(result.plan_guided, false);
    assert.equal(result.plan_sha256, null);
    assert.deepEqual(result.extra_files, []);
    assert.deepEqual(result.violations, []);
});

test('detectPlanDrift returns NO_DRIFT when actual files are subset of plan scope', () => {
    const plan = approvedPlan(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts', 'src/b.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.equal(result.plan_guided, true);
    assert.ok(result.plan_sha256);
    assert.deepEqual(result.extra_files, []);
    assert.deepEqual(result.matched_files, ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(result.missing_files, ['src/c.ts']);
    assert.deepEqual(result.violations, []);
});

test('detectPlanDrift returns NO_DRIFT when actual files match plan scope exactly', () => {
    const plan = approvedPlan(['src/a.ts', 'src/b.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts', 'src/b.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.extra_files, []);
    assert.deepEqual(result.missing_files, []);
    assert.deepEqual(result.matched_files, ['src/a.ts', 'src/b.ts']);
});

test('detectPlanDrift returns REPLAN_REQUIRED when extra files without override', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts', 'src/extra.ts'] });
    assert.equal(result.status, 'REPLAN_REQUIRED');
    assert.equal(result.plan_guided, true);
    assert.deepEqual(result.extra_files, ['src/extra.ts']);
    assert.deepEqual(result.matched_files, ['src/a.ts']);
    assert.ok(result.violations.length > 0);
    assert.ok(result.violations[0].includes('Plan drift detected'));
    assert.ok(result.violations[0].includes('src/extra.ts'));
});

test('detectPlanDrift returns PLAN_DRIFT when extra files with valid override', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({
        plan,
        actualFiles: ['src/a.ts', 'src/extra.ts'],
        allowPlanDrift: true,
        allowPlanDriftReason: 'Required for dependency update cascade'
    });
    assert.equal(result.status, 'PLAN_DRIFT');
    assert.equal(result.plan_guided, true);
    assert.deepEqual(result.extra_files, ['src/extra.ts']);
    assert.ok(result.violations.length > 0);
    assert.ok(result.violations[0].includes('Plan drift overridden'));
});

test('detectPlanDrift returns REPLAN_REQUIRED when override reason is too short', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({
        plan,
        actualFiles: ['src/a.ts', 'src/extra.ts'],
        allowPlanDrift: true,
        allowPlanDriftReason: 'short'
    });
    assert.equal(result.status, 'REPLAN_REQUIRED');
    assert.ok(result.violations[0].includes('>= 12 chars'));
});

test('detectPlanDrift returns REPLAN_REQUIRED when override reason is missing', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({
        plan,
        actualFiles: ['src/a.ts', 'src/extra.ts'],
        allowPlanDrift: true
    });
    assert.equal(result.status, 'REPLAN_REQUIRED');
    assert.ok(result.violations[0].includes('>= 12 chars'));
});

test('detectPlanDrift rejects unreplaced plan-drift reason placeholders', () => {
    for (const reason of [
        '<why these files belong to this task>',
        'Required supporting files: <task-specific justification>'
    ]) {
        const result = detectPlanDrift({
            plan: approvedPlan(['src/a.ts']),
            actualFiles: ['src/a.ts', 'src/extra.ts'],
            allowPlanDrift: true,
            allowPlanDriftReason: reason
        });
        assert.equal(result.status, 'REPLAN_REQUIRED', reason);
        assert.match(result.violations[0], /no <\.\.\.> placeholders/u);
    }
});

test('detectPlanDrift normalizes backslashes in paths', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src\\a.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.matched_files, ['src/a.ts']);
});

test('detectPlanDrift deduplicates actual files', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts', 'src/a.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.matched_files, ['src/a.ts']);
});

test('detectPlanDrift handles empty actual files', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: [] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.matched_files, []);
    assert.deepEqual(result.missing_files, ['src/a.ts']);
    assert.deepEqual(result.extra_files, []);
});

test('detectPlanDrift reports multiple extra files sorted', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src/z.ts', 'src/a.ts', 'src/m.ts'] });
    assert.equal(result.status, 'REPLAN_REQUIRED');
    assert.deepEqual(result.extra_files, ['src/m.ts', 'src/z.ts']);
});

test('detectPlanDrift uses embedded plan_sha256 when available', () => {
    const plan = approvedPlan(['src/a.ts']);
    const digest = computeTaskPlanDigest(plan);
    plan.plan_sha256 = digest;
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts'] });
    assert.equal(result.plan_sha256, digest);
});

test('detectPlanDrift computes digest when plan_sha256 is missing', () => {
    const plan = approvedPlan(['src/a.ts']);
    const planAny = plan as unknown as Record<string, unknown>;
    delete planAny.plan_sha256;
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts'] });
    assert.ok(result.plan_sha256);
    assert.equal(result.plan_sha256!.length, 64);
});

test('detectPlanDrift filters empty paths from actual files', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['', '  ', 'src/a.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.matched_files, ['src/a.ts']);
});

test('detectPlanDrift normalizes leading ./ in plan scope_files', () => {
    const plan = approvedPlan(['./src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.matched_files, ['src/a.ts']);
});

test('detectPlanDrift normalizes leading ./ in actual files', () => {
    const plan = approvedPlan(['src/a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['./src/a.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.matched_files, ['src/a.ts']);
});

test('detectPlanDrift collapses duplicate slashes', () => {
    const plan = approvedPlan(['src//a.ts']);
    const result = detectPlanDrift({ plan, actualFiles: ['src/a.ts'] });
    assert.equal(result.status, 'NO_DRIFT');
    assert.deepEqual(result.matched_files, ['src/a.ts']);
});

test('validateTaskPlan accepts required_reviews and normalizes lane ids', () => {
    const plan = validateTaskPlan({ ...minimalValidPlan(), required_reviews: ['Code', 'api'] });
    assert.deepEqual(plan.required_reviews, ['code', 'api']);
    assert.equal(validateTaskPlan(minimalValidPlan()).required_reviews, undefined);
});

test('validateTaskPlan rejects empty, duplicate or malformed required_reviews', () => {
    assert.throws(() => validateTaskPlan({ ...minimalValidPlan(), required_reviews: [] }), /at least one review lane/);
    assert.throws(() => validateTaskPlan({ ...minimalValidPlan(), required_reviews: ['api', 'API'] }), /more than once/);
    assert.throws(() => validateTaskPlan({ ...minimalValidPlan(), required_reviews: ['api lane'] }), /review lane id/);
});

test('the shipped task-plan template is a valid plan that shows required_reviews', () => {
    const template = JSON.parse(fs.readFileSync(path.join(getRepoRoot(), 'template', 'templates', 'task-plan.json'), 'utf8'));
    const plan = validateTaskPlan(template);
    assert.ok(Array.isArray(plan.required_reviews) && plan.required_reviews.length > 0);
    const result = validateAgainstSchema(template, taskPlanSchema);
    assert.ok(result.valid, `Errors: ${result.errors.map((e) => e.message).join('; ')}`);
});
