import * as path from 'node:path';
import { assertCanonicalTaskId } from '../../core/task-ids';
import { readFreshGroupedCompletion } from '../../gates/completion/grouped-completion-evidence';
import { withCompletionGateFinalizationLockAsync } from '../../gates/locks/finalization-lock';
import { readGroupedCompletionForCloseout } from '../../gates/review/review-follow-up-lineage';
import * as gateHelpers from '../../gates/shared/helpers';
import { buildTaskAuditSummary } from '../../gates/task-audit/task-audit-summary';
import { parseRequiredText } from './cli-helpers';
import { runGateCliHandler } from './gate-cli-handler';
import { reconcileSuccessfulCompletionFinalizationAsync } from './gate-flows/completion/completion-finalization';
import { readTaskQueueStatus } from './gate-flows/task/task-queue-sync';
import {
    runTaskEventsSummaryCommand, runTaskAuditSummaryCommand, usesCanonicalTaskAuditEvidence, rethrowAuditReadError
} from './gate-flows/task/task-summary-flow';
import type { ParsedOptionsRecord } from './shared-command-utils';
import { colorizeTaskAuditSummaryText } from './task-audit-human-format';
import { colorizeTaskEventsSummaryText } from './task-events-human-format';

export async function handleTaskEventsSummary(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' },
        '--events-root': { key: 'eventsRoot', type: 'string' },
        '--reviews-root': { key: 'reviewsRoot', type: 'string' },
        '--output-path': { key: 'outputPath', type: 'string' },
        '--as-json': { key: 'asJson', type: 'boolean' },
        '--include-details': { key: 'includeDetails', type: 'boolean' },
        '--compact-latest-cycle': { key: 'compactLatestCycle', type: 'boolean' }
    };
    return runGateCliHandler(gateArgv, defs, runTaskEventsSummaryCommand, {
        formatOutput: (result, { options }) => (
            options.asJson !== true
            && options.compactLatestCycle !== true
            && !options.outputPath
                ? colorizeTaskEventsSummaryText(result.rendered)
                : result.rendered
        ),
        resolveExitCode: () => 0
    });
}

/** Publishes a passed grouped completion once its final audit passes. Returns whether it was published. */
async function publishAuditedGroupedCompletion(
    repoRoot: string, taskId: string, eventsRoot: string, reviewsRoot: string
): Promise<boolean> {
    return (await withCompletionGateFinalizationLockAsync(reviewsRoot, taskId, async () => {
        const completion = readFreshGroupedCompletion(repoRoot, taskId);
        const queueStatus = readTaskQueueStatus(repoRoot, taskId);
        if (!completion) throw new Error('Grouped completion evidence changed before final audit.');
        const summary = buildTaskAuditSummary({ repoRoot, taskId, eventsRoot, reviewsRoot, ignoreActiveCompletionFinalizationLock: true });
        if (summary.status !== 'PASS' || !['IN_REVIEW', 'DONE'].includes(queueStatus || '')) return false;
        const { preflightPath } = completion;
        await reconcileSuccessfulCompletionFinalizationAsync({ repoRoot, taskId, preflightPath,
            groupedCompletionEventSha256: completion.eventSha256, completionEventDetails: { status: 'PASSED', outcome: 'PASS', preflight_path: preflightPath,
                timeline_path: path.join(eventsRoot, taskId + '.jsonl'), violations: [] } });
        return true;
    })).result;
}

export async function handleTaskAuditSummary(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' },
        '--events-root': { key: 'eventsRoot', type: 'string' },
        '--reviews-root': { key: 'reviewsRoot', type: 'string' },
        '--output-path': { key: 'outputPath', type: 'string' },
        '--as-json': { key: 'asJson', type: 'boolean' }
    };
    return runGateCliHandler(gateArgv, defs, async (options: ParsedOptionsRecord) => {
        const repoRoot = path.resolve(String(options.repoRoot || '.'));
        const taskId = assertCanonicalTaskId(parseRequiredText(options.taskId, 'TaskId'));
        const eventsRoot = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
        const reviewsRoot = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
        try {
            const published = ['IN_REVIEW', 'DONE'].includes(readTaskQueueStatus(repoRoot, taskId) || '')
                && usesCanonicalTaskAuditEvidence(repoRoot, taskId, options)
                && readGroupedCompletionForCloseout(eventsRoot, taskId)
                ? await publishAuditedGroupedCompletion(repoRoot, taskId, eventsRoot, reviewsRoot)
                : false;
            return runTaskAuditSummaryCommand(options, published);
        } catch (error) {
            rethrowAuditReadError(error, taskId);
        }
    }, {
        parseConfig: { allowResetPreflight: true },
        formatOutput: (result, { options }) => (
            options.asJson !== true && !options.outputPath
                ? colorizeTaskAuditSummaryText(result.rendered)
                : result.rendered
        ),
        resolveExitCode: (result) => result.exitCode
    });
}
