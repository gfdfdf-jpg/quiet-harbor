import { assertValidTaskId } from '../../../../gate-runtime/task-events';
import { normalizePathValue } from '../../cli-helpers';
import { parseGateOptions as parseOptions } from '../../gate-reset-preflight';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { resolveReviewerLaunchArtifactPathForWrite } from '../launch/review-artifact-path-support';
import { withReviewerLaunchLaneTransaction } from '../launch/reviewer-launch-lane-transaction';
import { assertCanonicalReviewTypeId } from '../review-lane-contract';
import { getReviewLaneLockPath, withReviewLaneLock } from './review-lane-locks';
import type { ReviewLaneCommand } from './review-result-submission';

export function parseReviewLaneCommand(
    gateArgv: string[],
    definitions: Parameters<typeof parseOptions>[1]
): ReviewLaneCommand {
    const { options: rawOptions } = parseOptions(gateArgv, definitions, { allowPositionals: false });
    const options = rawOptions as ParsedOptionsRecord;
    const taskId = assertValidTaskId(options.taskId);
    const reviewType = assertCanonicalReviewTypeId(options.reviewType);
    return { options, taskId, reviewType, repoRoot: normalizePathValue(options.repoRoot || '.') };
}

/** Exclude launch changes of the command's lane, then take the given lane locks from the first to the last. */
export async function withReviewLaneCommandLocks(
    command: ReviewLaneCommand,
    locks: readonly { fileName: string; ownerName: string }[],
    action: () => Promise<void>
): Promise<void> {
    const { repoRoot, taskId, reviewType } = command;
    const launchArtifactPath = resolveReviewerLaunchArtifactPathForWrite({
        repoRoot,
        taskId,
        reviewType,
        artifactPathValue: undefined
    });
    const lockedAction = locks.reduceRight((inner, { fileName, ownerName }) => {
        const lockPath = getReviewLaneLockPath(command, fileName);
        return () => withReviewLaneLock(lockPath, `${ownerName}:${taskId}:${reviewType}`, inner);
    }, action);
    await withReviewerLaunchLaneTransaction(launchArtifactPath, lockedAction);
}
