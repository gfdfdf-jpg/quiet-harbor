import type { OrdinaryDocPathMatch } from '../../core/ordinary-doc-paths';
import { declaredFileRole } from '../../core/file-role-bindings';
import { DEFAULT_API_DATA_SHAPE_REGEX, DEFAULT_API_ROUTE_REGEX, DEFAULT_REFACTOR_PATH_REGEXES } from '../../policy/default-path-regexes';
import { testPathPrefix } from '../shared/helpers';
import { matchesConfiguredRoot, type ResolvedClassificationConfig } from './classify-change-config';
import {
    getSafeOrdinaryDocPathMatches,
    isOrdinaryOrchestratorCacheMaintenancePath,
    isProtectedControlPlaneDocumentationSurfacePath
} from './classify-change-doc-safety';
import {
    detectDatabaseTriggers,
    detectSecurityChangedFiles,
    isDocumentationOnlyPath,
    type DatabaseTriggers
} from './classify-change-domain-paths';
import { hasPerformanceSensitiveCacheIntent } from './classify-change-intent';

export interface PathDetectionCallbacks {
    testMatch(pathValue: string, regexes: string[]): boolean;
    isTestFile(pathValue: string): boolean;
    hasIndependentTestEvidence(pathValue: string): boolean;
}

export interface PathDetectionInput {
    normalizedFiles: string[];
    changedLinesByFile?: ReadonlyMap<string, readonly string[]>;
    previousPathsByFile?: ReadonlyMap<string, string>;
    newFiles?: ReadonlySet<string>;
    repoRoot?: string;
    taskIntents: readonly string[];
    classificationConfig: ResolvedClassificationConfig;
    callbacks: PathDetectionCallbacks;
}

interface PerformancePathTriggers {
    performancePathTriggeredFiles: string[];
    ordinaryCacheMaintenanceFiles: string[];
    performanceCacheIntent: boolean;
    performanceCacheSuppressedFiles: string[];
    performancePathTriggered: boolean;
}

interface ApiPathTriggers {
    apiTriggeredFiles: string[];
    apiContentFiles: string[];
    apiTestFiles: string[];
    apiTriggered: boolean;
    /** A match other than a data-shape name, for the size rule of the performance lane. */
    apiHandlingTriggered: boolean;
}

export interface PathDetectionResult extends DatabaseTriggers, PerformancePathTriggers, ApiPathTriggers {
    runtimeChanged: boolean;
    runtimeCodeChanged: boolean;
    protectedControlPlaneFiles: string[];
    protectedControlPlaneChanged: boolean;
    protectedControlPlaneDocsOnly: boolean;
    securityTriggered: boolean;
    securityChangedFiles: string[];
    dependencyTriggered: boolean;
    infraTriggered: boolean;
    refactorPathTriggeredFiles: string[];
    ordinaryDocPathMatches: OrdinaryDocPathMatch[];
    ordinaryDocPathMatchedFiles: string[];
    safeOrdinaryDocFiles: string[];
    testOrdinaryDocSuppressedFiles: string[];
    testTriggered: boolean;
    sqlOrMigrationCount: number;
    onlySqlOrMigration: boolean;
    codeLikeCount: number;
    runtimeCodeLikeCount: number;
    allUnderFastRoots: boolean;
    allFastAllowedTypes: boolean;
    hasFastSensitiveMatch: boolean;
}

/** New files and ordinary documentation answer only to a project's own refactor patterns; test files never do. */
function detectRefactorPathFiles(
    { normalizedFiles, newFiles, classificationConfig: config }: Pick<PathDetectionInput, 'normalizedFiles' | 'newFiles' | 'classificationConfig'>,
    testMatch: PathDetectionCallbacks['testMatch']
): string[] {
    const customRefactorPatterns = config.refactor_trigger_regexes.filter(pattern =>
        !DEFAULT_REFACTOR_PATH_REGEXES.includes(pattern));
    return normalizedFiles.filter(file => (
        testMatch(file, newFiles?.has(file) || (isDocumentationOnlyPath(file, config) && !declaredFileRole(file, config.file_roles)
            && /\.(?:mdx?|rst|adoc|asciidoc|textile)$/iu.test(file))
            ? customRefactorPatterns : config.refactor_trigger_regexes)
        && !testMatch(file, config.test_trigger_regexes)
    ));
}

// An explicit route with a literal path is still an API change in an ordinary source file.
const ROUTE_REGISTRATION = /^[+-]?\s*@?(?:app|router|server|fastify)\.(?:get|post|put|delete|patch|head|options|all|route)\s*\(\s*['"]\//u;

/** A test named after an API changes no contract, so only the other matching files need the api lane. */
function detectApiPathTriggers(
    { normalizedFiles, changedLinesByFile, classificationConfig: config, callbacks }: PathDetectionInput
): ApiPathTriggers {
    const { testMatch, isTestFile } = callbacks;
    const apiTriggeredFiles = normalizedFiles.filter(file => testMatch(file, config.api_trigger_regexes));
    const apiTestFiles = new Set(apiTriggeredFiles.filter(file => testMatch(file, config.test_trigger_regexes) && isTestFile(file)));
    const contractFiles = apiTriggeredFiles.filter(file => !apiTestFiles.has(file));
    const apiContentFiles = config.api_trigger_regexes.includes(DEFAULT_API_ROUTE_REGEX)
        ? normalizedFiles.filter(file => changedLinesByFile?.get(file)?.some(line => ROUTE_REGISTRATION.test(line))
            && testMatch(file, config.code_like_regexes) && !isTestFile(file) && !isDocumentationOnlyPath(file, config))
        : [];
    const handlingRegexes = config.api_trigger_regexes.filter(pattern => pattern !== DEFAULT_API_DATA_SHAPE_REGEX);
    return {
        apiTriggeredFiles,
        apiTestFiles: [...apiTestFiles],
        apiContentFiles,
        apiTriggered: contractFiles.length > 0 || apiContentFiles.length > 0,
        apiHandlingTriggered: apiContentFiles.length > 0 || contractFiles.some(file => testMatch(file, handlingRegexes))
    };
}

/** Maintenance of the orchestrator's own caches needs the performance lane only when the task wording asks for it. */
function detectPerformancePathTriggers(
    normalizedFiles: string[], performanceRegexes: string[], taskIntents: readonly string[], testMatch: PathDetectionCallbacks['testMatch']
): PerformancePathTriggers {
    const performancePathMatchedFiles = normalizedFiles.filter(file => testMatch(file, performanceRegexes));
    const ordinaryCacheMaintenanceFiles = performancePathMatchedFiles.filter(isOrdinaryOrchestratorCacheMaintenancePath);
    const performanceCacheIntent = ordinaryCacheMaintenanceFiles.length > 0
        && taskIntents.some(hasPerformanceSensitiveCacheIntent);
    const performancePathTriggeredFiles = performancePathMatchedFiles.filter(file => (
        !isOrdinaryOrchestratorCacheMaintenancePath(file) || performanceCacheIntent
    ));
    return {
        performancePathTriggeredFiles,
        ordinaryCacheMaintenanceFiles,
        performanceCacheIntent,
        performanceCacheSuppressedFiles: performanceCacheIntent ? [] : ordinaryCacheMaintenanceFiles,
        performancePathTriggered: performancePathTriggeredFiles.length > 0
    };
}

export function detectPathTriggers(input: PathDetectionInput): PathDetectionResult {
    const { normalizedFiles, classificationConfig, callbacks } = input;
    const { testMatch } = callbacks;
    const sqlOrMigration = classificationConfig.sql_or_migration_regexes;
    const codeLike = classificationConfig.code_like_regexes;
    const isUnderRuntimeRoot = (p: string) => matchesConfiguredRoot(p, classificationConfig.runtime_roots, { allowNestedRoot: true });

    const runtimeChanged = normalizedFiles.some(isUnderRuntimeRoot);
    const runtimeCodeChanged = normalizedFiles.some((p: string) => isUnderRuntimeRoot(p)
        && testMatch(p, codeLike) && !callbacks.isTestFile(p));

    const protectedControlPlaneFiles = normalizedFiles.filter((p: string) => testPathPrefix(p, classificationConfig.protected_control_plane_roots));
    const protectedControlPlaneChanged = protectedControlPlaneFiles.length > 0;
    const protectedControlPlaneDocsOnly = normalizedFiles.length > 0
        && protectedControlPlaneFiles.length === normalizedFiles.length
        && protectedControlPlaneFiles.every((p: string) => isProtectedControlPlaneDocumentationSurfacePath(p, classificationConfig));

    const database = detectDatabaseTriggers(input, testMatch);
    const securityChangedFiles = detectSecurityChangedFiles(input, callbacks);
    const dependencyTriggered = normalizedFiles.some((p: string) => testMatch(p, classificationConfig.dependency_trigger_regexes));
    const infraTriggered = normalizedFiles.some((p: string) => testMatch(p, classificationConfig.infra_trigger_regexes));
    const refactorPathTriggeredFiles = detectRefactorPathFiles(input, testMatch);

    const ordinaryDocPathMatches = getSafeOrdinaryDocPathMatches(normalizedFiles, classificationConfig);
    const ordinaryDocPathMatchedFiles = [...new Set(ordinaryDocPathMatches.map((entry) => entry.path))].sort();
    const safeOrdinaryDocFiles = ordinaryDocPathMatchedFiles;
    const testOrdinaryDocSuppressedFiles = safeOrdinaryDocFiles.filter((p: string) => testMatch(p, classificationConfig.test_trigger_regexes));
    const testTriggered = normalizedFiles.some((p: string) => (
        testMatch(p, classificationConfig.test_trigger_regexes)
        && !safeOrdinaryDocFiles.includes(p)
    ));

    const performance = detectPerformancePathTriggers(
        normalizedFiles, classificationConfig.performance_trigger_regexes, input.taskIntents, testMatch);

    const sqlOrMigrationCount = normalizedFiles.filter((p: string) => testMatch(p, sqlOrMigration)).length;
    const onlySqlOrMigration = normalizedFiles.length > 0 && sqlOrMigrationCount === normalizedFiles.length;
    const codeLikeCount = normalizedFiles.filter((p: string) => testMatch(p, codeLike)).length;
    const runtimeCodeLikeCount = normalizedFiles.filter((p: string) => isUnderRuntimeRoot(p)
        && testMatch(p, codeLike)
        && !testMatch(p, classificationConfig.test_trigger_regexes)).length;

    const allUnderFastRoots = normalizedFiles.length > 0 && normalizedFiles.every((p: string) =>
        matchesConfiguredRoot(p, classificationConfig.fast_path_roots, { semanticPackageMatch: true }));
    const allFastAllowedTypes = normalizedFiles.length > 0
        && normalizedFiles.every((p: string) => testMatch(p, classificationConfig.fast_path_allowed_regexes));
    const hasFastSensitiveMatch = normalizedFiles.some((p: string) => testMatch(p, classificationConfig.fast_path_sensitive_regexes));

    return {
        runtimeChanged,
        runtimeCodeChanged,
        protectedControlPlaneFiles,
        protectedControlPlaneChanged,
        protectedControlPlaneDocsOnly,
        ...database,
        securityTriggered: securityChangedFiles.length > 0,
        securityChangedFiles,
        ...detectApiPathTriggers(input),
        dependencyTriggered,
        infraTriggered,
        refactorPathTriggeredFiles,
        ordinaryDocPathMatches,
        ordinaryDocPathMatchedFiles,
        safeOrdinaryDocFiles,
        testOrdinaryDocSuppressedFiles,
        testTriggered,
        ...performance,
        sqlOrMigrationCount,
        onlySqlOrMigration,
        codeLikeCount,
        runtimeCodeLikeCount,
        allUnderFastRoots,
        allFastAllowedTypes,
        hasFastSensitiveMatch
    };
}
