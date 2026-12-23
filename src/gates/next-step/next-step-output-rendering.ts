import type {
    NextStepArtifactState,
    NextStepCommand,
    NextStepFinalReportSummary,
    NextStepFullSuiteSummary,
    NextStepOptionalSkillSelectionSummary,
    NextStepProfileSummary,
    NextStepProjectMemorySummary,
    NextStepQualityChecklistSummary,
    NextStepResult,
    NextStepReviewCycleBlock,
    NextStepReviewSummary,
    NextStepStatus
} from './next-step';
import type {
    NextStepTaskStartGuidanceSummary
} from './next-step-task-start-guidance';
import type {
    KnownNonBlockingSignal
} from '../shared/known-nonblocking-signals';
import type {
    TaskModeMarkdownWorkingPlanMetadata
} from '../task-mode/task-mode';
import type {
    TaskAuditSummaryResult
} from '../task-audit/task-audit-summary';
import type {
    TaskQueueStatusContract
} from '../../core/task-queue-status-contract';
import {
    applyNextStepSafeExit, resolveNextStepRunnableStatus, type NextStepRouteDecision
} from './next-step-progress-invariant';

export interface NextStepInvalidationImpactSummary {
    stale_artifact_classes: string[];
    affected_review_lanes: string[];
    minimal_recovery_chain: string[];
    reuse_candidates: string[];
}

export interface RenderNextStepOutputParams {
    taskId: string;
    navigatorCommand: string;
    status: NextStepStatus;
    nextGate: string | null;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    fullSuite: NextStepFullSuiteSummary;
    projectMemory?: NextStepProjectMemorySummary | null;
    review: NextStepReviewSummary;
    auditStatus: TaskAuditSummaryResult['status'];
    profile: NextStepProfileSummary | null;
    markdownWorkingPlan?: TaskModeMarkdownWorkingPlanMetadata | null;
    optionalSkillSelection?: NextStepOptionalSkillSelectionSummary | null;
    taskStartGuidance?: NextStepTaskStartGuidanceSummary | null;
    qualityChecklist?: NextStepQualityChecklistSummary | null;
    warnings?: string[];
    invalidationImpact: NextStepInvalidationImpactSummary | null;
    knownNonBlockingSignals: KnownNonBlockingSignal[];
    reviewCycleBlock?: NextStepReviewCycleBlock | null;
    finalReport?: NextStepFinalReportSummary | null;
    taskQueueStatusContract: TaskQueueStatusContract;
    decision?: NextStepRouteDecision | null;
}

/**
 * The single output builder: every answer passes the no-dead-end invariant here, and a step the agent can run
 * itself is reported READY (BLOCKED stays for operator decisions and steps without a runnable command).
 */
export function renderNextStepOutput(rawParams: RenderNextStepOutputParams): NextStepResult {
    const params = applyNextStepSafeExit(rawParams);
    return {
        schema_version: 1,
        task_id: params.taskId,
        generated_utc: new Date().toISOString(),
        navigator_command: params.navigatorCommand,
        status: resolveNextStepRunnableStatus(params),
        next_gate: params.nextGate,
        title: params.title,
        reason: params.reason,
        commands: params.commands,
        missing_artifacts: params.status === 'DONE' ? [] : params.missingArtifacts,
        present_artifacts: params.presentArtifacts,
        full_suite_validation: params.fullSuite,
        project_memory: params.projectMemory || null,
        review: params.review,
        task_queue_status_contract: params.taskQueueStatusContract,
        audit_status: params.auditStatus,
        profile: params.profile,
        markdown_working_plan: params.markdownWorkingPlan || null,
        optional_skill_selection: params.optionalSkillSelection || null,
        task_start_guidance: params.taskStartGuidance || null,
        quality_checklist: params.qualityChecklist || null,
        warnings: params.warnings || [],
        invalidation_impact: params.invalidationImpact,
        known_non_blocking_signals: params.knownNonBlockingSignals,
        review_cycle_block: params.reviewCycleBlock || null,
        final_report: params.finalReport || null,
        ...(params.decision ? { route_decision: params.decision } : {})
    };
}

/** Explains a blocked route that names stale evidence: what it invalidates and the shortest way back. */
export function buildInvalidationImpactSummary(
    params: Pick<RenderNextStepOutputParams, 'status' | 'nextGate' | 'title' | 'reason' | 'commands' | 'review'>
): NextStepInvalidationImpactSummary | null {
    if (params.status === 'DONE' || params.status === 'READY' || !params.nextGate) {
        return null;
    }
    const text = `${params.title} ${params.reason}`;
    if (!hasInvalidationSignal(text, params.nextGate)) {
        return null;
    }
    const affectedReviewLanes = getAffectedReviewLanes(text, params.review);
    return {
        stale_artifact_classes: getStaleArtifactClasses(text, params.nextGate),
        affected_review_lanes: affectedReviewLanes,
        minimal_recovery_chain: buildMinimalRecoveryChain(params.nextGate, params.commands, text),
        reuse_candidates: buildReviewReuseCandidatesForDiagnostics(text, affectedReviewLanes)
    };
}

function hasInvalidationSignal(text: string, nextGate: string): boolean {
    return /\b(?:stale|mismatch|mismatched|does not match|invalidates?|outdated|scope drift|current preflight|latest compile|newer compile|domain-limited remediation|lane-domain current|rebind|review reuse|materialize reuse)\b/iu.test(text)
        || ['classify-change', 'bind-rule-pack-to-preflight'].includes(nextGate);
}

export function getStaleArtifactClasses(text: string, nextGate: string): string[] {
    const classes: string[] = [];
    const add = (value: string) => {
        if (!classes.includes(value)) {
            classes.push(value);
        }
    };
    if (/\bpreflight\b|\bscope drift\b|\bchanged fingerprints?\b/iu.test(text) || nextGate === 'classify-change') add('preflight/scope');
    if (/\brule[- ]?pack\b|\bPOST_PREFLIGHT\b/iu.test(text) || nextGate === 'bind-rule-pack-to-preflight') add('rule-pack binding');
    if (/\bcompile\b/iu.test(text) || nextGate === 'compile-gate') add('compile evidence');
    if (/\b(?:full-suite|task[-\s]tests?)\b/iu.test(text) || nextGate === 'full-suite-validation') add('task test evidence');
    if (/\bscoped diff\b/iu.test(text) || nextGate === 'build-scoped-diff') add('scoped diff metadata');
    if (/\breview[- ]?context\b/iu.test(text) || nextGate === 'build-review-context') add('review context');
    if (/\brouting\b|\bREVIEWER_DELEGATION_ROUTED\b/iu.test(text) || nextGate === 'record-review-routing') add('reviewer routing');
    if (/\blaunch\b|\binvocation\b/iu.test(text) || ['prepare-reviewer-launch', 'complete-reviewer-launch', 'record-review-invocation'].includes(nextGate)) add('reviewer launch/invocation');
    if (/\breceipt\b|\breview artifact\b|\breview output\b|\breviewer_provenance\b/iu.test(text) || nextGate === 'record-review-result') add('review artifact/receipt');
    if (/\brequired-reviews-check\b|\breview gate\b/iu.test(text) || nextGate === 'required-reviews-check') add('review gate evidence');
    return classes.length > 0 ? classes : [nextGate];
}

function getAffectedReviewLanes(text: string, review: NextStepReviewSummary): string[] {
    const lanes = new Set<string>();
    for (const reviewType of review.required_reviews) {
        const quoted = new RegExp(`['"]${reviewType}['"]`, 'iu');
        const labelled = new RegExp(`\\b${reviewType}\\b(?=\\s+(?:review|lane|context|routing|receipt|PASS|evidence))`, 'iu');
        if (quoted.test(text) || labelled.test(text)) {
            lanes.add(reviewType);
        }
    }
    if (review.next_review_type) {
        lanes.add(review.next_review_type);
    }
    for (const lane of review.blocked_review_lanes) {
        lanes.add(lane.review_type);
        for (const blocker of lane.blocked_by) {
            if (review.required_reviews.includes(blocker)) {
                lanes.add(blocker);
            }
        }
    }
    return review.required_reviews.filter((reviewType) => lanes.has(reviewType));
}

function buildMinimalRecoveryChain(nextGate: string, commands: NextStepCommand[], text: string): string[] {
    const chain = [nextGate];
    if (nextGate === 'classify-change') {
        chain.push('rerun navigator for POST_PREFLIGHT, compile, and review refresh decisions');
    } else if (nextGate === 'build-review-context' && /\breview reuse\b|\bmaterialize reuse\b|\brebind\b|\blane-domain current\b/iu.test(text)) {
        chain.push('materialize current-cycle review reuse');
        chain.push('rerun navigator before downstream review/check gates');
    } else if (nextGate.startsWith('record-review') || nextGate.includes('reviewer')) {
        chain.push('record current reviewer evidence');
        chain.push('rerun navigator before review gate');
    } else if (commands.length > 0) {
        chain.push('rerun navigator after the printed command');
    }
    return chain;
}

export function buildReviewReuseCandidatesForDiagnostics(text: string, affectedReviewLanes: string[]): string[] {
    if (/\breuse eligibility validation\b.*\bbefore treating\b|\bbefore treating .*PASS evidence as reusable\b/iu.test(text)) {
        return affectedReviewLanes.length > 0
            ? affectedReviewLanes.map((reviewType) => (
                `${reviewType} (historical PASS evidence exists; authoritative reuse eligibility is pending build-review-context validation)`
            ))
            : ['historical PASS evidence exists; authoritative reuse eligibility is pending build-review-context validation'];
    }
    if (!/\breview reuse\b|\bmaterialize reuse\b|\blane-domain current\b|\bdomain-limited remediation\b|\bexisting .*PASS evidence\b/iu.test(text)) {
        return ['none indicated'];
    }
    if (affectedReviewLanes.length === 0) {
        return ['unchanged upstream PASS evidence, if named by the current gate reason'];
    }
    return affectedReviewLanes.map((reviewType) => `${reviewType} (current PASS evidence may be rebound; do not launch a fresh reviewer unless the navigator asks)`);
}
