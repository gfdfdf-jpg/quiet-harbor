import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildTaskModeArtifact, reviewsRoot, writeJson, appendEvent } from './next-step-review-cycle-fixtures';

export function startProjectPeer(repoRoot: string, file = 'separate.ts'): string {
    fs.appendFileSync(path.join(repoRoot, 'TASK.md'),
        '| T-820 | IN_PROGRESS | P2 | app | Other work | fixture | 2026-10-30 | balanced | Separate work. |\n');
    writeJson(path.join(reviewsRoot(repoRoot), 'T-820-task-mode.json'), buildTaskModeArtifact({
        taskId: 'T-820', entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: 2, effectiveDepth: 2,
        taskSummary: 'Other work', plannedChangedFiles: [file], startBanner: 'Garda captures my mind',
        provider: 'Codex', canonicalSourceOfTruth: 'Codex', executionProviderSource: 'explicit_provider', runtimeIdentityStatus: 'resolved'
    }));
    appendEvent(repoRoot, 'T-820', 'TASK_MODE_ENTERED');
    fs.writeFileSync(path.join(repoRoot, file), 'export const separate = true;\n');
    return file;
}
