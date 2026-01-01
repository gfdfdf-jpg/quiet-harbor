import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasGitWorktreeMetadata, runGit } from '../../core/git-helpers';
import { MAX_BOUNDARY_SOURCE_REFERENCES } from '../../core/trust-boundary-source-evidence';
import { normalizePath } from '../shared/helpers';

/** What the output of a failed run names as failing, before it is compared with the task's changed files. */
export interface FailureReferences {
    /** Files, or package directories, that own a failed test. */
    references: string[];
    testNames: Map<string, Set<string>>;
    /** Paths in failure diagnostics: they can prove that a failure touches the task, never that it is outside. */
    diagnosticRefs: Set<string>;
    goPackageDirs: Set<string>;
    /** Some failure cannot be traced to a file. */
    unresolved: boolean;
}

export function collectFailureReferences(outputLines: string[], repoRoot?: string): FailureReferences {
    const mavenTests = collectMavenFailedTests(outputLines);
    if (mavenTests) return collectMavenReferences(mavenTests, repoRoot);
    const testNames = new Map<string, Set<string>>();
    const tap = { unresolved: false, diagnosticRefs: new Set<string>() };
    const goPackageDirs = new Set<string>();
    let references = collectFailureFileRefs(outputLines, testNames, tap);
    // Go names a failed package by import path; in the root module it is the package directory.
    for (const [importPath, dir] of collectGoFailedPackageDirs(outputLines, repoRoot)) {
        references = [...references.filter(ref => ref !== importPath), dir];
        goPackageDirs.add(dir);
    }
    return { references, testNames, diagnosticRefs: tap.diagnosticRefs, goPackageDirs, unresolved: tap.unresolved };
}

/**
 * Maven names failed tests by class. Only classes that each resolve to one repository test file are evidence;
 * otherwise nothing is attributed, so narrowing can never drop an unidentified (possibly in-scope) failure.
 */
function collectMavenReferences(mavenTests: Map<string, Set<string>>, repoRoot?: string): FailureReferences {
    const classes = [...mavenTests.keys()].sort();
    const resolved = resolveJvmTestClassFiles(classes, repoRoot);
    const attributed = classes.length > 0 && resolved !== null;
    return {
        references: attributed ? resolved : [],
        testNames: new Map(attributed ? resolved.map((source, index) => [source, mavenTests.get(classes[index])!]) : []),
        diagnosticRefs: new Set(),
        goPackageDirs: new Set(),
        unresolved: !attributed
    };
}

const GO_FAILED_PACKAGE = /^FAIL\t(\S+)\t\d+(?:\.\d+)?s\s*$/u;

/**
 * Failed Go test packages of the repository root module, by import path, mapped to their package directories.
 * A build or setup failure (`FAIL\t<package> [build failed]`) and packages of other modules stay unresolved. In a
 * `go.work` workspace a nested module's path may extend the root module's without mirroring its directory, so
 * nothing is attributed there.
 */
function collectGoFailedPackageDirs(outputLines: string[], repoRoot?: string): Map<string, string> {
    const dirs = new Map<string, string>();
    const packages = outputLines.map(line => GO_FAILED_PACKAGE.exec(line)?.[1]).filter((name): name is string => !!name);
    if (!repoRoot || !packages.length || fs.existsSync(path.join(path.resolve(repoRoot), 'go.work'))) return dirs;
    let module: string | undefined;
    try {
        module = /^\s*module\s+"?([^\s"]+)"?\s*$/mu.exec(fs.readFileSync(path.join(path.resolve(repoRoot), 'go.mod'), 'utf8'))?.[1];
    } catch { return dirs; }
    for (const name of module ? packages : []) {
        if (name.startsWith(module + '/')) dirs.set(name, name.slice(module!.length + 1));
    }
    return dirs;
}

const MAVEN_OUTPUT = /^\[(?:INFO|ERROR|WARNING)\]\s+(?:Tests run:|T E S T S|BUILD (?:SUCCESS|FAILURE)|Building\s)/u;
const MAVEN_FAILED_METHOD = /^\[ERROR\]\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\.([\w$]+)\s+--\s+Time elapsed:.*<<<\s+(?:FAILURE|ERROR)!/u;
const MAVEN_FAILED_CLASS = /<<<\s+(?:FAILURE|ERROR)!\s+--\s+in\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\s*$/u;
const SOURCE_EXTENSION = /^[A-Za-z_][\w.-]*\.(?:[cm]?[jt]sx?|py|java|kt|kts|groovy|scala|go|rs|rb|cs|php|swift|c|cc|cpp|h|hpp|vue|svelte)$/iu;

/** Failed surefire/failsafe test classes, or null when the output is not Maven test output. */
export function collectMavenFailedTests(outputLines: string[]): Map<string, Set<string>> | null {
    if (!outputLines.some(line => MAVEN_OUTPUT.test(line))) return null;
    const classes = new Map<string, Set<string>>();
    for (const line of outputLines) {
        const match = MAVEN_FAILED_METHOD.exec(line) ?? MAVEN_FAILED_CLASS.exec(line);
        if (!match) continue;
        const className = match[1].replace(/\$.*$/u, '');
        const names = classes.get(className) ?? new Set<string>();
        if (match[2]) names.add(`${match[1]}#${match[2]}`);
        classes.set(className, names);
    }
    return classes;
}

/** The single repository file of each fully qualified test class, or null when any class is missing or ambiguous. */
function resolveJvmTestClassFiles(classes: readonly string[], repoRoot?: string): string[] | null {
    if (!repoRoot || classes.length > MAX_BOUNDARY_SOURCE_REFERENCES || !hasGitWorktreeMetadata(repoRoot)) return null;
    // Maven runs Kotlin, Scala and Groovy test classes with the same Surefire output as Java.
    const suffixes = classes.map(name => ['java', 'kt', 'scala', 'groovy'].map(extension => `/${name.replace(/\./gu, '/')}.${extension}`));
    const listed = runGit(path.resolve(repoRoot), ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
        ...suffixes.flat().map(suffix => ':(glob)**' + suffix)]).split('\0').filter(Boolean).map(normalizePath);
    const files: string[] = [];
    for (const candidates of suffixes) {
        const matches = [...new Set(listed.filter(file => candidates.some(suffix => ('/' + file).endsWith(suffix))))];
        if (matches.length !== 1) return null;
        files.push(matches[0]);
    }
    return files;
}

function isPathLikeFailureRef(value: string): boolean {
    return /[\\/]/u.test(value) || SOURCE_EXTENSION.test(value);
}

interface TapFailureScopeEvidence {
    unresolved: boolean;
    diagnosticRefs: Set<string>;
}

function recordTapDiagnosticRefs(line: string, tap?: TapFailureScopeEvidence): void {
    if (!tap || tap.diagnosticRefs.size > MAX_BOUNDARY_SOURCE_REFERENCES) return;
    const tokens = /(?:^|[\s()[\]'"{,])(?:(file:\/\/[^\s'"]+?)(?=:\d+(?::\d+)?(?:$|[\s()[\]'"{},]))|((?:[a-z]:[\\/])?[^\s:()[\]'"{},]+\.[^\s:()[\]'"{},]+)(?=$|[\s:()[\]'"{},]))/giu;
    for (const [, fileUrl, token] of line.matchAll(tokens)) {
        let file = token;
        if (fileUrl) {
            try { file = fileURLToPath(fileUrl); }
            catch { continue; }
        }
        if (!isPathLikeFailureRef(file)) continue;
        tap.diagnosticRefs.add(normalizePath(file));
        if (tap.diagnosticRefs.size > MAX_BOUNDARY_SOURCE_REFERENCES) {
            tap.unresolved = true;
            break;
        }
    }
}

interface FailedTapTest {
    name: string | null;
    inlineFile: string | null;
    diagnosticFiles: string[];
    diagnostic: boolean;
    aggregate: boolean;
    hasFailedChildren: boolean;
}

function parseFailedTapTest(line: string, hasFailedChildren: boolean): FailedTapTest {
    const inlineLocation = /\b(?:at|in|file)\s+(.+?):\d+(?::\d+)?(?:\s|$)/u.exec(line)?.[1];
    return { name: /^\s*not ok(?:\s+\d+)?\s*-\s*(.+)$/u.exec(line)?.[1] ?? null,
        inlineFile: inlineLocation && isPathLikeFailureRef(inlineLocation) ? inlineLocation : null,
        diagnosticFiles: [], diagnostic: false, aggregate: false, hasFailedChildren };
}

/** The file an ordinary failure line names. */
function matchFailureLineRef(line: string): string | null {
    if (!/\bfail(ed|ure|ing)?\b/i.test(line) && !/\berror\b/i.test(line) && !/\bnot ok\b/i.test(line)) return null;
    const fileRefMatch = line.match(/\b(?:at|in|file)\s+(.+?):\d+(?::\d+)?(?:\s|$)/u)
        ?? line.match(/(?:at\s+|in\s+|file\s+)?([^\s:()[\]"'{},]+\.[^\s:()[\]"'{},]+)[\s:(\]]/u);
    // A log timestamp, version or dotted identifier is no file: require a path separator or a source extension.
    return fileRefMatch && isPathLikeFailureRef(fileRefMatch[1]) ? fileRefMatch[1] : null;
}

export function collectFailureFileRefs(outputLines: string[], testNames = new Map<string, Set<string>>(), tap?: TapFailureScopeEvidence): string[] {
    const failureFileRefs: string[] = [];
    let failedTapTest: FailedTapTest | null = null;
    const failedTapDepths = new Set<number>();
    const finishTapFailure = () => {
        if (failedTapTest && !(failedTapTest.aggregate && failedTapTest.hasFailedChildren)) {
            const { inlineFile, diagnosticFiles, name } = failedTapTest;
            for (const file of diagnosticFiles) record(file, name);
            if (inlineFile) record(inlineFile);
            if (tap && !diagnosticFiles.length && !inlineFile) tap.unresolved = true;
        }
        failedTapTest = null;
    };
    let specLocation: string | null = null;
    const record = (file: string, name?: string | null) => {
        const ref = normalizePath(file);
        failureFileRefs.push(ref);
        if (!name || name.length > 512 || /[\u0000-\u001f\u007f]/u.test(name)) return;
        const names = testNames.get(ref) ?? new Set<string>();
        if (names.size < MAX_BOUNDARY_SOURCE_REFERENCES) names.add(name);
        testNames.set(ref, names);
    };

    for (const line of outputLines) {
        if (specLocation) {
            // A colored reporter (FORCE_COLOR) wraps the failed-test line in SGR color codes.
            const name = /^\s*[✖×]\s+(.+?)(?:\s+\([^)]+\))?\s*$/u.exec(line.replace(/\u001b\[[0-9;]*m/gu, ''))?.[1];
            if (name) record(specLocation, name);
            specLocation = null;
        }
        const tapResult = /^([ \t]*)(not ok|ok)(?:[ \t]+\d+\b)?(?:[ \t]|$)/u.exec(line);
        if (tapResult) {
            finishTapFailure();
            const depth = tapResult[1].length;
            const childDepths = [...failedTapDepths].filter(childDepth => childDepth > depth);
            for (const childDepth of childDepths) failedTapDepths.delete(childDepth);
            if (tapResult[2] === 'not ok') {
                failedTapDepths.add(depth);
                failedTapTest = parseFailedTapTest(line, childDepths.length > 0);
            }
            continue;
        }
        if (failedTapTest && /^\s*---\s*$/u.test(line)) failedTapTest.diagnostic = true;
        if (failedTapTest?.diagnostic && /^\s*failureType:\s*['"]?subtestsFailed['"]?\s*$/u.test(line)) failedTapTest.aggregate = true;
        const tapLocation = failedTapTest?.diagnostic ? /^\s*location:\s*['"](.+?):\d+(?::\d+)?['"]\s*$/u.exec(line) : null;
        if (failedTapTest && tapLocation) { failedTapTest.diagnosticFiles.push(tapLocation[1]); continue; }
        if (/^\s*\.\.\.\s*$/u.test(line)) finishTapFailure();
        if (failedTapTest?.diagnostic) {
            // Diagnostic paths can prove the failure touches the task, but only a leaf location can attribute it.
            recordTapDiagnosticRefs(line, tap);
            continue;
        }
        // A launcher reports the failed invocation, not the source owning an assertion.
        if (/\bCommand failed:/iu.test(line) || /^\s*(?:[\w-]*Command:|[✔✓]\s)/iu.test(line)) continue;
        // A retained Node failure tail may begin after the spec reporter's "test at" header.
        const frame = /^\s+at TestContext\.<anonymous> \(((?:.*[\\/])?\.node-build[\\/]tests[\\/].+?\.test\.js):\d+:\d+\)$/u.exec(line);
        if (frame) { record(frame[1]); continue; }
        const testLocation = /^\s*test at (.+?):\d+(?::\d+)?\s*$/u.exec(line);
        if (testLocation) { specLocation = testLocation[1]; record(specLocation); continue; }
        const failureLineRef = matchFailureLineRef(line);
        if (failureLineRef !== null) failureFileRefs.push(normalizePath(failureLineRef));
    }

    finishTapFailure();
    return [...new Set(failureFileRefs)];
}
