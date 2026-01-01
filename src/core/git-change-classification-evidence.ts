import {
    GIT_EOL_CHANGE_POLICY,
    uniqueSorted,
    type GitChangeClassificationResult,
    type GitChangeKind,
    type GitChangeLayer,
    type GitContentClassification
} from './git-change-classification-model';
import { isPlainRecord } from './records';

export interface GitChangeClassificationEvidence {
    schema_version: 1;
    policy_id: typeof GIT_EOL_CHANGE_POLICY.id;
    eol_only_treatment: typeof GIT_EOL_CHANGE_POLICY.eolOnlyTreatment;
    git_normalized_clean_treatment: typeof GIT_EOL_CHANGE_POLICY.gitNormalizedCleanTreatment;
    policy_rationale: string;
    git_config: {
        autocrlf: string;
        eol: string;
        safecrlf: string;
    };
    effective_dirty: boolean;
    normalization_rationale: string;
    effective_changed_files: string[];
    staged_files: string[];
    unstaged_files: string[];
    untracked_files: string[];
    eol_only_files: string[];
    ignored_eol_only_files: string[];
    file_classifications: Array<{
        path: string;
        previous_path: string | null;
        layer: GitChangeLayer;
        status: string;
        change_kind: GitChangeKind;
        content_classification: GitContentClassification;
        included_in_effective_scope: true;
        reason: string;
    }>;
}

const EVIDENCE_LAYERS = new Set<GitChangeLayer>(['staged', 'unstaged', 'untracked']);
const EVIDENCE_CHANGE_KINDS = new Set<GitChangeKind>([
    'added',
    'copied',
    'deleted',
    'modified',
    'renamed',
    'type_changed',
    'unmerged',
    'untracked',
    'unknown'
]);
const EVIDENCE_CONTENT_CLASSIFICATIONS = new Set<GitContentClassification>([
    'binary',
    'content',
    'eol_only',
    'metadata'
]);

function normalizeEvidenceStringList(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return uniqueSorted(
        value
            .map((entry) => String(entry || '').trim())
            .filter(Boolean)
    );
}

export function buildGitChangeClassificationEvidence(
    classification: GitChangeClassificationResult
): GitChangeClassificationEvidence {
    return {
        schema_version: 1,
        policy_id: classification.policy.id,
        eol_only_treatment: classification.policy.eolOnlyTreatment,
        git_normalized_clean_treatment: classification.policy.gitNormalizedCleanTreatment,
        policy_rationale: classification.policy.rationale,
        git_config: { ...classification.gitConfig },
        effective_dirty: classification.audit.effectiveDirty,
        normalization_rationale: classification.audit.reason,
        effective_changed_files: [...classification.effectiveChangedFiles],
        staged_files: [...classification.stagedFiles],
        unstaged_files: [...classification.unstagedFiles],
        untracked_files: [...classification.untrackedFiles],
        eol_only_files: [...classification.eolOnlyFiles],
        ignored_eol_only_files: [],
        file_classifications: classification.changes.map((change) => ({
            path: change.path,
            previous_path: change.previousPath,
            layer: change.layer,
            status: change.status,
            change_kind: change.changeKind,
            content_classification: change.contentClassification,
            included_in_effective_scope: change.includedInEffectiveScope,
            reason: change.reason
        }))
    };
}

export function normalizeGitChangeClassificationEvidence(
    value: unknown
): GitChangeClassificationEvidence | null {
    if (!isPlainRecord(value) || value.schema_version !== 1) {
        return null;
    }
    if (
        value.policy_id !== GIT_EOL_CHANGE_POLICY.id
        || value.eol_only_treatment !== GIT_EOL_CHANGE_POLICY.eolOnlyTreatment
        || value.git_normalized_clean_treatment !== GIT_EOL_CHANGE_POLICY.gitNormalizedCleanTreatment
    ) {
        return null;
    }
    const gitConfig = isPlainRecord(value.git_config) ? value.git_config : {};
    const fileClassifications = Array.isArray(value.file_classifications)
        ? value.file_classifications.flatMap((entry) => {
            if (!isPlainRecord(entry)) {
                return [];
            }
            const layer = String(entry.layer || '') as GitChangeLayer;
            const changeKind = String(entry.change_kind || '') as GitChangeKind;
            const contentClassification = String(entry.content_classification || '') as GitContentClassification;
            const filePath = String(entry.path || '').trim();
            if (
                !filePath
                || !EVIDENCE_LAYERS.has(layer)
                || !EVIDENCE_CHANGE_KINDS.has(changeKind)
                || !EVIDENCE_CONTENT_CLASSIFICATIONS.has(contentClassification)
                || entry.included_in_effective_scope !== true
            ) {
                return [];
            }
            const previousPath = entry.previous_path == null
                ? null
                : String(entry.previous_path || '').trim() || null;
            return [{
                path: filePath,
                previous_path: previousPath,
                layer,
                status: String(entry.status || '').trim(),
                change_kind: changeKind,
                content_classification: contentClassification,
                included_in_effective_scope: true as const,
                reason: String(entry.reason || '').trim()
            }];
        })
        : [];
    const ignoredEolOnlyFiles = normalizeEvidenceStringList(value.ignored_eol_only_files);
    if (ignoredEolOnlyFiles.length > 0) {
        return null;
    }

    return {
        schema_version: 1,
        policy_id: GIT_EOL_CHANGE_POLICY.id,
        eol_only_treatment: GIT_EOL_CHANGE_POLICY.eolOnlyTreatment,
        git_normalized_clean_treatment: GIT_EOL_CHANGE_POLICY.gitNormalizedCleanTreatment,
        policy_rationale: String(value.policy_rationale || GIT_EOL_CHANGE_POLICY.rationale).trim(),
        git_config: {
            autocrlf: String(gitConfig.autocrlf || 'unset').trim() || 'unset',
            eol: String(gitConfig.eol || 'unset').trim() || 'unset',
            safecrlf: String(gitConfig.safecrlf || 'unset').trim() || 'unset'
        },
        effective_dirty: value.effective_dirty === true,
        normalization_rationale: String(value.normalization_rationale || '').trim(),
        effective_changed_files: normalizeEvidenceStringList(value.effective_changed_files),
        staged_files: normalizeEvidenceStringList(value.staged_files),
        unstaged_files: normalizeEvidenceStringList(value.unstaged_files),
        untracked_files: normalizeEvidenceStringList(value.untracked_files),
        eol_only_files: normalizeEvidenceStringList(value.eol_only_files),
        ignored_eol_only_files: [],
        file_classifications: fileClassifications
    };
}
