import { mock, type TestContext, type SuiteContext } from 'node:test';
import * as selection from '../../../../src/cli/commands/workflow/workflow-command-test-selection-reader';
import { loadFullSuiteValidationConfig } from '../../../../src/core/full-suite-validation-config';
import { buildTaskValidationPlan } from '../../../../src/core/task-validation-plan';
import { inspectValidationCommand } from '../../../../src/core/validation-command-contract';

/** Isolate execution/lifecycle fixtures from task admission, covered by the native workflow selection suite. */
export function withCurrentTaskTestSelectionFixture(context: TestContext | SuiteContext): void {
    const reader = mock.method(selection, 'readTaskTestSelection', ({ targetRoot }: { targetRoot: string }) => {
        const { command } = loadFullSuiteValidationConfig(targetRoot);
        const descriptor = inspectValidationCommand(command, 'test', { allowConjunction: true }).descriptor;
        if (!descriptor?.invocations.length) return { status: 'missing', command: null, targets: [] };
        const sources = descriptor.invocations.map((_, index) => ({
            path: `tests/fixture-${index}.test.js`, sha256: 'a'.repeat(64)
        }));
        const targets = descriptor.invocations.map(({ executable }, invocation) => ({
            invocation, path: sources[invocation].path, entrypoint: executable, reason: 'Fixture runner executes this case.'
        }));
        const plan = buildTaskValidationPlan(command, sources, { targets });
        return { status: 'current', command, targets: sources.map(source => source.path), plan };
    });
    (context as TestContext).after(() => reader.mock.restore());
}
