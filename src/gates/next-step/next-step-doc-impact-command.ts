import { declaredFileRole, isTestScopePath } from '../../core/file-role-bindings';
import { getInternalCloseoutEvidenceKind, normalizeDocImpactInputPath } from '../doc-impact/doc-impact';
import {
    isDocumentationLikePath,
    isRuntimeCodeLikePath,
    type ResolvedClassificationConfig
} from '../preflight/classify-change';
import { REQUIREMENTS_FILE_PATTERN } from '../preflight/classify-change-doc-safety';
import { routeProjectMemoryImpact } from '../project-memory-impact/project-memory-impact';
import { resolveReviewReuseClassificationConfig } from '../review-reuse/review-reuse';
import { normalizePath } from '../shared/helpers';
import { revertedSupportingDocs } from '../scope/docs-only-delta-readiness';
import { quoteCommandValue } from './next-step-command-formatters';
import { getPreflightTriggers } from './next-step-preflight-file-evidence';

function requiresSensitiveScopeDocAcknowledgement(preflight: Record<string, unknown> | null): boolean {
    const triggers = getPreflightTriggers(preflight);
    return ['api', 'security', 'infra', 'dependency', 'db'].some((trigger) => triggers[trigger] === true);
}

export function getPreflightChangedFiles(preflight: Record<string, unknown> | null): string[] {
    return Array.isArray(preflight?.changed_files)
        ? [...new Set(preflight.changed_files.map((entry) => normalizePath(entry)).filter(Boolean))].sort()
        : [];
}

function isChangelogPath(filePath: string): boolean {
    return /(^|\/)CHANGELOG/i.test(normalizePath(filePath));
}

/** `docs/CMakeLists.txt` and `docs/requirements.txt` build the documentation; they are not documents themselves. */
function isDocumentPath(filePath: string, config: ResolvedClassificationConfig): boolean {
    return isDocumentationLikePath(filePath, config.ordinary_doc_paths)
        && !REQUIREMENTS_FILE_PATTERN.test(filePath)
        && !/(?:^|\/)CMakeLists\.txt$/iu.test(filePath);
}

function getDocImpactChangedFiles(
    preflight: Record<string, unknown> | null,
    repoRoot: string,
    classificationConfig: ResolvedClassificationConfig
): string[] {
    const reverted = revertedSupportingDocs(repoRoot, preflight);
    return getPreflightChangedFiles(preflight)
        .filter(file => !reverted.includes(file))
        .map((filePath) => normalizeDocImpactInputPath(filePath, repoRoot))
        .filter((filePath) => (
            !declaredFileRole(filePath, classificationConfig.file_roles)
            && isDocumentPath(filePath, classificationConfig)
            && !isRuntimeCodeLikePath(filePath, classificationConfig.code_like_regexes, classificationConfig.runtime_roots)
        ));
}

function hasNonDocumentationPreflightScope(
    preflight: Record<string, unknown> | null,
    classificationConfig: ResolvedClassificationConfig
): boolean {
    return getPreflightChangedFiles(preflight).some((filePath) => (
        declaredFileRole(filePath, classificationConfig.file_roles) === 'source'
        || (!isTestScopePath(filePath, classificationConfig.test_trigger_regexes, classificationConfig.file_roles)
            && !isDocumentPath(filePath, classificationConfig))
    ));
}

export interface DocImpactCommandPlan {
    command: string;
    requiresProjectMemoryBeforeAssessment: boolean;
}

function buildInternalCloseoutFields(
    changedFiles: string[],
    repoRoot: string,
    requiresInternalBehaviorEvidence: boolean,
    recordedProjectMemoryStatus: string | null
): string[] {
    const evidenceKinds = new Set(changedFiles.map((filePath) => getInternalCloseoutEvidenceKind(filePath, repoRoot)));
    const fields: string[] = [];
    const pendingUpdate = recordedProjectMemoryStatus === 'UPDATE_NEEDED';
    if (evidenceKinds.has('internal-changelog') || (pendingUpdate && requiresInternalBehaviorEvidence)) {
        fields.push('--internal-changelog-updated true');
    }
    if (pendingUpdate) return fields;
    const projectMemoryClaimed = evidenceKinds.has('project-memory') || requiresInternalBehaviorEvidence;
    if (projectMemoryClaimed && recordedProjectMemoryStatus === 'UPDATED') {
        // A current project-memory-impact record decides the claim completion checks; path heuristics do not.
        fields.push('--project-memory-updated true');
    } else if (projectMemoryClaimed && recordedProjectMemoryStatus === 'NO_UPDATE_NEEDED') {
        fields.push('--project-memory-update-not-needed true');
    } else if (evidenceKinds.has('project-memory')) {
        fields.push('--project-memory-updated true');
    } else if (requiresInternalBehaviorEvidence) {
        const memoryImpact = routeProjectMemoryImpact(changedFiles);
        fields.push(memoryImpact.affectedFileNames.length > 0
            ? '--project-memory-updated true'
            : '--project-memory-update-not-needed true');
    }
    return fields;
}

export function buildDocImpactCommandPlan(
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    preflight: Record<string, unknown> | null,
    repoRoot: string,
    additionalDocsUpdated: string[] = [],
    recordedProjectMemoryStatus: string | null = null
): DocImpactCommandPlan {
    const classificationConfig = resolveReviewReuseClassificationConfig(preflight || {}, repoRoot);
    const additionalPaths = additionalDocsUpdated
        .map((entry) => normalizeDocImpactInputPath(entry, repoRoot)).filter(Boolean);
    const changedFiles = [...getPreflightChangedFiles(preflight), ...additionalPaths]
        .map((entry) => normalizeDocImpactInputPath(entry, repoRoot));
    const docsUpdated = [...new Set([
        ...getDocImpactChangedFiles(preflight, repoRoot, classificationConfig),
        ...additionalPaths
    ].filter((entry) => getInternalCloseoutEvidenceKind(entry, repoRoot) === null
        && !declaredFileRole(entry, classificationConfig.file_roles)))].sort();
    const changelogUpdated = docsUpdated.some((filePath) => isChangelogPath(filePath));
    const behaviorChanged = hasNonDocumentationPreflightScope(preflight, classificationConfig);
    const internalOnlyBehaviorChanged = docsUpdated.length === 0
        && String(preflight?.scope_category || '').trim().toLowerCase() !== 'test-only'
        && behaviorChanged;
    const requiresInternalBehaviorEvidence = (behaviorChanged || internalOnlyBehaviorChanged) && !changelogUpdated;
    const parts = [
        `${cliPrefix} gate doc-impact-gate`,
        `--task-id ${quoteCommandValue(taskId)}`,
        `--preflight-path ${quoteCommandValue(preflightCommandPath)}`
    ];
    if (docsUpdated.length > 0) {
        parts.push('--decision "DOCS_UPDATED"');
        parts.push(`--behavior-changed ${behaviorChanged ? 'true' : 'false'}`);
        for (const docPath of docsUpdated) {
            parts.push(`--docs-updated ${quoteCommandValue(docPath)}`);
        }
        parts.push(`--changelog-updated ${changelogUpdated ? 'true' : 'false'}`);
    } else {
        parts.push('--decision "NO_DOC_UPDATES"');
        parts.push(`--behavior-changed ${internalOnlyBehaviorChanged ? 'true' : 'false'}`);
        parts.push('--changelog-updated false');
    }
    parts.push(...buildInternalCloseoutFields(changedFiles, repoRoot, requiresInternalBehaviorEvidence, recordedProjectMemoryStatus));
    if (requiresSensitiveScopeDocAcknowledgement(preflight)) {
        parts.push('--sensitive-scope-reviewed true');
    }
    parts.push(docsUpdated.length > 0
        ? behaviorChanged
            ? changelogUpdated
                ? '--rationale "Changelog and implementation files changed in the current preflight; recording documentation impact as behavior-changing by default. Adjust only if the changelog entry is not user-visible behavior."'
                : '--rationale "Implementation and documentation changed in the current preflight; record behavior impact with current internal evidence when the public changelog is unchanged."'
            : '--rationale "Documentation or changelog files were changed in the current preflight; next-step records them without requiring a fresh code/test review when non-doc scope is unchanged."'
        : internalOnlyBehaviorChanged
            ? '--rationale "Implementation files changed with no user-facing documentation paths; recording internal-only behavior evidence."'
            : '--rationale "No user-facing documentation impact detected by next-step; adjust this command before running if docs or behavior changed."');
    parts.push('--repo-root "."');
    return {
        command: parts.join(' '),
        requiresProjectMemoryBeforeAssessment: requiresInternalBehaviorEvidence
    };
}

export function buildDocImpactCompatibilityHint(): string {
    return [
        'Compatible doc-impact choices:',
        'Decision values are exact: --decision "DOCS_UPDATED" or --decision "NO_DOC_UPDATES"; use --docs-updated only with DOCS_UPDATED.',
        'no user-facing docs -> --decision "NO_DOC_UPDATES" --behavior-changed false --changelog-updated false;',
        'docs only -> --decision "DOCS_UPDATED" --behavior-changed false --changelog-updated false plus --docs-updated for each user-facing doc;',
        'changelog/docs maintenance only -> --decision "DOCS_UPDATED" --behavior-changed false --changelog-updated true plus --docs-updated "CHANGELOG.md";',
        'changelog plus implementation scope -> next-step defaults to --decision "DOCS_UPDATED" --behavior-changed true --changelog-updated true;',
        'user-facing behavior changed -> --decision "DOCS_UPDATED" --behavior-changed true --changelog-updated true plus docs/changelog evidence;',
        'internal-only runtime behavior changed -> --decision "NO_DOC_UPDATES" --behavior-changed true plus --internal-changelog-updated true, --project-memory-updated true, or --project-memory-update-not-needed true when project-memory-impact records NO_UPDATE_NEEDED.'
    ].join(' ');
}
