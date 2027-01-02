import { types } from 'node:util';
import { cloneFrozenJson, cloneJson } from '../../core/immutable-json';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { countNextStepWork, describeProcessInputs } from '../../core/next-step-measurement';
import * as path from 'node:path';
import { bindTaskTestFileRoles, declaredFileRole, isTestScopePath } from '../../core/file-role-bindings';
import { withDocumentRenameRoles } from '../preflight/classify-change-doc-safety';
import { isClassifiedProductCodePath } from '../preflight/classify-change-scope-category';

import { matchAnyRegex } from '../../gate-runtime/text-utils';
import { isFrozenReviewArtifactProjection } from '../../gate-runtime/review/review-artifacts';
import {
    readStagedBlobFingerprints,
    type StagedBlobFingerprints
} from '../../core/staged-index-fingerprints';
import {
    getClassificationConfig,
    isSafeOrdinaryDocumentationPath,
    type ResolvedClassificationConfig
} from '../preflight/classify-change';
import type { ReviewTriggerPolicy } from '../../policy/review-trigger-policy';
import {
    normalizePath,
    stringSha256
} from '../shared/helpers';
import {
    isCloseoutEvidencePath,
    isReviewReuseNeutralCloseoutEvidencePath
} from '../scope/closeout-evidence-paths';
import {
    collectReviewReuseNeutralCloseoutFiles,
    collectReviewReuseNeutralConfigFiles,
    collectReviewReuseNeutralEvidenceFiles,
    isReviewReuseNeutralWorkflowConfigChange
} from './review-reuse-neutral-files';
import { toRecord } from './review-reuse-value-readers';
import {
    getDetectionSource,
    getScopedContentFingerprint,
    usesStagedContent,
    type ScopedContentFingerprint
} from './review-scope-content-fingerprint';

export {
    computeReviewRuleContextReuseHash,
    getReviewContextReuseContractBindingMismatch,
    resolveReviewContextReuseContractBindings,
    resolveReviewReceiptReuseContractBindings,
    type ReviewContextReuseContractBindings
} from './review-context-reuse-contract';
export {
    computeReviewContextReuseHash,
    computeSchema3ReviewContextReuseCompatibilityHash,
    resolveDocumentationReviewScopeHash
} from './review-context-reuse-hash';
export { isReviewReuseNeutralWorkflowConfigChange };

export interface CodeReviewScopeFingerprint {
    all_changed_files: string[];
    non_test_changed_files: string[];
    docs_only_changed_files: string[];
    performance_support_changed_files: string[];
    review_reuse_neutral_config_files: string[];
    review_reuse_neutral_evidence_files: string[];
    review_reuse_neutral_closeout_files: string[];
    missing_non_test_files: string[];
    code_scope_sha256: string | null;
    test_only: boolean;
    docs_only: boolean;
    documentation_review: boolean;
}

export interface ReviewRelevantScopeFingerprint {
    all_changed_files: string[];
    review_relevant_changed_files: string[];
    docs_only_changed_files: string[];
    review_reuse_neutral_config_files: string[];
    review_reuse_neutral_evidence_files: string[];
    review_reuse_neutral_closeout_files: string[];
    missing_review_relevant_files: string[];
    review_scope_sha256: string | null;
    docs_only: boolean;
    documentation_review: boolean;
}

export function isNonTestReviewScope(reviewType: string): boolean {
    return String(reviewType || '').trim().toLowerCase() !== 'test';
}

export function resolveReviewReuseClassificationConfig(
    preflight: Record<string, unknown>,
    repoRoot: string,
    explicitConfig?: ResolvedClassificationConfig
): ResolvedClassificationConfig {
    const profilePolicySnapshot = toRecord(preflight.profile_policy_snapshot);
    const reviewTriggerPolicy = toRecord(profilePolicySnapshot.review_trigger_policy);
    const config = explicitConfig ?? getClassificationConfig(
        repoRoot,
        Object.keys(reviewTriggerPolicy).length > 0
            ? { reviewTriggerPolicy: reviewTriggerPolicy as unknown as ReviewTriggerPolicy }
            : {}
    );
    const changes = toRecord(preflight.git_change_classification).file_classifications;
    const scoped = withDocumentRenameRoles(config, changes);
    const targets = Array.isArray(preflight.declared_test_paths)
        ? preflight.declared_test_paths.filter((file): file is string => typeof file === 'string') : [];
    const additiveTargets = targets.filter(file => !isClassifiedProductCodePath(file, scoped));
    return additiveTargets.length ? { ...scoped, file_roles: bindTaskTestFileRoles(scoped.file_roles, additiveTargets) } : scoped;
}

function pathStartsWithConfiguredRoot(filePath: string, roots: readonly string[]): boolean {
    const normalizedPath = normalizePath(filePath);
    return roots.some((rootValue) => {
        const root = normalizePath(rootValue).replace(/^\/+/, '').replace(/\/+$/, '');
        return !!root && (normalizedPath === root || normalizedPath.startsWith(`${root}/`));
    });
}

function hasPerformanceSupportDirectory(filePath: string): boolean {
    const segments = normalizePath(filePath).split('/').filter(Boolean);
    const supportDirectories = new Set(['benchmark', 'benchmarks', 'perf', 'performance']);
    const supportParents = new Set(['scripts', 'tools', 'tooling']);
    if (segments.length >= 2 && supportDirectories.has(segments[0])) {
        return true;
    }
    return segments.length >= 3
        && supportParents.has(segments[0])
        && supportDirectories.has(segments[1]);
}

function isNonRuntimePerformanceSupportPath(
    filePath: string,
    classificationConfig: ReturnType<typeof getClassificationConfig>
): boolean {
    const normalizedPath = normalizePath(filePath);
    if (declaredFileRole(normalizedPath, classificationConfig.file_roles) === 'source') {
        return false;
    }
    if (!hasPerformanceSupportDirectory(normalizedPath)) {
        return false;
    }
    if (pathStartsWithConfiguredRoot(normalizedPath, classificationConfig.runtime_roots)) {
        return false;
    }
    return matchAnyRegex(normalizedPath, classificationConfig.performance_trigger_regexes, {
        skipInvalidRegex: true,
        caseInsensitive: true
    });
}

// Opaque inputs retain native getter, iterator and custom Map.get semantics.
function computeNativeCodeReviewScopeFingerprint(
    preflight: Record<string, unknown>,
    repoRoot: string,
    options: ScopeFingerprintOptions = {}
): CodeReviewScopeFingerprint {
    const classificationConfig = resolveReviewReuseClassificationConfig(
        preflight,
        repoRoot,
        options.classificationConfig
    );
    const allChangedFiles = Array.isArray(preflight.changed_files)
        ? preflight.changed_files.map((entry) => normalizePath(entry)).filter(Boolean)
        : [];
    const stagedBlobFingerprints = usesStagedContent(preflight)
        ? options.stagedBlobFingerprints || readStagedBlobFingerprints(repoRoot, allChangedFiles)
        : undefined;
    const testChangedFiles = allChangedFiles.filter((filePath) => isTestScopePath(filePath,
        classificationConfig.test_trigger_regexes, classificationConfig.file_roles));
    const docsOnlyChangedFiles = allChangedFiles.filter((filePath) => (
        isSafeOrdinaryDocumentationPath(filePath, classificationConfig)
        && !isCloseoutEvidencePath(filePath)
    ));
    const performanceSupportChangedFiles = allChangedFiles.filter((filePath) => (
        isNonRuntimePerformanceSupportPath(filePath, classificationConfig)
    ));
    const reviewReuseNeutralConfigFiles = collectReviewReuseNeutralConfigFiles(preflight, repoRoot, allChangedFiles);
    const reviewReuseNeutralEvidenceFiles = collectReviewReuseNeutralEvidenceFiles(
        preflight,
        repoRoot,
        allChangedFiles,
        stagedBlobFingerprints
    );
    const files: ReviewScopeFiles = {
        classificationConfig, allChangedFiles, docsOnlyChangedFiles, reviewReuseNeutralConfigFiles,
        reviewReuseNeutralCloseoutFiles: collectReviewReuseNeutralCloseoutFiles(allChangedFiles)
    };
    const code: CodeReviewScopeFacts = { testChangedFiles, performanceSupportChangedFiles, reviewReuseNeutralEvidenceFiles };
    const sortedNonTestFiles = allChangedFiles
        .filter(selectsNonTestFile(files, code, options)).sort();
    const content = reduceScopeFingerprints(sortedNonTestFiles, (relativePath) => (
        getScopedContentFingerprint(repoRoot, preflight, relativePath, stagedBlobFingerprints)
    ));
    return projectCodeReviewScopeFingerprint(files, code, sortedNonTestFiles, content);
}

function computeNativeReviewRelevantScopeFingerprint(
    preflight: Record<string, unknown>,
    repoRoot: string,
    classificationConfig?: ResolvedClassificationConfig,
    stagedBlobFingerprints?: StagedBlobFingerprints
): ReviewRelevantScopeFingerprint {
    const resolvedClassificationConfig = resolveReviewReuseClassificationConfig(
        preflight,
        repoRoot,
        classificationConfig
    );
    const allChangedFiles = Array.isArray(preflight.changed_files)
        ? preflight.changed_files.map((entry) => normalizePath(entry)).filter(Boolean)
        : [];
    const resolvedStagedBlobFingerprints = usesStagedContent(preflight)
        ? stagedBlobFingerprints || readStagedBlobFingerprints(repoRoot, allChangedFiles)
        : undefined;
    const docsOnlyChangedFiles = allChangedFiles.filter((filePath) => (
        isSafeOrdinaryDocumentationPath(filePath, resolvedClassificationConfig)
        && !isCloseoutEvidencePath(filePath)
    ));
    const reviewReuseNeutralConfigFiles = collectReviewReuseNeutralConfigFiles(preflight, repoRoot, allChangedFiles);
    const files: ReviewScopeFiles = {
        classificationConfig: resolvedClassificationConfig, allChangedFiles, docsOnlyChangedFiles, reviewReuseNeutralConfigFiles,
        reviewReuseNeutralCloseoutFiles: collectReviewReuseNeutralCloseoutFiles(allChangedFiles)
    };
    const sortedReviewRelevantFiles = allChangedFiles.filter(selectsReviewRelevantFile(files)).sort();
    const content = reduceScopeFingerprints(sortedReviewRelevantFiles, (relativePath) => (
        getScopedContentFingerprint(repoRoot, preflight, relativePath, resolvedStagedBlobFingerprints)
    ));
    return projectReviewRelevantScopeFingerprint(files, sortedReviewRelevantFiles, content);
}

interface ReviewScopeFiles {
    classificationConfig: ResolvedClassificationConfig;
    allChangedFiles: string[];
    docsOnlyChangedFiles: string[];
    reviewReuseNeutralConfigFiles: string[];
    reviewReuseNeutralCloseoutFiles: string[];
}
interface CommonReviewScopeFacts extends ReviewScopeFiles {
    stagedFingerprints: Record<string, string> | null;
}
interface CodeReviewScopeFacts {
    testChangedFiles: string[];
    performanceSupportChangedFiles: string[];
    reviewReuseNeutralEvidenceFiles: string[];
}
type ScopeFingerprintOptions = {
    includeDeclaredDocuments?: boolean;
    excludeNonRuntimePerformanceSupportFiles?: boolean;
    classificationConfig?: ResolvedClassificationConfig;
    stagedBlobFingerprints?: StagedBlobFingerprints;
};
const WITHOUT_CLOSEOUT_SCOPE = createInvocationReadMemoKey<Record<string, unknown> & { changed_files: string[] }>('review-without-closeout-scope');
const COMMON_SCOPE_FACTS = createInvocationReadMemoKey<CommonReviewScopeFacts>('review-common-scope-facts');
const CODE_SCOPE_FACTS = createInvocationReadMemoKey<CodeReviewScopeFacts>('review-code-scope-facts');
const CODE_SCOPE_PROJECTIONS = createInvocationReadMemoKey<CodeReviewScopeFingerprint>('review-code-scope-projection');
const RELEVANT_SCOPE_PROJECTIONS = createInvocationReadMemoKey<ReviewRelevantScopeFingerprint>('review-relevant-scope-projection');
const SCOPE_FILE_FINGERPRINTS = createInvocationReadMemoKey<ScopedContentFingerprint>('review-scope-file-fingerprint');

const nativeMapGet = Map.prototype.get;
const nativeMapForEach = Map.prototype.forEach;
const nativeMapIterator = Map.prototype[Symbol.iterator];

const privateCloseoutPreflights = new WeakSet<object>();
const immutableScopeKeys = new WeakMap<object, { repoRoot: string; key: string | null }>();
const immutablePreflightDescriptions = new WeakMap<object, ReturnType<typeof describeProcessInputs>>();

function isOwnedFrozenPreflight(preflight: object): boolean {
    return privateCloseoutPreflights.has(preflight) || isFrozenReviewArtifactProjection(preflight);
}

function scopeInputKey(preflight: Record<string, unknown>, repoRoot: string,
    config?: ResolvedClassificationConfig, staged?: StagedBlobFingerprints): string | null {
    let entries: Array<[string, string]> | null = null;
    if (staged !== undefined) {
        if (types.isProxy(staged) || !types.isMap(staged) || Object.getPrototypeOf(staged) !== Map.prototype
            || Reflect.ownKeys(staged).length > 0
            || Object.getOwnPropertyDescriptor(Map.prototype, 'get')?.value !== nativeMapGet
            || Object.getOwnPropertyDescriptor(Map.prototype, 'forEach')?.value !== nativeMapForEach
            || Object.getOwnPropertyDescriptor(Map.prototype, Symbol.iterator)?.value !== nativeMapIterator) return null;
        entries = [];
        Reflect.apply(nativeMapForEach, staged, [(value: string, key: string) => {
            countNextStepWork('visit:review_scope_key_staged_entry'); entries!.push([key, value]);
        }]);
    }
    const absoluteRoot = path.resolve(repoRoot);
    const reuseEncoding = config === undefined && staged === undefined && isOwnedFrozenPreflight(preflight);
    const retained = reuseEncoding ? immutableScopeKeys.get(preflight) : undefined;
    if (retained?.repoRoot === absoluteRoot) return retained.key;
    const identity = describeProcessInputs([absoluteRoot, preflight, config, entries]);
    countNextStepWork('review_scope_key_characters', identity.text.length);
    const key = identity.opaque ? null : identity.text;
    if (reuseEncoding) immutableScopeKeys.set(preflight, { repoRoot: absoluteRoot, key });
    return key;
}

function readCommonReviewScopeFacts(preflight: Record<string, unknown>, repoRoot: string,
    config?: ResolvedClassificationConfig, staged?: StagedBlobFingerprints): CommonReviewScopeFacts {
    const build = (): CommonReviewScopeFacts => {
        countNextStepWork('derive:review_common_scope_facts');
        const classificationConfig = resolveReviewReuseClassificationConfig(preflight, repoRoot, config);
        const allChangedFiles = Array.isArray(preflight.changed_files)
            ? preflight.changed_files.map(entry => {
                countNextStepWork('visit:review_scope_normalized_file'); return normalizePath(entry);
            }).filter(Boolean) : [];
        const stagedMap = usesStagedContent(preflight) ? staged || readStagedBlobFingerprints(repoRoot, allChangedFiles) : null;
        const docsOnlyChangedFiles: string[] = [], reviewReuseNeutralConfigFiles: string[] = [], reviewReuseNeutralCloseoutFiles: string[] = [];
        for (const file of allChangedFiles) {
            countNextStepWork('visit:review_common_scope_file');
            if (isSafeOrdinaryDocumentationPath(file, classificationConfig) && !isCloseoutEvidencePath(file)) docsOnlyChangedFiles.push(file);
            if (isReviewReuseNeutralWorkflowConfigChange(preflight, repoRoot, file)) reviewReuseNeutralConfigFiles.push(file);
            if (isReviewReuseNeutralCloseoutEvidencePath(file)) reviewReuseNeutralCloseoutFiles.push(file);
        }
        countNextStepWork('visit:review_scope_staged_entry', stagedMap?.size || 0);
        const stagedFingerprints = stagedMap ? Object.fromEntries(stagedMap) : null;
        return { classificationConfig, allChangedFiles, stagedFingerprints, docsOnlyChangedFiles,
            reviewReuseNeutralConfigFiles: reviewReuseNeutralConfigFiles.sort(),
            reviewReuseNeutralCloseoutFiles: reviewReuseNeutralCloseoutFiles.sort() };
    };
    if (!isInvocationReadObservationActive()) return build();
    const key = scopeInputKey(preflight, repoRoot, config, staged);
    return key === null ? build() : memoizeInvocationRead(COMMON_SCOPE_FACTS, key,
        () => cloneFrozenJson(build())).value;
}

// This node is lazy: relevant/test scopes never inspect code-only manual evidence.
function readCodeReviewScopeFacts(preflight: Record<string, unknown>, repoRoot: string,
    common: CommonReviewScopeFacts, options: ScopeFingerprintOptions): CodeReviewScopeFacts {
    const build = (): CodeReviewScopeFacts => {
        countNextStepWork('derive:review_code_scope_facts');
        const testChangedFiles: string[] = [], performanceSupportChangedFiles: string[] = [];
        for (const file of common.allChangedFiles) {
            countNextStepWork('visit:review_code_scope_file');
            if (isTestScopePath(file, common.classificationConfig.test_trigger_regexes, common.classificationConfig.file_roles)) testChangedFiles.push(file);
            if (isNonRuntimePerformanceSupportPath(file, common.classificationConfig)) performanceSupportChangedFiles.push(file);
        }
        countNextStepWork('visit:review_scope_evidence_file', common.allChangedFiles.length);
        const staged = stagedFingerprintLookup(common.stagedFingerprints);
        return { testChangedFiles, performanceSupportChangedFiles,
            reviewReuseNeutralEvidenceFiles: collectReviewReuseNeutralEvidenceFiles(preflight, repoRoot, common.allChangedFiles, staged) };
    };
    if (!isInvocationReadObservationActive()) return build();
    const key = scopeInputKey(preflight, repoRoot, options.classificationConfig, options.stagedBlobFingerprints);
    return key === null ? build() : memoizeInvocationRead(CODE_SCOPE_FACTS, key,
        () => cloneFrozenJson(build())).value;
}

function stagedFingerprintLookup(fingerprints: Record<string, string> | null): Pick<StagedBlobFingerprints, 'get'> | undefined {
    return fingerprints ? { get: file => Object.prototype.hasOwnProperty.call(fingerprints, file) ? fingerprints[file] : undefined } : undefined;
}

interface SelectedScopeContent {
    missingFiles: string[];
    sha256: string | null;
}

function reduceScopeFingerprints(files: readonly string[],
    fingerprintOf: (file: string, index: number) => ScopedContentFingerprint): SelectedScopeContent {
    const missingFiles: string[] = [];
    const entries = files.map((relativePath, index) => {
        const scopedFingerprint = fingerprintOf(relativePath, index);
        if (scopedFingerprint.missing) {
            missingFiles.push(relativePath);
        }
        return `${relativePath}:${scopedFingerprint.fingerprint || 'MISSING'}`;
    });
    return { missingFiles, sha256: stringSha256(entries.join('\n')) };
}

function selectsNonTestFile(files: ReviewScopeFiles, code: CodeReviewScopeFacts,
    options: ScopeFingerprintOptions): (file: string) => boolean {
    const isReviewRelevant = selectsReviewRelevantFile(files);
    const excluded = new Set([
        ...code.testChangedFiles,
        ...(options.excludeNonRuntimePerformanceSupportFiles ? code.performanceSupportChangedFiles : []),
        ...code.reviewReuseNeutralEvidenceFiles
    ]);
    const declared = new Set(options.includeDeclaredDocuments ? files.docsOnlyChangedFiles : []);
    return file => declared.has(file) || (isReviewRelevant(file) && !excluded.has(file));
}

function selectsReviewRelevantFile(files: ReviewScopeFiles): (file: string) => boolean {
    const excluded = new Set([
        ...files.docsOnlyChangedFiles, ...files.reviewReuseNeutralConfigFiles, ...files.reviewReuseNeutralCloseoutFiles
    ]);
    return file => !excluded.has(file);
}

function captureSelectedScopeContent(repoRoot: string, preflight: Record<string, unknown>,
    files: readonly string[], stagedFingerprints: Record<string, string> | null): SelectedScopeContent {
    const staged = stagedFingerprintLookup(stagedFingerprints);
    const fingerprints = files.map(file => {
        countNextStepWork('visit:review_selected_scope_file');
        if (!isInvocationReadObservationActive()) return getScopedContentFingerprint(repoRoot, preflight, file, staged);
        const key = JSON.stringify([path.resolve(repoRoot), getDetectionSource(preflight), file, staged?.get(file) || null]);
        return memoizeInvocationRead(SCOPE_FILE_FINGERPRINTS, key, () => {
            countNextStepWork('derive:review_scope_file_fingerprint');
            return cloneFrozenJson(getScopedContentFingerprint(repoRoot, preflight, file, staged));
        }).value;
    });
    return reduceScopeFingerprints(files, (_file, index) => {
        countNextStepWork('visit:review_scope_fingerprint_reduction');
        return fingerprints[index];
    });
}

function computeCodeReviewScopeFingerprintInternal(preflight: Record<string, unknown>, repoRoot: string,
    options: ScopeFingerprintOptions = {}): CodeReviewScopeFingerprint {
    if (!isInvocationReadObservationActive()) return computeNativeCodeReviewScopeFingerprint(preflight, repoRoot, options);
    const inputs = scopeInputKey(preflight, repoRoot, options.classificationConfig, options.stagedBlobFingerprints);
    if (inputs === null) return computeNativeCodeReviewScopeFingerprint(preflight, repoRoot, options);
    const key = inputs + ':' + String(!!options.excludeNonRuntimePerformanceSupportFiles) + ':' + String(!!options.includeDeclaredDocuments);
    return cloneJson(memoizeInvocationRead(CODE_SCOPE_PROJECTIONS, key,
        () => cloneFrozenJson(deriveCodeReviewScopeFingerprint(preflight, repoRoot, options))).value);
}

function deriveCodeReviewScopeFingerprint(
    preflight: Record<string, unknown>,
    repoRoot: string,
    options: ScopeFingerprintOptions = {}
): CodeReviewScopeFingerprint {
    countNextStepWork('derive:review_code_scope_projection');
    const common = readCommonReviewScopeFacts(preflight, repoRoot, options.classificationConfig, options.stagedBlobFingerprints);
    const code = readCodeReviewScopeFacts(preflight, repoRoot, common, options);
    const isNonTest = selectsNonTestFile(common, code, options);
    const sortedNonTestFiles = common.allChangedFiles
        .filter((file) => (countNextStepWork('visit:review_code_scope_selection'), isNonTest(file))).sort();
    const content = captureSelectedScopeContent(repoRoot, preflight, sortedNonTestFiles, common.stagedFingerprints);
    return projectCodeReviewScopeFingerprint(common, code, sortedNonTestFiles, content);
}

function projectCodeReviewScopeFingerprint(files: ReviewScopeFiles, code: CodeReviewScopeFacts,
    sortedNonTestFiles: string[], content: SelectedScopeContent): CodeReviewScopeFingerprint {
    const { allChangedFiles, docsOnlyChangedFiles, reviewReuseNeutralConfigFiles, reviewReuseNeutralCloseoutFiles } = files;
    const { testChangedFiles, performanceSupportChangedFiles, reviewReuseNeutralEvidenceFiles } = code;
    return {
        all_changed_files: allChangedFiles,
        non_test_changed_files: sortedNonTestFiles,
        docs_only_changed_files: [...docsOnlyChangedFiles].sort(),
        performance_support_changed_files: [...performanceSupportChangedFiles].sort(),
        review_reuse_neutral_config_files: reviewReuseNeutralConfigFiles,
        review_reuse_neutral_evidence_files: reviewReuseNeutralEvidenceFiles,
        review_reuse_neutral_closeout_files: reviewReuseNeutralCloseoutFiles,
        missing_non_test_files: content.missingFiles,
        code_scope_sha256: content.sha256,
        test_only: sortedNonTestFiles.length === 0 && testChangedFiles.length === allChangedFiles.length,
        docs_only: sortedNonTestFiles.length === 0 && docsOnlyChangedFiles.length === allChangedFiles.length,
        documentation_review: docsOnlyChangedFiles.length > 0 && allChangedFiles.every((file) =>
            !isCloseoutEvidencePath(file) && (docsOnlyChangedFiles.includes(file) || testChangedFiles.includes(file)))
    };
}

export function computeCodeReviewScopeFingerprint(
    preflight: Record<string, unknown>,
    repoRoot: string
): CodeReviewScopeFingerprint {
    return computeCodeReviewScopeFingerprintInternal(preflight, repoRoot);
}

export function computeReviewReuseCodeScopeFingerprint(
    reviewType: string,
    preflight: Record<string, unknown>,
    repoRoot: string,
    classificationConfig?: ResolvedClassificationConfig,
    stagedBlobFingerprints?: StagedBlobFingerprints
): CodeReviewScopeFingerprint {
    const normalizedReviewType = String(reviewType || '').trim().toLowerCase();
    const declared = toRecord(preflight.task_required_review_declaration).applied_reviews;
    const scopeOptions = {
        includeDeclaredDocuments: Array.isArray(declared) && declared.includes(normalizedReviewType),
        excludeNonRuntimePerformanceSupportFiles: normalizedReviewType === 'code',
        classificationConfig,
        stagedBlobFingerprints
    };
    const scope = computeCodeReviewScopeFingerprintInternal(preflight, repoRoot, scopeOptions);
    const reviewPreflight = resolveReviewPreflightWithoutCloseout(preflight);
    const reviewScope = reviewPreflight.changed_files.length === scope.all_changed_files.length
        ? scope
        : computeCodeReviewScopeFingerprintInternal(reviewPreflight, repoRoot, scopeOptions);
    if (!reviewScope.test_only || reviewScope.all_changed_files.length === 0) {
        return scope;
    }
    // A test-only lane must bind the same test bytes assigned by its coverage contract.
    return {
        ...reviewScope,
        code_scope_sha256: computeReviewRelevantScopeFingerprint(
            reviewPreflight, repoRoot, classificationConfig, stagedBlobFingerprints
        ).review_scope_sha256
    };
}

function resolveReviewPreflightWithoutCloseout(preflight: Record<string, unknown>): Record<string, unknown> & { changed_files: string[] } {
    const build = () => {
        countNextStepWork('derive:review_without_closeout_scope');
        const changedFiles = Array.isArray(preflight.changed_files)
            ? preflight.changed_files.map(entry => {
                countNextStepWork('visit:review_without_closeout_file'); return normalizePath(entry);
            }).filter(file => file && !isCloseoutEvidencePath(file)) : [];
        return { ...preflight, changed_files: changedFiles };
    };
    if (!isInvocationReadObservationActive()) return build();
    const reuseEncoding = isOwnedFrozenPreflight(preflight);
    let identity = reuseEncoding ? immutablePreflightDescriptions.get(preflight) : undefined;
    if (!identity) {
        identity = describeProcessInputs(preflight);
        countNextStepWork('review_scope_key_characters', identity.text.length);
        if (reuseEncoding) immutablePreflightDescriptions.set(preflight, identity);
    }
    if (identity.opaque) return build();
    return memoizeInvocationRead(WITHOUT_CLOSEOUT_SCOPE, identity.text, () => {
        const projection = cloneFrozenJson(build());
        privateCloseoutPreflights.add(projection);
        return projection;
    }).value;
}

export function computeReviewRelevantScopeWithoutCloseout(
    preflight: Record<string, unknown>,
    repoRoot: string,
    classificationConfig?: ResolvedClassificationConfig,
    stagedBlobFingerprints?: StagedBlobFingerprints
): ReviewRelevantScopeFingerprint {
    return computeReviewRelevantScopeFingerprint(
        resolveReviewPreflightWithoutCloseout(preflight), repoRoot, classificationConfig, stagedBlobFingerprints
    );
}

export function computeReviewRelevantScopeFingerprint(preflight: Record<string, unknown>, repoRoot: string,
    classificationConfig?: ResolvedClassificationConfig, stagedBlobFingerprints?: StagedBlobFingerprints): ReviewRelevantScopeFingerprint {
    if (!isInvocationReadObservationActive()) return computeNativeReviewRelevantScopeFingerprint(preflight, repoRoot, classificationConfig, stagedBlobFingerprints);
    const key = scopeInputKey(preflight, repoRoot, classificationConfig, stagedBlobFingerprints);
    if (key === null) return computeNativeReviewRelevantScopeFingerprint(preflight, repoRoot, classificationConfig, stagedBlobFingerprints);
    return cloneJson(memoizeInvocationRead(RELEVANT_SCOPE_PROJECTIONS, key,
        () => cloneFrozenJson(deriveReviewRelevantScopeFingerprint(preflight, repoRoot, classificationConfig, stagedBlobFingerprints))).value);
}

function deriveReviewRelevantScopeFingerprint(
    preflight: Record<string, unknown>,
    repoRoot: string,
    classificationConfig?: ResolvedClassificationConfig,
    stagedBlobFingerprints?: StagedBlobFingerprints
): ReviewRelevantScopeFingerprint {
    countNextStepWork('derive:review_relevant_scope_projection');
    const common = readCommonReviewScopeFacts(preflight, repoRoot, classificationConfig, stagedBlobFingerprints);
    const isReviewRelevant = selectsReviewRelevantFile(common);
    const sortedReviewRelevantFiles = common.allChangedFiles
        .filter((file) => (countNextStepWork('visit:review_relevant_scope_selection'), isReviewRelevant(file))).sort();
    const content = captureSelectedScopeContent(repoRoot, preflight, sortedReviewRelevantFiles, common.stagedFingerprints);
    return projectReviewRelevantScopeFingerprint(common, sortedReviewRelevantFiles, content);
}

function projectReviewRelevantScopeFingerprint(files: ReviewScopeFiles, sortedReviewRelevantFiles: string[],
    content: SelectedScopeContent): ReviewRelevantScopeFingerprint {
    const { classificationConfig, allChangedFiles, docsOnlyChangedFiles, reviewReuseNeutralConfigFiles, reviewReuseNeutralCloseoutFiles } = files;
    return {
        all_changed_files: allChangedFiles,
        review_relevant_changed_files: sortedReviewRelevantFiles,
        docs_only_changed_files: [...docsOnlyChangedFiles].sort(),
        review_reuse_neutral_config_files: reviewReuseNeutralConfigFiles,
        review_reuse_neutral_evidence_files: [],
        review_reuse_neutral_closeout_files: reviewReuseNeutralCloseoutFiles,
        missing_review_relevant_files: content.missingFiles,
        review_scope_sha256: content.sha256,
        docs_only: sortedReviewRelevantFiles.length === 0 && docsOnlyChangedFiles.length === allChangedFiles.length,
        documentation_review: docsOnlyChangedFiles.length > 0 && allChangedFiles.every((file) =>
            !isCloseoutEvidencePath(file) && (docsOnlyChangedFiles.includes(file) || isTestScopePath(file,
                classificationConfig.test_trigger_regexes, classificationConfig.file_roles)))
    };
}
