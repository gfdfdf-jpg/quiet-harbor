import { hasGitWorktreeMetadata } from '../../core/git-helpers';
import { readHeadSha } from '../workspace/workspace-git-head';
import { declaredFileRole, isTestScopePath } from '../../core/file-role-bindings';
import {
    readStagedBlobFingerprints,
    type StagedBlobFingerprints
} from '../../core/staged-index-fingerprints';
import { buildScopeContentFingerprint } from '../compile/compile-gate';
import {
    DOMAIN_SCOPE_NAMES,
    type DomainScopeFingerprintEntry,
    type DomainScopeFingerprints,
    type DomainScopeName
} from '../../core/domain-scope-contracts';
import {
    getClassificationConfig,
    isConfigLikePath,
    isRuntimeCodeLikePath,
    isSafeOrdinaryDocumentationPath,
    type ResolvedClassificationConfig
} from '../preflight/classify-change';
import { normalizePath, stringSha256, testPathPrefix } from '../shared/helpers';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    resolveDocumentationReviewScopeHash
} from '../review-reuse/review-reuse';
import { isCloseoutEvidencePath } from './closeout-evidence-paths';
import { canonicalPathList, pathListSha256 } from '../shared/canonical-path-list';

export { DOMAIN_SCOPE_NAMES } from '../../core/domain-scope-contracts';
export type {
    DomainScopeFingerprintEntry,
    DomainScopeFingerprints,
    DomainScopeName
} from '../../core/domain-scope-contracts';

function normalizeDomainScopeHash(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

function normalizeDomainScopeFiles(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return canonicalPathList(value.map((entry) => normalizePath(entry)).filter(Boolean));
}

function classifyDomainFile(
    filePath: string,
    classificationConfig: ResolvedClassificationConfig
): DomainScopeName {
    const normalizedPath = normalizePath(filePath);
    if (isCloseoutEvidencePath(normalizedPath)) {
        return 'closeout';
    }
    const role = declaredFileRole(normalizedPath, classificationConfig.file_roles);
    if (role === 'source') return 'implementation';
    const protectedControlPlane = testPathPrefix(normalizedPath, classificationConfig.protected_control_plane_roots);
    if (role === 'test' && !protectedControlPlane) return 'test';
    if (isSafeOrdinaryDocumentationPath(normalizedPath, classificationConfig)) {
        return 'docs';
    }
    const testTriggered = isTestScopePath(normalizedPath, classificationConfig.test_trigger_regexes,
        protectedControlPlane ? undefined : classificationConfig.file_roles);
    if (testTriggered) {
        return 'test';
    }
    if (protectedControlPlane && isRuntimeCodeLikePath(
        normalizedPath,
        classificationConfig.code_like_regexes,
        classificationConfig.runtime_roots
    )) {
        return 'implementation';
    }
    if (protectedControlPlane || isConfigLikePath(normalizedPath)) {
        return 'config';
    }
    return 'implementation';
}

/** A document that is itself the subject of review must keep its live binding. */
export function supportingDocuments(repoRoot: string, snapshot: DomainScopeFingerprints | null): string[] {
    const domains = snapshot?.domains;
    if (!domains?.docs.changed_files.length || !domains.docs.scope_sha256
        || ![domains.implementation, domains.config, domains.test].some(d => d.changed_files.length && d.scope_sha256)) return [];
    const config = getClassificationConfig(repoRoot);
    return domains.docs.changed_files.filter(file => classifyDomainFile(file, config) === 'docs');
}

function buildScopeFingerprintEntry(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    domainFiles: string[],
    stagedBlobFingerprints?: StagedBlobFingerprints
): DomainScopeFingerprintEntry {
    const changedFiles = canonicalPathList(domainFiles.map((entry) => normalizePath(entry)).filter(Boolean));
    const changedFilesSha256 = pathListSha256(changedFiles);
    const scopeContentSha256 = buildScopeContentFingerprint(
        repoRoot,
        detectionSource,
        changedFiles,
        stagedBlobFingerprints
    );
    const useStaged = ['git_staged_only', 'git_staged_plus_untracked'].includes(detectionSource);
    return {
        changed_files: changedFiles,
        changed_files_count: changedFiles.length,
        changed_files_sha256: changedFilesSha256,
        scope_content_sha256: scopeContentSha256,
        scope_sha256: stringSha256(
            [
                detectionSource,
                String(useStaged),
                String(includeUntracked),
                String(changedFiles.length),
                changedFilesSha256 || '',
                scopeContentSha256 || ''
            ].join('|')
        )
    };
}

export function buildDomainScopeFingerprints(options: {
    repoRoot: string;
    detectionSource: string;
    includeUntracked: boolean;
    changedFiles: string[];
    classificationConfig?: ResolvedClassificationConfig;
}): DomainScopeFingerprints {
    const detectionSource = String(options.detectionSource || 'git_auto').trim().toLowerCase() || 'git_auto';
    const includeUntracked = options.includeUntracked === true;
    const useStaged = ['git_staged_only', 'git_staged_plus_untracked'].includes(detectionSource);
    const changedFiles = canonicalPathList(options.changedFiles.map((entry) => normalizePath(entry)).filter(Boolean));
    const classificationConfig = options.classificationConfig || getClassificationConfig(options.repoRoot);
    const byDomain = new Map<DomainScopeName, string[]>(
        DOMAIN_SCOPE_NAMES.map((domain) => [domain, []])
    );
    for (const changedFile of changedFiles) {
        byDomain.get(classifyDomainFile(changedFile, classificationConfig))?.push(changedFile);
    }
    let docsBase: string | null = null;
    if (byDomain.get('docs')?.length && hasGitWorktreeMetadata(options.repoRoot)) {
        try { docsBase = readHeadSha(options.repoRoot) ?? null; } catch { /* No stable base. */ }
    }
    const stagedBlobFingerprints = useStaged ? readStagedBlobFingerprints(options.repoRoot, changedFiles) : undefined;
    const domains = Object.fromEntries(
        DOMAIN_SCOPE_NAMES.map((domain) => [
            domain,
            buildScopeFingerprintEntry(
                options.repoRoot,
                detectionSource,
                includeUntracked,
                byDomain.get(domain) || [],
                stagedBlobFingerprints
            )
        ])
    ) as Record<DomainScopeName, DomainScopeFingerprintEntry>;
    const fingerprints: DomainScopeFingerprints = {
        schema_version: 1,
        detection_source: detectionSource,
        include_untracked: includeUntracked,
        use_staged: useStaged,
        domains,
        legacy: {
            review_scope_sha256: null,
            code_scope_sha256: null,
            non_test_review_scope_sha256: null,
            code_review_scope_sha256: null
        }
    };
    if (docsBase) {
        try { if (readHeadSha(options.repoRoot) === docsBase) fingerprints.docs_base_head = docsBase; }
        catch { /* Without a base, a missing document cannot be treated as reverted. */ }
    }
    const legacyPreflight = {
        detection_source: detectionSource,
        include_untracked: includeUntracked,
        changed_files: changedFiles
    };
    fingerprints.legacy.review_scope_sha256 = computeReviewRelevantScopeFingerprint(
        legacyPreflight,
        options.repoRoot,
        classificationConfig,
        stagedBlobFingerprints
    ).review_scope_sha256;
    fingerprints.legacy.non_test_review_scope_sha256 = computeReviewReuseCodeScopeFingerprint(
        'security',
        legacyPreflight,
        options.repoRoot,
        classificationConfig,
        stagedBlobFingerprints
    ).code_scope_sha256;
    fingerprints.legacy.code_review_scope_sha256 = computeReviewReuseCodeScopeFingerprint(
        'code',
        legacyPreflight,
        options.repoRoot,
        classificationConfig,
        stagedBlobFingerprints
    ).code_scope_sha256;
    fingerprints.legacy.code_scope_sha256 = fingerprints.legacy.code_review_scope_sha256;
    return fingerprints;
}

function isDomainScopeRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeDomainScopeFingerprintEntry(value: unknown): DomainScopeFingerprintEntry {
    const record = isDomainScopeRecord(value) ? value : {};
    return {
        changed_files: normalizeDomainScopeFiles(record.changed_files),
        changed_files_count: typeof record.changed_files_count === 'number'
            ? record.changed_files_count
            : normalizeDomainScopeFiles(record.changed_files).length,
        changed_files_sha256: normalizeDomainScopeHash(record.changed_files_sha256),
        scope_content_sha256: normalizeDomainScopeHash(record.scope_content_sha256),
        scope_sha256: normalizeDomainScopeHash(record.scope_sha256)
    };
}

export function normalizeDomainScopeFingerprints(value: unknown): DomainScopeFingerprints | null {
    if (!isDomainScopeRecord(value)) {
        return null;
    }
    const domainsRecord = isDomainScopeRecord(value.domains) ? value.domains : {};
    const legacyRecord = isDomainScopeRecord(value.legacy) ? value.legacy : {};
    return {
        schema_version: 1,
        detection_source: String(value.detection_source || '').trim().toLowerCase() || 'git_auto',
        include_untracked: value.include_untracked === true,
        use_staged: value.use_staged === true,
        ...(typeof value.docs_base_head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.docs_base_head)
            ? { docs_base_head: value.docs_base_head } : {}),
        domains: Object.fromEntries(
            DOMAIN_SCOPE_NAMES.map((domain) => [domain, normalizeDomainScopeFingerprintEntry(domainsRecord[domain])])
        ) as Record<DomainScopeName, DomainScopeFingerprintEntry>,
        legacy: {
            review_scope_sha256: normalizeDomainScopeHash(legacyRecord.review_scope_sha256),
            code_scope_sha256: normalizeDomainScopeHash(legacyRecord.code_scope_sha256),
            non_test_review_scope_sha256: normalizeDomainScopeHash(legacyRecord.non_test_review_scope_sha256),
            code_review_scope_sha256: normalizeDomainScopeHash(legacyRecord.code_review_scope_sha256)
        }
    };
}

export function getReviewLaneScopeSha256(
    reviewType: string,
    fingerprints: DomainScopeFingerprints | null
): string | null {
    if (!fingerprints) {
        return null;
    }
    const normalizedReviewType = String(reviewType || '').trim().toLowerCase();
    const documentationScopeSha256 = resolveDocumentationReviewScopeHash(fingerprints);
    if (documentationScopeSha256) {
        if (normalizedReviewType === 'test' && fingerprints.domains.test.changed_files.length > 0) {
            return fingerprints.domains.test.scope_sha256
                ? stringSha256(`${documentationScopeSha256}\n${fingerprints.domains.test.scope_sha256}`)
                : null;
        }
        return documentationScopeSha256;
    }
    if (normalizedReviewType === 'test') {
        return fingerprints.legacy.review_scope_sha256;
    }
    if (normalizedReviewType === 'code') {
        return fingerprints.legacy.code_review_scope_sha256
            || fingerprints.legacy.code_scope_sha256
            || fingerprints.legacy.non_test_review_scope_sha256
            || fingerprints.legacy.review_scope_sha256;
    }
    return fingerprints.legacy.non_test_review_scope_sha256
        || fingerprints.legacy.code_scope_sha256
        || fingerprints.legacy.review_scope_sha256;
}

function documentsInReview(lane: string, documents: string[], context?: Record<string, unknown>, preflight?: Record<string, unknown>): boolean {
    const execution = context?.review_execution;
    const coverage = context?.coverage_scope;
    const full = isDomainScopeRecord(execution) ? execution.full_review_scope : undefined;
    const files = Array.isArray(full) ? full : isDomainScopeRecord(coverage) ? coverage.changed_files : undefined;
    if (Array.isArray(files)) return documents.some(file => files.includes(file));
    // Receipt-only audit has a preflight instead of a context. Explicit non-test lanes include the guides.
    const declaration = preflight?.task_required_review_declaration;
    return lane !== 'test' && isDomainScopeRecord(declaration) && Array.isArray(declaration.applied_reviews)
        && declaration.applied_reviews.includes(lane);
}

export function reviewLaneScopeSha256Matches(
    reviewType: string,
    fingerprints: Array<DomainScopeFingerprints | null>,
    evidence?: { context?: Record<string, unknown>; preflight?: Record<string, unknown> }
): boolean {
    if (fingerprints.length === 0) {
        return false;
    }
    // DELTA coverage lists only the latest edits. The full contract still binds previously reviewed documents.
    const docs = fingerprints[0]?.domains.docs;
    if (docs?.changed_files.length && documentsInReview(reviewType, docs.changed_files, evidence?.context, evidence?.preflight)
        && (!docs.scope_sha256 || fingerprints.some(entry => entry?.domains.docs.scope_sha256 !== docs.scope_sha256))) return false;
    const laneScopeSha256s = fingerprints.map((entry) => getReviewLaneScopeSha256(reviewType, entry));
    const firstLaneScopeSha256 = laneScopeSha256s[0];
    return !!firstLaneScopeSha256
        && laneScopeSha256s.every((entry) => !!entry && entry === firstLaneScopeSha256);
}

export function reviewContextLaneScopeMatchesCurrentPreflight(
    reviewType: string,
    reviewContext: Record<string, unknown> | null | undefined,
    currentPreflight: Record<string, unknown> | null | undefined
): boolean {
    if (!reviewContext || !currentPreflight) {
        return false;
    }
    const contextTreeState = isDomainScopeRecord(reviewContext.tree_state)
        ? reviewContext.tree_state
        : null;
    const contextDomainScopeFingerprints = normalizeDomainScopeFingerprints(
        contextTreeState?.domain_scope_fingerprints
    );
    const metrics = isDomainScopeRecord(currentPreflight.metrics)
        ? currentPreflight.metrics
        : {};
    const currentDomainScopeFingerprints = normalizeDomainScopeFingerprints(
        metrics.domain_scope_fingerprints
    );
    if (!contextDomainScopeFingerprints || !currentDomainScopeFingerprints) {
        return false;
    }
    return reviewLaneScopeSha256Matches(reviewType, [
        contextDomainScopeFingerprints,
        currentDomainScopeFingerprints
    ], { context: reviewContext, preflight: currentPreflight });
}

/** The content of every changed file that is not a test, documents and settings included; null when none was recorded. */
export function getNonTestScopeContentSha256(fingerprints: unknown): string | null {
    const nonTestDomains = DOMAIN_SCOPE_NAMES.filter((domain) => domain !== 'test');
    const normalized = normalizeDomainScopeFingerprints(fingerprints);
    if (!normalized || nonTestDomains.some((domain) => !normalized.domains[domain].scope_content_sha256)) {
        return null;
    }
    return getCombinedDomainScopeFingerprint(normalized, nonTestDomains)?.scope_content_sha256 ?? null;
}

/** Whether a reused review receipt shows that task files changed after the review it reuses. Closeout files do not count. */
export function taskFilesChangedSinceReusedReview(receipt: Record<string, unknown>): boolean {
    const reviewed = normalizeDomainScopeFingerprints(receipt.reused_from_domain_scope_fingerprints);
    const current = normalizeDomainScopeFingerprints(receipt.domain_scope_fingerprints);
    if (receipt.reused_existing_review !== true || !reviewed || !current) return false;
    return DOMAIN_SCOPE_NAMES.some((domain) => {
        const [before, after] = [reviewed.domains[domain].scope_content_sha256, current.domains[domain].scope_content_sha256];
        return domain !== 'closeout' && !!before && !!after && before !== after;
    });
}

export function getCombinedDomainScopeFingerprint(
    fingerprints: DomainScopeFingerprints | null,
    domains: DomainScopeName[]
): DomainScopeFingerprintEntry | null {
    if (!fingerprints) {
        return null;
    }
    const changedFiles = canonicalPathList(domains.flatMap((domain) => fingerprints.domains[domain].changed_files));
    return {
        changed_files: changedFiles,
        changed_files_count: changedFiles.length,
        changed_files_sha256: pathListSha256(changedFiles),
        scope_content_sha256: stringSha256(
            domains.map((domain) => `${domain}:${fingerprints.domains[domain].scope_content_sha256 || ''}`).join('\n')
        ),
        scope_sha256: stringSha256(
            domains.map((domain) => `${domain}:${fingerprints.domains[domain].scope_sha256 || ''}`).join('\n')
        )
    };
}
