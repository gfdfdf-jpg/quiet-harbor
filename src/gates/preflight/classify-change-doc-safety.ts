import {
    DOCUMENT_EXTENSION,
    collectOrdinaryDocPathMatches,
    matchOrdinaryDocPathPattern,
    type OrdinaryDocPathMatch
} from '../../core/ordinary-doc-paths';
import { matchAnyRegex } from '../../gate-runtime/text-utils';
import { normalizePath, testPathPrefix } from '../shared/helpers';
import { declaredFileRole, isTestScopePath, type FileRoleBindings } from '../../core/file-role-bindings';
import { TXT_DOCUMENT_PATH_REGEX } from '../../policy/default-path-regexes';
import {
    matchesConfiguredRoot,
    type ResolvedClassificationConfig
} from './classify-change-config';

/** Dependency lists that are never ordinary documents, also where no dependency pattern names them. */
export const REQUIREMENTS_FILE_PATTERN = /(?:^|\/)requirements[^/]*\.txt$|(?:^|\/)requirements\/.*\.txt$/iu;

const DOC_LIKE_REGEXES = [
    DOCUMENT_EXTENSION.source,
    TXT_DOCUMENT_PATH_REGEX,
    '(^|/)(README|CHANGELOG|LICENSE|CONTRIBUTING|SECURITY|NOTICE|TRADEMARKS|CODEOWNERS)$'
];

const CONFIG_LIKE_REGEXES = [
    '\\.(json|ya?ml|toml|ini|cfg|conf|env|properties|xml)$',
    '(^|/)\\.editorconfig$',
    '(^|/)tsconfig',
    '(^|/)jest\\.config',
    '(^|/)vitest\\.config',
    '(^|/)eslint',
    '(^|/)prettier',
    '(^|/)\\.github/workflows/',
    '(^|/)Dockerfile',
    '(^|/)docker-compose'
];

const AUDIT_ONLY_REGEXES = [
    '(^|/)TASK\\.md$',
    '(^|/)garda-agent-orchestrator/runtime/',
    '(^|/)\\.agents/',
    '(^|/)garda-agent-orchestrator/live/docs/agent-rules/',
    '(^|/)garda-agent-orchestrator/live/config/',
    '(^|/)garda-agent-orchestrator/live/docs/changes/'
];

// Pre-compiled regex arrays to avoid recompilation per file.
const DOC_LIKE_COMPILED = DOC_LIKE_REGEXES.map((p) => new RegExp(p, 'i'));
const CONFIG_LIKE_COMPILED = CONFIG_LIKE_REGEXES.map((p) => new RegExp(p, 'i'));
const AUDIT_ONLY_COMPILED = AUDIT_ONLY_REGEXES.map((p) => new RegExp(p, 'i'));

export function isExecutableMdxPath(filePath: string, config: Pick<SafeOrdinaryDocumentationPathConfig, 'runtime_roots'>): boolean {
    return /\.mdx$/iu.test(filePath)
        && (!/(?:^|\/)(?:docs?|documentation)\//iu.test(filePath)
            || matchesConfiguredRoot(filePath, config.runtime_roots, { allowNestedRoot: true }));
}

function testPrecompiled(value: string, patterns: RegExp[]): boolean {
    return patterns.some((re) => re.test(value));
}

export interface SafeOrdinaryDocumentationPathConfig {
    file_roles?: FileRoleBindings;
    code_like_regexes: string[];
    runtime_roots: string[];
    protected_control_plane_roots: string[];
    ordinary_doc_paths: string[];
    sql_or_migration_regexes?: string[];
    db_trigger_regexes?: string[];
    security_trigger_regexes?: string[];
    api_trigger_regexes?: string[];
    dependency_trigger_regexes?: string[];
}

export function isOrdinaryOrchestratorCacheMaintenancePath(pathValue: string): boolean {
    const normalizedPath = normalizePath(pathValue).replace(/^garda-agent-orchestrator\//, '');
    return normalizedPath === 'src/gates/workspace/workspace-snapshot-cache.ts'
        || normalizedPath === 'src/gates/protected-control-plane/protected-hash-cache.ts';
}

export function isDocumentationLikePath(pathValue: string, ordinaryDocPaths: string[] = []): boolean {
    const normalizedPath = normalizePath(pathValue);
    if (testPrecompiled(normalizedPath, DOC_LIKE_COMPILED)) {
        return true;
    }
    const filename = normalizedPath.split('/').pop() || '';
    if (!filename || (filename.includes('.') && !/\.txt$/iu.test(filename))) {
        return false;
    }
    // Unfamiliar extensionless and txt documents require an exact opt-in, never a directory glob.
    const exactPattern = matchOrdinaryDocPathPattern(
        normalizedPath,
        ordinaryDocPaths.filter((pattern) => !/[*?]/u.test(pattern))
    );
    return exactPattern !== null && !/[*?]/u.test(exactPattern);
}

export function isConfigLikePath(pathValue: string): boolean {
    return testPrecompiled(normalizePath(pathValue), CONFIG_LIKE_COMPILED);
}

export function isAuditOnlyPath(pathValue: string): boolean {
    return testPrecompiled(normalizePath(pathValue), AUDIT_ONLY_COMPILED);
}

export function isRuntimeCodeLikePath(pathValue: string, codeLikeRegexes: string[], runtimeRoots: string[]): boolean {
    const normalizedPath = normalizePath(pathValue);
    return matchAnyRegex(normalizedPath, codeLikeRegexes, {
        skipInvalidRegex: true,
        caseInsensitive: true
    }) && matchesConfiguredRoot(normalizedPath, runtimeRoots, { allowNestedRoot: true });
}

export function isProtectedControlPlaneDocumentationSurfacePath(
    pathValue: string,
    config: SafeOrdinaryDocumentationPathConfig
): boolean {
    const normalizedPath = normalizePath(pathValue);
    const isDocsSurface = normalizedPath.startsWith('docs/')
        || normalizedPath.includes('/docs/');
    return isDocsSurface
        && !declaredFileRole(normalizedPath, config.file_roles)
        && !isExecutableMdxPath(normalizedPath, config)
        && isDocumentationLikePath(normalizedPath, config.ordinary_doc_paths)
        && !isRuntimeCodeLikePath(normalizedPath, config.code_like_regexes, config.runtime_roots)
        && !isConfigLikePath(normalizedPath)
        && !matchesSensitiveOrdinaryDocTrigger(normalizedPath, config);
}

export function isSecuritySensitiveDocumentationScopePath(
    pathValue: string,
    config: SafeOrdinaryDocumentationPathConfig
): boolean {
    const normalizedPath = normalizePath(pathValue);
    return isDocumentationLikePath(normalizedPath, config.ordinary_doc_paths)
        && !declaredFileRole(normalizedPath, config.file_roles)
        && !isExecutableMdxPath(normalizedPath, config)
        && !isRuntimeCodeLikePath(normalizedPath, config.code_like_regexes, config.runtime_roots)
        && !isAuditOnlyPath(normalizedPath)
        && !testPathPrefix(normalizedPath, config.protected_control_plane_roots)
        && !isConfigLikePath(normalizedPath)
        && matchAnyRegex(normalizedPath, config.security_trigger_regexes || [], {
            skipInvalidRegex: true,
            caseInsensitive: true
        });
}

function matchesSensitiveOrdinaryDocTrigger(
    filePath: string,
    config: SafeOrdinaryDocumentationPathConfig
): boolean {
    const triggerRegexes = [
        ...(config.sql_or_migration_regexes || []),
        ...(config.db_trigger_regexes || []),
        ...(config.security_trigger_regexes || []),
        ...(config.api_trigger_regexes || []),
        ...(config.dependency_trigger_regexes || [])
    ];
    if (triggerRegexes.length === 0) {
        return false;
    }
    return matchAnyRegex(filePath, triggerRegexes, {
        skipInvalidRegex: true,
        caseInsensitive: true
    });
}

export function isSafeOrdinaryDocumentationPath(
    filePath: string,
    config: SafeOrdinaryDocumentationPathConfig
): boolean {
    const normalizedPath = normalizePath(filePath);
    if (isProjectInstructionPath(normalizedPath)
        || REQUIREMENTS_FILE_PATTERN.test(normalizedPath)
        || declaredFileRole(normalizedPath, config.file_roles)
        || isAuditOnlyPath(normalizedPath)
        || testPathPrefix(normalizedPath, config.protected_control_plane_roots)) return false;
    // The role of a document wins over incidental directory names (auth/, schema/, infra/).
    // An executable input must be explicitly classified as source or test.
    if (DOCUMENT_EXTENSION.test(normalizedPath)
        || /(?:^|\/)(?:README|LICENSE|CHANGELOG)$/iu.test(normalizedPath)) return true;
    return !isRuntimeCodeLikePath(normalizedPath, config.code_like_regexes, config.runtime_roots)
        && !isConfigLikePath(normalizedPath)
        && !matchesSensitiveOrdinaryDocTrigger(normalizedPath, config)
        && isDocumentationLikePath(normalizedPath, config.ordinary_doc_paths);
}

/** Git exposes only the destination. Keep the removed source or test in mixed review coverage. */
export function withDocumentRenameRoles(config: ResolvedClassificationConfig, changes: unknown): ResolvedClassificationConfig {
    if (!Array.isArray(changes)) return config;
    let roles: Record<string, 'test' | 'source'> | undefined;
    for (const change of changes) {
        const { path: file, previous_path: previous } = change ?? {};
        if (typeof previous !== 'string' || !previous || typeof file !== 'string'
            || !isSafeOrdinaryDocumentationPath(file, config) || isSafeOrdinaryDocumentationPath(previous, config)) continue;
        roles ??= { ...config.file_roles };
        roles[file] = isTestScopePath(previous, config.test_trigger_regexes, config.file_roles) ? 'test' : 'source';
    }
    return roles ? { ...config, file_roles: roles } : config;
}

export function isProjectInstructionPath(filePath: string): boolean {
    return /(?:^|\/)(?:AGENTS|CLAUDE)\.md$|(?:^|\/)docs\/agent-rules\//iu.test(normalizePath(filePath));
}

export function getSafeOrdinaryDocPathMatches(
    normalizedFiles: string[],
    classificationConfig: ResolvedClassificationConfig
): OrdinaryDocPathMatch[] {
    const candidateFiles = normalizedFiles.filter((filePath) =>
        isSafeOrdinaryDocumentationPath(filePath, classificationConfig));
    return collectOrdinaryDocPathMatches(
        candidateFiles,
        classificationConfig.ordinary_doc_paths
    );
}
