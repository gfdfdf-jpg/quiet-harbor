// Extracted from required-reviews-check.ts; keep behavior changes in the facade tests.
import * as path from 'node:path';
import { taskValidationSemanticReviewViolations } from '../../core/task-validation-plan';
import { loadTaskFullSuiteConfig } from '../full-suite/task-full-suite-config';
import { resolveReviewReuseClassificationConfig } from '../review-reuse/review-reuse';
import { getValidationTerminalViolations } from '../review/validation-terminal';
import { normalizePath } from '../shared/helpers';
import { getNoOpEvidence } from '../task-mode/no-op';
import { createReviewTreeStateFreshnessCache } from '../review/review-tree-state';
import {
    normalizeSourceOfTruthValue,
    resolveRuntimeReviewerIdentity
} from '../review/reviewer-routing';
import { resolveBundleName } from '../../core/constants';
import { REVIEW_CONTRACTS, resolveExpectedReviewVerdicts, testExpectedVerdict } from './required-reviews-check-contracts';
import { getRequiredReviewTypesForAuthorshipAttestation } from './required-reviews-check-attestation';
import { checkReviewDependencyOrder, readReviewDependencyTimelineEvents } from './required-reviews-check-dependencies';
import {
    resolvePreflightPayloadForReviewValidation,
    type ReviewArtifactEntry
} from './required-reviews-check-evidence';
import {
    validateReviewArtifactGateEligibility,
    type ReviewArtifactGateEligibilityOptions,
    type ReviewArtifactGateEligibilityResult
} from './required-reviews-check-trust';
import { findLostReviewGateEvidence } from '../review/review-artifact-recovery';
import { restoreProvenLaneReviewerInputs } from '../review/review-prompt-artifact';

export {
    REVIEW_AUTHORSHIP_ATTESTATION_PROMPT,
    buildReviewAuthorshipAttestation,
    type ReviewAuthorshipAttestation
} from './required-reviews-check-attestation';

export interface CheckRequiredReviewsOptions {
    validatedPreflight: {
        errors: string[];
        resolved_task_id: string | null;
        required_reviews: Record<string, boolean>;
        review_contracts?: readonly (readonly [string, string])[];
        preflight_path: string;
        preflight_hash: string | null;
    };
    verdicts?: Record<string, string>;
    compileGateEvidence?: Record<string, unknown> | null;
    reviewArtifacts?: Record<string, ReviewArtifactEntry>;
    preflightPayload?: Record<string, unknown> | null;
    sourceOfTruth?: string | null;
    canonicalSourceOfTruth?: string | null;
    executionProvider?: string | null;
    executionProviderSource?: string | null;
    allowLegacyReviewContextIdentityFallback?: boolean;
    taskModePath?: string | null;
    repoRoot?: string | null;
}

function getReviewerLaunchViolations(
    repoRoot: string,
    taskId: string,
    taskModePath: string,
    requiredReviewTypes: string[]
): string[] {
    const runtimeIdentity = resolveRuntimeReviewerIdentity({
        repoRoot,
        taskId,
        taskModePath,
        allowLegacyFallback: true
    });
    const violations: string[] = [];
    if (runtimeIdentity.identity_status !== 'resolved') {
        violations.push(
            `Runtime reviewer identity must stay resolved for mandatory review evidence, got '${runtimeIdentity.identity_status}'.`
        );
    }
    violations.push(...runtimeIdentity.violations);
    if (runtimeIdentity.reviewer_subagent_launch_status !== 'launchable') {
        const launchReason = runtimeIdentity.reviewer_subagent_launch_reason
            || 'Reviewer subagent launch is not currently attested.';
        const launchRemediation = runtimeIdentity.reviewer_subagent_launch_remediation
            ? ` ${runtimeIdentity.reviewer_subagent_launch_remediation}`
            : '';
        violations.push(
            `Mandatory review evidence cannot pass because delegated reviewer launch is ` +
            `'${runtimeIdentity.reviewer_subagent_launch_status}' for required reviews ` +
            `${requiredReviewTypes.join(', ')}. ${launchReason}${launchRemediation}`
        );
    }
    return violations;
}

function validateReviewArtifactWithInputRecovery(
    eligibility: ReviewArtifactGateEligibilityOptions,
    reviewsRoot: string
): ReviewArtifactGateEligibilityResult {
    const { repoRoot, resolvedTaskId, reviewKey } = eligibility;
    const validation = validateReviewArtifactGateEligibility(eligibility);
    // The same rule as the dependency gate: a lost reviewer input of a recorded review is restored only when
    // its recorded result proved that input intact after the run; otherwise this review alone repeats.
    return repoRoot && resolvedTaskId && findLostReviewGateEvidence(validation.violations)
        && restoreProvenLaneReviewerInputs({ repoRoot, taskId: resolvedTaskId, reviewType: reviewKey, reviewsRoot })
        ? validateReviewArtifactGateEligibility(eligibility)
        : validation;
}

type SharedReviewEligibility = Omit<ReviewArtifactGateEligibilityOptions,
    'reviewKey' | 'required' | 'reviewArtifact' | 'preflightPath'> & { preflightPath: string };

/** The identity the reviews must have been recorded for. A bare source of truth is its legacy form. */
function resolveExpectedReviewIdentity(options: CheckRequiredReviewsOptions) {
    const legacySourceOfTruth = normalizeSourceOfTruthValue(options.sourceOfTruth);
    return {
        sourceOfTruth: options.sourceOfTruth,
        canonicalSourceOfTruth: options.canonicalSourceOfTruth ?? legacySourceOfTruth,
        executionProvider: options.executionProvider ?? legacySourceOfTruth,
        executionProviderSource: options.executionProviderSource,
        allowLegacyReviewContextIdentityFallback: options.allowLegacyReviewContextIdentityFallback ?? (
            !!legacySourceOfTruth
            && !options.canonicalSourceOfTruth
            && !options.executionProvider
        )
    };
}

function getTaskPlanReviewViolations(
    repoRoot: string,
    taskId: string,
    { preflight_hash: preflightHash, required_reviews: requiredReviews }: CheckRequiredReviewsOptions['validatedPreflight'],
    preflightPayload: Record<string, unknown>
): string[] {
    const { selection } = loadTaskFullSuiteConfig(repoRoot, taskId, preflightHash);
    const plan = selection.plan ?? selection.reviewedPreflight?.plan;
    return plan ? taskValidationSemanticReviewViolations(plan,
        Array.isArray(preflightPayload.changed_files) ? preflightPayload.changed_files.map(String) : [],
        resolveReviewReuseClassificationConfig(preflightPayload, repoRoot).test_trigger_regexes, requiredReviews, preflightPayload.profile_policy_snapshot) : [];
}

function checkReview(
    review: { reviewKey: string; passToken: string; required: boolean; verdict: string },
    reviewArtifact: ReviewArtifactEntry | undefined,
    shared: SharedReviewEligibility
) {
    const { reviewKey, passToken, required, verdict } = review;
    const violations: string[] = [];
    testExpectedVerdict(violations, `Review '${reviewKey}'`, required, verdict, passToken);
    const validation = reviewArtifact
        ? validateReviewArtifactWithInputRecovery(
            { ...shared, reviewKey, required, reviewArtifact },
            path.dirname(shared.preflightPath)
        )
        : null;
    if (validation) violations.push(...validation.violations);
    return {
        violations,
        validation,
        check: {
            required,
            verdict,
            pass_token: passToken,
            compaction_audit: validation?.compactionAudit ?? null,
            receipt_valid: validation?.receiptValid ?? false,
            reused_existing_review: validation?.reusedExistingReview ?? false,
            reviewer_execution_mode: validation?.reviewerExecutionMode ?? null,
            reviewer_identity: validation?.reviewerIdentity ?? null,
            reviewer_fallback_reason: validation?.reviewerFallbackReason ?? null,
            trust_level: validation?.trustLevel ?? null,
            reviewer_routing_policy: validation?.reviewerRoutingPolicy ?? null,
            trivial_review: validation?.trivialReview ?? false,
            findings_evidence: validation?.findingsEvidence ?? null
        }
    };
}

export function checkRequiredReviews(options: CheckRequiredReviewsOptions) {
    const validatedPreflight = options.validatedPreflight;
    const compileGateEvidence = options.compileGateEvidence || null;
    const reviewArtifacts = options.reviewArtifacts || {};
    const expectedIdentity = resolveExpectedReviewIdentity(options);
    const errors = [...validatedPreflight.errors];
    const resolvedTaskId = validatedPreflight.resolved_task_id;
    const requiredReviews = validatedPreflight.required_reviews;
    const reviewContracts = Array.isArray(validatedPreflight.review_contracts)
        ? validatedPreflight.review_contracts
        : REVIEW_CONTRACTS;
    const requiredReviewTypes = getRequiredReviewTypesForAuthorshipAttestation(requiredReviews, reviewContracts);
    const verdicts = resolveExpectedReviewVerdicts(
        requiredReviews,
        options.verdicts,
        reviewContracts
    );
    const preflightPayload = resolvePreflightPayloadForReviewValidation({
        preflightPayload: options.preflightPayload,
        preflightPath: validatedPreflight.preflight_path
    });
    if (preflightPayload && resolvedTaskId) {
        const repoRoot = options.repoRoot || path.resolve(validatedPreflight.preflight_path, '../../../..');
        errors.push(...getTaskPlanReviewViolations(repoRoot, resolvedTaskId, validatedPreflight, preflightPayload));
    }
    const timelinePath = resolvedTaskId
        ? path.join(
            path.dirname(path.dirname(validatedPreflight.preflight_path)),
            'task-events',
            `${resolvedTaskId}.jsonl`
        )
        : null;
    const timelineEvents = resolvedTaskId
        ? readReviewDependencyTimelineEvents(String(timelinePath || ''))
        : [];
    if (resolvedTaskId && timelineEvents.length === 0) {
        errors.push(
            `Task timeline missing or unreadable for '${resolvedTaskId}': ${normalizePath(String(timelinePath || ''))}.`
        );
    }
    const dependencyOrder = preflightPayload
        ? checkReviewDependencyOrder({ preflightPayload, timelineEvents, timelinePath, taskId: resolvedTaskId })
        : null;
    errors.push(...dependencyOrder?.violations ?? []);
    if (compileGateEvidence && compileGateEvidence.status !== 'PASSED') {
        errors.push(`Compile gate did not pass. Status: '${compileGateEvidence.status || 'UNKNOWN'}'.`);
    }

    if (requiredReviewTypes.length > 0 && resolvedTaskId && options.repoRoot) {
        errors.push(...getReviewerLaunchViolations(
            options.repoRoot,
            resolvedTaskId,
            String(options.taskModePath || ''),
            requiredReviewTypes
        ));
    }

    const reviewChecks: Record<string, unknown> = {};
    const dispositionEvidence: Record<string, ReviewArtifactGateEligibilityResult['findingsDisposition']> = {};
    const shared: SharedReviewEligibility = {
        ...expectedIdentity,
        resolvedTaskId,
        preflightPath: validatedPreflight.preflight_path,
        preflightSha256: validatedPreflight.preflight_hash,
        preflightPayload,
        allowLaneDomainPreflightBinding: false,
        timelineEvents,
        repoRoot: options.repoRoot || null,
        treeStateFreshnessCache: options.repoRoot ? createReviewTreeStateFreshnessCache() : null
    };
    for (const [reviewKey, passToken] of reviewContracts) {
        const { violations, validation, check } = checkReview({
            reviewKey,
            passToken,
            required: !!requiredReviews[reviewKey],
            verdict: verdicts[reviewKey] || 'NOT_REQUIRED'
        }, reviewArtifacts[reviewKey], shared);
        errors.push(...violations);
        if (validation) dispositionEvidence[reviewKey] = validation.findingsDisposition;
        reviewChecks[reviewKey] = check;
    }

    if (resolvedTaskId) errors.push(...getValidationTerminalViolations({
        repoRoot: options.repoRoot || path.resolve(validatedPreflight.preflight_path, '../../../..'),
        taskId: resolvedTaskId, preflight: preflightPayload, preflightPath: validatedPreflight.preflight_path,
        requiredReviews, artifacts: reviewArtifacts, dispositionEvidence
    }));
    const status = errors.length > 0 ? 'FAILED' : 'PASSED';
    const outcome = errors.length > 0 ? 'FAIL' : 'PASS';

    return {
        status,
        outcome,
        task_id: resolvedTaskId,
        preflight_path: normalizePath(validatedPreflight.preflight_path),
        preflight_hash_sha256: validatedPreflight.preflight_hash,
        required_reviews: requiredReviews,
        verdicts,
        review_checks: reviewChecks,
        review_dependency_graph_sha256: dependencyOrder?.graphSha256 ?? null,
        violations: errors
    };
}

export interface ZeroDiffReviewGuardResult {
    zero_diff_detected: boolean;
    status: 'NOT_APPLICABLE' | 'REQUIRES_DIFF_OR_NO_OP' | 'SATISFIED_BY_AUDITED_NO_OP';
    no_op_evidence_status: string | null;
    violations: string[];
}

export function detectZeroDiffFromPreflight(preflight: Record<string, unknown> | null): boolean {
    if (!preflight) return false;

    const guard = preflight.zero_diff_guard;
    if (guard && typeof guard === 'object' && !Array.isArray(guard)) {
        const guardObj = guard as Record<string, unknown>;
        if (guardObj.zero_diff_detected === true) return true;
        if (guardObj.zero_diff_detected === false) return false;
    }

    const metrics = preflight.metrics && typeof preflight.metrics === 'object' && !Array.isArray(preflight.metrics)
        ? preflight.metrics as Record<string, unknown>
        : null;
    const changedLinesTotal = metrics && typeof metrics.changed_lines_total === 'number'
        ? metrics.changed_lines_total
        : 0;
    const changedFilesCount = Array.isArray(preflight.changed_files) ? preflight.changed_files.length : 0;
    return changedLinesTotal === 0 && changedFilesCount === 0;
}

/**
 * Validate zero-diff guard for the review gate.
 * When the preflight shows zero-diff, the review gate blocks unless an audited no-op
 * artifact exists. This prevents clean-tree preflights from drifting toward task
 * completion without any produced diff.
 */
export function validateZeroDiffForReviewGate(
    preflight: Record<string, unknown> | null,
    taskId: string,
    repoRoot: string,
    noOpArtifactPath?: string,
    preflightPath?: string
): ZeroDiffReviewGuardResult {
    const zeroDiffDetected = detectZeroDiffFromPreflight(preflight);

    if (!zeroDiffDetected) {
        return {
            zero_diff_detected: false,
            status: 'NOT_APPLICABLE',
            no_op_evidence_status: null,
            violations: []
        };
    }

    const noOpEvidence = getNoOpEvidence(repoRoot, taskId, noOpArtifactPath || '', preflightPath || '');

    if (noOpEvidence.evidence_status === 'PASS') {
        return {
            zero_diff_detected: true,
            status: 'SATISFIED_BY_AUDITED_NO_OP',
            no_op_evidence_status: noOpEvidence.evidence_status,
            violations: []
        };
    }

    const noOpPreflightArg = preflightPath
        ? ` --preflight-path "${normalizePath(preflightPath)}"`
        : '';

    return {
        zero_diff_detected: true,
        status: 'REQUIRES_DIFF_OR_NO_OP',
        no_op_evidence_status: noOpEvidence.evidence_status,
        violations: [
            `Task '${taskId}' has zero-diff preflight (clean tree). ` +
            'Review gate cannot pass without produced changes. ' +
            'Either implement changes and re-run preflight, record an audited no-op artifact ' +
            `('node ${resolveBundleName()}/bin/garda.js gate record-no-op --task-id "${taskId}"` +
            `${noOpPreflightArg} --reason "..."'), ` +
            `or set the task to BLOCKED. No-op evidence status: ${noOpEvidence.evidence_status}.`
        ]
    };
}
