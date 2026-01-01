import { countNextStepWork } from '../../core/next-step-measurement';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { resolveLockedReviewFindingPolicyFromPreflight } from '../review/review-finding-disposition';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import type { TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary-cycle-binding';
import {
    stringValue,
    type CorrectionTransportWorkMetrics,
    type ReviewOutputCorrectionTransportAudit
} from './task-audit-summary-correction-events';
import { scopeCorrectionTransports } from './task-audit-summary-correction-scope';
import { collectCorrectionTransports } from './task-audit-summary-correction-transports';
import { buildCurrentFindingsLane, type ReviewFindingsAuditItem, type ReviewFindingsAuditLane } from './task-audit-summary-findings-lane';
import type { ReviewAttemptSummary } from './task-audit-summary-review-attempts';
import { collectKnownRequiredReviewTypes, isPlainRecord } from './task-audit-summary-review-common';
import type { FinalCloseoutReviewIntegrityAttestation } from './task-audit-summary-review-integrity';

export type { ReviewFindingsAuditItem, ReviewFindingsAuditLane, ReviewOutputCorrectionTransportAudit };

export interface ReviewFindingsValidationFailureAudit {
    timestamp_utc: string | null;
    review_type: string;
    reviewer_identity: string | null;
    violation: string;
    validation_artifact_sha256: string | null;
}

export interface ReviewFindingsRemediationCycleAudit {
    timestamp_utc: string | null;
    reason: string | null;
    invalidated_review_types: string[];
    preserved_review_types: string[];
    launch_required_review_types: string[];
    reused_review_types: string[];
}

export interface ReviewFindingsAuditSummary {
    status: 'CLEAR' | 'BLOCKED' | 'INCOMPLETE';
    lanes: ReviewFindingsAuditLane[];
    finding_count: number;
    residual_risk_count: number;
    disposition_counts: {
        fix_now: number;
        create_follow_up: number;
        ignore: number;
    };
    remaining_blocker_count: number;
    validation_failures: ReviewFindingsValidationFailureAudit[];
    remediation_cycles: ReviewFindingsRemediationCycleAudit[];
    correction_transports?: ReviewOutputCorrectionTransportAudit[];
    superseded_invalid_transport_count?: number;
    fresh_review_count: number;
    reused_review_count: number;
    review_follow_up_task_closure_policy?: {
        source: 'preflight_profile_policy_snapshot' | 'legacy_default';
        eligible: boolean;
        configured: boolean;
        valid: boolean;
        provenance: string | null;
        source_notes_sha256: string | null;
        skip_low_findings: boolean;
        forbid_child_tasks: boolean;
        ignored_low_findings_count: number;
        retained_current_task_count: number;
        prohibited_descendant_creation_count: number;
        remaining_blocker_count: number;
        diagnostics: string[];
        visible_summary_line: string;
    } | null;
    visible_summary_line: string;
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
}

function collectValidationFailures(events: readonly ReviewReuseTelemetryEventLike[]): ReviewFindingsValidationFailureAudit[] {
    return events.flatMap((event) => {
        countNextStepWork('visit:task-audit-summary-review-findings:event:515');
        if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEWER_LAUNCH_FAILED') {
            return [];
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        const eventRecord = event as unknown as Record<string, unknown>;
        if (stringValue(details.launch_failure_stage) !== 'review_findings_validation') {
            return [];
        }
        return [{
            timestamp_utc: stringValue(eventRecord.timestamp_utc),
            review_type: stringValue(details.review_type) || 'unknown',
            reviewer_identity: stringValue(details.reviewer_identity),
            violation: stringValue(details.launch_failure_reason) || 'Structured findings validation rejected the reviewer output.',
            validation_artifact_sha256: stringValue(details.review_findings_validation_artifact_sha256)
        }];
    });
}

function collectRemediationCycles(events: readonly ReviewReuseTelemetryEventLike[]): ReviewFindingsRemediationCycleAudit[] {
    return events.flatMap((event) => {
        countNextStepWork('visit:task-audit-summary-review-findings:event:535');
        if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEW_CYCLE_RESTARTED') {
            return [];
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        const eventRecord = event as unknown as Record<string, unknown>;
        return [{
            timestamp_utc: stringValue(eventRecord.timestamp_utc),
            reason: stringValue(details.restart_reason),
            invalidated_review_types: stringArray(details.invalidated_review_types),
            preserved_review_types: stringArray(details.preserved_review_types),
            launch_required_review_types: stringArray(details.launch_required_review_types),
            reused_review_types: stringArray(details.reused_review_types)
        }];
    });
}

function summarizeClosurePolicy(
    resolution: ReturnType<typeof resolveLockedReviewFindingPolicyFromPreflight>,
    findings: readonly ReviewFindingsAuditItem[]
): ReviewFindingsAuditSummary['review_follow_up_task_closure_policy'] {
    const closurePolicy = resolution.follow_up_task_closure_policy;
    if (!closurePolicy.eligible) return null;
    const ignoredLowFindingsCount = findings.filter((item) => (
        item.kind === 'finding'
        && item.severity === 'low'
        && item.action === 'ignore'
        && item.source_rule === 'review_follow_up_task_closure_policy.skip_low_findings'
    )).length;
    const retainedCurrentTaskCount = findings.filter((item) => (
        item.action === 'fix_now'
        && item.source_rule === 'review_follow_up_task_closure_policy.forbid_child_tasks'
    )).length;
    const closurePolicySource: 'preflight_profile_policy_snapshot' | 'legacy_default' =
        resolution.follow_up_task_closure_policy_source
        === 'preflight_profile_policy_snapshot'
        ? 'preflight_profile_policy_snapshot'
        : 'legacy_default';
    return {
        source: closurePolicySource,
        eligible: closurePolicy.eligible,
        configured: closurePolicy.configured,
        valid: closurePolicy.valid,
        provenance: closurePolicy.provenance,
        source_notes_sha256: closurePolicy.source_notes_sha256,
        skip_low_findings: closurePolicy.skip_low_findings,
        forbid_child_tasks: closurePolicy.forbid_child_tasks,
        ignored_low_findings_count: ignoredLowFindingsCount,
        retained_current_task_count: retainedCurrentTaskCount,
        prohibited_descendant_creation_count: retainedCurrentTaskCount,
        remaining_blocker_count: findings.filter((item) => (
            item.blocking
            && item.source_rule === 'review_follow_up_task_closure_policy.forbid_child_tasks'
        )).length,
        diagnostics: [...closurePolicy.diagnostics],
        visible_summary_line:
            `F-task closure policy: source=${closurePolicySource}; `
            + `provenance=${closurePolicy.provenance || 'none'}; valid=${closurePolicy.valid}; `
            + `skip_low_findings=${closurePolicy.skip_low_findings}; `
            + `forbid_child_tasks=${closurePolicy.forbid_child_tasks}; `
            + `ignored_low=${ignoredLowFindingsCount}; retained_current_task=${retainedCurrentTaskCount}; `
            + `prohibited_descendants=${retainedCurrentTaskCount}.`
    };
}

export function buildReviewFindingsAuditSummary(options: {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    requiredReviews: Record<string, boolean>;
    authorizedCorrectionReviewTypes?: readonly string[];
    currentPreflight: Record<string, unknown> | null;
    timelineEvents: readonly ReviewReuseTelemetryEventLike[];
    reviewAttemptSummary: ReviewAttemptSummary | null;
    currentCycle?: TaskCycleBindingSnapshot | null;
    reviewIntegrityAttestation?: FinalCloseoutReviewIntegrityAttestation | null;
    timelineIntegrityStatus?: string;
    currentPreflightSha256?: string | null;
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>;
    _testHooks?: {
        onCorrectionTransportWorkMetrics?: (
            metrics: Readonly<CorrectionTransportWorkMetrics>
        ) => void;
    };
}): ReviewFindingsAuditSummary | null {
    const closurePolicyResolution = resolveLockedReviewFindingPolicyFromPreflight(
        options.currentPreflight
    );
    const closurePolicy = closurePolicyResolution.follow_up_task_closure_policy;
    const validationFailures = collectValidationFailures(options.timelineEvents);
    const remediationCycles = collectRemediationCycles(options.timelineEvents);
    const requiredReviewTypes = collectKnownRequiredReviewTypes(
        options.requiredReviews,
        options.currentPreflight
    );
    const correctionTransports = scopeCorrectionTransports({
        ...options,
        requiredReviewTypes,
        transports: collectCorrectionTransports(options.timelineEvents, {
            ...options,
            authorizedReviewTypes: new Set(
                options.authorizedCorrectionReviewTypes || requiredReviewTypes
            ),
            onWorkMetrics: options._testHooks?.onCorrectionTransportWorkMetrics
        })
    });
    const lanes = requiredReviewTypes
        .map((reviewType) => buildCurrentFindingsLane({ ...options, reviewType }))
        .filter((lane): lane is ReviewFindingsAuditLane => lane !== null)
        .sort((left, right) => left.review_type.localeCompare(right.review_type));
    if (
        lanes.length === 0
        && validationFailures.length === 0
        && remediationCycles.length === 0
        && correctionTransports.length === 0
        && !closurePolicy.eligible
    ) {
        return null;
    }
    const findings = lanes.flatMap((lane) => lane.findings.filter(item => !item.retained_from_prior_review));
    const dispositionCounts = lanes.reduce((counts, lane) => ({
        fix_now: counts.fix_now + lane.disposition_counts.fix_now,
        create_follow_up: counts.create_follow_up + lane.disposition_counts.create_follow_up,
        ignore: counts.ignore + lane.disposition_counts.ignore
    }), { fix_now: 0, create_follow_up: 0, ignore: 0 });
    const remainingBlockerCount = lanes.reduce((count, lane) => (
        count
        + lane.remaining_blocker_ids.length
        + (lane.validation_violations.length > 0 ? 1 : 0)
        + (lane.remaining_blocker_ids.length === 0 && lane.disposition_violations.length > 0 ? 1 : 0)
    ), 0) + correctionTransports.filter((entry) => (countNextStepWork('visit:task-audit-summary-review-findings:event:2225'), (
        !entry.evidence_valid && entry.audit_scope !== 'SUPERSEDED_CYCLE'
    ))).length;
    const supersededInvalidTransportCount = correctionTransports.filter((entry) => (countNextStepWork('visit:task-audit-summary-review-findings:event:2228'), (
        !entry.evidence_valid && entry.audit_scope === 'SUPERSEDED_CYCLE'
    ))).length;
    const reusedReviewCount = Object.values(options.reviewAttemptSummary?.fresh_reused_by_review_type || {})
        .reduce((count, entry) => (countNextStepWork('visit:task-audit-summary-review-findings:event:2231'), count + entry.reused), 0);
    const freshReviewCount = options.reviewAttemptSummary?.total_attempts || 0;
    const hasIncompleteLane = lanes.some((lane) => (
        lane.validation_status === 'MISSING_OR_INVALID'
        || (lane.validation_status === 'ACCEPTED' && lane.disposition_status === 'NOT_AVAILABLE')
    ));
    const status: ReviewFindingsAuditSummary['status'] = remainingBlockerCount > 0
        ? hasIncompleteLane ? 'INCOMPLETE' : 'BLOCKED'
        : 'CLEAR';
    return {
        status,
        lanes,
        finding_count: findings.filter((item) => item.kind === 'finding').length,
        residual_risk_count: findings.filter((item) => item.kind === 'residual_risk').length,
        disposition_counts: dispositionCounts,
        remaining_blocker_count: remainingBlockerCount,
        validation_failures: validationFailures,
        remediation_cycles: remediationCycles,
        correction_transports: correctionTransports,
        superseded_invalid_transport_count: supersededInvalidTransportCount,
        fresh_review_count: freshReviewCount,
        reused_review_count: reusedReviewCount,
        review_follow_up_task_closure_policy: summarizeClosurePolicy(closurePolicyResolution, findings),
        visible_summary_line:
            `Review findings audit: status=${status}; lanes=${lanes.length}; findings=${findings.filter((item) => item.kind === 'finding').length}; ` +
            `residual_risks=${findings.filter((item) => item.kind === 'residual_risk').length}; ` +
            `fix_now=${dispositionCounts.fix_now}; follow_up=${dispositionCounts.create_follow_up}; ignored=${dispositionCounts.ignore}; ` +
            `remaining_blockers=${remainingBlockerCount}; validation_failures=${validationFailures.length}; ` +
            `remediation_cycles=${remediationCycles.length}; fresh_reviews=${freshReviewCount}; reused_reviews=${reusedReviewCount}`
            + (supersededInvalidTransportCount > 0
                ? `; superseded_invalid_transports=${supersededInvalidTransportCount}` : '')
    };
}
