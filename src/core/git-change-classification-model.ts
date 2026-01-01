export const GIT_EOL_CHANGE_POLICY = Object.freeze({
    schemaVersion: 1,
    id: 'eol_only_is_dirty_v1',
    comparisonBasis: 'git_porcelain_v1_candidates_with_blob_comparison',
    eolOnlyTreatment: 'dirty',
    gitNormalizedCleanTreatment: 'clean',
    rationale:
        'Git-visible changes whose raw text differs only by line endings remain in effective dirty scope. ' +
        'Working-tree transformations normalized away by Git attributes or core.autocrlf remain clean.'
} as const);

export type GitChangeLayer = 'staged' | 'unstaged' | 'untracked';
export type GitChangeKind =
    | 'added'
    | 'copied'
    | 'deleted'
    | 'modified'
    | 'renamed'
    | 'type_changed'
    | 'unmerged'
    | 'untracked'
    | 'unknown';
export type GitContentClassification = 'binary' | 'content' | 'eol_only' | 'metadata';

export interface GitLayerChangeClassification {
    path: string;
    previousPath: string | null;
    layer: GitChangeLayer;
    status: string;
    changeKind: GitChangeKind;
    contentClassification: GitContentClassification;
    includedInEffectiveScope: true;
    reason: string;
}

export interface GitChangeClassificationResult {
    policy: typeof GIT_EOL_CHANGE_POLICY;
    gitConfig: {
        autocrlf: string;
        eol: string;
        safecrlf: string;
    };
    audit: {
        effectiveDirty: boolean;
        reason: string;
    };
    changes: GitLayerChangeClassification[];
    effectiveChangedFiles: string[];
    stagedFiles: string[];
    unstagedFiles: string[];
    untrackedFiles: string[];
    eolOnlyFiles: string[];
}

export function compareOrdinal(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

export function uniqueSorted(values: Iterable<string>): string[] {
    return [...new Set(values)].sort(compareOrdinal);
}
