import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import * as path from 'node:path';
import type { WalkScenario } from './navigator-walk';
import { COMPILE_FAILURE_FLAG, NODE_WALK_FIXTURE } from './walk-fixture';
import { FINAL_COVERAGE_WALK_SCENARIOS } from './walk-final-coverage-scenarios';
import { legacySourceRoute } from './walk-legacy-task-contract';

/** A real compile fails inside the first restart attempt; the navigator should retry that restart, not start another. */
export function interruptedReviewRestart(): WalkScenario {
    const base = FINAL_COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-failed-review-recompile');
    assert.ok(base);
    let planned = false;
    return {
        ...base, id: 'coverage-live-review-restart-resume',
        expectedFailingGates: ['restart-review-cycle'],
        boundedRetries: [{ gate: 'restart-review-cycle', attempts: 1 }],
        enforceReviewExpectations: true,
        expectedRoutes: [legacySourceRoute('src/gates/next-step/next-step-pre-review-routing.ts',
            'Resume the unfinished review remediation cycle.')],
        disturbanceReason: 'The compiler fails once during the native restart operation after the replacement classification.',
        configure: root => { planned = false; base.configure?.(root); },
        execute: async (root, step) => {
            if (!planned && step.gate === 'restart-review-cycle') {
                fs.writeFileSync(path.join(root, COMPILE_FAILURE_FLAG), '');
                planned = true;
            }
            return false;
        },
        inspectResult: (root, result) => {
            base.inspectResult?.(root, result);
            assert.equal(result.outcome, 'done', result.detail);
            assert.ok(planned);
            const restarts = result.steps.filter(step => step.gate === 'restart-review-cycle');
            assert.equal(restarts.length, 2);
            assert.notEqual(restarts[0].exitCode, 0, restarts[0].output);
            assert.equal(restarts[1].exitCode, 0, restarts[1].output);
        }
    };
}

const LOCAL_COMPILER_PORT = '.git/stand-compile-dependency-port';

async function openLocalCompilerDependency(port: number): Promise<Server> {
    const server = createServer(socket => socket.end());
    await new Promise<void>((ready, fail) => {
        server.once('error', fail);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); ready(); });
    });
    return server;
}

async function stopLocalCompilerDependency(server: Server | undefined): Promise<void> {
    if (server?.listening) await new Promise<void>((ready, fail) =>
        server.close(error => error ? fail(error) : ready()));
}

/** The first compile receives a real OS error; retry the identical command once its own fixture service is ready. */
export function localCompileEnvironmentRecovery(): WalkScenario {
    let port = 0;
    let endpoint: Server | undefined;
    return {
        id: 'coverage-live-local-compile-dependency-unavailable',
        fixture: { ...NODE_WALK_FIXTURE, files: { ...NODE_WALK_FIXTURE.files,
            'scripts/build-check.cjs': 'const port = Number(require("node:fs").readFileSync(' + JSON.stringify(LOCAL_COMPILER_PORT) + ', "utf8"));\n'
                + 'const check = require("node:net").createConnection({ host: "127.0.0.1", port });\n'
                // The synchronous compiler blocks the parent server. Do not wait for its FIN.
                + 'check.on("connect", () => check.destroy());\n'
                + 'check.on("error", error => { console.error(error.message); process.exitCode = 1; });\n'
        } },
        edits: [{ path: 'src/app.ts', append: '// Check local project build dependency.\n' },
            { path: 'tests/app.test.ts', append: '// Cover changed behavior.\n' }],
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'], enforceReviewExpectations: true,
        expectedFailingGates: ['compile-gate'],
        expectedRoutes: [legacySourceRoute('src/gates/next-step/next-step-pre-review-routing.ts',
            'Retry compile gate after resolving the environment failure.')],
        disturbanceReason: 'The compiler reaches its own stopped loopback readiness service, which is restarted only after the actual OS refusal.',
        configure: () => { port = 0; endpoint = undefined; },
        prepare: async (root, steps) => {
            if (steps.length === 0) {
                const allocation = await openLocalCompilerDependency(0);
                port = (allocation.address() as AddressInfo).port;
                await stopLocalCompilerDependency(allocation);
                fs.writeFileSync(path.join(root, LOCAL_COMPILER_PORT), String(port));
            }
            const last = steps.at(-1);
            if (!endpoint && last?.gate === 'compile-gate' && last.exitCode !== 0) {
                assert.match(last.output, /ECONNREFUSED/u);
                endpoint = await openLocalCompilerDependency(port);
            }
        },
        cleanup: async () => { await stopLocalCompilerDependency(endpoint); },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            const runs = result.steps.filter(step => step.gate === 'compile-gate' && step.exitCode !== null);
            assert.equal(runs.length, 2);
            assert.notEqual(runs[0].exitCode, 0);
            assert.equal(runs[1].exitCode, 0);
            assert.equal(runs[1].command, runs[0].command);
        }
    };
}

/** A native review restart has published authority, but its original classification snapshot is unavailable. */
export function missingRemediationClassification(): WalkScenario {
    const base = FINAL_COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-failed-review-recompile');
    assert.ok(base);
    let unavailable: { file: string; retained: string; bytes: Buffer } | undefined;
    return {
        ...base, id: 'coverage-live-remediation-classification-unavailable',
        expectedReviews: { code: 1 }, expectedModes: ['code:FULL'], enforceReviewExpectations: true,
        expectedBlockedGate: 'restart-coherent-cycle', expectedTerminalStatus: 'READY',
        expectedGuidance: /persisted classification evidence is invalid.*restart the coherent cycle/isu,
        expectedRoutes: [legacySourceRoute('src/gates/next-step/next-step-review-context-route.ts',
            'review context cannot be built for this state.')],
        disturbanceReason: 'The classification snapshot from a genuine review restart is absent when the affected context is about to be built.',
        configure: root => { unavailable = undefined; base.configure?.(root); },
        prepare: async (root, steps, run) => {
            await base.prepare?.(root, steps, run);
            const last = steps.at(-1);
            if (unavailable || last?.gate !== 'restart-review-cycle' || last.exitCode !== 0) return;
            const timeline = path.join(root, 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl');
            const records = fs.readFileSync(timeline, 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line) as {
                event_type: string; details?: { authoritative_review_classification_reference?: { artifact_path?: string } }
            });
            const snapshot = records.filter(record => record.event_type === 'REVIEW_CYCLE_RESTARTED').at(-1)
                ?.details?.authoritative_review_classification_reference?.artifact_path;
            assert.ok(snapshot && snapshot.endsWith('.json'));
            const file = path.resolve(root, snapshot), relative = path.relative(root, file);
            assert.ok(relative.startsWith('garda-agent-orchestrator' + path.sep) && !path.isAbsolute(relative));
            unavailable = { file, retained: file + '.stand-retained', bytes: fs.readFileSync(file) };
            fs.renameSync(file, unavailable.retained);
        },
        cleanup: async () => {
            if (unavailable && fs.existsSync(unavailable.retained)) {
                assert.ok(!fs.existsSync(unavailable.file));
                fs.renameSync(unavailable.retained, unavailable.file);
                assert.ok(fs.readFileSync(unavailable.file).equals(unavailable.bytes));
            }
        },
        inspectResult: (_root, result) => {
            assert.ok(unavailable);
            assert.equal(result.outcome, 'blocked', result.detail);
            const restart = result.steps.find(step => step.gate === 'restart-review-cycle' && step.exitCode === 0);
            assert.ok(restart);
            assert.ok(!result.steps.some(step => step.index > restart.index && step.gate === 'build-review-context'));
            assert.equal(result.steps.at(-1)?.exitCode, null, 'The real restart handoff was not executed.');
        }
    };
}
