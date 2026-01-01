import { classReports, declaredBuildTools, readJUnitCases } from './task-test-case-reports';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { isCanonicalTaskId } from '../../core/task-ids';
import { parseCommandChain } from '../../core/command-line';
import { readValidationFile } from '../../core/project-validation-identity';
import { prepareValidationReportCapture, completeValidationReportCapture } from '../../core/validation-report-capture';
import type { ValidationReportCapture, ValidationReportCaptureStart } from '../../core/validation-report-contract';
import { joinOrchestratorPath, normalizePath } from '../../core/orchestrator-paths';
import { assertFreshValidationReport } from '../../core/validation-report-capture';
import { taskValidationProcessViolations, reusableTaskValidationPlan, type TaskValidationPlan } from '../../core/task-validation-plan';
import { isPlainRecord } from '../../core/records';
import { validationDigest } from '../../core/project-validation-identity';

export function taskTestProcessEvidenceViolations(plan: TaskValidationPlan | undefined, artifact: unknown): string[] {
    if (!isPlainRecord(artifact)) return ['Task test process integrity: invalid execution artifact. Rerun selected own tests.'];
    if (!plan?.binding) return ['Task test process identity is insufficient for reuse in this scope. Select current own tests and rerun task-test-validation; retain the old result unchanged.'];
    plan = reusableTaskValidationPlan(plan, artifact.task_test_validation_plan) ?? plan;
    const violations = taskValidationProcessViolations(plan, artifact.task_test_process_evidence);
    const expectedScope = validationDigest([isPlainRecord(artifact.cycle_binding) ? artifact.cycle_binding.scope_binding : undefined, plan]);
    if (isPlainRecord(artifact.task_test_process_evidence) && Array.isArray(artifact.task_test_process_evidence.invocations)
        && artifact.task_test_process_evidence.invocations.some(invocation => !isPlainRecord(invocation)
            || invocation.scope_before !== expectedScope))
        violations.push('Task test process integrity: execution scope differs from its selected cycle. Select current own tests and rerun task-test-validation.');
    return violations;
}

/** Adapter observations are informational; missing/unsupported reports never revoke process PASS. */
export const TASK_TEST_ADAPTERS = Object.freeze([{ id: 'maven-junit', version: 1, supports: isMaven }]);

interface TargetCapture { target: string; className: string; starts: ValidationReportCaptureStart[] }

function isMaven(command: string): boolean {
    try {
        const tokens = parseCommandChain(command)[0];
        return /^(?:mvn|mvnw)(?:\.cmd|\.bat|\.exe)?$/iu.test(path.posix.basename(tokens[0].replace(/\\/gu, '/')));
    } catch { return false; }
}

function mavenTargetLayout(target: string): { module: string; className: string } | null {
    const parts = target.split(/(?:^|\/)src\/test\/java\//u);
    if (parts.length !== 2 || !target.endsWith('.java') || /[\\:]/u.test(target)
        || target.split('/').some(part => !part || part === '.' || part === '..')) return null;
    const classes = parts[1].slice(0, -'.java'.length).split('/');
    if (!classes.every(part => /^[A-Za-z_$][\w$]*$/u.test(part))) return null;
    return { module: parts[0], className: classes.join('.') };
}

function reportPath(module: string, directory: string, className: string): string {
    return path.posix.join(module, 'target', directory, `TEST-${className}.xml`);
}

/** Match retained Maven reports to the selected JVM sources, including declared class selectors. */
export function taskTestAdapterReportsCoverTargets(command: string, targets: readonly string[],
    reports: ReadonlyMap<string, string>, plan?: TaskValidationPlan): boolean {
    if (!isMaven(command)) return true;
    const jvmTargets = targets.filter(target => /\.(?:java|kt|scala|groovy)$/u.test(target));
    return jvmTargets.length > 0 && jvmTargets.every(target => {
        if (!target.endsWith('.java')) {
            const declared = plan?.targets.find(entry => entry.path === target);
            if (plan && !declared) return false;
            const invocation = declared && plan?.descriptor.invocations[declared.invocation];
            if (invocation && !isMaven(invocation.executable)) return false;
            return classReports(declared ?? { path: target, selector: '' }, false).some(file => reports.has(file));
        }
        const layout = mavenTargetLayout(target);
        return layout !== null && ['surefire-reports', 'failsafe-reports'].some(directory =>
            reports.has(reportPath(layout.module, directory, layout.className)));
    });
}

/** Pure retained-evidence check: navigator reads never probe report files or rerun Git. */
export function taskTestExecutionProofSatisfied(command: string, targets: readonly string[], value: unknown): boolean {
    if (!isMaven(command) || !targets.length) return true;
    if (!Array.isArray(value)) return false;
    try {
        return targets.every(target => {
            const layout = mavenTargetLayout(target);
            if (!layout) return false;
            const { module, className } = layout;
            return (value as ValidationReportCapture[]).some(capture => !capture.violations.length && capture.reports.some(report => {
                const relative = report.observation.identity.path;
                if (!['surefire-reports', 'failsafe-reports'].some(directory => relative === reportPath(module, directory, className))) return false;
                const index = capture.start.declarations.findIndex(declaration => declaration.path === relative);
                if (index < 0) return false;
                const started = [capture.start.anchor.created_ns, capture.start.anchor.modified_ns, capture.start.anchor.changed_ns]
                    .map(BigInt).reduce((latest, time) => time > latest ? time : latest);
                assertFreshValidationReport(report.observation, capture.start.before[index], started, capture.completed_at);
                const bytes = Buffer.from(report.content_base64, 'base64');
                if (createHash('sha256').update(bytes).digest('hex') !== report.observation.identity.sha256) return false;
                return readJUnitCases(bytes.toString('utf8'))?.some(test =>
                    test.classname === className && !test.skipped && !test.failed) ?? false;
            }));
        });
    } catch { return false; }
}

export function startTaskTestExecutionProof(root: string, command: string, targets: readonly string[], taskId: string): TargetCapture[] {
    if (!isCanonicalTaskId(taskId) || !TASK_TEST_ADAPTERS.some(adapter => adapter.supports(command))) return [];
    return targets.flatMap(target => {
        try {
        const source = readValidationFile(root, target).bytes.toString('utf8');
        const layout = mavenTargetLayout(target);
        const packageName = /^\s*package\s+([\w.]+)\s*;/mu.exec(source)?.[1];
        const simple = path.posix.basename(target, '.java');
        if (!layout)
            throw new Error(`Cannot prove Maven execution for ${target}. Select an explicit supported test runner.`);
        const className = packageName ? `${packageName}.${simple}` : simple;
        if (className !== layout.className)
            throw new Error(`Ambiguous Maven class layout for ${target}. Use a supported runner with an explicit target and report binding.`);
        const starts = ['surefire-reports', 'failsafe-reports'].map(directory => prepareValidationReportCapture(root,
            [{ path: reportPath(layout.module, directory, className), max_bytes: 1024 * 1024 }],
            { evidenceDirectory: normalizePath(path.relative(root, joinOrchestratorPath(root, `runtime/validation-output/task-test-proof-${taskId}-${randomUUID()}`))),
                excludedPaths: targets })!);
        return [{ target, className, starts }];
        } catch { return []; } // Unsupported layout/report location falls back to generic evidence.
    });
}

function missingMavenCase(target: string): string {
    return `Maven adapter finding: no fresh unskipped Surefire/Failsafe testcase was observed for ${target}.`;
}

/**
 * Drop the finding of a guessed report that does not exist when another selected runner reported the same test.
 * A module that declares both build tools, or holds an old report of the silent one, keeps the finding.
 */
export function discardDisprovedReportGuesses(root: string, plan: TaskValidationPlan, proofs: ReturnType<typeof completeTaskTestExecutionProof>[]): typeof proofs {
    const captured = new Set(proofs.flatMap(proof => proof.reports).flatMap(capture =>
        capture.reports.map(report => report.observation.identity.path)));
    const disproved = plan.targets.flatMap(target => {
        const gradle = classReports(target, true), surefire = classReports(target, false);
        const maven = [...surefire, ...surefire.map(file => file.replace('/surefire-reports/', '/failsafe-reports/'))];
        const byGradle = gradle.some(file => captured.has(file)), byMaven = maven.some(file => captured.has(file));
        const declared = declaredBuildTools(root, target);
        if (byGradle === byMaven || (declared.gradle && declared.maven)
            || (byGradle ? maven : gradle).some(file => fs.existsSync(path.join(root, file)))) return [];
        return byGradle ? [missingMavenCase(target.path), ...maven.map(file => `Report ${file}: ENOENT`)]
            : gradle.map(file => `Report ${file}: ENOENT`);
    });
    return proofs.map(proof => ({ ...proof,
        violations: proof.violations.filter(finding => !disproved.some(prefix => finding.startsWith(prefix))) }));
}

export function completeTaskTestExecutionProof(root: string, captures: TargetCapture[], executionIds?: readonly string[]): {
    reports: ValidationReportCapture[]; violations: string[];
} {
    const reports: ValidationReportCapture[] = [], violations: string[] = [];
    for (const capture of captures) {
        const attempts = capture.starts.flatMap(start => {
            try { const attempt = completeValidationReportCapture(root, start, executionIds); return attempt ? [attempt] : []; }
            catch { return []; }
        });
        const observations = attempts.flatMap(attempt => attempt.reports.map(report => ({
            valid: !attempt.violations.length,
            cases: readJUnitCases(Buffer.from(report.content_base64, 'base64').toString('utf8'))
        })));
        // Failed cases ran, but cannot serve as successful retained proof.
        const proof = observations.some(({ valid, cases }) => valid && cases?.some(test =>
            test.classname === capture.className && !test.skipped));
        reports.push(...attempts.filter(attempt => attempt.reports.length > 0));
        if (!proof) violations.push(`${missingMavenCase(capture.target)} Review the declared runner, target mapping and process evidence.`);
        if (observations.some(({ cases }) => cases?.some(test => test.skipped || test.failed)))
            violations.push(`Maven adapter finding: retained cases for ${capture.target} include skipped, failed or errored observations. Resolve these facts in the existing independent review.`);
    }
    return { reports, violations };
}
