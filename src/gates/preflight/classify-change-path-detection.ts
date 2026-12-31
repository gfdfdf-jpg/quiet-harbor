import type { OrdinaryDocPathMatch } from '../../core/ordinary-doc-paths';
import { declaredFileRole } from '../../core/file-role-bindings';
import { DEFAULT_REFACTOR_PATH_REGEXES } from '../../policy/default-path-regexes';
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

export interface PathDetectionResult extends DatabaseTriggers, PerformancePathTriggers {
    runtimeChanged: boolean;
    runtimeCodeChanged: boolean;
    protectedControlPlaneFiles: string[];
    protectedControlPlaneChanged: boolean;
    protectedControlPlaneDocsOnly: boolean;
    securityTriggered: boolean;
    securityChangedFiles: string[];
    apiTriggeredFiles: string[];
    apiTriggered: boolean;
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

/** Ordinary documentation answers only to a project's own refactor patterns; test files never do. */
function detectRefactorPathFiles(
    normalizedFiles: string[], config: ResolvedClassificationConfig, testMatch: PathDetectionCallbacks['testMatch']
): string[] {
    const customRefactorPatterns = config.refactor_trigger_regexes.filter(pattern =>
        !DEFAULT_REFACTOR_PATH_REGEXES.includes(pattern));
    return normalizedFiles.filter(file => (
        testMatch(file, isDocumentationOnlyPath(file, config) && !declaredFileRole(file, config.file_roles)
            && /\.(?:mdx?|rst|adoc|asciidoc|textile)$/iu.test(file)
            ? customRefactorPatterns : config.refactor_trigger_regexes)
        && !testMatch(file, config.test_trigger_regexes)
    ));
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
    const apiTriggeredFiles = normalizedFiles.filter((p: string) => testMatch(p, classificationConfig.api_trigger_regexes));
    const dependencyTriggered = normalizedFiles.some((p: string) => testMatch(p, classificationConfig.dependency_trigger_regexes));
    const infraTriggered = normalizedFiles.some((p: string) => testMatch(p, classificationConfig.infra_trigger_regexes));
    const refactorPathTriggeredFiles = detectRefactorPathFiles(normalizedFiles, classificationConfig, testMatch);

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
        apiTriggeredFiles,
        apiTriggered: apiTriggeredFiles.length > 0,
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
