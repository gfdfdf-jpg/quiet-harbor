import type { OrdinaryDocPathMatch } from '../../core/ordinary-doc-paths';
import { splitFileNameWords } from './trigger-name-tokens';
import { DEFAULT_API_DATA_SHAPE_REGEX, DEFAULT_API_ROUTE_REGEX, DEFAULT_API_TRIGGER_REGEXES, DEFAULT_REFACTOR_PATH_REGEXES,
    DEFAULT_PERFORMANCE_TRIGGER_REGEXES, DEFAULT_INFRA_TRIGGER_REGEXES, DEFAULT_DEPENDENCY_TRIGGER_REGEXES } from '../../policy/default-path-regexes';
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
    documents?: string[];
    normalizedFiles: string[];
    descriptionOnly?: ReadonlySet<string>;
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

/** A project rule is authoritative. The built-in configuration names only suggest a review. */
function detectRefactorPathFiles(
    { normalizedFiles, classificationConfig: config }: PathDetectionInput,
    testMatch: PathDetectionCallbacks['testMatch']
): string[] {
    const custom = config.refactor_trigger_regexes.filter(pattern => !DEFAULT_REFACTOR_PATH_REGEXES.includes(pattern));
    return normalizedFiles.filter(file => testMatch(file, custom) && !testMatch(file, config.test_trigger_regexes));
}

const ROUTE_REGISTRATION = /^[+-]?\s*(?:@?(?:app|router|server|fastify)\.(?:get|post|put|delete|patch|head|options|all|route)|(?:\w+\.)?(?:Map(?:Get|Post|Put|Delete|Patch|Methods|Group)|HandleFunc|Handle)|@(?:Get|Post|Put|Delete|Patch|Request)Mapping)\s*\(\s*(?:(?:value|path)\s*=\s*)?['"](?:[A-Z]+ )?\//u;

function isApiPath(file: string, patterns: string[], match: PathDetectionCallbacks['testMatch']): boolean {
    const words = splitFileNameWords(file);
    return patterns.some(pattern => {
        if (!match(file, [pattern])) return false;
        if (pattern === DEFAULT_API_DATA_SHAPE_REGEX) return words.some(word => /^dtos?\d*$/u.test(word))
            || /DTOs(?=[A-Z0-9._-]|$)/u.test(file.split('/').pop() || '');
        if (pattern === DEFAULT_API_TRIGGER_REGEXES[1]) return words.some(word => /^(?:controller|endpoint)s?\d*$/u.test(word));
        return true;
    });
}

/** A test named after an API changes no contract, so only the other matching files need the api lane. */
function detectApiPathTriggers(
    { normalizedFiles, changedLinesByFile, classificationConfig: config, callbacks }: PathDetectionInput
): ApiPathTriggers {
    const { testMatch, isTestFile } = callbacks;
    const apiTriggeredFiles = normalizedFiles.filter(file => isTestFile(file)
        ? testMatch(file, config.api_trigger_regexes) : isApiPath(file, config.api_trigger_regexes, testMatch));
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
        apiHandlingTriggered: apiContentFiles.length > 0 || contractFiles.some(file => isApiPath(file, handlingRegexes, testMatch))
    };
}

/** Maintenance of the orchestrator's own caches needs the performance lane only when the task wording asks for it. */
function detectPerformancePathTriggers(
    normalizedFiles: string[], performanceRegexes: string[], taskIntents: readonly string[], testMatch: PathDetectionCallbacks['testMatch']
): PerformancePathTriggers {
    const performancePathMatchedFiles = normalizedFiles.filter(file => performanceRegexes.some(pattern =>
        testMatch(file, [pattern]) && (pattern !== DEFAULT_PERFORMANCE_TRIGGER_REGEXES[0]
            || splitFileNameWords(file).some(word => /^(?:benchmarks?|profiling|redis|elasticsearch)\d*$/u.test(word))
            || isOrdinaryOrchestratorCacheMaintenancePath(file) || taskIntents.some(hasPerformanceSensitiveCacheIntent))));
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
    const dependencyTriggered = normalizedFiles.some(file => classificationConfig.dependency_trigger_regexes.some(pattern =>
        testMatch(file, [pattern]) && !(input.descriptionOnly?.has(file) && !input.newFiles?.has(file)
            && !input.previousPathsByFile?.has(file) && DEFAULT_DEPENDENCY_TRIGGER_REGEXES.includes(pattern))));
    const infraTriggered = normalizedFiles.some((p: string) => testMatch(p, classificationConfig.infra_trigger_regexes)
        || (classificationConfig.infra_trigger_regexes.includes(DEFAULT_INFRA_TRIGGER_REGEXES[0])
            && /(?:^|\/)(?:compose(?:\.[^/]+)?\.ya?ml|Containerfile(?:\.[^/]+)?|\.github\/actions\/(?:[^/]+\/)*action\.ya?ml)$/iu.test(p)));
    const refactorPathTriggeredFiles = detectRefactorPathFiles(input, testMatch);

    const ordinaryDocPathMatches = getSafeOrdinaryDocPathMatches(input.documents ?? normalizedFiles, classificationConfig);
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
