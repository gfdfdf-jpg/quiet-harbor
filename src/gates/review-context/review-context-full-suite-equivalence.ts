import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadFullSuiteValidationConfig } from '../../core/full-suite-validation-config';
import { readValidationFile, validationDigest } from '../../core/project-validation-identity';
import type { TaskValidationPlan, TaskValidationProcessEvidence } from '../../core/task-validation-plan';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { fullSuiteArtifactSnapshotPath } from '../full-suite/full-suite-report-evidence';
import type { FullSuiteValidationResult } from '../full-suite/full-suite-validation';
import { readAuthenticatedCompileReplay } from '../review/review-artifact-recovery';
import { joinOrchestratorPath, normalizePath, toStringArray } from '../shared/helpers';
import { taskCycleScopeBindingsMatch } from '../task-events-summary/task-events-summary';
import { fullSuiteReportIdentity, type FullSuiteReportDeclarations } from './full-suite-report-identity';
import { getCanonicalReviewContextPath } from './review-context-paths';
import {
    asPlainRecord,
    normalizeEvidenceSha256,
    normalizeFullSuiteValidationPlacementEvidence,
    normalizeNullablePath,
    normalizeNullableString,
    type ReviewContextFullSuiteValidationEvidence
} from './review-context-full-suite-values';
import { readReviewValidationBytes } from './review-validation-invocation';

function executedFullSuiteResultIdentity(repoRoot: string, artifact: Partial<FullSuiteValidationResult>,
    declarations: FullSuiteReportDeclarations, allowProcessOnly = false): unknown {
    const processEvidence = artifact.task_test_process_evidence;
    const processOnly = allowProcessOnly && !declarations.reportFiles.length && artifact.report_attempts === undefined
        && artifact.task_test_execution_proof === undefined && !!artifact.task_test_validation_plan && !!processEvidence?.invocations.length;
    const reports = processOnly ? new Map() : fullSuiteReportIdentity(repoRoot, declarations, { attempts: artifact.report_attempts,
        adapterCaptures: artifact.task_test_execution_proof, process: processEvidence });
    if (reports === null) return null;
    return {
        validation_plan: artifact.task_test_validation_plan ?? null,
        process: processEvidence ? {
            selection_sha256: processEvidence.selection_sha256 ?? null,
            invocations: (processEvidence.invocations ?? []).map(process => ({
                invocation: process.invocation, executable: process.executable, argv: process.argv,
                exit_code: process.exit_code, timed_out: process.timed_out, cancelled: process.cancelled,
                scope_before: process.scope_before, scope_after: process.scope_after
            }))
        } : null,
        reports
    };
}

/** The test counts of a stored suite summary by label. Its durations differ between equal runs and are left out. */
function readKnownTestCounts(summary: readonly string[]): Map<string, string[]> {
    const counted = /\b(\d+) (pass(?:ed|ing)?|fail(?:ed|ing|ures?)?|errors?|skipped|pending|todo|tests?)\b|^# (tests|pass|fail|skipped|todo) (\d+)$|\b(tests run|passed|failed|failures|errors|skipped|tests(?!: *\d+ [a-z])): *(\d+)/giu;
    const counts = new Map<string, string[]>();
    for (const match of summary.flatMap(line => [...line.trim().matchAll(counted)])) {
        // Four letters join the forms of one label: pass, passed, passing.
        const label = (match[2] ?? match[3] ?? match[5]).slice(0, 4).toLowerCase();
        counts.set(label, [...counts.get(label) ?? [], match[1] ?? match[4] ?? match[6]].sort());
    }
    return counts;
}

function haveSameKnownTestCounts(before: readonly string[], after: readonly string[]): boolean {
    const current = readKnownTestCounts(after);
    return [...readKnownTestCounts(before)].every(([label, counts]) => !current.has(label) || isDeepStrictEqual(counts, current.get(label)));
}

/** Whether a suite rebuilt for the preflight that was reviewed reports other test counts than the reviewer saw. */
export function rebuiltSuiteHasOtherTestCounts(reviewedSuite: unknown, currentSuite: unknown): boolean {
    const [reviewed, current] = [asPlainRecord(reviewedSuite), asPlainRecord(currentSuite)];
    const preflightSha256 = asPlainRecord(reviewed?.cycle_binding)?.preflight_sha256;
    return reviewed?.required_for_review === true && current?.required_for_review === true
        && !!preflightSha256 && preflightSha256 === asPlainRecord(current.cycle_binding)?.preflight_sha256
        && !haveSameKnownTestCounts(toStringArray(reviewed.compact_summary), toStringArray(current.compact_summary));
}

export function matchesContextReportEvidence(context: Record<string, unknown>, reportEvidence: {
    report_attempts?: unknown;
    task_test_process_evidence?: unknown;
    task_test_adapter_reports?: unknown;
}): boolean {
    return isDeepStrictEqual(context.report_attempts, reportEvidence.report_attempts)
        && isDeepStrictEqual(context.task_test_process_evidence, reportEvidence.task_test_process_evidence)
        && isDeepStrictEqual(context.task_test_adapter_reports, reportEvidence.task_test_adapter_reports);
}

function readMatchingFullSuiteSnapshot(repoRoot: string, artifactPath: string, sha256: string,
    context: Record<string, unknown>): FullSuiteValidationResult | null {
    const snapshotPath = fullSuiteArtifactSnapshotPath(artifactPath, sha256);
    const snapshot = readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, snapshotPath)));
    if (snapshot.identity.sha256 !== sha256) return null;
    const artifact = JSON.parse(snapshot.bytes.toString('utf8')) as FullSuiteValidationResult;
    return matchesContextReportEvidence(context, {
        report_attempts: artifact.report_attempts,
        task_test_process_evidence: artifact.task_test_process_evidence,
        task_test_adapter_reports: artifact.task_test_execution_proof
    }) ? artifact : null;
}

/** The context digest comes from the original authenticated review receipt. */
export function hasHistoricalFullSuitePass(repoRoot: string, taskId: string, reviewedContext: Record<string, unknown> | null,
    invocationSequence: number): boolean {
    const suite = asPlainRecord(reviewedContext?.full_suite_validation);
    const artifactPath = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-full-suite-validation.json`));
    const sha256 = normalizeEvidenceSha256(suite?.artifact_sha256);
    const cycle = asPlainRecord(suite?.cycle_binding);
    if (!suite || suite.required_for_review !== true || suite.available !== true || suite.enabled !== true
        || suite.status !== 'PASSED' || suite.exit_code !== 0 || suite.timed_out !== false
        || suite.artifact_freshness !== 'current' || suite.cycle_binding_valid !== true
        || !sha256 || normalizeNullablePath(suite.artifact_path) !== normalizePath(artifactPath)
        || !normalizeNullableString(suite.command) || !normalizeFullSuiteValidationPlacementEvidence(suite.placement)
        || cycle?.task_id !== taskId) return false;
    try {
        const artifact = readMatchingFullSuiteSnapshot(repoRoot, artifactPath, sha256, suite);
        if (!artifact || artifact.status !== suite.status || artifact.enabled !== suite.enabled
            || artifact.command !== suite.command || artifact.placement !== suite.placement
            || artifact.exit_code !== suite.exit_code || artifact.timed_out !== suite.timed_out
            || !isDeepStrictEqual(artifact.cycle_binding, cycle)) return false;
        if ((artifact.report_attempts !== undefined || artifact.task_test_execution_proof !== undefined)
            && executedFullSuiteResultIdentity(repoRoot, artifact, {
                command: artifact.command,
                targets: artifact.task_test_validation_plan?.targets.map(target => target.path) ?? [],
                reportFiles: loadFullSuiteValidationConfig(repoRoot).report_files ?? []
            }) === null) return false;
    } catch {
        return false;
    }

    const timelinePath = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    let authenticated = false;
    const inspection = inspectTaskEventFile(timelinePath, taskId, { onIntegrityEvent: event => {
        const details = asPlainRecord(event.details);
        if (event.event_type === 'FULL_SUITE_VALIDATION_PASSED' && event.actor === 'gate' && event.outcome === 'PASS'
            && Number(asPlainRecord(event.integrity)?.task_sequence) < invocationSequence
            && details?.artifact_sha256 === sha256 && normalizeNullablePath(details.artifact_path) === normalizePath(artifactPath)
            && details.command === suite.command && details.exit_code === 0 && details.timed_out === false
            && isDeepStrictEqual(details.cycle_binding, cycle)) {
            authenticated = details.review_reuse_eligible !== false;
        }
    } });
    return authenticated && isAuthenticatedTaskHistoryStatus(inspection.status);
}

/**
 * Compare authenticated executions. For suites without reports, the context that the signed start or result of the review
 * pins binds the original process proof.
 */
export function isEquivalentRebuiltFullSuite(options: {
    repoRoot: string;
    taskId: string | null;
    previous: ReviewContextFullSuiteValidationEvidence;
    previousContext: Record<string, unknown>;
    current: ReviewContextFullSuiteValidationEvidence;
    reportDeclarations: FullSuiteReportDeclarations;
}): boolean {
    const { previous, previousContext, current, repoRoot, taskId, reportDeclarations } = options;
    if (!taskId || previous.status !== 'PASSED' || current.status !== 'PASSED'
        || previous.exit_code !== 0 || current.exit_code !== 0
        || previous.timed_out !== false || current.timed_out !== false
        || !previous.available || !current.available
        || previous.artifact_freshness !== 'current' || current.artifact_freshness !== 'current'
        || previous.cycle_binding_valid !== true || current.cycle_binding_valid !== true
        || !previous.artifact_sha256 || !current.artifact_sha256 || !current.artifact_path
        || previous.artifact_path !== current.artifact_path || current.report_attempts?.length === 0
        || !previous.command || previous.command !== current.command
        || previous.enabled !== true || current.enabled !== true
        || previous.placement !== current.placement
        || !previous.cycle_binding || !current.cycle_binding
        || !isDeepStrictEqual(previous.violations, current.violations)
        || !isDeepStrictEqual(previous.warnings, current.warnings)) {
        return false;
    }
    const timelinePath = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    const sameCycle = isDeepStrictEqual(previous.cycle_binding, current.cycle_binding);
    if (!sameCycle) {
        if (previous.cycle_binding.preflight_path !== current.cycle_binding.preflight_path
            || !previous.cycle_binding.preflight_sha256
            || previous.cycle_binding.preflight_sha256 !== current.cycle_binding.preflight_sha256
            || !taskCycleScopeBindingsMatch(previous.cycle_binding, current.cycle_binding)) return false;
        const replay = readAuthenticatedCompileReplay(timelinePath, taskId, previous.review_type);
        if (!replay?.timestamps.includes(previous.cycle_binding.compile_gate_timestamp || '')
            || replay.timestamps.at(-1) !== current.cycle_binding.compile_gate_timestamp) return false;
    }
    let latest: Readonly<Record<string, unknown>> | null = null;
    let previousNativeResult = false;
    let signedReview: Record<string, unknown> | null = null;
    const inspection = inspectTaskEventFile(timelinePath, taskId, {
        onIntegrityEvent: event => {
            if (/^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u.test(String(event.event_type))) {
                latest = event;
            }
            const details = asPlainRecord(event.details);
            if (event.event_type === 'FULL_SUITE_VALIDATION_PASSED' && event.actor === 'gate' && event.outcome === 'PASS'
                && details?.artifact_sha256 === previous.artifact_sha256
                && normalizeNullablePath(details.artifact_path) === previous.artifact_path
                && details.command === previous.command && details.exit_code === 0 && details.timed_out === false
                && isDeepStrictEqual(details.cycle_binding, previous.cycle_binding)) {
                previousNativeResult = details.review_reuse_eligible !== false;
            }
            if (previousNativeResult && details?.review_type === previous.review_type
                && asPlainRecord(latest?.details)?.artifact_sha256 === previous.artifact_sha256) {
                if (event.event_type === 'REVIEWER_DELEGATION_STARTED' && event.actor === 'orchestrator') signedReview = details;
                else if (event.event_type === 'REVIEW_RECORDED' && event.actor === 'gate') {
                    signedReview = event.outcome === 'PASS' ? details : null;
                }
            }
        }
    });
    const event = latest as Readonly<Record<string, unknown>> | null;
    const details = asPlainRecord(event?.details);
    // onIntegrityEvent visits signed events only, so a legacy-prefixed history is a genuine PASS here.
    const authenticated = isAuthenticatedTaskHistoryStatus(inspection.status)
        && previousNativeResult
        && event?.event_type === 'FULL_SUITE_VALIDATION_PASSED'
        && event.actor === 'gate'
        && event.outcome === 'PASS'
        && details?.artifact_sha256 === current.artifact_sha256
        && details.review_reuse_eligible !== false
        && normalizeNullablePath(details.artifact_path) === current.artifact_path
        && details.command === current.command
        && details.exit_code === 0
        && details.timed_out === false
        && isDeepStrictEqual(details.cycle_binding, current.cycle_binding);
    if (!authenticated) return false;

    try {
        const currentBytes = readReviewValidationBytes(current.artifact_path);
        if (validationDigest(currentBytes) !== current.artifact_sha256) return false;
        const currentArtifact = JSON.parse(currentBytes.toString('utf8')) as FullSuiteValidationResult;
        const signed = signedReview as Record<string, unknown> | null;
        // A start event names no context path: launch gates accept only the canonical one.
        const reviewedPath = signed && (normalizeNullablePath(signed.review_context_path)
            ?? getCanonicalReviewContextPath(path.dirname(current.artifact_path), taskId, previous.review_type));
        const processOnly = !reportDeclarations.reportFiles.length && previousContext.report_attempts === undefined
            && previousContext.task_test_adapter_reports === undefined && !!reviewedPath;
        let previousArtifact: Partial<FullSuiteValidationResult>;
        if (processOnly) {
            const reviewed = readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, path.resolve(repoRoot, reviewedPath))));
            if (reviewed.identity.sha256 !== signed?.review_context_sha256
                || !isDeepStrictEqual(JSON.parse(reviewed.bytes.toString('utf8')).full_suite_validation, previousContext)) return false;
            previousArtifact = {
                task_test_validation_plan: previousContext.validation_plan as TaskValidationPlan,
                task_test_process_evidence: previousContext.task_test_process_evidence as TaskValidationProcessEvidence
            };
        } else {
            const snapshotPath = fullSuiteArtifactSnapshotPath(current.artifact_path, previous.artifact_sha256);
            const snapshot = readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, snapshotPath)));
            if (snapshot.identity.sha256 !== previous.artifact_sha256) return false;
            previousArtifact = JSON.parse(snapshot.bytes.toString('utf8')) as FullSuiteValidationResult;
            if (!matchesContextReportEvidence(previousContext, {
                report_attempts: previousArtifact.report_attempts,
                task_test_process_evidence: previousArtifact.task_test_process_evidence,
                task_test_adapter_reports: previousArtifact.task_test_execution_proof
            })) return false;
        }
        const before = executedFullSuiteResultIdentity(repoRoot, previousArtifact, reportDeclarations, processOnly);
        const after = executedFullSuiteResultIdentity(repoRoot, currentArtifact, reportDeclarations, processOnly);
        return before !== null && after !== null && isDeepStrictEqual(before, after)
            && (!processOnly || haveSameKnownTestCounts(previous.compact_summary, current.compact_summary));
    } catch {
        return false;
    }
}
