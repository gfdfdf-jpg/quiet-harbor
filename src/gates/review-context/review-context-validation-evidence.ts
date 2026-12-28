import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadFullSuiteValidationConfig } from '../../core/full-suite-validation-config';
import { hasSameBoundPath } from '../../core/paths';
import { validationDigest } from '../../core/project-validation-identity';
import { readBoundedTaskPlanFile } from '../../core/task-plan-read';
import type { TaskValidationPlan, TaskValidationProcessEvidence } from '../../core/task-validation-plan';
import type { ValidationReportCapture } from '../../core/validation-report-contract';
import { baselineCheckReviewAdmissionViolations } from '../full-suite/baseline-checks';
import { inspectFullSuiteReports, type FullSuiteReportAttempt } from '../full-suite/full-suite-report-evidence';
import type { FullSuiteValidationResult } from '../full-suite/full-suite-validation';
import { isFullSuiteNotRequiredForDocsOnlyScope } from '../full-suite/full-suite-validation-results';
import { loadTaskFullSuiteConfig, MISSING_TASK_TEST_SELECTION, STALE_TASK_TEST_SELECTION } from '../full-suite/task-full-suite-config';
import { taskTestProcessEvidenceViolations } from '../full-suite/task-test-execution-proof';
import {
    fileSha256,
    stringSha256,
    joinOrchestratorPath,
    normalizePath,
    toStringArray
} from '../shared/helpers';
import {
    getCycleBindingSnapshotFromPayload,
    taskCycleScopeBindingsMatch
} from '../task-events-summary/task-events-summary';
import { readCurrentCompileGateEvidence, type CurrentCompileGateEvidence } from './review-context-compile-gate-evidence';
import { isEquivalentRebuiltFullSuite, matchesContextReportEvidence } from './review-context-full-suite-equivalence';
import {
    asPlainRecord,
    normalizeEvidenceSha256,
    normalizeFullSuiteValidationPlacementEvidence,
    normalizeFullSuiteValidationStatus,
    normalizeNullableBoolean,
    normalizeNullableNumber,
    normalizeNullablePath,
    normalizeNullableString,
    type ReviewContextFullSuiteValidationEvidence
} from './review-context-full-suite-values';
import { readReviewValidationBytes } from './review-validation-invocation';

export { readCurrentCompileGateEvidence, type CurrentCompileGateEvidence } from './review-context-compile-gate-evidence';
export { hasHistoricalFullSuitePass } from './review-context-full-suite-equivalence';
export { buildFullSuiteValidationEvidenceMarkdown } from './review-context-full-suite-markdown';
export type { ReviewContextFullSuiteValidationEvidence } from './review-context-full-suite-values';

type TaskFullSuite = ReturnType<typeof loadTaskFullSuiteConfig>;

interface FullSuiteValidationEvidenceOptions {
    repoRoot: string;
    taskId: string | null;
    reviewType: string;
    preflightPath: string;
    preflightSha256: string | null;
    /** Only inspection of an existing context may use its authenticated reviewed-tree selection. */
    reviewedPreflightSha256?: string | null;
}

const SUITE_SCOPE_PREFLIGHT_MAX_BYTES = 1024 * 1024;

function normalizePositiveDurationMs(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return null;
    }
    return Math.round(value);
}

function formatDurationMsForReviewContext(durationMs: number | null): string | null {
    if (durationMs == null) {
        return null;
    }
    if (durationMs < 1000) {
        return `${durationMs} ms`;
    }
    const trimSeconds = (seconds: number): string => seconds.toFixed(1).replace(/\.0$/, '');
    const totalSeconds = durationMs / 1000;
    if (totalSeconds < 60) {
        return `${trimSeconds(totalSeconds)}s`;
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    const remainingSeconds = totalSeconds - totalMinutes * 60;
    if (totalMinutes < 60) {
        return `${totalMinutes}m ${trimSeconds(remainingSeconds)}s`;
    }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}h ${minutes}m ${trimSeconds(remainingSeconds)}s`;
}

function isReviewReadyFullSuiteStatus(status: FullSuiteValidationResult['status'] | null): boolean {
    return status === 'PASSED' || status === 'WARNED';
}

function formatFullSuiteEvidenceReference(
    label: string,
    evidence: Pick<ReviewContextFullSuiteValidationEvidence, 'artifact_path' | 'artifact_sha256' | 'status' | 'artifact_freshness' | 'cycle_binding_valid' | 'mismatch_reason'>
): string {
    return `${label} artifact_path='${evidence.artifact_path || 'missing'}', ` +
        `artifact_sha256=${evidence.artifact_sha256 || 'missing'}, ` +
        `status=${evidence.status || 'missing'}, freshness=${evidence.artifact_freshness || 'missing'}, ` +
        `cycle_binding_valid=${evidence.cycle_binding_valid == null ? 'unknown' : String(evidence.cycle_binding_valid)}` +
        `${evidence.mismatch_reason ? `, mismatch_reason='${evidence.mismatch_reason}'` : ''}`;
}

function isCurrentCompiledDocsOnlyScope(
    options: FullSuiteValidationEvidenceOptions,
    compile: CurrentCompileGateEvidence
): boolean {
    const expectedSha256 = normalizeEvidenceSha256(options.preflightSha256);
    const preflightPath = path.resolve(options.repoRoot, options.preflightPath);
    const cycle = compile.cycle_binding;
    if (!options.taskId || !expectedSha256 || !cycle
        || normalizeNullablePath(cycle.preflight_path) !== normalizePath(preflightPath)
        || cycle.preflight_sha256 !== expectedSha256
        || compile.status !== 'PASSED' || !compile.timeline_timestamp_utc
        || cycle.compile_gate_timestamp !== compile.timeline_timestamp_utc) {
        return false;
    }
    try {
        const content = readBoundedTaskPlanFile(options.repoRoot, preflightPath, SUITE_SCOPE_PREFLIGHT_MAX_BYTES);
        if (content == null || stringSha256(content) !== expectedSha256) return false;
        const preflight = asPlainRecord(JSON.parse(content));
        return preflight?.task_id === options.taskId
            && isFullSuiteNotRequiredForDocsOnlyScope(preflight);
    } catch {
        return false;
    }
}

/**
 * Review admission: task test validation binding, plus a green result for every declared baseline check until all
 * required reviews passed (also when the task test suite itself is disabled).
 */
export function getReviewContextFullSuiteValidationViolations(options: {
    repoRoot: string;
    taskId: string | null;
    reviewType: string;
    preflightPath: string;
    preflightSha256: string | null;
    reviewContext: Record<string, unknown> | null;
}): string[] {
    return [...baselineCheckReviewAdmissionViolations(options.repoRoot, options.taskId ?? ''), ...getFullSuiteBindingViolations(options)];
}

function getCurrentSuiteEvidenceFailures(
    currentEvidence: ReviewContextFullSuiteValidationEvidence,
    currentConfig: TaskFullSuite['config']
): string[] {
    const failures: string[] = [];
    if (!currentEvidence.available) {
        failures.push('current task test artifact is missing or unreadable');
    }
    if (!isReviewReadyFullSuiteStatus(currentEvidence.status)) {
        failures.push(`current task test status is '${currentEvidence.status || 'missing'}'`);
    }
    if (currentEvidence.artifact_sha256 == null) {
        failures.push('current task test artifact sha256 is missing');
    }
    if (currentEvidence.cycle_binding_valid !== true) {
        failures.push('current task test cycle binding is not valid');
    }
    if (currentEvidence.command !== currentConfig.command) {
        failures.push(
            `current task test command '${currentEvidence.command || 'missing'}' does not match effective task command '${currentConfig.command || 'missing'}'`
        );
    }
    if (currentEvidence.enabled !== currentConfig.enabled) {
        failures.push(
            `current task test enabled flag '${currentEvidence.enabled == null ? 'missing' : String(currentEvidence.enabled)}' does not match workflow-config enabled flag '${String(currentConfig.enabled)}'`
        );
    }
    if (currentEvidence.placement !== currentConfig.placement) {
        failures.push(
            `current task test placement '${currentEvidence.placement || 'missing'}' does not match workflow-config placement '${currentConfig.placement}'`
        );
    }
    return failures;
}

function readContextSuiteEvidence(
    rawContextEvidence: Record<string, unknown>,
    reviewType: string
): ReviewContextFullSuiteValidationEvidence {
    return {
        review_type: normalizeNullableString(rawContextEvidence.review_type) || reviewType,
        required_for_review: rawContextEvidence.required_for_review === true,
        placement: normalizeFullSuiteValidationPlacementEvidence(rawContextEvidence.placement),
        artifact_path: normalizeNullablePath(rawContextEvidence.artifact_path),
        artifact_sha256: normalizeEvidenceSha256(rawContextEvidence.artifact_sha256),
        artifact_freshness: normalizeNullableString(rawContextEvidence.artifact_freshness) || 'missing',
        available: rawContextEvidence.available === true,
        status: normalizeFullSuiteValidationStatus(rawContextEvidence.status),
        enabled: normalizeNullableBoolean(rawContextEvidence.enabled),
        command: normalizeNullableString(rawContextEvidence.command),
        exit_code: normalizeNullableNumber(rawContextEvidence.exit_code),
        timed_out: normalizeNullableBoolean(rawContextEvidence.timed_out),
        duration_ms: normalizeNullableNumber(rawContextEvidence.duration_ms),
        duration_human: normalizeNullableString(rawContextEvidence.duration_human),
        output_artifact_path: normalizeNullablePath(rawContextEvidence.output_artifact_path),
        output_retention: asPlainRecord(rawContextEvidence.output_retention),
        ...(Array.isArray(rawContextEvidence.report_attempts)
            ? { report_attempts: rawContextEvidence.report_attempts as FullSuiteReportAttempt[] } : {}),
        ...(asPlainRecord(rawContextEvidence.validation_plan)
            ? { validation_plan: rawContextEvidence.validation_plan as unknown as TaskValidationPlan } : {}),
        ...(asPlainRecord(rawContextEvidence.task_test_process_evidence)
            ? { task_test_process_evidence: rawContextEvidence.task_test_process_evidence as unknown as TaskValidationProcessEvidence } : {}),
        ...(Array.isArray(rawContextEvidence.task_test_adapter_reports)
            ? { task_test_adapter_reports: rawContextEvidence.task_test_adapter_reports as ValidationReportCapture[] } : {}),
        compact_summary: toStringArray(rawContextEvidence.compact_summary, { trimValues: true }),
        violations: toStringArray(rawContextEvidence.violations, { trimValues: true }),
        warnings: toStringArray(rawContextEvidence.warnings, { trimValues: true }),
        cycle_binding: asPlainRecord(rawContextEvidence.cycle_binding) as FullSuiteValidationResult['cycle_binding'] | null,
        matches_current_preflight: normalizeNullableBoolean(rawContextEvidence.matches_current_preflight),
        compile_gate_artifact_path: normalizeNullablePath(rawContextEvidence.compile_gate_artifact_path),
        compile_gate_timestamp_utc: normalizeNullableString(rawContextEvidence.compile_gate_timestamp_utc),
        compile_gate_status: normalizeNullableString(rawContextEvidence.compile_gate_status),
        matches_current_compile_gate: normalizeNullableBoolean(rawContextEvidence.matches_current_compile_gate),
        cycle_binding_valid: normalizeNullableBoolean(rawContextEvidence.cycle_binding_valid),
        mismatch_reason: normalizeNullableString(rawContextEvidence.mismatch_reason),
        parse_error: normalizeNullableString(rawContextEvidence.parse_error) || undefined
    };
}

function getStaleSuiteBindingReasons(options: {
    repoRoot: string;
    taskId: string | null;
    rawContextEvidence: Record<string, unknown>;
    contextEvidence: ReviewContextFullSuiteValidationEvidence;
    currentEvidence: ReviewContextFullSuiteValidationEvidence | null;
    currentTaskFullSuite: TaskFullSuite;
}): string[] {
    const { rawContextEvidence, contextEvidence, currentEvidence, currentTaskFullSuite } = options;
    const currentConfig = currentTaskFullSuite.config;
    const currentRequiresPreReviewBinding = currentEvidence?.required_for_review === true;
    const staleReasons: string[] = [];
    if (currentRequiresPreReviewBinding && contextEvidence.required_for_review !== true) {
        staleReasons.push('context says task-test validation is not required before this review');
    }
    if (!currentRequiresPreReviewBinding && contextEvidence.required_for_review === true) {
        staleReasons.push('context says task-test validation is required before this review but current scope or workflow config does not require it');
    }
    if (currentRequiresPreReviewBinding && !contextEvidence.available) {
        staleReasons.push('context task test artifact was unavailable when the review context was built');
    }
    if (currentRequiresPreReviewBinding && !isReviewReadyFullSuiteStatus(contextEvidence.status)) {
        staleReasons.push(`context task test status is '${contextEvidence.status || 'missing'}'`);
    }
    if (currentRequiresPreReviewBinding && contextEvidence.artifact_freshness !== 'current') {
        staleReasons.push(`context task test freshness is '${contextEvidence.artifact_freshness}'`);
    }
    if (currentRequiresPreReviewBinding && contextEvidence.cycle_binding_valid !== true) {
        staleReasons.push('context task test cycle binding is not valid');
    }
    if (currentRequiresPreReviewBinding && !contextEvidence.artifact_sha256) {
        staleReasons.push('context task test artifact sha256 is missing');
    } else if (currentRequiresPreReviewBinding && currentEvidence && contextEvidence.artifact_sha256 !== currentEvidence.artifact_sha256
        && !isEquivalentRebuiltFullSuite({ repoRoot: options.repoRoot, taskId: options.taskId,
            previous: contextEvidence, previousContext: rawContextEvidence, current: currentEvidence, reportDeclarations: { command: currentConfig.command,
                targets: currentTaskFullSuite.selection.targets, plan: currentTaskFullSuite.selection.plan,
                reportFiles: currentConfig.report_files ?? [] } })) {
        staleReasons.push('context task test artifact sha256 does not match the current task test artifact');
    } else if (currentRequiresPreReviewBinding && contextEvidence.artifact_sha256 === currentEvidence.artifact_sha256
        && !matchesContextReportEvidence(rawContextEvidence, currentEvidence)) {
        staleReasons.push('context task test report or process evidence does not match the authenticated task test artifact');
    }
    const contextArtifactPath = contextEvidence.artifact_path == null
        ? null
        : normalizePath(contextEvidence.artifact_path).toLowerCase();
    const currentArtifactPath = currentEvidence?.artifact_path == null
        ? null
        : normalizePath(currentEvidence.artifact_path).toLowerCase();
    if (currentRequiresPreReviewBinding && !contextArtifactPath) {
        staleReasons.push('context task test artifact path is missing');
    } else if (currentRequiresPreReviewBinding && currentArtifactPath && contextArtifactPath !== currentArtifactPath) {
        staleReasons.push('context task test artifact path does not match the current task test artifact');
    }
    // Task tests turned off mid-task: the rebuilt context copies enabled/placement from the old run artifact, so
    // comparing them would refuse every rebuild. Like the command check, bind them while tests are enabled or are
    // required before this review (now or by the context); turning tests back on still demands a fresh run above.
    const configBindingApplies = currentConfig.enabled === true || currentRequiresPreReviewBinding
        || contextEvidence.required_for_review === true;
    if (configBindingApplies && contextEvidence.enabled !== currentConfig.enabled) {
        staleReasons.push(
            `context task test enabled flag '${contextEvidence.enabled == null ? 'missing' : String(contextEvidence.enabled)}' does not match workflow-config enabled flag '${String(currentConfig.enabled)}'`
        );
    }
    if (contextEvidence.command !== currentConfig.command && (currentRequiresPreReviewBinding
        || !isAuthenticatedNonGatingTaskTestCommand(options.repoRoot, contextEvidence.command, currentTaskFullSuite.selection))) {
        staleReasons.push(
            `context task test command '${contextEvidence.command || 'missing'}' does not match effective task command '${currentConfig.command || 'missing'}'`
        );
    }
    if (configBindingApplies && contextEvidence.placement !== currentConfig.placement) {
        staleReasons.push(
            `context task test placement '${contextEvidence.placement || 'missing'}' does not match workflow-config placement '${currentConfig.placement}'`
        );
    }
    return staleReasons;
}

function getFullSuiteBindingViolations(options: {
    repoRoot: string;
    taskId: string | null;
    reviewType: string;
    preflightPath: string;
    preflightSha256: string | null;
    reviewContext: Record<string, unknown> | null;
}): string[] {
    const reviewContext = asPlainRecord(options.reviewContext);
    const rawContextEvidence = asPlainRecord(reviewContext?.full_suite_validation);
    const reviewedPreflightSha256 = reviewContext?.preflight_sha256 === options.preflightSha256
        && rawContextEvidence?.available === true
        && isReviewReadyFullSuiteStatus(normalizeFullSuiteValidationStatus(rawContextEvidence.status))
        ? options.preflightSha256 : null;
    const currentEvidence = buildFullSuiteValidationEvidence({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightPath: options.preflightPath,
        preflightSha256: options.preflightSha256,
        reviewedPreflightSha256
    });
    const currentTaskFullSuite = loadTaskFullSuiteConfig(options.repoRoot, options.taskId, reviewedPreflightSha256);
    const currentConfig = currentTaskFullSuite.config;
    const currentRequiresPreReviewBinding = currentEvidence?.required_for_review === true;
    if (!currentEvidence && !rawContextEvidence) {
        return [];
    }

    if (currentRequiresPreReviewBinding) {
        const currentEvidenceFailures = getCurrentSuiteEvidenceFailures(currentEvidence, currentConfig);
        if (currentEvidenceFailures.length > 0) {
            return [
                'review context task test validation binding cannot be trusted because current task test evidence is not a valid pre-review PASS/WARNED binding ' +
                `(${currentEvidenceFailures.join('; ')}; ${formatFullSuiteEvidenceReference('current', currentEvidence)}).`
            ];
        }
    }

    if (!rawContextEvidence) {
        if (currentRequiresPreReviewBinding) {
            return [
                'review context task test validation binding is missing even though task test validation is required before this review ' +
                `(${formatFullSuiteEvidenceReference('current', currentEvidence)}).`
            ];
        }
        return [];
    }

    const contextEvidence = readContextSuiteEvidence(rawContextEvidence, options.reviewType);
    const staleReasons = getStaleSuiteBindingReasons({
        repoRoot: options.repoRoot, taskId: options.taskId, rawContextEvidence, contextEvidence, currentEvidence, currentTaskFullSuite
    });
    if (staleReasons.length === 0) {
        return [];
    }

    return [
        'review context task test validation binding is stale ' +
        `(${staleReasons.join('; ')}; ${formatFullSuiteEvidenceReference('context', contextEvidence)}; ` +
        `${currentEvidence ? formatFullSuiteEvidenceReference('current', currentEvidence) : `current workflow-config enabled=${String(currentConfig.enabled)}, placement='${currentConfig.placement}', command='${currentConfig.command || 'missing'}'`}). ` +
        'Rebuild the review context after the latest task test validation evidence before launching the reviewer.'
    ];
}

/**
 * A lane that does not wait for task tests may keep a context built before the task narrowed its
 * selection. Its command still stays bound: only the configured workflow command or the latest
 * authenticated task selection is accepted, never an arbitrary context value.
 */
function isAuthenticatedNonGatingTaskTestCommand(repoRoot: string, command: string | null,
    selection: ReturnType<typeof loadTaskFullSuiteConfig>['selection']): boolean {
    if (command !== null && command === selection.reviewedPreflight?.command) return true;
    return command === loadFullSuiteValidationConfig(repoRoot).command;
}

/** The record of a suite whose artifact cannot be used; it keeps the fields and their order of a readable one. */
function buildUnavailableSuiteEvidence(
    scope: { reviewType: string; requiredForReview: boolean; placement: TaskFullSuite['config']['placement']; compile: CurrentCompileGateEvidence },
    suite: Pick<ReviewContextFullSuiteValidationEvidence, 'artifact_path' | 'enabled' | 'command'>
        & Partial<Pick<ReviewContextFullSuiteValidationEvidence, 'artifact_sha256' | 'artifact_freshness' | 'parse_error'>>,
    missingReason: string
): ReviewContextFullSuiteValidationEvidence {
    return {
        review_type: scope.reviewType,
        required_for_review: scope.requiredForReview,
        placement: scope.placement,
        artifact_path: suite.artifact_path,
        artifact_sha256: suite.artifact_sha256 ?? null,
        artifact_freshness: suite.artifact_freshness ?? (scope.requiredForReview ? 'missing' : 'not_required_for_review'),
        available: false,
        status: null,
        enabled: suite.enabled,
        command: suite.command,
        exit_code: null,
        timed_out: null,
        duration_ms: null,
        duration_human: null,
        output_artifact_path: null,
        output_retention: null,
        compact_summary: [],
        violations: [],
        warnings: [],
        cycle_binding: null,
        matches_current_preflight: null,
        compile_gate_artifact_path: scope.compile.artifact_path,
        compile_gate_timestamp_utc: scope.compile.timeline_timestamp_utc,
        compile_gate_status: scope.compile.status,
        matches_current_compile_gate: null,
        cycle_binding_valid: null,
        mismatch_reason: scope.requiredForReview ? missingReason : null,
        ...(suite.parse_error === undefined ? {} : { parse_error: suite.parse_error })
    };
}

interface SuiteCycleComparison {
    matchesCurrentPreflight: boolean;
    matchesCurrentCompileGate: boolean;
    valid: boolean;
    mismatchReason: string | null;
}

function compareSuiteCycleBinding(
    options: FullSuiteValidationEvidenceOptions,
    cycleBinding: FullSuiteValidationResult['cycle_binding'] | null,
    compileGateEvidence: CurrentCompileGateEvidence
): SuiteCycleComparison {
    if (!cycleBinding) {
        return {
            matchesCurrentPreflight: false,
            matchesCurrentCompileGate: false,
            valid: false,
            mismatchReason: 'Task test validation artifact is missing cycle_binding.'
        };
    }
    const expectedPreflightPath = normalizePath(options.preflightPath);
    const actualPreflightPath = normalizeNullablePath(cycleBinding.preflight_path);
    const actualPreflightSha256 = String(cycleBinding.preflight_sha256 || '').trim().toLowerCase();
    const actualTaskId = String(cycleBinding.task_id || '').trim();
    const actualCompileGateTimestamp = cycleBinding.compile_gate_timestamp == null
        ? null
        : String(cycleBinding.compile_gate_timestamp || '').trim() || null;
    const currentCycle = compileGateEvidence.cycle_binding;
    const candidateCycle = getCycleBindingSnapshotFromPayload({ cycle_binding: cycleBinding }, options.repoRoot);
    const sameScopeBinding = taskCycleScopeBindingsMatch(currentCycle, candidateCycle);
    const samePreflightPath = hasSameBoundPath(actualPreflightPath, expectedPreflightPath);
    const matchesCurrentPreflight = samePreflightPath
        && !!actualPreflightSha256
        && actualPreflightSha256 === String(options.preflightSha256 || '').trim().toLowerCase();
    const matchesCurrentCompileGate = !!compileGateEvidence.timeline_timestamp_utc
        && actualCompileGateTimestamp === compileGateEvidence.timeline_timestamp_utc;
    const sameTask = actualTaskId === String(options.taskId || '').trim();
    const valid = sameTask
        && ((matchesCurrentPreflight && matchesCurrentCompileGate) || (sameScopeBinding === true && samePreflightPath));
    const mismatchReasons: string[] = [];
    if (!sameTask) {
        mismatchReasons.push('task id');
    }
    if (!matchesCurrentPreflight && !valid) {
        mismatchReasons.push('preflight artifact');
    }
    if (!matchesCurrentCompileGate && !valid) {
        mismatchReasons.push('compile gate cycle');
    }
    return {
        matchesCurrentPreflight,
        matchesCurrentCompileGate,
        valid,
        mismatchReason: mismatchReasons.length > 0
            ? `Task test validation cycle binding does not match the current ${mismatchReasons.join(', ')}.`
            : null
    };
}

/** Why a suite from the current cycle still does not prove the currently selected task tests, or null. */
function findSuiteSelectionMismatch(
    taskFullSuite: TaskFullSuite,
    raw: Record<string, unknown>,
    artifactHash: string,
    native: CurrentCompileGateEvidence['full_suite_event']
): string | null {
    const { selection, config } = taskFullSuite;
    const exclusions = selection.status === 'stale' ? [selection.reason || STALE_TASK_TEST_SELECTION]
        : selection.status === 'missing' ? [MISSING_TASK_TEST_SELECTION]
        : String(raw.command || '').trim() !== config.command
            ? ['Task-test artifact command does not match the current task command.']
            : selection.plan ? [] : [MISSING_TASK_TEST_SELECTION];
    const processViolations = taskTestProcessEvidenceViolations(selection.plan, raw);
    if (native?.actor !== 'gate' || native.details?.artifact_sha256 !== artifactHash
        || native.details?.command !== raw.command) processViolations.push('Task test artifact integrity: hash or authenticated execution binding is missing or differs. Select current own tests and rerun task-test-validation.');
    const reasons = processViolations.length ? processViolations : exclusions;
    return reasons.length ? reasons.join(' ') : null;
}

export function buildFullSuiteValidationEvidence(options: FullSuiteValidationEvidenceOptions): ReviewContextFullSuiteValidationEvidence | null {
    const { repoRoot, taskId, reviewType } = options;
    const taskFullSuite = loadTaskFullSuiteConfig(repoRoot, taskId, options.reviewedPreflightSha256);
    const validationPlan = taskFullSuite.selection.plan;
    const config = taskFullSuite.config;
    if (config.enabled !== true && reviewType !== 'test') {
        return null;
    }
    const compileGateEvidence = readCurrentCompileGateEvidence(repoRoot, taskId);
    const configuredPreReviewSuite = config.enabled === true
        && (
            config.placement === 'after_compile_before_reviews'
            || (config.placement === 'before_test_review' && reviewType === 'test')
        );
    const docsOnlyExemption = configuredPreReviewSuite
        && isCurrentCompiledDocsOnlyScope(options, compileGateEvidence);
    const requiredForReview = configuredPreReviewSuite && !docsOnlyExemption;
    const scope = { reviewType, requiredForReview, placement: config.placement, compile: compileGateEvidence };
    if (!taskId) {
        return buildUnavailableSuiteEvidence(scope, { artifact_path: null, enabled: config.enabled, command: config.command },
            'Task id is unavailable, so task test validation evidence cannot be resolved.');
    }
    const artifactPath = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-full-suite-validation.json`));
    const normalizedArtifactPath = normalizePath(artifactPath);
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return buildUnavailableSuiteEvidence(scope, { artifact_path: normalizedArtifactPath, enabled: config.enabled, command: config.command },
            'Task test validation evidence artifact is missing.');
    }

    try {
        const artifactBytes = readReviewValidationBytes(artifactPath);
        const raw = asPlainRecord(JSON.parse(artifactBytes.toString('utf8'))) || {};
        const artifactHash = validationDigest(artifactBytes);
        const artifactPlacement = normalizeFullSuiteValidationPlacementEvidence(raw.placement);
        const cycleBinding = asPlainRecord(raw.cycle_binding) as FullSuiteValidationResult['cycle_binding'] | null;
        const cycle = compareSuiteCycleBinding(options, cycleBinding, compileGateEvidence);
        const selectionMismatch = cycle.valid && !docsOnlyExemption
            ? findSuiteSelectionMismatch(taskFullSuite, raw, artifactHash, compileGateEvidence.full_suite_event)
            : null;
        const cycleBindingValid = cycle.valid && selectionMismatch === null;
        let reports: ReturnType<typeof inspectFullSuiteReports> | null = null;
        if (['PASSED', 'WARNED'].includes(String(raw.status))) {
            try { reports = inspectFullSuiteReports({ repoRoot, taskId: String(taskId),
                reviewsRoot: path.dirname(artifactPath), artifact: raw, declarations: config.report_files }); }
            catch (error) {
                if (!validationPlan) throw error;
                raw.warnings = [...toStringArray(raw.warnings), `Optional report adapter finding: ${String(error)}`];
            }
        }
        const durationMs = normalizePositiveDurationMs(raw.duration_ms);
        return {
            review_type: reviewType,
            required_for_review: requiredForReview,
            placement: docsOnlyExemption ? config.placement : artifactPlacement,
            artifact_path: normalizedArtifactPath,
            artifact_sha256: artifactHash,
            artifact_freshness: cycleBindingValid ? 'current' : 'stale',
            available: true,
            status: normalizeFullSuiteValidationStatus(raw.status),
            enabled: docsOnlyExemption ? config.enabled : normalizeNullableBoolean(raw.enabled),
            command: docsOnlyExemption ? config.command
                : typeof raw.command === 'string' ? raw.command : null,
            exit_code: normalizeNullableNumber(raw.exit_code),
            timed_out: normalizeNullableBoolean(raw.timed_out),
            duration_ms: durationMs,
            duration_human: formatDurationMsForReviewContext(durationMs),
            output_artifact_path: normalizeNullablePath(raw.output_artifact_path),
            output_retention: asPlainRecord(raw.output_retention),
            // An empty list records that declared evidence was present but could not be authenticated.
            ...(reports?.attempts.length ? { report_attempts: reports.attempts }
                : raw.report_attempts !== undefined ? { report_attempts: [] } : {}),
            ...(validationPlan ? { validation_plan: validationPlan, validation_plan_origin: 'task_selection' as const } : {}),
            ...(asPlainRecord(raw.task_test_process_evidence) ? { task_test_process_evidence: raw.task_test_process_evidence as unknown as TaskValidationProcessEvidence } : {}),
            ...(Array.isArray(raw.task_test_execution_proof) ? { task_test_adapter_reports: raw.task_test_execution_proof as ValidationReportCapture[] } : {}),
            compact_summary: toStringArray(raw.compact_summary, { trimValues: true }),
            violations: toStringArray(raw.violations, { trimValues: true }),
            warnings: toStringArray(raw.warnings, { trimValues: true }),
            cycle_binding: cycleBinding,
            matches_current_preflight: cycle.matchesCurrentPreflight,
            compile_gate_artifact_path: compileGateEvidence.artifact_path,
            compile_gate_timestamp_utc: compileGateEvidence.timeline_timestamp_utc,
            compile_gate_status: compileGateEvidence.status,
            matches_current_compile_gate: cycle.matchesCurrentCompileGate,
            cycle_binding_valid: cycleBindingValid,
            mismatch_reason: requiredForReview ? selectionMismatch ?? cycle.mismatchReason : null
        };
    } catch (error) {
        return buildUnavailableSuiteEvidence(scope, {
            artifact_path: normalizedArtifactPath,
            artifact_sha256: fileSha256(artifactPath),
            artifact_freshness: 'unavailable',
            enabled: docsOnlyExemption ? config.enabled : null,
            command: docsOnlyExemption ? config.command : null,
            parse_error: error instanceof Error ? error.message : String(error)
        }, 'Task test validation evidence artifact could not be parsed.');
    }
}
