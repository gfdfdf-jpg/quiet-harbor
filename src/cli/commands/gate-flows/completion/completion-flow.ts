import { assertNoStagedInstalledBundle } from '../../../../gates/protected-control-plane/installed-bundle-guard';
import * as fs from 'node:fs';
import { bindContainedDestination } from '../../../../core/contained-filesystem';
import { verifyGroupedCloseoutBeforeCommit } from '../../../../gates/task-audit/task-audit-summary-closeout-sync';
import {
    createAcceptedNativeCommit,
    prepareNativeCommit,
    readNativeCommitSetting,
    runNativeCommitHook
} from './local-commit-git';
import { parseHumanCommitInvocation } from './local-commit-invocation';
import {
    assertOperatorCommitReady,
    consumeOperatorCommitConfirmation,
    publishOperatorRef,
    runOperatorPostCommitHook,
    verifyOperatorCommit
} from './local-commit-operator-scope';
import { acceptExistingTaskCommit, acceptTaskCommit } from './local-commit-source-acceptance';
import { assertNativeCommitPublication, assertNativeCommitReadiness } from './local-commit-task-scope';

export { runLogTaskEventCommand, type LogTaskEventCommandOptions } from './task-event-log-flow';
export { describeCreatedCommit } from './local-commit-source-acceptance';

export interface HumanCommitOptions {
    cwd?: string;
}

export async function runHumanCommitCommand(gitArgs: unknown, options: HumanCommitOptions = {}): Promise<number> {
    const invocation = parseHumanCommitInvocation(gitArgs, options.cwd || process.cwd());
    if ('taskId' in invocation) assertNoStagedInstalledBundle(invocation.cwd);
    const prepared = prepareNativeCommit(invocation.cwd);
    let accepted: ReturnType<typeof assertNativeCommitReadiness> | undefined;
    let publicationAttempted = false;
    let publishedCommit: string | undefined;
    let postCommitHookSucceeded = false;
    try {
        const operator = 'operatorScope' in invocation ? invocation : null;
        if (operator) {
            assertOperatorCommitReady(operator, prepared);
            // Other storage backends need a Git-owned cross-ref lock mechanism of their own.
            const refStorage = readNativeCommitSetting(prepared, operator.cwd, 'extensions.refStorage');
            if (refStorage && refStorage !== 'files') {
                throw new Error('Operator-scope commits require Git file refs to bind hook execution to the approved checkout.');
            }
            consumeOperatorCommitConfirmation(operator, prepared);
        } else if ('taskId' in invocation) {
            accepted = assertNativeCommitReadiness(invocation, prepared);
            if (accepted.existing) return await acceptExistingTaskCommit(invocation, accepted.existing);
        }
        const assertReady = () => {
            if (operator) assertOperatorCommitReady(operator, prepared);
            else if ('taskId' in invocation && accepted) assertNativeCommitPublication(invocation, prepared, accepted);
        };
        const tree = operator?.operatorScope.tree ?? accepted!.tree;
        const messagePath = `${prepared.commitIndex}.message`;
        const message = invocation.commitArgs.length === 1 ? invocation.commitArgs[0].slice('--message='.length) : invocation.commitArgs[1];
        bindContainedDestination(invocation.cwd, messagePath);
        fs.writeFileSync(messagePath, `${message}\n`, { flag: 'wx', mode: 0o600 });
        for (const [hook, args] of [['pre-commit', []], ['prepare-commit-msg', [messagePath, 'message']], ['commit-msg', [messagePath]]] as const) {
            const exitCode = await runNativeCommitHook(invocation.cwd, prepared, hook, [...args]);
            if (exitCode !== 0) return exitCode;
        }
        assertReady();
        const commit = createAcceptedNativeCommit(invocation.cwd, prepared, tree);
        if ('taskId' in invocation) verifyGroupedCloseoutBeforeCommit(invocation.cwd, invocation.taskId);
        assertReady();
        publicationAttempted = true;
        const reflog = 'commit: ' + message.split('\n')[0];
        if (operator) {
            publishOperatorRef(prepared, operator, commit, reflog);
        } else {
            prepared.git(['update-ref', '-m', reflog, 'HEAD', commit, prepared.head ?? '0'.repeat(commit.length)]);
        }
        publishedCommit = commit;
        const hookExit = operator
            ? await runOperatorPostCommitHook(operator, prepared, commit)
            : await runNativeCommitHook(invocation.cwd, prepared, 'post-commit');
        postCommitHookSucceeded = hookExit === 0;
        return hookExit;
    } finally {
        try {
            if (publicationAttempted || prepared.readHead() !== prepared.head) {
                if ('operatorScope' in invocation) verifyOperatorCommit(invocation, prepared, publishedCommit, postCommitHookSucceeded);
                else acceptTaskCommit(invocation, prepared, accepted?.tree, publishedCommit, postCommitHookSucceeded);
            }
        } finally {
            for (const suffix of ['', '.lock', '.message']) {
                bindContainedDestination(invocation.cwd, `${prepared.commitIndex}${suffix}`);
                fs.rmSync(`${prepared.commitIndex}${suffix}`, { force: true });
            }
        }
    }
}
