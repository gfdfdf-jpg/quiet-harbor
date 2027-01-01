/** The operator-repaired prerequisite of parent acceptance; the no-dead-end invariant recognizes this route by it. */
export const PARENT_SOURCE_PREREQUISITES_REASON =
    'Parent acceptance requires a native Git workspace and authenticated child SOURCE; DONE rows cannot replace them.';

/** Keep the original refusal for commands. Navigation may explain a temporary conflict by its exact paths. */
export class ParentWorkspaceConflict extends Error {
    constructor(readonly files: string[]) {
        super('Parent acceptance requires clean Git source without hidden index flags.');
    }
}
