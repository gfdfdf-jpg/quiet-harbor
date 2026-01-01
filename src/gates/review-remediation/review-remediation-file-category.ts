import { declaredFileRole, hasReviewTestFileName, type FileRoleBindings } from '../../core/file-role-bindings';
import {
    CODE_EXTENSION_GROUP,
    DEFAULT_INFRA_TRIGGER_REGEXES,
    DEFAULT_RUNTIME_ROOTS,
    DEFAULT_REFACTOR_PATH_REGEXES,
    DEFAULT_TEST_REFACTOR_STRUCTURAL_PATH_REGEXES,
    FEATURE_TEST_NAME_COLLISION_REGEX
} from '../../policy/default-path-regexes';
import {
    collectReviewRemediationProtectedBoundarySignals,
    PRIVATE_TEST_LINE_LIMIT_FULL_REASON,
    PROTECTED_BOUNDARY_SIGNAL_OWNERS
} from '../../policy/review-remediation-mode-policy';
import type { ReviewRemediationDeltaCategory } from '../../policy/review-remediation-rerun-policy';
import { DEFAULT_REVIEW_TRIGGER_POLICY } from '../../policy/review-trigger-policy';
import { isDocumentationLikePath, isProjectInstructionPath, REQUIREMENTS_FILE_PATTERN } from '../preflight/classify-change-doc-safety';
import type { ReviewRemediationDeltaOperation, ReviewRemediationFileDelta } from './review-remediation-delta';
import type { ReviewRemediationDeltaBaseEntry } from './review-remediation-delta-contract';
import type { ReviewRemediationReadableDiffLine } from './review-remediation-readable-diff';
import {
    CONFIGURATION_FILE_NAME_PATTERN, isReviewRemediationDependencyManifestPath, isReviewRemediationFixtureDataPath,
    isTestFixtureDataFile, isTestLikeRemediationPath, JEST_SNAPSHOT_PATTERN
} from './review-remediation-scope-boundary';
import { isAssertionOrCommentOnlyTestEdit } from './review-remediation-test-edit';

const GENERATED_PATH_PATTERN = /(?:^|\/)(?:\.node-build|\.scripts-build|generated|__generated__|snapshots?)(?:\/|$)|[._]generated\.[^/]+$|\.(?:pb|pb\.gw|g|designer|freezed|min)\.[^/]+$|_pb2(?:_grpc)?\.pyi?$|_pb\.(?:js|d\.ts)$|(?:^|\/)zz_generated[^/]*$|\.gen\.[^/]+$|_gen\.go$/iu;
// Third-party code, at any depth outside test folders: a test file inside it is not a test of this project.
const VENDORED_PATH_PATTERN = /(?:^|\/)(?:vendor|third[-_]?party|node_modules|Pods|DerivedData|__pycache__|\.gradle|\.next|\.nuxt)\//iu;
const BUILD_OUTPUT_PATH_PATTERN = /(?:^|\/)(?:gen|obj|target|build|_build|out|coverage|dist)\//iu;
// Folders that hold source files directly, unlike package containers: `packages/ui/build/` is
// output, while `src/build/` and `crates/gen/src/` are modules that happen to share the name.
const SOURCE_FOLDER_NAMES = 'src|lib|app|internal|pkg|cmd|Sources|scripts|bin';
const INSIDE_SOURCE_FOLDER_PATTERN = new RegExp(`(?:^|/)(?:${SOURCE_FOLDER_NAMES})/`, 'iu');
const STARTS_SOURCE_FOLDER_PATTERN = new RegExp(`^(?:${SOURCE_FOLDER_NAMES})/`, 'iu');
const INSIDE_RUNTIME_ROOT_PATTERN = new RegExp(
    `(?:^|/)(?:${DEFAULT_RUNTIME_ROOTS.map((root) => root.slice(0, -1)).join('|')})/`, 'iu'
);
const FEATURE_CONTENT_PATTERN = /(?:^|\/)features\/[^/]+\/(.*)/iu;
const AMBIGUOUS_TEST_LAYOUT_PATTERN = /(?:^|\/)(?:spec|cypress|[^/]+\.specs?)\//iu;
const FEATURE_TEST_CONTEXT_PATTERN = /(?:^|\/)(?:__mocks__|__fixtures__|mocks?|fixtures?|qa|integration|acceptance)\/|(?:^|\/)setupTests\.[^/]+$/iu;
const FEATURE_TEST_NAME_COLLISION_PATTERN = new RegExp(FEATURE_TEST_NAME_COLLISION_REGEX, 'iu');
const PRODUCTION_PATH_PATTERN = /^(?:src|bin|scripts)\/|^garda-agent-orchestrator\/(?:src|bin|scripts)\//iu;
// Source files of any common stack are production code wherever the project keeps them.
const SOURCE_FILE_PATTERN = new RegExp(`\\.(?:${CODE_EXTENSION_GROUP.slice(3, -1)}|sql|html?|css|scss|sass|less)$`, 'iu');
const CODE_FILE_PATTERN = new RegExp(`\\.${CODE_EXTENSION_GROUP}$`, 'iu');
// A path names test code by a whole token (`tests/`, `__mocks__/`, `test-utils`, `testutil/`, `qa/`) or a
// camel-case part (`setupTests`, `InvoiceFixtures`); `special` or `latest` do not.
const TEST_CODE_TOKEN_PATTERN = /(?:^|[/._-])(?:__)?(?:tests?|specs?|mocks?|fixtures?|testing|test(?:utils?|helpers?|support|kit|lib)|e2e|qa|integration|acceptance)(?:__)?(?=[/._-]|$)/iu;
const TEST_CODE_CAMEL_PATTERN = /[a-z0-9](?:Tests?|Specs?|Mocks?|Fixtures?)(?=[/._A-Z-]|$)|(?:^|[/._-])(?:[Tt]ests?|[Ss]pecs?|[Mm]ocks?|[Ff]ixtures?)(?=[A-Z])/u;
const DEFAULT_STRUCTURAL_PATTERN_SOURCES = new Set(
    DEFAULT_TEST_REFACTOR_STRUCTURAL_PATH_REGEXES.map((pattern) => new RegExp(pattern, 'iu').source)
);
// Runtime and tool configuration, including configuration files kept under source roots; source code in
// a `config` package below a source root is not configuration (see `isSourceCodeInConfigPackage`).
const CONFIGURATION_FOLDER_PATTERN = /(?:^|\/)configs?\//iu;
const CONFIGURATION_FILE_PATTERN = new RegExp(
    `\\.(?:ya?ml|toml|ini|cfg|conf|properties|config|plist)$|${CONFIGURATION_FILE_NAME_PATTERN.source}`, 'iu'
);
const DOCUMENTATION_FOLDER_PATTERN = /(?:^|\/)docs?\//iu;

/** Only a project's own refactor patterns route test paths; the defaults name production code. */
export function compileProjectRefactorPatterns(patterns: readonly string[]): RegExp[] {
    return compilePatterns(patterns.filter((pattern) => !DEFAULT_REFACTOR_PATH_REGEXES.includes(pattern)), 'refactor path policy');
}

export function compilePatterns(patterns: readonly string[], subject: string): RegExp[] {
    return patterns.map((pattern) => {
        try {
            return new RegExp(pattern, 'iu');
        } catch (error: unknown) {
            throw new Error(
                `Review remediation delta ${subject} contains invalid regex '${pattern}': `
                + (error instanceof Error ? error.message : String(error))
            );
        }
    });
}

// Manifests such as `mix.exs`, `Package.swift` or `build.gradle.kts` have source extensions but change dependencies.
const INFRASTRUCTURE_PATTERNS = compilePatterns(DEFAULT_INFRA_TRIGGER_REGEXES, 'infrastructure defaults');

type FileCategory = Pick<ReviewRemediationFileDelta, 'category' | 'reason'>;

interface CategorizeFileOptions {
    fileRoles?: FileRoleBindings;
    filePath: string;
    operation: ReviewRemediationDeltaOperation;
    changedLines: number | null;
    lineDeltaUnavailableReason: string | null;
    baselineStatus: ReviewRemediationDeltaBaseEntry['status'];
    currentStatus: ReviewRemediationDeltaBaseEntry['status'];
    testPathRegexes: readonly string[];
    structuralPatterns: readonly RegExp[];
    projectRefactorPatterns?: readonly RegExp[];
    /** The old path of a renamed or copied file: the changed files show only its new side. */
    previousPath?: string;
    structuralThreshold: number;
    readableLines?: readonly ReviewRemediationReadableDiffLine[];
    privateTestLineLimit?: boolean;
}

export function categorizeFile(options: CategorizeFileOptions): FileCategory {
    if (
        options.changedLines === null
        || options.baselineStatus === 'symbolic_link'
        || options.currentStatus === 'symbolic_link'
        || options.baselineStatus === 'unreviewable'
        || options.currentStatus === 'unreviewable'
    ) {
        if (options.privateTestLineLimit && options.baselineStatus === 'text' && options.currentStatus === 'text') {
            const classified = categorizeFileByPath(options);
            if (classified.reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON) return classified;
        }
        return {
            category: 'ambiguous',
            reason: options.lineDeltaUnavailableReason
                || `line delta is unavailable for ${options.baselineStatus} -> ${options.currentStatus}`
        };
    }
    const classified = categorizeFileByPath(options);
    // A Rust source file can also contain its unit tests. Only the proven edit changes role.
    if (classified.category === 'production' && options.filePath.endsWith('.rs')
        && options.operation === 'modified' && options.changedLines > 0 && !options.previousPath
        && options.baselineStatus === 'text' && options.currentStatus === 'text'
        && !GENERATED_PATH_PATTERN.test(options.filePath) && !VENDORED_PATH_PATTERN.test(options.filePath)
        && !BUILD_OUTPUT_PATH_PATTERN.test(options.filePath)
        && isAssertionOrCommentOnlyTestEdit(options.filePath, options.readableLines)) {
        return { category: 'leaf_test', reason: 'only assertions inside existing Rust unit tests changed' };
    }
    return classified;
}

function categorizeExistingTestEdit(options: CategorizeFileOptions, ordinaryTestCode: boolean): FileCategory {
    if (options.changedLines === null) {
        return options.privateTestLineLimit && options.operation === 'modified' && ordinaryTestCode
            && hasReviewTestFileName(options.filePath, DEFAULT_REVIEW_TRIGGER_POLICY.test_path_regexes)
            ? { category: 'leaf_test', reason: PRIVATE_TEST_LINE_LIMIT_FULL_REASON }
            : { category: 'ambiguous', reason: options.lineDeltaUnavailableReason || 'line delta is unavailable' };
    }
    if (options.operation === 'deleted' || options.operation === 'type_changed') {
        return {
            category: 'structural_test',
            reason: `test file operation '${options.operation}' changes test structure`
        };
    }
    if (options.changedLines > options.structuralThreshold
        && !isAssertionOrCommentOnlyTestEdit(options.filePath, options.readableLines)) {
        return { category: 'structural_test',
            reason: `test delta ${options.changedLines} exceeds threshold ${options.structuralThreshold} without proof of assertion-only or comment-only edits` };
    }
    return {
        category: 'leaf_test',
        reason: `existing leaf test delta ${options.changedLines} is within threshold ${options.structuralThreshold} or changes only assertions and comments`
    };
}

function categorizeFileByPath(options: CategorizeFileOptions): FileCategory {
    const role = declaredFileRole(options.filePath, options.fileRoles);
    if (role === 'source') return { category: 'production', reason: 'path has an explicit source role' };
    const testLike = isTestLikeRemediationPath(options.filePath, options.testPathRegexes, options.fileRoles);
    const testCode = testLike && CODE_FILE_PATTERN.test(options.filePath);
    const testSnapshot = testLike && JEST_SNAPSHOT_PATTERN.test(options.filePath);
    if (role !== 'test' && (GENERATED_PATH_PATTERN.test(options.filePath) || !testSnapshot && /\.snap$/iu.test(options.filePath))) {
        return { category: 'generated_churn', reason: 'path is a generated or snapshot artifact' };
    }
    // What a folder means depends on what contains it: a test folder owns everything below it.
    const insideTests = (folder: string): boolean => isTestLikeRemediationPath(`${folder}x`, options.testPathRegexes, options.fileRoles)
        || namesStructuralTestCode(folder) || isReviewRemediationFixtureDataPath(folder);
    if (role !== 'test' && isBuildOutput(options.filePath, insideTests)) {
        return { category: 'generated_churn', reason: 'path is build output or vendored code' };
    }
    const fixtureData = isReviewRemediationFixtureDataPath(options.filePath);
    // Helper-like names (`setup.py`) and test folders (`cypress/package.json`) must not hide a real manifest.
    if (isReviewRemediationDependencyManifestPath(options.filePath, options.fileRoles)) {
        return { category: 'production', reason: 'path is a dependency manifest' };
    }
    if (!testLike && !SOURCE_FILE_PATTERN.test(options.filePath)
        && INFRASTRUCTURE_PATTERNS.some((pattern) => pattern.test(options.filePath))) {
        return { category: 'production', reason: 'path is infrastructure configuration' };
    }
    const documentationFolder = DOCUMENTATION_FOLDER_PATTERN.exec(options.filePath);
    if (isProjectInstructionPath(options.filePath)) {
        return { category: 'production', reason: 'path contains project instructions' };
    }
    if (CONFIGURATION_FILE_PATTERN.test(options.filePath)
        && collectReviewRemediationProtectedBoundarySignals({ changedFiles: [options.filePath] })
            .some((signal) => signal in PROTECTED_BOUNDARY_SIGNAL_OWNERS)) {
        return { category: 'production', reason: 'path is owned configuration' };
    }
    const testDocument = role === 'test'
        || (documentationFolder ? insideTests(options.filePath.slice(0, documentationFolder.index + 1)) : testLike);
    if (!testCode && !testDocument && !fixtureData && isDocumentation(options.filePath, documentationFolder)) {
        return { category: 'global', reason: 'path is documentation' };
    }
    const configurationFile = CONFIGURATION_FILE_PATTERN.test(options.filePath);
    const folder = options.filePath.slice(0, options.filePath.lastIndexOf('/') + 1);
    // Source code in a `config` package below a source root (`src/config/limits.ts`, Java `com/acme/config/`)
    // is production code; test paths keep the configuration handling below.
    const configurationFolder = CONFIGURATION_FOLDER_PATTERN.test(options.filePath)
        && (testLike || namesStructuralTestCode(folder) || !isSourceCodeInConfigPackage(options.filePath));
    const configuration = configurationFile || configurationFolder;
    // The folder decides for configuration: `config/test-setup.yml` configures the application.
    if (configuration && !testLike && !namesStructuralTestCode(folder)) {
        return { category: 'global', reason: 'path is runtime or tool configuration' };
    }
    // A rename is never test data alone: like 1.4.4 classify-change, it keeps the refactor review.
    if (testLike && options.previousPath && options.operation !== 'type_changed') {
        return { category: 'shared_test_helper_or_harness', reason: `test path is renamed from '${options.previousPath}'` };
    }
    // A project's own structural or refactor pattern still marks its data files for the refactor review.
    if (testLike && options.operation !== 'type_changed' && isTestFixtureDataFile(options.filePath)
        && !options.structuralPatterns.some((pattern) => !DEFAULT_STRUCTURAL_PATTERN_SOURCES.has(pattern.source)
            && pattern.test(options.filePath))
        && !options.projectRefactorPatterns?.some((pattern) => pattern.test(options.filePath))) {
        return { category: 'leaf_test', reason: 'path is test fixture data' };
    }
    if (testLike && !testSnapshot && options.operation === 'added'
        && (!testCode || hasReviewTestFileName(options.filePath, options.testPathRegexes))) {
        return { category: 'leaf_test', reason: 'new test files reach only the test review' };
    }
    // A feature named support or steps remains production even when it contains
    // helper-like folders; explicit test paths and project patterns still apply.
    const feature = FEATURE_CONTENT_PATTERN.exec(options.filePath);
    const unconfirmedFeatureHelper = feature !== null && (/(?:^|\/)features\/(?:support|steps)\//iu.test(options.filePath)
        || !FEATURE_TEST_CONTEXT_PATTERN.test(feature[1]));
    // On test data a project's own refactor pattern routes like its own structural pattern; test code keeps the threshold.
    if (testSnapshot || isSharedTestHelper(options.filePath,
        testLike && isTestFixtureDataFile(options.filePath)
            ? [...options.structuralPatterns, ...options.projectRefactorPatterns ?? []] : options.structuralPatterns,
        testLike || namesStructuralTestCode(options.filePath),
        !testLike && (unconfirmedFeatureHelper || FEATURE_TEST_NAME_COLLISION_PATTERN.test(options.filePath)
            || AMBIGUOUS_TEST_LAYOUT_PATTERN.test(options.filePath)))) {
        return {
            category: 'shared_test_helper_or_harness',
            reason: testSnapshot ? 'path is a Jest snapshot in test scope' : 'path matches the frozen shared test helper or harness policy'
        };
    }
    if (testLike && options.operation === 'added') {
        return { category: 'leaf_test', reason: 'new test files reach only the test review' };
    }
    // A test file in a `config` package (`tests/config/test_parser.py`) is an ordinary test.
    const namedAsTest = SOURCE_FILE_PATTERN.test(options.filePath) && namesTestCode(options.filePath.slice(folder.length));
    if (testLike && (configurationFile || (configuration && !namedAsTest))) {
        return { category: 'shared_test_helper_or_harness', reason: 'path configures the test harness' };
    }
    if (testLike) return categorizeExistingTestEdit(options, testCode && !fixtureData && !configuration);
    if (configuration) {
        return { category: 'global', reason: 'path is runtime or tool configuration' };
    }
    if (SOURCE_FILE_PATTERN.test(options.filePath) || PRODUCTION_PATH_PATTERN.test(options.filePath)) {
        return { category: 'production', reason: 'path is production runtime source' };
    }
    // Match preflight's generic code fallback: an unfamiliar extension alone cannot force every lane FULL.
    return { category: 'production', reason: 'reviewable task source uses the generic production fallback' };
}

function namesTestCode(filePath: string): boolean {
    return TEST_CODE_TOKEN_PATTERN.test(filePath) || TEST_CODE_CAMEL_PATTERN.test(filePath);
}

function namesStructuralTestCode(filePath: string): boolean {
    // TestCase and Base*Test can be production domain classes; their filename
    // alone cannot establish test context for the default base-class pattern.
    let contextPath = filePath.replace(/(?:^|\/)(?:Test(?:Base|Case)|(?:Abstract|Base)[^/]*Tests?)\.[^/]+$/iu, '');
    if (INSIDE_RUNTIME_ROOT_PATTERN.test(filePath)) {
        // A production folder can itself be named spec or fixtures. Explicit
        // test paths and unmistakable names such as __mocks__ retain context.
        contextPath = contextPath.replace(/(^|[/._-])specs?(?=\/)/giu, '$1')
            .replace(/(^|\/)fixtures?(?=\/)/giu, '$1');
    }
    const sourceFolder = INSIDE_SOURCE_FOLDER_PATTERN.exec(contextPath);
    if (sourceFolder) {
        // These names also describe ordinary production modules and files under source roots.
        const end = sourceFolder.index + sourceFolder[0].length;
        contextPath = contextPath.slice(0, end) + contextPath.slice(end)
            .replace(/(^|[/._-])(?:integration|acceptance|qa|e2e)(?=[/._-]|$)/giu, '$1');
    }
    return namesTestCode(contextPath);
}

function isBuildOutput(filePath: string, insideTests: (folder: string) => boolean): boolean {
    const vendored = VENDORED_PATH_PATTERN.exec(filePath);
    if (vendored && !insideTests(filePath.slice(0, vendored.index + 1))) {
        return true;
    }
    const output = BUILD_OUTPUT_PATH_PATTERN.exec(filePath);
    if (!output) {
        return false;
    }
    const container = filePath.slice(0, output.index + 1);
    return !insideTests(container)
        && !INSIDE_SOURCE_FOLDER_PATTERN.test(container)
        && !STARTS_SOURCE_FOLDER_PATTERN.test(filePath.slice(output.index + output[0].length));
}

function isSourceCodeInConfigPackage(filePath: string): boolean {
    // A `config/` folder at the repository or package root (Rails `config/initializers/`, Laravel `config/app.php`)
    // configures the application; below a source folder (`src/`, `app/`, `internal/`, `lib/`) it is a module.
    const configFolder = CONFIGURATION_FOLDER_PATTERN.exec(filePath);
    return configFolder !== null && CODE_FILE_PATTERN.test(filePath)
        && INSIDE_SOURCE_FOLDER_PATTERN.test(filePath.slice(0, configFolder.index + 1));
}

function isDocumentation(filePath: string, documentationFolder: RegExpExecArray | null): boolean {
    if (isDocumentationLikePath(filePath) || REQUIREMENTS_FILE_PATTERN.test(filePath)) {
        return true;
    }
    // Code under a source folder serves documentation pages (`src/app/docs/page.tsx`); it is code.
    return documentationFolder !== null && !(CODE_FILE_PATTERN.test(filePath)
        && INSIDE_SOURCE_FOLDER_PATTERN.test(filePath.slice(0, documentationFolder.index + 1)));
}

function isSharedTestHelper(
    filePath: string, structuralPatterns: readonly RegExp[], testContext: boolean, ignoreDefaultPatterns: boolean
): boolean {
    const matched = structuralPatterns.filter((pattern) => pattern.test(filePath));
    if (matched.length === 0) {
        return false;
    }
    // Default helper folder names also name production code (Rails `app/helpers/`, `bin/setup`):
    // a file counts only when its path names test code. Ambiguous feature and
    // suite names cannot establish that context. Project-added patterns still apply.
    return (!ignoreDefaultPatterns && testContext)
        || matched.some((pattern) => !DEFAULT_STRUCTURAL_PATTERN_SOURCES.has(pattern.source));
}

/** Whether every change is test code, so the test classes can be combined into one. */
export function areTestCategories(categories: readonly ReviewRemediationDeltaCategory[]): boolean {
    return categories.length > 0 && categories.every(category =>
        category === 'leaf_test' || category === 'structural_test' || category === 'shared_test_helper_or_harness');
}

export function aggregateFileCategories(fileDeltas: readonly Pick<ReviewRemediationFileDelta, 'category'>[]): ReviewRemediationDeltaCategory {
    const categories = [...new Set(fileDeltas.map((entry) => entry.category))].sort();
    return areTestCategories(categories)
        ? categories.includes('shared_test_helper_or_harness')
            ? 'shared_test_helper_or_harness'
            : categories.includes('structural_test') ? 'structural_test' : 'leaf_test'
        : categories.includes('production') && categories.every((entry) => entry === 'production'
            || entry === 'leaf_test' || entry === 'structural_test' || entry === 'shared_test_helper_or_harness')
            ? 'production' : categories.length === 1 ? categories[0] : 'ambiguous';
}
