import { DEFAULT_SECURITY_TRIGGER_REGEX } from '../../policy/default-path-regexes';
import type { ResolvedClassificationConfig } from './classify-change-config';
import {
    collectDatabaseProjectEvidence,
    hasAddedEmbeddedSql,
    isAmbientDatabaseSignal,
    isConfiguredWeakDatabaseSignal,
    isStrongDatabaseChangedScope
} from './classify-change-db-evidence';
import { isDocumentationLikePath, isExecutableMdxPath } from './classify-change-doc-safety';
import type { PathDetectionCallbacks, PathDetectionInput } from './classify-change-path-detection';
import { DEFAULT_TRIGGER_NAME_TOKENS, matchesTriggerNameTokens, mentionsReviewSecurityWord } from './trigger-name-tokens';

const STRONG_DEFAULT_SECURITY_TRIGGER_REGEX = DEFAULT_SECURITY_TRIGGER_REGEX.replace('|billing', '');
const SECURITY_CONTENT_ACTIONS = ['authenticate', 'authorize', 'authorise', 'crypt'];

export interface DatabaseTriggers {
    dbStrongChangedFiles: string[];
    dbWeakSignalFiles: string[];
    dbAmbientSignalFiles: string[];
    dbProjectEvidence: string[];
    dbDowngradeReason: string | null;
    dbTriggered: boolean;
}

export function isDocumentationOnlyPath(file: string, config: ResolvedClassificationConfig): boolean {
    return isDocumentationLikePath(file, config.ordinary_doc_paths) && !isExecutableMdxPath(file, config);
}

/** Name words apply to code files only, so documentation such as payment-flow.md keeps its own routing. */
function isNameTokenCodeFile(file: string, config: ResolvedClassificationConfig, testMatch: PathDetectionCallbacks['testMatch']): boolean {
    return testMatch(file, config.code_like_regexes) && !testMatch(file, config.test_trigger_regexes);
}

/** The database lane: a strong path or added SQL is enough, a weak name needs database evidence in the project. */
export function detectDatabaseTriggers(
    input: Pick<PathDetectionInput, 'normalizedFiles' | 'changedLinesByFile' | 'repoRoot' | 'classificationConfig'>,
    testMatch: PathDetectionCallbacks['testMatch']
): DatabaseTriggers {
    const { normalizedFiles, changedLinesByFile, classificationConfig: config } = input;
    const dbStrongChangedFiles = normalizedFiles.filter(file => (
        isStrongDatabaseChangedScope(file, config.sql_or_migration_regexes, config.db_trigger_regexes)
        // Like security content words, embedded SQL applies outside test files: SQL fixtures in a test are not a db change.
        || (!isDocumentationOnlyPath(file, config) && !testMatch(file, config.test_trigger_regexes)
            && hasAddedEmbeddedSql(changedLinesByFile?.get(file) ?? []))
    ));
    const dbWeakSignalFiles = normalizedFiles.filter(file => (
        dbStrongChangedFiles.indexOf(file) === -1
        && (isConfiguredWeakDatabaseSignal(file, config.db_trigger_regexes)
            || (isNameTokenCodeFile(file, config, testMatch) && matchesTriggerNameTokens(file, config.db_trigger_name_tokens)))
    ));
    const dbAmbientSignalFiles = normalizedFiles.filter(file => (
        dbStrongChangedFiles.indexOf(file) === -1
        && dbWeakSignalFiles.indexOf(file) === -1
        && isAmbientDatabaseSignal(file, config.db_trigger_regexes)
    ));
    const dbProjectEvidence = collectDatabaseProjectEvidence(input.repoRoot, normalizedFiles);
    const dbTriggered = dbStrongChangedFiles.length > 0
        || (dbWeakSignalFiles.length > 0 && dbProjectEvidence.length > 0);
    const dbDowngradeReason = !dbTriggered && dbProjectEvidence.length > 0
        ? (
            dbAmbientSignalFiles.length > 0
                ? 'ambient_project_db_evidence_with_non_db_changed_scope'
                : 'project_db_evidence_without_db_changed_scope'
        )
        : null;
    return { dbStrongChangedFiles, dbWeakSignalFiles, dbAmbientSignalFiles, dbProjectEvidence, dbDowngradeReason, dbTriggered };
}

/** Files that need the security lane by their current or previous path, or by a security word in the changed lines. */
export function detectSecurityChangedFiles(
    input: Pick<PathDetectionInput, 'normalizedFiles' | 'changedLinesByFile' | 'previousPathsByFile' | 'classificationConfig'>,
    { testMatch, hasIndependentTestEvidence }: Pick<PathDetectionCallbacks, 'testMatch' | 'hasIndependentTestEvidence'>
): string[] {
    const { classificationConfig: config } = input;
    const securityRegexes = config.security_trigger_regexes;
    const securityTokens = config.security_trigger_name_tokens ?? [];
    const contentSecurityTokens = securityTokens.filter((word) => word.toLowerCase() !== 'billing');
    const usesDefaultSecurityTokens = securityTokens.length === DEFAULT_TRIGGER_NAME_TOKENS.security.length
        && securityTokens.every((word, index) => word === DEFAULT_TRIGGER_NAME_TOKENS.security[index]);
    const securityContentTokens = usesDefaultSecurityTokens
        ? [...contentSecurityTokens, ...SECURITY_CONTENT_ACTIONS] : contentSecurityTokens;
    const strongSecurityRegexes = usesDefaultSecurityTokens
        ? securityRegexes.map(regex => regex === DEFAULT_SECURITY_TRIGGER_REGEX ? STRONG_DEFAULT_SECURITY_TRIGGER_REGEX : regex)
        : securityRegexes;
    const strongNameTokens = usesDefaultSecurityTokens ? contentSecurityTokens : securityTokens;
    const matchesSecurityPath = (file: string, regexes: string[], tokens: string[]): boolean =>
        hasIndependentTestEvidence(file)
            ? testMatch(file, regexes.filter(regex => regex !== DEFAULT_SECURITY_TRIGGER_REGEX
                && !(usesDefaultSecurityTokens && regex === STRONG_DEFAULT_SECURITY_TRIGGER_REGEX)))
            : testMatch(file, regexes)
                || (isNameTokenCodeFile(file, config, testMatch) && matchesTriggerNameTokens(file, tokens));
    return input.normalizedFiles.filter(file => {
        const lines = input.changedLinesByFile?.get(file);
        const previousPath = input.previousPathsByFile?.get(file);
        // Only the managed billing hint is weak, and only when changed content was available.
        if (lines === undefined || isDocumentationOnlyPath(file, config)) {
            return matchesSecurityPath(file, securityRegexes, securityTokens)
                || (!!previousPath && matchesSecurityPath(previousPath, securityRegexes, securityTokens));
        }
        // Like name words, content words apply outside test files: a test importing `node:crypto` is not a security change.
        return matchesSecurityPath(file, strongSecurityRegexes, strongNameTokens)
            || (!!previousPath && matchesSecurityPath(previousPath, strongSecurityRegexes, strongNameTokens))
            || (!testMatch(file, config.test_trigger_regexes)
                && mentionsReviewSecurityWord(lines, securityContentTokens));
    });
}
