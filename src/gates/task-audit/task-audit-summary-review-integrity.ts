import * as fs from 'node:fs';
import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import {
    collectEffectiveReviewTypeIds,
    collectKnownRequiredReviewTypes,
    collectUnsafeRequiredReviewTypeIssues,
    isPlainRecord,
    normalizeTrustToken
} from './task-audit-summary-review-common';
import { collectLaneIntegrityIssues } from './task-audit-summary-review-integrity-lane';
import { findLatestEventTaskSequenceForTypes } from './task-audit-summary-review-telemetry';
import type { FinalCloseoutReviewTrustSummary } from './task-audit-summary-review-trust';

export interface FinalCloseoutReviewIntegrityAttestation {
    reviewed_index_modes?: Record<string, string>;
    schema_version: 1;
    enforcement_mode: 'ADVISORY' | 'BLOCKING';
    status: 'INDEPENDENT_REVIEW_ATTESTED' | 'NO_REVIEW_REQUIRED' | 'DEGRADED_OR_UNVERIFIABLE';
    required_review_count: number;
    required_review_types: string[];
    independent_review_completed: boolean;
    completion_review_attested: boolean;
    completion_review_attestation_not_required: boolean;
    completion_allowed: boolean;
    fake_or_fallback_artifacts_observed: boolean; same_agent_fallback_observed: boolean;
    fallback_artifacts_observed: boolean; legacy_local_review_observed: boolean;
    missing_or_unverifiable_artifacts_observed: boolean; fabricated_artifacts_observed: boolean;
    observed_issues: string[]; reason: string; visible_summary_line: string; final_report_lines: string[];
}

type ReviewIntegrityObservations = Pick<FinalCloseoutReviewIntegrityAttestation,
    | 'fake_or_fallback_artifacts_observed' | 'same_agent_fallback_observed'
    | 'fallback_artifacts_observed' | 'legacy_local_review_observed'
    | 'missing_or_unverifiable_artifacts_observed' | 'fabricated_artifacts_observed'>;

function readReviewIntegrityObservations(observedIssues: string[]): ReviewIntegrityObservations {
    const issueText = observedIssues.join('\n').toLowerCase();
    const sameAgentFallbackObserved = issueText.includes('same_agent_fallback') || issueText.includes('self-scoped');
    const fallbackArtifactsObserved = sameAgentFallbackObserved || issueText.includes('fallback');
    const fabricatedArtifactsObserved = issueText.includes('fabricated-looking');
    return {
        fake_or_fallback_artifacts_observed: fabricatedArtifactsObserved || fallbackArtifactsObserved,
        same_agent_fallback_observed: sameAgentFallbackObserved,
        fallback_artifacts_observed: fallbackArtifactsObserved,
        legacy_local_review_observed: issueText.includes('legacy or local trust') || issueText.includes('local_'),
        missing_or_unverifiable_artifacts_observed:
            issueText.includes('missing')
            || issueText.includes('unverifiable')
            || issueText.includes('invalid')
            || issueText.includes('does not match')
            || issueText.includes('omits'),
        fabricated_artifacts_observed: fabricatedArtifactsObserved
    };
}

function formatReviewIntegrityObservationLines(observations: ReviewIntegrityObservations): string[] {
    return [
        `Fake/fallback artifacts observed: ${observations.fake_or_fallback_artifacts_observed ? 'yes' : 'no'}.`,
        `Same-agent fallback observed: ${observations.same_agent_fallback_observed ? 'yes' : 'no'}.`,
        `Fallback artifacts observed: ${observations.fallback_artifacts_observed ? 'yes' : 'no'}.`,
        `Legacy local review observed: ${observations.legacy_local_review_observed ? 'yes' : 'no'}.`,
        `Missing/unverifiable artifacts observed: ${observations.missing_or_unverifiable_artifacts_observed ? 'yes' : 'no'}.`,
        `Fabricated artifacts observed: ${observations.fabricated_artifacts_observed ? 'yes' : 'no'}.`
    ];
}

function reviewIntegrityArtifactExists(reviewsRoot: string, taskId: string, reviewType: string): boolean {
    return fs.existsSync(path.join(reviewsRoot, `${taskId}-${reviewType}-receipt.json`)) || fs.existsSync(path.join(reviewsRoot, `${taskId}-${reviewType}.md`)) || fs.existsSync(path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`));
}

function discoverReviewIntegrityObservationTypes(
    reviewsRoot: string,
    taskId: string,
    currentPreflight?: Record<string, unknown> | null
): string[] {
    return collectEffectiveReviewTypeIds(currentPreflight)
        .filter((reviewType) => (countNextStepWork('visit:task-audit-summary-review-integrity:213'), reviewIntegrityArtifactExists(reviewsRoot, taskId, reviewType)))
        .sort();
}

function collectReviewIntegrityIssues(options: {
    reviewedIndexModes: Map<string, string>;
    requiredReviewTypes: string[]; reviewsRoot: string; taskId: string; preflightSha256?: string | null;
    repoRoot?: string | null; currentPreflight?: Record<string, unknown> | null;
    timelineEvents?: readonly ReviewReuseTelemetryEventLike[]; strictVerification: boolean; initialIssues?: string[];
}): string[] {
    const issues: string[] = [...(options.initialIssues || [])];
    const expectedPreflightSha256 = String(options.preflightSha256 || '').trim().toLowerCase();
    const latestCompileTaskSequence = findLatestEventTaskSequenceForTypes(options.timelineEvents, ['COMPILE_GATE_PASSED']);
    const latestReviewGateTaskSequence = findLatestEventTaskSequenceForTypes(
        options.timelineEvents,
        ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE']
    );
    for (const reviewType of options.requiredReviewTypes) {
        countNextStepWork('visit:task-audit-summary-review-integrity:230');
        issues.push(...collectLaneIntegrityIssues({ ...options, expectedPreflightSha256, latestCompileTaskSequence,
            latestReviewGateTaskSequence }, reviewType));
    }
    return [...new Set(issues)].sort((left, right) => (countNextStepWork('visit:task-audit-summary-review-integrity:541'), left.localeCompare(right)));
}

function buildNoReviewRequiredAttestation(): FinalCloseoutReviewIntegrityAttestation {
    const observations = readReviewIntegrityObservations([]);
    const reason = 'No mandatory review was required for this scope; completion is allowed but is not review-attested.';
    return {
        schema_version: 1,
        enforcement_mode: 'ADVISORY',
        status: 'NO_REVIEW_REQUIRED',
        required_review_count: 0,
        required_review_types: [],
        independent_review_completed: false,
        completion_review_attested: false,
        completion_review_attestation_not_required: true,
        completion_allowed: true,
        ...observations,
        observed_issues: [],
        reason,
        visible_summary_line:
            'Review integrity: no mandatory review required; completion allowed without review attestation; ' +
            'fake/fallback/unverifiable artifacts observed=no; enforcement=advisory.',
        final_report_lines: [
            'Review integrity: no mandatory independent review was required for this scope.',
            'Review integrity enforcement: advisory; this summary reports trust state but does not apply completion blocking.',
            'Independent review completed: not required.',
            'Completion review-attested: no (not required).',
            ...formatReviewIntegrityObservationLines(observations),
            `Completion allowed: yes. Reason: ${reason}`
        ]
    };
}

function buildReviewVerdictAttestation(evidence: {
    requiredReviewTypes: string[]; blockingEnforcementRequired: boolean; independentReviewCompleted: boolean;
    observedIssues: string[]; reviewedIndexModes: Map<string, string>;
}): FinalCloseoutReviewIntegrityAttestation {
    const { requiredReviewTypes, blockingEnforcementRequired, independentReviewCompleted, observedIssues, reviewedIndexModes } = evidence;
    const observations = readReviewIntegrityObservations(observedIssues);
    const completionReviewAttested = independentReviewCompleted && observedIssues.length === 0;
    const completionAllowed = !blockingEnforcementRequired || completionReviewAttested;
    const enforcementMode = blockingEnforcementRequired ? 'BLOCKING' : 'ADVISORY';
    const status = completionReviewAttested ? 'INDEPENDENT_REVIEW_ATTESTED' : 'DEGRADED_OR_UNVERIFIABLE';
    const reason = completionReviewAttested
        ? 'All mandatory reviews are independently audited and no fake, fallback, legacy, missing, fabricated, or unverifiable review artifacts were observed.'
        : blockingEnforcementRequired
            ? 'Mandatory review trust is degraded or unverifiable; final closeout is blocked until independent review evidence is current, hash-bound, and telemetry-bound.'
            : 'Review evidence is degraded or unverifiable, but no mandatory review was required for this scope; completion is allowed without review attestation.';
    return {
        schema_version: 1,
        enforcement_mode: enforcementMode,
        status,
        required_review_count: requiredReviewTypes.length,
        required_review_types: requiredReviewTypes,
        independent_review_completed: independentReviewCompleted,
        completion_review_attested: completionReviewAttested,
        ...(completionReviewAttested && reviewedIndexModes.size
            ? { reviewed_index_modes: Object.fromEntries(reviewedIndexModes) } : {}),
        completion_review_attestation_not_required: false,
        completion_allowed: completionAllowed,
        ...observations,
        observed_issues: observedIssues,
        reason,
        visible_summary_line:
            `Review integrity: ${status}; independent_review_completed=${independentReviewCompleted ? 'yes' : 'no'}; ` +
            `completion_review_attested=${completionReviewAttested ? 'yes' : 'no'}; ` +
            `completion_allowed=${completionAllowed ? 'yes' : 'no'}; fake/fallback/unverifiable artifacts observed=${observedIssues.length > 0 ? 'yes' : 'no'}; ` +
            `enforcement=${enforcementMode.toLowerCase()}.`,
        final_report_lines: [
            `Review integrity: ${status}.`,
            completionAllowed
                ? `Review integrity enforcement: ${enforcementMode.toLowerCase()}; this summary reports trust state without blocking final closeout for this scope.`
                : 'Review integrity enforcement: blocking; final closeout is blocked until mandatory review trust is independently attested.',
            `Independent review completed: ${independentReviewCompleted ? 'yes' : 'no'}.`,
            `Completion review-attested: ${completionReviewAttested ? 'yes' : 'no'}.`,
            ...formatReviewIntegrityObservationLines(observations),
            `Completion allowed: ${completionAllowed ? 'yes' : 'no'}. Reason: ${reason}`
        ]
    };
}

export function buildReviewIntegrityAttestation(options: {
    requiredReviews: Record<string, boolean>; reviewsRoot: string; taskId: string; scopeCategory: string | null; preflightSha256?: string | null;
    reviewTrustSummary: FinalCloseoutReviewTrustSummary | null; repoRoot?: string | null; currentPreflight?: Record<string, unknown> | null;
    timelineEvents?: readonly ReviewReuseTelemetryEventLike[]; initialIssues?: string[];
}): FinalCloseoutReviewIntegrityAttestation {
    return withReviewArtifactReadBarrier(options.reviewsRoot, () => buildReviewIntegrityAttestationUnlocked(options));
}

function buildReviewIntegrityAttestationUnlocked(options: {
    requiredReviews: Record<string, boolean>; reviewsRoot: string; taskId: string; scopeCategory: string | null; preflightSha256?: string | null;
    reviewTrustSummary: FinalCloseoutReviewTrustSummary | null; repoRoot?: string | null; currentPreflight?: Record<string, unknown> | null;
    timelineEvents?: readonly ReviewReuseTelemetryEventLike[]; initialIssues?: string[];
}): FinalCloseoutReviewIntegrityAttestation {
    const requiredReviewTypes = collectKnownRequiredReviewTypes(options.requiredReviews, options.currentPreflight);
    const unsafeRequiredReviewTypeIssues = collectUnsafeRequiredReviewTypeIssues(
        options.requiredReviews,
        options.currentPreflight
    );
    const rawRequiredReviewCount = Object.values(options.requiredReviews || {}).filter((required) => (countNextStepWork('visit:task-audit-summary-review-integrity:562'), required === true)).length;
    const requiredReviewCount = requiredReviewTypes.length;
    const observationReviewTypes = requiredReviewCount > 0
        ? requiredReviewTypes
        : discoverReviewIntegrityObservationTypes(options.reviewsRoot, options.taskId, options.currentPreflight);
    const independentReviewCompleted =
        options.reviewTrustSummary?.status === 'INDEPENDENT_AUDITED'
        && options.reviewTrustSummary.independent_review_attested === true;
    const strictVerification = requiredReviewCount > 0;
    const reviewedIndexModes = new Map<string, string>();
    const observedIssues = collectReviewIntegrityIssues({
        reviewedIndexModes,
        requiredReviewTypes: observationReviewTypes,
        reviewsRoot: options.reviewsRoot,
        taskId: options.taskId,
        preflightSha256: options.preflightSha256,
        repoRoot: options.repoRoot,
        currentPreflight: options.currentPreflight,
        timelineEvents: options.timelineEvents,
        strictVerification,
        initialIssues: [
            ...unsafeRequiredReviewTypeIssues,
            ...(options.initialIssues || [])
        ]
    });

    if (rawRequiredReviewCount === 0 && observedIssues.length === 0) {
        return buildNoReviewRequiredAttestation();
    }
    return buildReviewVerdictAttestation({
        requiredReviewTypes,
        blockingEnforcementRequired: rawRequiredReviewCount > 0,
        independentReviewCompleted,
        observedIssues,
        reviewedIndexModes
    });
}

function stringArrayField(source: Record<string, unknown>, field: string): string[] {
    const value = source[field];
    return Array.isArray(value)
        ? value.map((entry) => (countNextStepWork('visit:task-audit-summary-review-integrity:695'), String(entry || '').trim())).filter(Boolean)
        : [];
}

function compareAttestedReviewTypes(attestationValues: Record<string, unknown>, requiredReviewTypes: string[]) {
    const requiredTypeSet = new Set(requiredReviewTypes);
    const missingTypes: string[] = [];
    const falseTypes: string[] = [];
    const nonBooleanTypes: string[] = [];
    const unknownTypes = Object.keys(attestationValues)
        .map((entry) => (countNextStepWork('visit:task-audit-summary-review-integrity:725'), entry.trim().toLowerCase()))
        .filter((entry) => (countNextStepWork('visit:task-audit-summary-review-integrity:725'), entry && !requiredTypeSet.has(entry)));
    for (const reviewType of requiredReviewTypes) {
        countNextStepWork('visit:task-audit-summary-review-integrity:728');
        if (!Object.hasOwn(attestationValues, reviewType)) {
            missingTypes.push(reviewType);
            continue;
        }
        const value = attestationValues[reviewType];
        if (value === false) {
            falseTypes.push(reviewType);
        } else if (value !== true) {
            nonBooleanTypes.push(reviewType);
        }
    }
    return { missingTypes, falseTypes, nonBooleanTypes, unknownTypes };
}

export function collectReviewAuthorshipAttestationIssues(
    reviewGate: Record<string, unknown> | null,
    requiredReviews: Record<string, boolean>,
    currentPreflight?: Record<string, unknown> | null
): string[] {
    const requiredReviewTypes = collectKnownRequiredReviewTypes(requiredReviews, currentPreflight);
    if (requiredReviewTypes.length === 0) {
        return [];
    }
    const attestation = isPlainRecord(reviewGate?.review_authorship_attestation)
        ? reviewGate.review_authorship_attestation as Record<string, unknown>
        : null;
    if (!attestation) {
        return [
            `review authorship attestation missing for required review lanes: ${requiredReviewTypes.join(', ')}`
        ];
    }
    const status = normalizeTrustToken(attestation.status);
    const issues = new Set<string>();
    const attestationValues = isPlainRecord(attestation.attestations)
        ? attestation.attestations as Record<string, unknown>
        : {};
    const derived = compareAttestedReviewTypes(attestationValues, requiredReviewTypes);
    const falseTypes = stringArrayField(attestation, 'false_review_types');
    const missingTypes = stringArrayField(attestation, 'missing_review_types');
    const unknownTypes = stringArrayField(attestation, 'unknown_review_types');
    const nonBooleanTypes = stringArrayField(attestation, 'non_boolean_review_types');
    const hasDerivedIssues =
        derived.missingTypes.length > 0 ||
        derived.falseTypes.length > 0 ||
        derived.nonBooleanTypes.length > 0 ||
        derived.unknownTypes.length > 0;
    if (status === 'PASSED' && hasDerivedIssues) {
        issues.add('review authorship attestation status is PASSED but the payload does not cover current required review lanes');
    } else if (status === 'MISSING') {
        const missingReviewList = missingTypes.length > 0 ? missingTypes.join(', ') : requiredReviewTypes.join(', ');
        issues.add(`review authorship attestation missing for required review lanes: ${missingReviewList}`);
    } else if (status !== 'PASSED') {
        issues.add(`review authorship attestation status is ${status || 'UNKNOWN'}`);
    }
    for (const reviewType of [...new Set([...falseTypes, ...derived.falseTypes])]) {
        countNextStepWork('visit:task-audit-summary-review-integrity:757');
        issues.add(`${reviewType}: review authorship attestation is false; delegated reviewer authorship is not honestly attested`);
    }
    for (const reviewType of [...new Set([...missingTypes, ...derived.missingTypes])]) {
        countNextStepWork('visit:task-audit-summary-review-integrity:760');
        issues.add(`${reviewType}: review authorship attestation is missing`);
    }
    for (const reviewType of [...new Set([...unknownTypes, ...derived.unknownTypes])]) {
        countNextStepWork('visit:task-audit-summary-review-integrity:763');
        issues.add(`${reviewType}: review authorship attestation contains an unknown review type`);
    }
    for (const reviewType of [...new Set([...nonBooleanTypes, ...derived.nonBooleanTypes])]) {
        countNextStepWork('visit:task-audit-summary-review-integrity:766');
        issues.add(`${reviewType}: review authorship attestation value is not boolean`);
    }
    for (const violation of stringArrayField(attestation, 'violations')) {
        countNextStepWork('visit:task-audit-summary-review-integrity:769');
        issues.add(`review authorship attestation violation: ${violation}`);
    }
    return [...issues].sort((left, right) => (countNextStepWork('visit:task-audit-summary-review-integrity:772'), left.localeCompare(right)));
}
