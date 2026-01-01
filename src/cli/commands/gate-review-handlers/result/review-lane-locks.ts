import * as path from 'node:path';
import { acquireFilesystemLockAsync, releaseFilesystemLock } from '../../../../gate-runtime/task-events';
import * as gateHelpers from '../../../../gates/shared/helpers';

export function getReviewLaneLockPath(
    lane: { repoRoot: string; taskId: string; reviewType: string },
    lockFileName: string
): string {
    return gateHelpers.joinOrchestratorPath(
        lane.repoRoot,
        path.join('runtime', 'tmp', 'reviews', lane.taskId, lane.reviewType, lockFileName)
    );
}

export async function withReviewLaneLock(
    lockPath: string,
    ownerLabel: string,
    action: () => Promise<void>
): Promise<void> {
    const { handle } = await acquireFilesystemLockAsync(lockPath, { ownerLabel });
    try {
        await action();
    } finally {
        releaseFilesystemLock(handle);
    }
}
