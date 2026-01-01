import test from 'node:test';
import * as assert from 'node:assert/strict';

import { readNextStepCommandExecution, type NextStepClassifyChangeArguments } from '../../../../src/gates/next-step/next-step-command-execution';
import {
    buildDeclaredTestRoleRefreshRoute,
    readSelectedRepairPaths,
    type DiagnosticPrefixCommands,
    type PendingPreflightRefresh
} from '../../../../src/gates/next-step/next-step-preflight-refresh';
import type { NextStepResolutionContext } from '../../../../src/gates/next-step/next-step-resolution-context';

const PREFIX: DiagnosticPrefixCommands = {
    'load-rule-pack': 'garda gate load-rule-pack',
    'handshake-diagnostics': 'garda gate handshake-diagnostics',
    'shell-smoke-preflight': 'garda gate shell-smoke-preflight',
    diagnosticArguments: { task_id: 'T-100' }
};
const CLASSIFY_ARGUMENTS: NextStepClassifyChangeArguments = {
    task_id: 'T-100', task_intent: 'Fix the parser', changed_files: ['tests/parser.test.ts'], detection_source: null,
    use_staged: false, task_mode_path: null, output_path: 'preflight.json'
};

function resolveRoute(gate: PendingPreflightRefresh['nextGate'] | null, classifyArguments: NextStepClassifyChangeArguments | null = CLASSIFY_ARGUMENTS) {
    const built: string[] = [];
    const route = buildDeclaredTestRoleRefreshRoute(
        'Roles changed.', gate && { nextGate: gate, reason: 'pending' }, PREFIX,
        () => { built.push('classify'); return { command: 'garda gate classify-change', arguments: classifyArguments }; },
        () => { built.push('restart'); return 'garda gate restart-coherent-cycle'; }
    );
    const [command] = route.commands;
    return { gate: route.nextGate, reason: route.reason, command: command.command, built,
        operation: readNextStepCommandExecution(command)?.operation ?? null };
}

test('a test-role refresh starts at the pending diagnostic step and builds only the command it names', () => {
    const reason = 'Roles changed.';
    const classify = { operation_id: 'classify-change', arguments: CLASSIFY_ARGUMENTS };
    for (const gate of [null, 'classify-change'] as const) {
        assert.deepEqual(resolveRoute(gate), { gate: 'classify-change', reason, command: 'garda gate classify-change',
            built: ['classify'], operation: classify });
    }
    assert.equal(resolveRoute(null, null).operation, null);
    assert.deepEqual(resolveRoute('restart-coherent-cycle'), { gate: 'restart-coherent-cycle', reason,
        command: 'garda gate restart-coherent-cycle', built: ['restart'], operation: null });
    assert.deepEqual(resolveRoute('load-rule-pack'), { gate: 'load-rule-pack', reason, command: PREFIX['load-rule-pack'],
        built: [], operation: null });
    for (const gate of ['handshake-diagnostics', 'shell-smoke-preflight'] as const) {
        assert.deepEqual(resolveRoute(gate), { gate, reason, command: PREFIX[gate], built: [],
            operation: { operation_id: gate, arguments: { task_id: 'T-100' } } });
    }
});

test('only the failed run of the selection reviewed on this preflight names repair paths', () => {
    const reviewedPreflight = { sha256: 'a'.repeat(64), command: 'node --test tests/parser.test.ts', targets: ['tests/parser.test.ts'],
        plan: { support: [{ path: 'tests/fixtures/parser.json', role: 'fixture' }, { path: 'tests/helper.ts', role: 'helper' }] } };
    const read = (overrides: { selection?: string; sha256?: string; status?: string; command?: string } = {}) => readSelectedRepairPaths({
        preflightSha256: overrides.sha256 ?? reviewedPreflight.sha256,
        readinessArtifacts: { fullSuiteValidation: { status: overrides.status ?? 'FAILED', command: overrides.command ?? reviewedPreflight.command } }
    } as unknown as NextStepResolutionContext, {
        status: overrides.selection ?? 'stale', command: null, targets: [], reviewedPreflight
    } as unknown as Parameters<typeof readSelectedRepairPaths>[1]);
    assert.deepEqual(read(), ['tests/parser.test.ts', 'tests/fixtures/parser.json']);
    for (const other of [{ selection: 'current' }, { sha256: 'b'.repeat(64) }, { status: 'PASSED' }, { command: 'node --test' }]) {
        assert.equal(read(other), undefined);
    }
});
