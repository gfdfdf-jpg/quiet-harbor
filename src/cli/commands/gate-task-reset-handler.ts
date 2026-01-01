import { classifyErrorExitCode } from '../exit-codes';
import { tryParseBooleanText } from './cli-helpers';
import { runGateCliHandler } from './gate-cli-handler';
import { buildTaskIdSyntaxRemediationMessage } from './gate-command-help';
import { runTaskResetCommand } from './gate-flows/task/task-reset-flow';
import type { ParsedOptionsRecord } from './shared-command-utils';
import { buildTaskResetMissingTaskIdMessage } from './task-reset-alias';

export async function handleTaskReset(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--confirm': { key: 'confirm', type: 'boolean' },
        '--to-status': { key: 'toStatus', type: 'string' },
        '--reopen': { key: 'reopen', type: 'boolean' },
        '--discard': { key: 'discard', type: 'boolean' },
        '--prepare-one-action': { key: 'prepareOneAction', type: 'boolean' },
        '--one-action': { key: 'oneAction', type: 'boolean' },
        '--one-action-authority': { key: 'oneActionAuthority', type: 'string' },
        '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
        '--operator-confirmed-at-utc': { key: 'operatorConfirmedAtUtc', type: 'string' },
        '--events-root': { key: 'eventsRoot', type: 'string' },
        '--reviews-root': { key: 'reviewsRoot', type: 'string' },
        '--as-json': { key: 'asJson', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    try {
        const taskIdRemediationMessage = buildTaskIdSyntaxRemediationMessage('task-reset', gateArgv);
        if (taskIdRemediationMessage) {
            throw new Error(taskIdRemediationMessage);
        }
        await runGateCliHandler(gateArgv, defs, (options: ParsedOptionsRecord) => {
            if (!options.taskId) {
                throw new Error(buildTaskResetMissingTaskIdMessage());
            }
            const result = runTaskResetCommand(options);
            if (options.asJson !== true) return result;
            // --as-json: one machine-readable object; the human lines stay available in the object.
            const { exitCode, ...payload } = result;
            return { ...result, outputLines: [JSON.stringify({ ...payload, exit_code: exitCode }, null, 2)] };
        });
    } catch (error: unknown) {
        if (!taskResetUsesJsonOutput(gateArgv)) {
            throw error;
        }
        const exitCode = classifyErrorExitCode(error);
        process.stdout.write(`${JSON.stringify({
            outcome: 'ERROR',
            error: error instanceof Error ? error.message : String(error),
            exit_code: exitCode
        }, null, 2)}\n`);
        process.exitCode = exitCode;
    }
}

function taskResetUsesJsonOutput(gateArgv: readonly string[]): boolean {
    let asJson = false;
    for (const [index, argument] of gateArgv.entries()) {
        if (argument === '--as-json') {
            asJson = tryParseBooleanText(gateArgv[index + 1], true);
        } else if (argument.startsWith('--as-json=')) {
            asJson = tryParseBooleanText(argument.slice('--as-json='.length), true);
        }
    }
    return asJson;
}
