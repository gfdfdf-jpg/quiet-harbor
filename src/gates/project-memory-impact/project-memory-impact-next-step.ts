import type { ProjectMemoryImpactStatus } from './project-memory-impact-types';
import { PROJECT_MEMORY_MAP_WRITE_CONTRACT } from '../../core/project-memory';

export const PROJECT_MEMORY_MANUAL_COMMAND_GUIDANCE =
    'No copyable project-memory command is provided for these paths. Use the existing gate with each argument passed literally.';

/** Keep the portable command template to inert path characters across supported shells. */
export function canRenderProjectMemoryCommand(cliPrefix: string, values: readonly string[]): boolean {
    const [executable, entrypoint, ...extra] = cliPrefix.split(' ');
    return executable === 'node' && !!entrypoint && extra.length === 0
        && [entrypoint, ...values].every(value => value.length > 0 && !value.startsWith('-') && !/[^\p{L}\p{M}\p{N} _./:-]/u.test(value));
}

export const PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE = '<explain why the listed skipped candidates are still accurate for this task>';

export const PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE =
    'Project-memory scope and prior approval are independent of update evidence. In update mode with require_user_approval_for_writes=false, update verified in-scope memory without asking for approval. When approval is required, reuse existing user approval or the active task instruction requiring project-memory maintenance for necessary local edits when current authenticated task and preflight evidence verify their scope and workflow policy allows them; do not ask for the same approval again. Task start, memory-file existence, and candidate suggestions alone do not authorize writes. Check or read-only mode does not authorize edits; obtain approval for changes outside existing authority only where policy permits them.';

export function buildProjectMemoryImpactNextStep(
    status: ProjectMemoryImpactStatus,
    affectedMemoryFiles: readonly string[],
    requireApproval = true
): string {
    switch (status) {
        case 'OFF':
            return 'Project memory maintenance is disabled; no memory evidence is required.';
        case 'NO_UPDATE_NEEDED':
            return 'No durable project-memory update is required for the current changed-file scope.';
        case 'UPDATED':
            return 'Project memory update evidence is current for the affected memory files.';
        case 'BLOCKED':
            if (affectedMemoryFiles.length === 0) {
                return 'Cannot determine a verified project-memory scope. Refresh or correct the current preflight and rerun project-memory-impact before editing memory or recording update evidence.';
            }
            const authority = requireApproval ? PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE
                : 'No additional approval is required for verified local memory updates in this task. ' + PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE;
            return `Missing, stale, or invalid update evidence blocks this closeout; it does not decide write authorization. ${authority} Verify the current preflight and candidate contents. List only actual edits with --updated-memory-file, list only verified unchanged files with --skipped-memory-file and a concrete --skip-unchanged-candidates-rationale, then use --confirm-updated to record that evidence. Authorization does not replace valid preflight or update evidence. ${PROJECT_MEMORY_MAP_WRITE_CONTRACT}`;
        case 'UPDATE_NEEDED':
        default:
            return affectedMemoryFiles.length > 0
                ? `${PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE} This check mode remains advisory. --confirm-updated records only actual update evidence and a concrete rationale for verified unchanged candidates; it does not edit memory or grant write access. ${PROJECT_MEMORY_MAP_WRITE_CONTRACT}`
                : 'Inspect project-memory diagnostics; check mode remains advisory.';
    }
}
