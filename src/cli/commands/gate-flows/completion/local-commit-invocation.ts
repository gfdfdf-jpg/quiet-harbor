import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
    OPERATOR_CONFIRMATION_MAX_FUTURE_SKEW_MS,
    parseOperatorConfirmationYes,
    validateFreshOperatorConfirmation
} from '../../../../core/operator-confirmation';
import { resolveLocalCommitAvailability } from '../../../../core/auth/local-commit-availability';
import { assertValidTaskId } from '../../../../gate-runtime/task-events';
import * as gateHelpers from '../../../../gates/shared/helpers';

type OperatorCommitScope = { branch: string; head: string; tree: string; confirmedAtUtc: string };
type CommonCommitInvocation = { commitArgs: string[]; cwd: string };
export type TaskCommitInvocation = CommonCommitInvocation & {
    taskId: string; operatorConfirmation: { confirmed: boolean; confirmedAtUtc: string | null } | null;
};
export type OperatorCommitInvocation = CommonCommitInvocation & {
    operatorScope: OperatorCommitScope; approvalMonotonicDeadlineMs: number;
};
type CommitArguments = CommonCommitInvocation & {
    taskId: string; operatorScope: string | undefined; operatorConfirmed: boolean; operatorConfirmedAtUtc: string | null;
};
const OPERATOR_SCOPE_CONFIRMATION_MAX_AGE_MS = 5 * 60 * 1000;

function readCommitArguments(gitArgs: unknown, invocationCwd: string): CommitArguments {
    let cwd = invocationCwd;
    let operatorConfirmed = false;
    let operatorConfirmedAtUtc: string | null = null;
    let taskId = '';
    let operatorScope: string | undefined;
    const commitArgs: string[] = [];
    const rawArgs = gateHelpers.toStringArray(gitArgs).filter(function (item: string) {
        return String(item || '').trim() !== '';
    });

    for (let index = 0; index < rawArgs.length; index += 1) {
        const argument = rawArgs[index];
        if (argument === '--operator-scope') {
            if (operatorScope !== undefined || !rawArgs[index + 1]) throw new Error('--operator-scope requires exactly one approved scope.');
            operatorScope = rawArgs[++index];
            continue;
        }
        if (argument === '--task-id') {
            if (taskId || !rawArgs[index + 1]) throw new Error('--task-id requires exactly one task identity.');
            taskId = assertValidTaskId(rawArgs[++index]);
            continue;
        }
        if (argument === '--') {
            commitArgs.push(...rawArgs.slice(index));
            break;
        }
        if (argument === '--repo-root') {
            const repoRoot = rawArgs[index + 1];
            if (!repoRoot) throw new Error('--repo-root requires a value.');
            cwd = path.resolve(invocationCwd, repoRoot);
            index += 1;
            continue;
        }
        if (argument.startsWith('--repo-root=')) {
            const repoRoot = argument.slice('--repo-root='.length);
            if (!repoRoot) throw new Error('--repo-root requires a value.');
            cwd = path.resolve(invocationCwd, repoRoot);
            continue;
        }
        if (argument === '--operator-confirmed') {
            const confirmation = rawArgs[index + 1];
            if (!confirmation) throw new Error('--operator-confirmed requires the exact value "yes".');
            operatorConfirmed = parseOperatorConfirmationYes(confirmation);
            index += 1;
            continue;
        }
        if (argument.startsWith('--operator-confirmed=')) {
            operatorConfirmed = parseOperatorConfirmationYes(argument.slice('--operator-confirmed='.length));
            continue;
        }
        if (argument === '--operator-confirmed-at-utc') {
            const confirmedAt = rawArgs[index + 1];
            if (!confirmedAt) throw new Error('--operator-confirmed-at-utc requires an ISO-8601 timestamp.');
            operatorConfirmedAtUtc = confirmedAt;
            index += 1;
            continue;
        }
        if (argument.startsWith('--operator-confirmed-at-utc=')) {
            operatorConfirmedAtUtc = argument.slice('--operator-confirmed-at-utc='.length);
            continue;
        }
        commitArgs.push(argument);
    }
    return { commitArgs, cwd, taskId, operatorScope, operatorConfirmed, operatorConfirmedAtUtc };
}

/** Binds the commit to the branch, parent and staged tree that the operator approved. */
function admitOperatorScope(
    { commitArgs, cwd, taskId, operatorConfirmed, operatorConfirmedAtUtc }: CommitArguments,
    operatorScope: string, messageOnly: boolean
): OperatorCommitInvocation {
    if (taskId) throw new Error('--operator-scope and --task-id are mutually exclusive.');
    const match = /^(refs\/heads\/[^:]+):([a-f0-9]{40}|[a-f0-9]{64}):([a-f0-9]{40}|[a-f0-9]{64})$/u.exec(operatorScope);
    if (!match || match[0] !== operatorScope || match[2].length !== match[3].length) {
        throw new Error('--operator-scope requires a full branch ref and full object IDs: refs/heads/<branch>:<HEAD commit>:<staged tree>.');
    }
    validateFreshOperatorConfirmation({
        actionLabel: 'operator-scope commit', confirmed: operatorConfirmed, confirmedAtUtc: operatorConfirmedAtUtc,
        requireConfirmedAtUtc: true, instruction: 'Show the exact staged changes and scope to the owner and obtain a fresh explicit yes.'
    });
    if (!messageOnly) throw new Error('Native local commits accept only --message; amend, pathspec, hooks and index overrides are forbidden.');
    const scope = { branch: match[1], head: match[2], tree: match[3],
        confirmedAtUtc: new Date(operatorConfirmedAtUtc!).toISOString() };
    const admittedAgeMs = Math.max(0, Date.now() - Date.parse(scope.confirmedAtUtc));
    const invocation = { commitArgs, cwd, operatorScope: scope,
        approvalMonotonicDeadlineMs: performance.now() + OPERATOR_SCOPE_CONFIRMATION_MAX_AGE_MS - admittedAgeMs };
    assertOperatorScopeConfirmationFresh(invocation);
    return invocation;
}

export function parseHumanCommitInvocation(
    gitArgs: unknown, invocationCwd: string
): TaskCommitInvocation | OperatorCommitInvocation {
    const parsed = readCommitArguments(gitArgs, invocationCwd);
    const { commitArgs, cwd, taskId, operatorConfirmed, operatorConfirmedAtUtc } = parsed;
    const messageOnly = commitArgs.length === 2 && ['-m', '--message'].includes(commitArgs[0])
        || commitArgs.length === 1 && /^--message=.+/u.test(commitArgs[0]);
    if (parsed.operatorScope !== undefined) return admitOperatorScope(parsed, parsed.operatorScope, messageOnly);
    const permission = resolveLocalCommitAvailability(cwd);
    if (!permission.enabled || operatorConfirmed || operatorConfirmedAtUtc) validateFreshOperatorConfirmation({
        actionLabel: 'human-commit',
        confirmed: operatorConfirmed,
        confirmedAtUtc: operatorConfirmedAtUtc,
        requireConfirmedAtUtc: !permission.enabled,
        instruction: 'Ask the user "Do you want me to commit now? (yes/no)" and rerun only after a yes response with --operator-confirmed yes.'
    });

    if (commitArgs.length === 0) {
        throw new Error('Provide git commit arguments, for example: -m "feat: message"');
    }

    if (!taskId) throw new Error('Native local commits require --task-id for completed, audited task scope.');
    if (!messageOnly) throw new Error('Native local commits accept only --message; amend, pathspec, hooks and index overrides are forbidden.');
    return { commitArgs, cwd, taskId, operatorConfirmation: permission.enabled ? null
        : { confirmed: operatorConfirmed, confirmedAtUtc: operatorConfirmedAtUtc } };
}

export function isNativeCommitAuthorizationCurrent(invocation: TaskCommitInvocation): boolean {
    if (!invocation.operatorConfirmation) return resolveLocalCommitAvailability(invocation.cwd).enabled;
    try {
        validateFreshOperatorConfirmation({ actionLabel: 'human-commit', ...invocation.operatorConfirmation,
            requireConfirmedAtUtc: true, instruction: 'Ask the operator for a fresh yes/no confirmation.' });
        return true;
    } catch { return false; }
}

export function assertOperatorScopeConfirmationFresh(invocation: OperatorCommitInvocation): void {
    const ageMs = Date.now() - Date.parse(invocation.operatorScope.confirmedAtUtc);
    if (ageMs < -OPERATOR_CONFIRMATION_MAX_FUTURE_SKEW_MS) {
        throw new Error('Operator-scope confirmation timestamp is in the future; obtain a fresh yes.');
    }
    // A wall-clock correction must not extend an in-flight approval's remaining duration.
    if (ageMs > OPERATOR_SCOPE_CONFIRMATION_MAX_AGE_MS || performance.now() > invocation.approvalMonotonicDeadlineMs) {
        throw new Error('Operator-scope confirmation expired; show the current scope and obtain a fresh yes.');
    }
}
