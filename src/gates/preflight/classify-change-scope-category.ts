import { matchAnyRegex } from '../../gate-runtime/text-utils';
import { testPathPrefix } from '../shared/helpers';
import { declaredFileRole, isNamedTestScript, isReviewTestScopePath, type FileRoleBindings } from '../../core/file-role-bindings';
import { matchesConfiguredRoot, type ResolvedClassificationConfig } from './classify-change-config';
import {
    isAuditOnlyPath,
    isConfigLikePath,
    isProtectedControlPlaneDocumentationSurfacePath,
    isRuntimeCodeLikePath,
    isSafeOrdinaryDocumentationPath,
    isSecuritySensitiveDocumentationScopePath
} from './classify-change-doc-safety';

export type ScopeCategory = 'code' | 'docs-only' | 'test-only' | 'config-only' | 'audit-only' | 'mixed' | 'empty';

/** Ordinary documentation may accompany a test-only scope, other documentation may not. */
type FileScope = 'code' | 'doc' | 'ordinaryDoc' | 'test' | 'config' | 'audit';

interface ScopeCategoryOptions {
    fileRoles?: FileRoleBindings;
    declaredTestPaths?: readonly string[];
    ordinaryDocPaths?: string[];
    protectedControlPlaneRoots?: string[];
    testTriggerRegexes?: string[];
    sqlOrMigrationRegexes?: string[];
    dbTriggerRegexes?: string[];
    securityTriggerRegexes?: string[];
    apiTriggerRegexes?: string[];
    dependencyTriggerRegexes?: string[];
}

/** Task roles can add tests, but cannot erase positively classified product code. */
export function isClassifiedProductCodePath(file: string, config: ResolvedClassificationConfig): boolean {
    return isClassifiedProductCodeScopePath(file, config.code_like_regexes, config.runtime_roots,
        scopeCategoryOptions(config));
}

/** A singleton must be a test on its own, without the ordinary-docs allowance for a combined scope. */
export function isClassifiedTestPath(file: string, config: ResolvedClassificationConfig): boolean {
    return classifyFile(file, config.code_like_regexes, config.runtime_roots, scopeCategoryOptions(config)) === 'test';
}

/** The changed files that this classifier counts as code; without them the change needs no code review. */
export function listCodeScopePaths(
    files: readonly string[], config: ResolvedClassificationConfig, declaredTestPaths: readonly string[] = []
): string[] {
    const options = { ...scopeCategoryOptions(config), declaredTestPaths };
    return files.filter(file => classifyFile(file, config.code_like_regexes, config.runtime_roots, options) === 'code');
}

/** Classifies scopes under one configuration, with the test paths a task or project declared. */
export function createScopeCategorizer(config: ResolvedClassificationConfig, declaredTestPaths: readonly string[] | undefined) {
    const options = { ...scopeCategoryOptions(config), declaredTestPaths };
    return (files: string[]) => classifyScopeCategory(files, config.code_like_regexes, config.runtime_roots, options);
}

function scopeCategoryOptions(config: ResolvedClassificationConfig): ScopeCategoryOptions {
    return {
        fileRoles: config.file_roles, testTriggerRegexes: config.test_trigger_regexes,
        ordinaryDocPaths: config.ordinary_doc_paths, protectedControlPlaneRoots: config.protected_control_plane_roots,
        sqlOrMigrationRegexes: config.sql_or_migration_regexes, dbTriggerRegexes: config.db_trigger_regexes,
        securityTriggerRegexes: config.security_trigger_regexes, apiTriggerRegexes: config.api_trigger_regexes,
        dependencyTriggerRegexes: config.dependency_trigger_regexes
    };
}

function isClassifiedProductCodeScopePath(file: string, codeLikeRegexes: string[], runtimeRoots: string[],
    options: ScopeCategoryOptions): boolean {
    if (declaredFileRole(file, options.fileRoles) === 'source') return true;
    if (isNamedTestScript(file) && !testPathPrefix(file, options.protectedControlPlaneRoots || [])) return false;
    const recognized = matchAnyRegex(file, codeLikeRegexes, { skipInvalidRegex: true, caseInsensitive: true })
        || matchesConfiguredRoot(file, runtimeRoots, { allowNestedRoot: true });
    return recognized && classifyFile(file, codeLikeRegexes, runtimeRoots, { ...options, declaredTestPaths: [] }) === 'code';
}

/** The scope one changed file belongs to. The first matching rule decides. */
function classifyFile(file: string, codeLikeRegexes: string[], runtimeRoots: string[], options: ScopeCategoryOptions): FileScope {
    const declaredRole = declaredFileRole(file, options.fileRoles);
    if (declaredRole === 'source') return 'code';
    const isCode = isRuntimeCodeLikePath(file, codeLikeRegexes, runtimeRoots);
    const isDeclaredTest = options.declaredTestPaths?.includes(file);
    // Compare with the classifier before adding a task-local test role. Unknown
    // test formats outside recognized product scope still use the generic path.
    if (isDeclaredTest && isClassifiedProductCodeScopePath(file, codeLikeRegexes, runtimeRoots, options)) return 'code';
    const isTest = isReviewTestScopePath(file, options.testTriggerRegexes || []);
    const isProtectedControlPlane = testPathPrefix(file, options.protectedControlPlaneRoots || []);
    if (isCode && isProtectedControlPlane) return 'code';
    const pathConfig = {
        code_like_regexes: codeLikeRegexes,
        runtime_roots: runtimeRoots,
        protected_control_plane_roots: options.protectedControlPlaneRoots || [],
        ordinary_doc_paths: options.ordinaryDocPaths || [],
        sql_or_migration_regexes: options.sqlOrMigrationRegexes || [],
        db_trigger_regexes: options.dbTriggerRegexes || [],
        security_trigger_regexes: options.securityTriggerRegexes || [],
        api_trigger_regexes: options.apiTriggerRegexes || [],
        dependency_trigger_regexes: options.dependencyTriggerRegexes || []
    };
    // A declared test role does not take a protected document out of the documentation.
    if (isProtectedControlPlane && isProtectedControlPlaneDocumentationSurfacePath(file, pathConfig)) return 'doc';
    if (isProtectedControlPlane || isAuditOnlyPath(file)) return 'audit';
    if (declaredRole === 'test' || isDeclaredTest) return 'test';
    if (isSafeOrdinaryDocumentationPath(file, { ...pathConfig, file_roles: options.fileRoles })) return 'ordinaryDoc';
    if (isConfigLikePath(file)) return 'config';
    if (isSecuritySensitiveDocumentationScopePath(file, pathConfig)) return 'doc';
    // Unknown files default to code for safety.
    return isTest ? 'test' : 'code';
}

function decideScopeCategory(counts: Record<FileScope, number>, total: number): { category: ScopeCategory; reasons: string[] } {
    const { code, ordinaryDoc, test, config, audit } = counts;
    const docs = counts.doc + ordinaryDoc;
    if (code > 0) {
        return docs > 0 || test > 0 || config > 0 || audit > 0
            ? { category: 'mixed', reasons: [`code=${code}`, `docs=${docs}`, `tests=${test}`, `config=${config}`, `audit=${audit}`] }
            : { category: 'code', reasons: [`code_files=${code}`] };
    }
    if (audit === total) return { category: 'audit-only', reasons: [`audit_only_files=${audit}`] };
    if (docs === total) return { category: 'docs-only', reasons: [`doc_only_files=${docs}`] };
    const reasons: string[] = [];
    if (test > 0 && test + ordinaryDoc === total) {
        reasons.push(`test_only_files=${test}`);
        if (ordinaryDoc > 0) reasons.push(`ordinary_doc_files=${ordinaryDoc}`);
        return { category: 'test-only', reasons };
    }
    if (config === total) return { category: 'config-only', reasons: [`config_only_files=${config}`] };

    // Mix of non-code categories (e.g., docs + config)
    if (docs > 0) reasons.push(`docs=${docs}`);
    if (test > 0) reasons.push(`tests=${test}`);
    if (config > 0) reasons.push(`config=${config}`);
    if (audit > 0) reasons.push(`audit=${audit}`);
    return { category: 'mixed', reasons: [...reasons, 'mixed_non_code'] };
}

/**
 * Classify the scope category from changed files.
 *
 * Categories:
 * - `code`: at least one code-like file under runtime roots
 * - `docs-only`: all files match documentation patterns
 * - `test-only`: test-scope files, optionally accompanied by safe ordinary documentation
 * - `config-only`: all files match config/infra patterns (no code)
 * - `audit-only`: all files are orchestrator control-plane artifacts
 * - `mixed`: files from more than one category
 * - `empty`: no changed files
 */
export function classifyScopeCategory(
    normalizedFiles: string[],
    codeLikeRegexes: string[],
    runtimeRoots: string[],
    options: ScopeCategoryOptions = {}
): { category: ScopeCategory; reasons: string[] } {
    if (normalizedFiles.length === 0) {
        return { category: 'empty', reasons: ['no_changed_files'] };
    }

    const counts: Record<FileScope, number> = { code: 0, doc: 0, ordinaryDoc: 0, test: 0, config: 0, audit: 0 };
    for (const file of normalizedFiles) {
        counts[classifyFile(file, codeLikeRegexes, runtimeRoots, options)]++;
    }
    return decideScopeCategory(counts, normalizedFiles.length);
}
