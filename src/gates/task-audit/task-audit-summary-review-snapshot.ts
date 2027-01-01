import * as path from 'node:path';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { countNextStepWork } from '../../core/next-step-measurement';
import { withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import type { TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary';
import {
    buildReviewAttemptSummary,
    buildReviewIntegrityAttestation,
    buildUnavailableRequiredReviewTrustSummary,
    collectReviewAuthorshipAttestationIssues,
    readReviewTrustSummary,
    readReviewTrustSummaryFromReviewGate,
    readReviewVerdicts,
    safeReadJson,
    type EvidenceArtifact
} from './task-audit-summary-collectors';
import type { TaskAuditEvent } from './task-audit-summary-lifecycle';
import type { PreflightSummary } from './task-audit-summary-preflight-collection';
import { buildReviewCoverageAuditSummary } from './task-audit-summary-review-coverage';
import { collectEvidenceArtifacts, collectRequiredReviewBlockers } from './task-audit-summary-review-evidence';
import { buildReviewFindingsAuditSummary } from './task-audit-summary-review-findings';
import { buildReviewTimingAuditSummary } from './task-audit-summary-review-timing-audit';

/** Reads a report value at once for an explicit audit, or on first use for navigation. */
export type ReportValueReader = <T>(name: string, build: () => T) => (() => T);

interface EvidenceRequirements {
    fullSuiteRequired: boolean;
    compileGateRequired: boolean;
    completionGatePassed: boolean;
}

interface ReviewSnapshotOptions {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    preflight: PreflightSummary;
    events: TaskAuditEvent[];
}

function filterNotRequiredEvidenceArtifacts(
    evidence: EvidenceArtifact[],
    options: EvidenceRequirements
): EvidenceArtifact[] {
    return evidence.filter((artifact) => {
        countNextStepWork('visit:task-audit-summary:352');
        if (artifact.exists) {
            return true;
        }
        if (!options.fullSuiteRequired && artifact.kind === 'full-suite-validation') {
            return false;
        }
        if (!options.compileGateRequired && (artifact.kind === 'compile-gate' || artifact.kind === 'compile-output')) {
            return false;
        }
        if (options.completionGatePassed && artifact.kind === 'completion-gate') {
            return false;
        }
        return true;
    });
}

function readReviewAuthority(options: ReviewSnapshotOptions) {
    const { repoRoot, reviewsRoot, taskId } = options;
    const { requiredReviews, scopeCategory, sha256: preflightSha256, raw: preflight } = options.preflight;
    const reviewGate = safeReadJson(path.join(reviewsRoot, `${taskId}-review-gate.json`));
    const reviewVerdicts = readReviewVerdicts(requiredReviews, reviewGate);
    const reviewGateTrustSummary = readReviewTrustSummaryFromReviewGate(
        reviewGate,
        requiredReviews,
        taskId,
        scopeCategory,
        preflightSha256,
        preflight,
        reviewsRoot
    );
    const initialIssues = collectReviewAuthorshipAttestationIssues(reviewGate, requiredReviews, preflight);
    const hasRequiredReviews = Object.values(requiredReviews).some((value) => (countNextStepWork('visit:task-audit-summary:652'), value));
    const reviewTrustSummary = reviewGateTrustSummary
        ?? readReviewTrustSummary(requiredReviews, reviewsRoot, taskId, scopeCategory,
            preflightSha256, preflight, repoRoot)
        ?? (hasRequiredReviews
            ? buildUnavailableRequiredReviewTrustSummary(requiredReviews, scopeCategory)
            : null);
    const reviewIntegrityAttestation = buildReviewIntegrityAttestation({
        requiredReviews,
        reviewsRoot,
        taskId,
        scopeCategory,
        preflightSha256,
        reviewTrustSummary,
        repoRoot,
        currentPreflight: preflight,
        timelineEvents: options.events,
        initialIssues
    });
    return { reviewVerdicts, reviewTrustSummary, reviewIntegrityAttestation };
}

/** All review facts of one audit, read behind one artifact barrier. */
export function readAuditReviewSnapshot(options: ReviewSnapshotOptions & {
    taskEventFile: string;
    currentCycle: TaskCycleBindingSnapshot | null;
    timelineIntegrityStatus: string;
    evidenceRequirements: EvidenceRequirements;
    projectMemoryImpact: Parameters<typeof collectEvidenceArtifacts>[4];
    excludedAttemptReviewTypes: string[];
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>;
    reportValue: ReportValueReader;
}) {
    const { repoRoot, reviewsRoot, taskId, events, currentCycle, reportValue } = options;
    const { requiredReviews, raw: preflight } = options.preflight;
    return withReviewArtifactReadBarrier(reviewsRoot, () => {
        const requiredReviewBlockers = collectRequiredReviewBlockers(
            requiredReviews,
            taskId,
            reviewsRoot,
            events,
            currentCycle,
            preflight
        );
        const evidence = filterNotRequiredEvidenceArtifacts(collectEvidenceArtifacts(
            repoRoot,
            reviewsRoot,
            taskId,
            options.taskEventFile,
            options.projectMemoryImpact,
            preflight
        ), options.evidenceRequirements);
        const authority = readReviewAuthority(options);
        const getReviewAttemptSummary = reportValue('review-attempts', () => buildReviewAttemptSummary({
            reviewsRoot,
            taskId,
            timelineEvents: events,
            currentPreflight: preflight,
            excludedReviewTypes: options.excludedAttemptReviewTypes
        }));
        const getReviewFindingsAudit = reportValue('review-findings', () => buildReviewFindingsAuditSummary({
            repoRoot,
            reviewsRoot,
            taskId,
            requiredReviews,
            currentPreflight: preflight,
            timelineEvents: events,
            reviewAttemptSummary: getReviewAttemptSummary(),
            currentCycle,
            reviewIntegrityAttestation: authority.reviewIntegrityAttestation,
            timelineIntegrityStatus: options.timelineIntegrityStatus,
            currentPreflightSha256: options.preflight.sha256,
            taskQueueEntries: options.taskQueueEntries
        }));
        const getReviewTimingAudit = reportValue('review-timing', () => buildReviewTimingAuditSummary(
            reviewsRoot,
            taskId,
            events,
            preflight
        ));
        const reviewCoverageSummary = buildReviewCoverageAuditSummary({
            completionPassed: options.evidenceRequirements.completionGatePassed,
            reviewsRoot,
            taskId,
            requiredReviews,
            orderedEvents: events,
            taskQueueEntries: options.taskQueueEntries
        });
        return {
            evidence,
            requiredReviewBlockers,
            ...authority,
            reviewCoverageSummary,
            get reviewAttemptSummary() { return getReviewAttemptSummary(); },
            get reviewFindingsAudit() { return getReviewFindingsAudit(); },
            get reviewTimingAudit() { return getReviewTimingAudit(); }
        };
    });
}
