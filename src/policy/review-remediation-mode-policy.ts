import { readInvocationTextFile } from '../core/invocation-file-observation';
import * as path from 'node:path';
import { sha256RedactedJsonPayload } from '../core/redaction';
import { isPlainRecord } from '../core/records';
import { normalizePath } from '../gates/shared/helpers';
import {
    normalizedStringList,
    validateReviewRemediationModePolicy,
    type ReviewRemediationModePolicy
} from './review-remediation-mode-policy-model';
import type { ReviewRemediationDeltaCategory } from './review-remediation-rerun-policy';

export {
    buildDefaultReviewRemediationModePolicy,
    getReviewRemediationModePolicyViolations,
    LEGACY_REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES,
    migrateReviewRemediationModePolicyLaneDefaults,
    missingReviewRemediationModePolicyWarning,
    resolveReviewRemediationModePolicyFromProfile,
    resolveReviewRemediationModePolicyFromSnapshot,
    REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES,
    REVIEW_REMEDIATION_FORCE_FULL_CATEGORIES,
    REVIEW_REMEDIATION_REVIEW_TYPE_ID_PATTERN,
    summarizeReviewRemediationModePolicy,
    validateReviewRemediationModePolicy,
    type ReviewRemediationModePolicy,
    type ReviewRemediationModePolicyResolution,
    type ReviewRemediationModePolicySummary,
    type ReviewRemediationModePolicyValidationOptions
} from './review-remediation-mode-policy-model';

export const REVIEW_REMEDIATION_PROTECTED_BOUNDARY_SIGNALS = Object.freeze([
    'api_contract',
    'auth_or_permission',
    'database',
    'dependency',
    'infrastructure',
    'lockfile',
    'protected_control_plane',
    'schema_or_migration',
    'secret',
    'security',
    'task_criteria_or_policy'
] as const);

export type ReviewRemediationProtectedBoundarySignal =
    typeof REVIEW_REMEDIATION_PROTECTED_BOUNDARY_SIGNALS[number];

/**
 * The review that owns a boundary. A fix crossing it gets that review in FULL; the other reviews it
 * reached stay in DELTA. A signal without an owner, such as changed task criteria, asks FULL of all.
 */
export const PROTECTED_BOUNDARY_SIGNAL_OWNERS: Readonly<Partial<Record<ReviewRemediationProtectedBoundarySignal, string>>> = Object.freeze({
    api_contract: 'api',
    auth_or_permission: 'security',
    database: 'db',
    dependency: 'dependency',
    infrastructure: 'infra',
    lockfile: 'dependency',
    schema_or_migration: 'db',
    secret: 'security',
    security: 'security'
});

export interface ReviewRemediationModeAssessment {
    policy_id: ReviewRemediationModePolicy['policy_id'];
    policy_sha256: string;
    legacy_fallback: boolean;
    mode: 'FULL' | 'DELTA';
    delta_chain_depth: number;
    protected_boundary_signals: ReviewRemediationProtectedBoundarySignal[];
    delta_eligible_review_types: string[];
    /** Reviews that own a boundary the fix crossed; they repeat in FULL whatever the mode. */
    full_review_types?: string[];
    /** Reviews whose scope the fix reached; null when the fix could not be classified. */
    scope_review_types?: string[] | null;
    full_review_reasons: string[];
    assessment_sha256: string;
}

/** Missing scope evidence from older versions has the same conservative meaning as null. */
export function resolveReviewRemediationScopeReviewTypes<T>(
    assessment: { scope_review_types?: T } | null | undefined
): T | null {
    return assessment?.scope_review_types ?? null;
}

const DENY_ONLY_PATH_SIGNALS: ReadonlyArray<{
    signal: ReviewRemediationProtectedBoundarySignal;
    pattern: RegExp;
}> = [
    { signal: 'lockfile', pattern: /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|cargo\.lock)$/iu },
    { signal: 'auth_or_permission', pattern: /(?:^|\/)(?:auth(?:entication|orization)?|permissions?|rbac|acl|access-control)(?:[./_-]|$)/iu },
    { signal: 'schema_or_migration', pattern: /(?:^|\/)(?:schemas?|migrations?)(?:\/|$)|(?:^|[._/-])migration(?:[._/-]|$)/iu },
    { signal: 'api_contract', pattern: /(?:^|[._/-])(?:openapi|swagger|contracts?|api|routes?|controllers?|endpoints?|graphql|grpc)(?:[._/-]|$)/iu },
    { signal: 'database', pattern: /(?:^|[._/-])(?:db|databases?|persistence|repositories?|dao)(?:[._/-]|$)/iu },
    { signal: 'dependency', pattern: /(?:^|[._/-])(?:dependencies?|vendors?|third[-_]?party)(?:[._/-]|$)|(?:^|\/)package\.json$/iu },
    { signal: 'secret', pattern: /(?:^|\/)(?:\.env|secrets?|credentials?)(?:[./_-]|$)/iu },
    { signal: 'security', pattern: /(?:^|[._/-])(?:security|crypto(?:graphy)?|encryption|signing|certificates?|tls)(?:[._/-]|$)/iu },
    { signal: 'infrastructure', pattern: /(?:^|\/)(?:\.github\/workflows|k8s|kubernetes|terraform|helm|docker)(?:\/|[._-]|$)/iu },
    { signal: 'task_criteria_or_policy', pattern: /^(?:TASK\.md|garda-agent-orchestrator\/live\/config\/(?:profiles|paths|review-capabilities|workflow-config)\.json)$/iu }
];

const REVIEW_POLICY_SOURCE_PATH_PATTERNS: readonly RegExp[] = [
    /(?:^|\/)src\/policy\/(?:review-[^/]+|profile-[^/]+|task-profile-[^/]+|effective-review-[^/]+|default-path-regexes)\.ts$/iu,
    /(?:^|\/)src\/core\/review-(?:catalog|dependency-graph|execution-policy)\.ts$/iu,
    /^template\/config\/profiles\.json$/iu
];

const REVIEW_POLICY_LIVE_CONFIG_PATH_PATTERN =
    /^garda-agent-orchestrator\/live\/config\/(?:profiles|paths|review-capabilities|workflow-config)\.json$/iu;

function isGardaSourceRepository(repoRoot: string | undefined): boolean {
    if (!repoRoot) return false;
    try {
        const metadata: unknown = JSON.parse(readInvocationTextFile(path.join(repoRoot, 'package.json')));
        return isPlainRecord(metadata) && metadata.name === 'garda-agent-orchestrator';
    } catch {
        return false;
    }
}

function canonicalStringList(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        return null;
    }
    const canonical = [...new Set(value.map((entry) => entry.trim()).filter(Boolean))].sort();
    return JSON.stringify(canonical) === JSON.stringify(value) ? canonical : null;
}

export function hasReviewRemediationPolicySourceChange(
    changedFiles: readonly string[], repoRoot: string | undefined
): boolean {
    let isGardaSource: boolean | undefined;
    return changedFiles.some((rawPath) => {
        const filePath = normalizePath(rawPath);
        return REVIEW_POLICY_LIVE_CONFIG_PATH_PATTERN.test(filePath)
            || (REVIEW_POLICY_SOURCE_PATH_PATTERNS.some((pattern) => pattern.test(filePath))
                && (isGardaSource ??= isGardaSourceRepository(repoRoot)));
    });
}

function booleanRecord(value: unknown): Record<string, unknown> {
    return isPlainRecord(value) ? value : {};
}

export function collectReviewRemediationProtectedBoundarySignals(options: {
    changedFiles: readonly string[];
    preflight?: unknown;
}): ReviewRemediationProtectedBoundarySignal[] {
    const signals = new Set<ReviewRemediationProtectedBoundarySignal>();
    const preflight = booleanRecord(options.preflight);
    const triggers = booleanRecord(preflight.triggers);
    const requiredReviews = booleanRecord(preflight.required_reviews);
    const signalByReviewType: Readonly<Record<string, ReviewRemediationProtectedBoundarySignal>> = {
        api: 'api_contract',
        db: 'database',
        dependency: 'dependency',
        infra: 'infrastructure',
        security: 'security'
    };
    for (const [reviewType, signal] of Object.entries(signalByReviewType)) {
        if (triggers[reviewType] === true || requiredReviews[reviewType] === true) {
            signals.add(signal);
        }
    }
    for (const rawPath of options.changedFiles) {
        const filePath = normalizePath(rawPath);
        for (const entry of DENY_ONLY_PATH_SIGNALS) {
            if (entry.pattern.test(filePath)) {
                signals.add(entry.signal);
            }
        }
    }
    return [...signals].sort();
}

/**
 * FULL reasons that belong to the review the fix is measured from rather than to the fix itself: that review's DELTA
 * chain, the size of the fix since that review and its lane eligibility. Every other review measures the fix from its
 * own last review, so these reasons never make another review FULL. Anything else stays shared and keeps every review FULL.
 */
const LANE_OWN_FULL_REVIEW_REASON_PATTERNS: readonly RegExp[] = [
    /^periodic FULL review is due after \d+ consecutive DELTA reviews$/u,
    /^remediation delta changes \d+ (?:files|lines), above bound \d+$/u,
    /^review lane '[^']+' is not DELTA-eligible$/u
];

export const PRIVATE_TEST_LINE_LIMIT_FULL_REASON = 'private test remediation exceeds the retained per-file line limit';
export const PRIVATE_TEST_LINE_LIMIT_SCOPE_REVIEWS = ['refactor', 'security'] as const;

export function hasOnlyLaneOwnFullReviewReasons(delta: {
    review_type?: string;
    file_deltas?: readonly { category: string; reason: string }[];
    full_review_required: boolean;
    full_review_reasons: readonly string[];
    mode_policy_assessment?: { scope_review_types?: readonly string[] | null } | null;
}): boolean {
    const scope = resolveReviewRemediationScopeReviewTypes(delta.mode_policy_assessment);
    if (!delta.full_review_required || !delta.full_review_reasons.length || scope === null) return false;
    const privateTestLineLimit = delta.review_type === 'test'
        && delta.full_review_reasons.includes(PRIVATE_TEST_LINE_LIMIT_FULL_REASON)
        && delta.file_deltas?.some(entry => entry.category === 'leaf_test' && entry.reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON)
        && PRIVATE_TEST_LINE_LIMIT_SCOPE_REVIEWS.every(type => scope.includes(type));
    return delta.full_review_reasons.every((reason) => LANE_OWN_FULL_REVIEW_REASON_PATTERNS.some((pattern) => pattern.test(reason))
            || (privateTestLineLimit && (reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON
                || reason === 'remediation changed-line impact is unavailable')));
}

export function evaluateReviewRemediationMode(options: {
    policy: ReviewRemediationModePolicy;
    legacyFallback?: boolean;
    reviewType: string;
    category: ReviewRemediationDeltaCategory;
    changedFilesCount: number;
    changedLinesTotal: number | null;
    consecutiveDeltaReviews: number;
    protectedBoundarySignals?: readonly ReviewRemediationProtectedBoundarySignal[];
    scopeReviewTypes?: readonly string[] | null;
    initialReview?: boolean;
    taskCriteriaChanged?: boolean;
    policyChanged?: boolean;
    scopeMembershipChanged?: boolean;
    uncertainCrossFileImpact?: boolean;
    existingFullReviewReasons?: readonly string[];
}): ReviewRemediationModeAssessment {
    const policy = validateReviewRemediationModePolicy(options.policy);
    const fullReviewReasons = new Set<string>(options.existingFullReviewReasons ?? []);
    const deltaChainDepth = Number.isInteger(options.consecutiveDeltaReviews)
        && options.consecutiveDeltaReviews >= 0
        ? options.consecutiveDeltaReviews
        : 0;
    const protectedBoundarySignals = [...new Set(
        (options.protectedBoundarySignals ?? []).filter((signal) => (
            (REVIEW_REMEDIATION_PROTECTED_BOUNDARY_SIGNALS as readonly string[]).includes(signal)
        ))
    )].sort();
    if (options.legacyFallback === true) {
        fullReviewReasons.add('legacy profile snapshot has no immutable remediation mode policy');
    }
    if (options.initialReview === true) {
        fullReviewReasons.add('initial review must use FULL mode');
    }
    // Lane eligibility is decided per lane: a lane outside delta_eligible_review_types is simply not listed as
    // DELTA-eligible below and repeats FULL alone; it is no shared reason that would force FULL on every other lane.
    if (policy.force_full_categories.includes(options.category)) {
        fullReviewReasons.add(`remediation category '${options.category}' requires FULL mode`);
    }
    if (!Number.isInteger(options.changedFilesCount) || options.changedFilesCount < 1) {
        fullReviewReasons.add('remediation delta must contain at least one changed file');
    } else if (options.changedFilesCount > policy.max_delta_changed_files) {
        fullReviewReasons.add(
            `remediation delta changes ${options.changedFilesCount} files, above bound ${policy.max_delta_changed_files}`
        );
    }
    if (options.changedLinesTotal === null) {
        fullReviewReasons.add('remediation changed-line impact is unavailable');
    } else if (options.changedLinesTotal > policy.max_delta_changed_lines) {
        fullReviewReasons.add(
            `remediation delta changes ${options.changedLinesTotal} lines, above bound ${policy.max_delta_changed_lines}`
        );
    }
    if (deltaChainDepth >= policy.max_consecutive_delta_reviews) {
        fullReviewReasons.add(
            `periodic FULL review is due after ${policy.max_consecutive_delta_reviews} consecutive DELTA reviews`
        );
    }
    const fullReviewTypes = new Set<string>();
    for (const signal of protectedBoundarySignals) {
        const owner = PROTECTED_BOUNDARY_SIGNAL_OWNERS[signal];
        if (owner) fullReviewTypes.add(owner);
        else fullReviewReasons.add(`protected boundary signal '${signal}' requires FULL mode`);
    }
    if (options.taskCriteriaChanged === true) {
        fullReviewReasons.add('task criteria changed after the authenticated review baseline');
    }
    if (options.policyChanged === true) {
        fullReviewReasons.add('review policy changed after the authenticated review baseline');
    }
    if (options.scopeMembershipChanged === true) {
        fullReviewReasons.add('full review scope membership changed after the authenticated review baseline');
    }
    if (options.uncertainCrossFileImpact === true) {
        fullReviewReasons.add('cross-file remediation impact is uncertain');
    }
    if (options.scopeReviewTypes === null) {
        fullReviewReasons.add('remediation review scopes cannot be classified');
    }
    const normalizedReasons = [...fullReviewReasons].filter(Boolean).sort();
    const mode = normalizedReasons.length > 0 ? 'FULL' as const : 'DELTA' as const;
    const policySha256 = sha256RedactedJsonPayload(policy);
    const assessmentWithoutHash: Omit<ReviewRemediationModeAssessment, 'assessment_sha256'> = {
        policy_id: policy.policy_id,
        policy_sha256: policySha256,
        legacy_fallback: options.legacyFallback === true,
        mode,
        delta_chain_depth: deltaChainDepth,
        protected_boundary_signals: protectedBoundarySignals,
        delta_eligible_review_types: mode === 'DELTA'
            ? policy.delta_eligible_review_types.filter((entry) => !fullReviewTypes.has(entry))
            : [],
        full_review_types: [...fullReviewTypes].sort(),
        scope_review_types: options.scopeReviewTypes === null
            ? null
            : [...new Set([...options.scopeReviewTypes ?? [], ...fullReviewTypes])].sort(),
        full_review_reasons: normalizedReasons
    };
    return {
        ...assessmentWithoutHash,
        assessment_sha256: sha256RedactedJsonPayload(assessmentWithoutHash)
    };
}

/** The lanes an assessment repeats or reaches must follow from the protected boundary signals it records. */
function getLaneScopeViolations(
    assessment: Record<string, unknown>,
    allowLegacyScope: boolean,
    protectedSignals: readonly string[] | null,
    fullReviewTypes: readonly string[] | null
): string[] {
    const violations: string[] = [];
    const recordedScopeReviewTypes = resolveReviewRemediationScopeReviewTypes(assessment);
    const scopeReviewTypes = recordedScopeReviewTypes === null ? null
        : normalizedStringList(recordedScopeReviewTypes);
    const legacyScope = allowLegacyScope
        && assessment.scope_review_types === undefined && assessment.full_review_types === undefined;
    if (assessment.scope_review_types === undefined && !legacyScope) {
        violations.push('remediation scope lane assessment is missing.');
    }
    if (assessment.full_review_types === undefined && !legacyScope) {
        violations.push('remediation FULL owner lane assessment is missing.');
    }
    if (recordedScopeReviewTypes === null && assessment.mode !== 'FULL' && !legacyScope) {
        violations.push('unclassified remediation review scopes require FULL mode.');
    }
    const expectedOwners = [...new Set((protectedSignals ?? []).flatMap((signal) => {
        const owner = PROTECTED_BOUNDARY_SIGNAL_OWNERS[signal as ReviewRemediationProtectedBoundarySignal];
        return owner ? [owner] : [];
    }))].sort();
    if (!legacyScope && (!fullReviewTypes || JSON.stringify(fullReviewTypes) !== JSON.stringify(expectedOwners))) {
        violations.push('remediation FULL owner lanes do not match the protected boundary signals.');
    }
    if (recordedScopeReviewTypes !== null && (!scopeReviewTypes
        || expectedOwners.some((owner) => !scopeReviewTypes.includes(owner)))) {
        violations.push('remediation scope lanes must be canonical and include every protected owner.');
    }
    return violations;
}

/** A DELTA assessment stays within the lanes, categories, sizes and chain length of the frozen policy. */
function getDeltaModeViolations(
    assessment: Record<string, unknown>,
    policy: ReviewRemediationModePolicy,
    lanes: { eligible: readonly string[]; full: readonly string[] | null; protectedSignals: readonly string[] },
    measured: { reviewType?: string; category?: ReviewRemediationDeltaCategory; changedFilesCount?: number; changedLinesTotal?: number | null }
): string[] {
    const violations: string[] = [];
    if (lanes.eligible.some((entry) => !policy.delta_eligible_review_types.includes(entry))) {
        violations.push('remediation delta mode policy assessment weakens frozen lane eligibility.');
    }
    const reviewType = String(measured.reviewType || '').trim().toLowerCase();
    // A lane the frozen policy excludes never gets DELTA: it is absent from the eligible list (checked above
    // against the policy), so its own review repeats FULL without forcing FULL on the other lanes.
    if (reviewType && !lanes.full?.includes(reviewType)
        && policy.delta_eligible_review_types.includes(reviewType) && !lanes.eligible.includes(reviewType)) {
        violations.push('remediation DELTA origin lane is not eligible under the frozen mode policy.');
    }
    if (measured.category && policy.force_full_categories.includes(measured.category)) {
        violations.push('remediation DELTA category requires FULL under the frozen mode policy.');
    }
    const { changedFilesCount, changedLinesTotal } = measured;
    if (changedFilesCount !== undefined && (!Number.isInteger(changedFilesCount)
        || changedFilesCount < 1 || changedFilesCount > policy.max_delta_changed_files)) {
        violations.push('remediation DELTA changed-file count exceeds the frozen mode-policy bound.');
    }
    if (changedLinesTotal !== undefined && (changedLinesTotal === null || !Number.isInteger(changedLinesTotal)
        || changedLinesTotal < 0 || changedLinesTotal > policy.max_delta_changed_lines)) {
        violations.push('remediation DELTA changed-line count exceeds the frozen mode-policy bound.');
    }
    if (Number(assessment.delta_chain_depth) >= policy.max_consecutive_delta_reviews) {
        violations.push('remediation DELTA exceeds the frozen periodic-FULL chain bound.');
    }
    if (lanes.protectedSignals.some((signal) => !(signal in PROTECTED_BOUNDARY_SIGNAL_OWNERS))) {
        violations.push('remediation DELTA cannot carry protected boundary signals without an owning review.');
    }
    return violations;
}

export function getReviewRemediationModeAssessmentViolations(options: {
    assessment: unknown;
    /** Read authenticated historical assessments without changing their hashed payload. */
    allowLegacyScope?: boolean;
    policy: ReviewRemediationModePolicy;
    legacyFallback: boolean;
    expectedProtectedBoundarySignals?: readonly ReviewRemediationProtectedBoundarySignal[];
    reviewType?: string;
    category?: ReviewRemediationDeltaCategory;
    changedFilesCount?: number;
    changedLinesTotal?: number | null;
}): string[] {
    if (!isPlainRecord(options.assessment)) {
        return ['remediation delta mode_policy_assessment is missing.'];
    }
    const violations: string[] = [];
    const policy = validateReviewRemediationModePolicy(options.policy);
    const assessment = options.assessment;
    if (assessment.policy_id !== policy.policy_id) {
        violations.push('remediation delta mode policy id does not match the frozen profile policy.');
    }
    if (assessment.policy_sha256 !== sha256RedactedJsonPayload(policy)) {
        violations.push('remediation delta mode policy hash does not match the frozen profile policy.');
    }
    if (assessment.legacy_fallback !== options.legacyFallback) {
        violations.push('remediation delta legacy mode-policy fallback binding is inconsistent.');
    }
    if (options.legacyFallback && assessment.mode !== 'FULL') {
        violations.push('legacy remediation mode-policy fallback requires FULL mode.');
    }
    if (!['FULL', 'DELTA'].includes(String(assessment.mode || ''))) {
        violations.push('remediation delta mode policy assessment mode must be FULL or DELTA.');
    }
    const reasons = canonicalStringList(assessment.full_review_reasons);
    const eligibleReviewTypes = normalizedStringList(assessment.delta_eligible_review_types);
    const protectedSignals = normalizedStringList(assessment.protected_boundary_signals);
    const fullReviewTypes = normalizedStringList(assessment.full_review_types ?? []);
    violations.push(...getLaneScopeViolations(assessment, options.allowLegacyScope === true, protectedSignals, fullReviewTypes));
    const expectedProtectedSignals = [...new Set(
        options.expectedProtectedBoundarySignals ?? []
    )].sort();
    if (!reasons || !eligibleReviewTypes || !protectedSignals) {
        violations.push('remediation delta mode policy assessment arrays must be canonical.');
    } else {
        if ((assessment.mode === 'FULL') !== (reasons.length > 0)) {
            violations.push('remediation delta mode must agree with full_review_reasons.');
        }
        if (assessment.mode === 'DELTA') {
            violations.push(...getDeltaModeViolations(
                assessment, policy, { eligible: eligibleReviewTypes, full: fullReviewTypes, protectedSignals }, options));
        }
        const omittedProtectedSignals = expectedProtectedSignals.filter((signal) => (
            !protectedSignals.includes(signal)
        ));
        if (omittedProtectedSignals.length > 0) {
            violations.push(
                `remediation mode policy assessment omits expected protected boundary signals: ${omittedProtectedSignals.join(', ')}.`
            );
        }
        if (assessment.mode === 'FULL' && eligibleReviewTypes.length > 0) {
            violations.push('FULL remediation mode must not expose DELTA-eligible lanes.');
        }
        if (protectedSignals.some((entry) => (
            !(REVIEW_REMEDIATION_PROTECTED_BOUNDARY_SIGNALS as readonly string[]).includes(entry)
        ))) {
            violations.push('remediation delta mode policy assessment contains an unknown protected signal.');
        }
    }
    if (!Number.isInteger(assessment.delta_chain_depth) || Number(assessment.delta_chain_depth) < 0) {
        violations.push('remediation delta mode policy assessment delta_chain_depth is invalid.');
    }
    const assessmentWithoutHash = { ...assessment };
    delete assessmentWithoutHash.assessment_sha256;
    if (assessment.assessment_sha256 !== sha256RedactedJsonPayload(assessmentWithoutHash)) {
        violations.push('remediation delta mode policy assessment hash is invalid.');
    }
    return violations;
}
