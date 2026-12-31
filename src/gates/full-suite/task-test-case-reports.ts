import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { joinOrchestratorPath, normalizePath } from '../../core/orchestrator-paths';
import { isCanonicalTaskId } from '../../core/task-ids';
import { ALL_BUNDLE_NAMES } from '../../core/constants';
import type { TaskValidationPlan, TaskValidationTarget } from '../../core/task-validation-plan';
import { completeValidationReportCapture, prepareValidationReportCapture } from '../../core/validation-report-capture';
import { parseValidationReportFiles, type ValidationReportCapture, type ValidationReportFile } from '../../core/validation-report-contract';

interface CaseReports {
    report_files: ValidationReportFile[];
    observed: ValidationReportFile[];
    proposed: string[];
}

export function classReports(target: Pick<TaskValidationTarget, 'path' | 'selector'>, gradle: boolean): string[] {
    const match = /^(.*\/)?src\/test\/(?:java|kotlin|scala|groovy)\/([\w$/]+)\.(?:java|kt|scala|groovy)$/u.exec(target.path);
    if (!match) return [];
    const stem = path.posix.basename(match[2]);
    const qualified = target.selector.replace(/^(?:--tests|-Dtest)=/u, '').split(',')
        .map(value => value.split('#')[0].split('.'))
        .map(parts => parts.slice(0, parts.lastIndexOf(stem) + 1))
        .find(parts => parts.length > 1 && parts.every(part => /^[\w$]+$/u.test(part)));
    const className = qualified?.join('.') ?? match[2].replace(/\//gu, '.');
    const directory = gradle ? 'build/test-results/test' : 'target/surefire-reports';
    return [`${match[1] ?? ''}${directory}/TEST-${className}.xml`];
}

function gradleTestTasks(argv: readonly string[]) {
    const tasks: { index: number; rerun: boolean }[] = [];
    let active: typeof tasks[number] | undefined;
    const valueOptions = new Set(['-p', '--project-dir', '--tests', '-g', '--gradle-user-home', '-I', '--init-script',
        '-c', '--settings-file', '-b', '--build-file', '-x', '--exclude-task', '--project-cache-dir', '--include-build',
        '--console', '--warning-mode', '--max-workers', '--priority', '--dependency-verification', '--configuration-cache-problems']);
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--') break;
        if (valueOptions.has(arg)) index++;
        else if (arg === '--rerun' && active) active.rerun = true;
        else if (!arg.startsWith('-')) {
            active = /^:?(?:[\w.-]+:)*test$/u.test(arg) ? { index, rerun: false } : undefined;
            if (active) tasks.push(active);
        }
    }
    return tasks;
}

function toolName(executable: string): string {
    return path.win32.basename(executable).replace(/\.(?:exe|cmd|bat)$/iu, '').toLowerCase();
}

/** Build tools named by the build files of the module that holds this test. */
export function declaredBuildTools(root: string, target: TaskValidationTarget): { gradle: boolean; maven: boolean } {
    const module = path.join(root, /^(.*\/)?src\/test\//u.exec(target.path)?.[1] ?? '');
    return { gradle: ['build.gradle', 'build.gradle.kts'].some(file => fs.existsSync(path.join(module, file))),
        maven: fs.existsSync(path.join(module, 'pom.xml')) };
}

/** Another selected runner owns this module: its build files name that tool only, so this runner writes no report there. */
function belongsToOtherRunner(root: string, plan: TaskValidationPlan, target: TaskValidationTarget, gradle: boolean): boolean {
    const declared = declaredBuildTools(root, target);
    return declared.gradle !== declared.maven && declared.gradle !== gradle && plan.targets.some(other => other.path === target.path
        && (gradle ? /^mvnw?$/u : /^gradlew?$/u).test(toolName(plan.descriptor.invocations[other.invocation].executable)));
}

/** A ctest run without --output-junit gets the default report name in its proposed argv only. */
function ctestReport(argv: readonly string[], defaultName: string): { files: string[]; proposedFlags: string[] } {
    const none = { files: [], proposedFlags: [] };
    if (argv.includes('--')) return none;
    const directory = argv.indexOf('--test-dir');
    const base = directory < 0 ? '.' : argv[directory + 1];
    const output = argv.indexOf('--output-junit');
    const name = output < 0 ? defaultName : argv[output + 1];
    if (!base || !name || path.win32.isAbsolute(name) || name.split(/[\\/]/u).includes('..') || !/\.xml$/iu.test(name)
        || argv.some(arg => /^--(?:test-dir|output-junit)=/u.test(arg))) return none;
    return { files: [path.posix.join(normalizePath(base), normalizePath(name))],
        proposedFlags: output < 0 ? ['--output-junit', name] : [] };
}

/** Project only authenticated invocation/target pairs. Proposed argv is for a new selection, never for execution. */
export function taskCaseReports(plan: TaskValidationPlan, taskId: string, root?: string): CaseReports[] {
    return plan.descriptor.invocations.map(({ executable, argv }, index) => {
        const proposed = [executable, ...argv];
        const targets = plan.targets.filter(target => target.invocation === index);
        const tool = toolName(executable);
        const gradle = /^gradlew?$/u.test(tool);
        let files: string[] = [];
        let javaAdapter = new Set<string>();
        if (targets.length && isCanonicalTaskId(taskId)) {
            if (tool === 'ctest') {
                const report = ctestReport(argv, `garda-${taskId}-${index + 1}.xml`);
                files = report.files;
                proposed.push(...report.proposedFlags);
            } else if (gradle || /^mvnw?$/u.test(tool)) {
                const tasks = gradle ? gradleTestTasks(argv) : [];
                const owned = gradle && !tasks.length ? []
                    : targets.filter(target => root === undefined || !belongsToOtherRunner(root, plan, target, gradle));
                files = owned.flatMap(target => classReports(target, gradle));
                // Java Maven's package-aware adapter already observes Surefire and Failsafe.
                if (!gradle) javaAdapter = new Set(owned.filter(target => target.path.endsWith('.java'))
                    .flatMap(target => classReports(target, gradle)));
                const reruns = files.length && !argv.includes('--rerun-tasks') ? tasks.filter(task => !task.rerun).reverse() : [];
                for (const task of reruns) proposed.splice(task.index + 2, 0, '--rerun');
            }
        }
        try {
            const report_files = parseValidationReportFiles([...new Set(files)].map(file => ({ path: file, max_bytes: 1024 * 1024 })));
            const requiresOutputFlag = tool === 'ctest' && !argv.includes('--output-junit');
            return { report_files, proposed,
                observed: requiresOutputFlag ? [] : report_files.filter(file => !javaAdapter.has(file.path)) };
        } catch { return { report_files: [], observed: [], proposed: [executable, ...argv] }; }
    });
}

function decodeCaseName(name: string): string {
    const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
    return name.replace(/&(amp|lt|gt|apos|quot|#\d+|#x[\da-fA-F]+);/gu, (token, key: string) => {
        if (entities[key]) return entities[key];
        const code = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : token;
    });
}

interface JUnitCase { name: string; classname: string; skipped: boolean; failed: boolean }

// Read the subset emitted by JUnit writers, without expanding declarations or inspecting embedded log text.
export function readJUnitCases(xml: string): JUnitCase[] | null {
    const stack: string[] = [];
    const cases: JUnitCase[] = [];
    let active: JUnitCase | undefined;
    let rootSeen = false;
    for (let offset = 0; offset < xml.length;) {
        const start = xml.indexOf('<', offset);
        if (!stack.length && xml.slice(offset, start < 0 ? undefined : start).trim()) return null;
        if (start < 0) break;
        const stop = xml.startsWith('<!--', start) ? '-->' : xml.startsWith('<![CDATA[', start) ? ']]>'
            : xml.startsWith('<?', start) ? '?>' : null;
        if (stop) {
            const end = xml.indexOf(stop, start + 2);
            if (end < 0) return null;
            offset = end + stop.length;
            continue;
        }
        const tag = /<(\/?)([\w:.-]+)((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/uy;
        tag.lastIndex = start;
        const match = tag.exec(xml);
        if (!match) return null;
        offset = tag.lastIndex;
        const [, closing, element, attributes] = match;
        if (closing) {
            if (attributes.trim() || stack.pop() !== element) return null;
            if (element === 'testcase') active = undefined;
            continue;
        }
        if (!stack.length) {
            if (rootSeen || (element !== 'testsuite' && element !== 'testsuites')) return null;
            rootSeen = true;
        }
        if (element === 'testcase') {
            // Node's own reporter writes a test without a suite directly under <testsuites>.
            if (active || !['testsuite', 'testsuites'].includes(stack.at(-1)!)) return null;
            const item = { name: '', classname: '', skipped: false, failed: false };
            for (const attr of attributes.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)) {
                if (attr[1] === 'name' || attr[1] === 'classname') {
                    item[attr[1]] = decodeCaseName(attr[2] ?? attr[3]);
                }
            }
            cases.push(item);
            if (!attributes.endsWith('/')) active = item;
        } else if (active && stack.at(-1) === 'testcase') {
            if (element === 'skipped') active.skipped = true;
            if (element === 'failure' || element === 'error') active.failed = true;
        }
        if (!attributes.endsWith('/')) stack.push(element);
    }
    return rootSeen && !stack.length ? cases : null;
}

export function hasJUnitCase(xml: string, target?: string): boolean {
    return readJUnitCases(xml)?.some(({ name }) => !!name && (target === undefined || name === target || name === target + '()')) ?? false;
}

/** Start immediately before this child and close before another runner can replace its output. */
export function observeTaskCaseReports(root: string, taskId: string, files: ValidationReportFile[], excludedPaths: readonly string[]) {
    if (!isCanonicalTaskId(taskId)) throw new Error('Invalid task ID for test report observation.');
    const violations: string[] = [];
    const starts = files.flatMap(file => {
        try {
            return [prepareValidationReportCapture(root, [file], { excludedPaths, excludedRoots: ALL_BUNDLE_NAMES,
                evidenceDirectory: normalizePath(path.relative(root, joinOrchestratorPath(root,
                    `runtime/validation-output/task-test-proof-${taskId}-${randomUUID()}`))) })];
        } catch { violations.push(`Report ${file.path}: could not establish the pre-run observation.`); return []; }
    });
    return (executionId: string) => {
        const reports: ValidationReportCapture[] = [];
        for (const start of starts) {
            const capture = completeValidationReportCapture(root, start, [executionId]);
            if (!capture) continue;
            if (capture.violations.length) violations.push(...capture.violations);
            else if (capture.reports.some(report => /(?:^|\/)build\/test-results\//u.test(report.observation.identity.path)
                && !hasJUnitCase(Buffer.from(report.content_base64, 'base64').toString('utf8')))) {
                violations.push('Gradle JUnit report is incomplete or malformed. Review the process evidence.');
            } else reports.push(capture);
        }
        return { reports, violations };
    };
}
