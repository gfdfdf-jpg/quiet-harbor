import * as fs from 'node:fs';
import * as path from 'node:path';

import { TASK_QUEUE_FILENAME } from '../../../../core/orchestration-constants';
import { parseTaskMdTableRow } from '../../../../core/task-md-table';
import { readTaskQueueEntries } from '../../../../core/task-queue-read';
import { assertTaskRequiredReviewSelection } from '../../../../gates/preflight/classify-change-task-required-reviews';
import { getReviewLifecycleGuard } from '../../../../gates/review/review-lifecycle-guard';
import { getRulePackEvidenceViolations } from '../../../../gates/rule-pack/rule-pack';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { getTaskModeEvidenceViolations } from '../../../../gates/task-mode/task-mode';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import {
    normalizeOptionalPath,
    resolveDefaultMetricsPath,
    resolveDefaultReviewsPath,
    resolvePathForWrite
} from '../../../gate-cli/gates-artifacts';
import { requireResolvedPath } from '../../shared-command-utils';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';
import { resolveBudgetTokensFromForecast, resolveOutputFiltersPath } from '../compile/output-budget-filter';
import { evaluateGateFlowOptionalSkillSelection } from '../support/gate-flow-runtime';
import { checkClaimedReviews } from './review-flow-claimed-reviews';
import {
    ReviewFlowPreflightPathEscapeError,
    runReviewFlowPreflightPipeline,
    type ReviewFlowPreflightPipelineOutput
} from './review-flow-preflight-pipeline';
import {
    publishFailedReviewGate,
    publishPassedReviewGate,
    reportBlockedReviewGate,
    type ReviewGateCommandResult,
    type ReviewGateRun
} from './review-flow-result';
import { checkReviewWorkspaceScope } from './review-flow-workspace-scope';

export { runDocImpactGateCommand, type DocImpactGateCommandOptions } from './doc-impact-flow';

export interface RequiredReviewsCheckCommandOptions {
    repoRoot?: string;
    preflightPath?: string;
    taskId?: unknown;
    taskModePath?: string;
    rulePackPath?: string;
    metricsPath?: string;
    outputFiltersPath?: string;
    codeReviewVerdict?: string;
    dbReviewVerdict?: string;
    securityReviewVerdict?: string;
    refactorReviewVerdict?: string;
    apiReviewVerdict?: string;
    testReviewVerdict?: string;
    performanceReviewVerdict?: string;
    infraReviewVerdict?: string;
    dependencyReviewVerdict?: string;
    compileEvidencePath?: string;
    reviewsRoot?: string;
    reviewEvidencePath?: string;
    noOpArtifactPath?: string;
    reviewAuthorshipAttestationJson?: unknown;
    emitMetrics?: unknown;
}

function readCurrentTaskSummary(repoRoot: string, taskId: string, fallbackTaskSummary: string | null): string | null {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (fs.existsSync(taskPath) && fs.statSync(taskPath).isFile()) {
        for (const line of fs.readFileSync(taskPath, 'utf8').split('\n')) {
            const cells = parseTaskMdTableRow(line);
            if (cells.length >= 5 && cells[0]?.trimmed === taskId) {
                return cells[4]?.trimmed || fallbackTaskSummary;
            }
        }
    }
    return null;
}

function failPreflightPathEscapedRepo(preflightPath: string): ReviewGateCommandResult {
    return {
        outputLines: [
            'REVIEW_GATE_FAILED',
            'Violations:',
            `- PreflightPath must resolve inside repo root without symlink or junction escape: ${gateHelpers.normalizePath(preflightPath)}`
        ],
        exitCode: EXIT_GATE_FAILURE
    };
}

function readProvidedVerdicts(options: RequiredReviewsCheckCommandOptions): Record<string, string> {
    return {
        code: String(options.codeReviewVerdict || '').trim(),
        db: String(options.dbReviewVerdict || '').trim(),
        security: String(options.securityReviewVerdict || '').trim(),
        refactor: String(options.refactorReviewVerdict || '').trim(),
        api: String(options.apiReviewVerdict || '').trim(),
        test: String(options.testReviewVerdict || '').trim(),
        performance: String(options.performanceReviewVerdict || '').trim(),
        infra: String(options.infraReviewVerdict || '').trim(),
        dependency: String(options.dependencyReviewVerdict || '').trim()
    };
}

function getTimelineReadinessViolations(
    repoRoot: string,
    orchestratorRoot: string,
    pipeline: ReviewFlowPreflightPipelineOutput
): string[] {
    const { validatedPreflight, taskModeEvidence, timelineReadiness } = pipeline;
    const taskId = validatedPreflight.resolved_task_id;
    if (!timelineReadiness || !taskId) {
        return [];
    }
    return [
        ...evaluateGateFlowOptionalSkillSelection({
            orchestratorRoot,
            taskId,
            expectedPreflightPath: validatedPreflight.preflight_path,
            expectedPreflightSha256: validatedPreflight.preflight_hash,
            taskSummary: String(readCurrentTaskSummary(repoRoot, taskId, taskModeEvidence.task_summary) || ''),
            timelineEvidence: timelineReadiness.timelineEvidence
        }),
        ...timelineReadiness.violations
    ];
}

function getTrustStatusLines(reviewChecks: Record<string, unknown>): string[] {
    const trustLevels = new Set(Object.values(reviewChecks)
        .map((check) => (check as { trust_level: string | null }).trust_level)
        .filter(Boolean));
    return trustLevels.size > 0 ? [`TrustStatus: ${Array.from(trustLevels).join(', ')}`] : [];
}

/** Checks an admitted run against all its evidence and publishes the result. */
function decideReviewGate(
    run: ReviewGateRun,
    pipeline: ReviewFlowPreflightPipelineOutput,
    options: RequiredReviewsCheckCommandOptions
): ReviewGateCommandResult {
    const { repoRoot, taskId } = run;
    const { validatedPreflight, taskModeEvidence, rulePackEvidence } = pipeline;
    const { zeroDiffGuard, compileGate, dirtyWorkspaceProtection, foreignChanges } = checkReviewWorkspaceScope(repoRoot, pipeline, options);
    const claimed = checkClaimedReviews({
        repoRoot,
        pipeline,
        providedVerdicts: readProvidedVerdicts(options),
        attestationJson: options.reviewAuthorshipAttestationJson,
        reviewsRoot: options.reviewsRoot,
        taskModePath: String(options.taskModePath || ''),
        compileGateAccepted: compileGate.accepted,
        earlierViolations: [
            ...validatedPreflight.errors,
            ...getTaskModeEvidenceViolations(taskModeEvidence),
            ...getRulePackEvidenceViolations(rulePackEvidence),
            ...compileGate.violations,
            ...(dirtyWorkspaceProtection.status === 'DRIFT_DETECTED' ? dirtyWorkspaceProtection.violations : []),
            ...getTimelineReadinessViolations(repoRoot, run.orchestratorRoot, pipeline),
            ...zeroDiffGuard.violations
        ]
    });
    const passed = claimed.violations.length === 0;
    const evidencePath = options.reviewEvidencePath
        ? requireResolvedPath(resolvePathForWrite(options.reviewEvidencePath, repoRoot), 'ReviewEvidencePath')
        : (taskId ? resolveDefaultReviewsPath(repoRoot, `${taskId}-review-gate.json`) : null);
    const decision = {
        evidencePath,
        compileGateEvidence: compileGate.evidence,
        evidence: {
            preflight_path: run.preflightPath,
            preflight_hash_sha256: validatedPreflight.preflight_hash,
            mode: validatedPreflight.mode,
            task_mode: taskModeEvidence,
            rule_pack: rulePackEvidence,
            compile_evidence_path: compileGate.evidence.evidence_path,
            compile_evidence_hash_sha256: compileGate.evidence.evidence_hash,
            output_filters_path: normalizeOptionalPath(run.outputFiltersPath),
            scope_drift: compileGate.scopeDrift,
            dirty_workspace_protection: dirtyWorkspaceProtection,
            required_reviews: claimed.requiredReviews,
            verdicts: claimed.verdicts,
            review_checks: claimed.reviewChecks,
            artifact_evidence: claimed.audit,
            review_authorship_attestation: claimed.attestation,
            zero_diff_guard: zeroDiffGuard
        }
    };
    const trustStatusLines = getTrustStatusLines(claimed.reviewChecks);
    return passed
        ? publishPassedReviewGate(run, decision, [...foreignChanges, ...trustStatusLines])
        : publishFailedReviewGate(run, decision, trustStatusLines, claimed.violations);
}

export function runRequiredReviewsCheckCommand(options: RequiredReviewsCheckCommandOptions): ReviewGateCommandResult {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    let preflightPipeline: ReviewFlowPreflightPipelineOutput;
    try {
        preflightPipeline = runReviewFlowPreflightPipeline({
            repoRoot,
            orchestratorRoot,
            taskId: String(options.taskId || ''),
            preflightPath: options.preflightPath,
            taskModePath: options.taskModePath,
            rulePackPath: options.rulePackPath
        });
    } catch (error: unknown) {
        if (error instanceof ReviewFlowPreflightPathEscapeError) {
            return failPreflightPathEscapedRepo(error.resolvedPreflightPath);
        }
        throw error;
    }
    const { preflight, validatedPreflight } = preflightPipeline;
    const resolvedTaskId = validatedPreflight.resolved_task_id;
    if (resolvedTaskId) {
        assertTaskRequiredReviewSelection(resolvedTaskId, readTaskQueueEntries(repoRoot).get(resolvedTaskId)?.notes,
            preflight.required_reviews || {}, preflight);
    }
    const run: ReviewGateRun = {
        repoRoot,
        orchestratorRoot,
        taskId: resolvedTaskId,
        preflightPath: gateHelpers.normalizePath(validatedPreflight.preflight_path),
        mode: validatedPreflight.mode,
        metricsPath: options.metricsPath
            ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
            : resolveDefaultMetricsPath(repoRoot),
        outputFiltersPath: resolveOutputFiltersPath(repoRoot, options.outputFiltersPath || ''),
        budgetTokens: resolveBudgetTokensFromForecast(preflight.budget_forecast),
        emitMetrics: options.emitMetrics
    };
    const reviewLifecycleGuard = resolvedTaskId
        ? getReviewLifecycleGuard(repoRoot, resolvedTaskId, 'required-reviews-check', 'review_gate')
        : null;
    if (reviewLifecycleGuard?.status === 'BLOCK') {
        return reportBlockedReviewGate(run, reviewLifecycleGuard);
    }
    return decideReviewGate(run, preflightPipeline, options);
}
