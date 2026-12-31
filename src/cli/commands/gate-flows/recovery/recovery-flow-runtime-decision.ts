import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileRoleBindings } from '../../../../core/file-role-bindings';
import { readValidationFile } from '../../../../core/project-validation-identity';
import { isPlainRecord } from '../../../../core/records';
import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import { getClassificationConfig } from '../../../../gates/preflight/classify-change';
import type { ResolvedClassificationConfig } from '../../../../gates/preflight/classify-change';
import { isSafeOrdinaryDocumentationPath } from '../../../../gates/preflight/classify-change-doc-safety';
import { resolveReviewRemediationRerunPolicyFromSnapshot } from '../../../../policy/review-remediation-rerun-policy';
import {
    hasOnlyLaneOwnFullReviewReasons,
    resolveReviewRemediationModePolicyFromSnapshot,
    resolveReviewRemediationScopeReviewTypes
} from '../../../../policy/review-remediation-mode-policy';
import { getReviewRemediationBaselineArtifactPath } from '../../../../gates/review-remediation/review-remediation-baseline';
import {
    classifyReviewRemediationDelta,
    resolveRemediationTaskRoleConfig,
    type ReviewRemediationDeltaClassification,
    type ReviewRemediationFileDelta
} from '../../../../gates/review-remediation/review-remediation-delta';
import {
    collectRemediationLaneHistory,
    laneRecordCoversTree,
    mentionsReviewSecurityWord as mentionsSecurityWord,
    readAuthenticatedRemediationLaneReceipt
} from '../../../../gates/review-remediation/review-remediation-scope-review-types';
import { collectLostRecordedReviewEvidenceTypes } from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import {
    resolveProfilePolicySnapshotSha256,
    type AuthoritativeReviewRemediationDecision,
    type ReviewRemediationDecisionClassification,
    type ReviewRemediationModePolicyValidationInputs
} from '../../../../gates/review-remediation/review-remediation-recovery-routing';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import {
    assertProtectedTriggerRegexesCompile,
    readFrozenReviewTriggerPolicy,
    resolveOrdinaryDocumentTest,
    resolveRemediationDeltaReviewTriggers,
    resolveRuntimeReviewRemediationModeGuards,
    type RuntimeReviewRemediationModeGuards
} from './recovery-flow-remediation-mode-guards';

export interface RuntimeDecisionOptions {
    repoRoot: string;
    taskId: string;
    remediationReviewType: string;
    requiredReviewTypes: readonly string[];
    remediationFixClassification: {
        category: string;
        reason: string;
        blocked_before_reuse: boolean;
        invalidated_review_types: string[];
    };
    profilePolicySnapshot: unknown;
    currentChangedFiles: readonly string[];
    reviewTriggerPolicy: {
        file_roles?: FileRoleBindings;
        test_path_regexes: readonly string[];
        refactor_path_regexes?: readonly string[];
        test_refactor_structural_path_regexes: readonly string[];
        test_refactor_changed_lines_threshold: number;
    };
    allowAuthenticatedDelta: boolean;
    preflightPayload?: unknown;
    preflightPath?: string;
    authenticatedTaskCriteria?: string | null;
    currentTaskCriteria?: string | null;
    /** The intent the new preflight is classified with; enables the shared task-criteria binding rule. */
    currentTaskIntent?: string | null;
    carriedInvalidatedReviewTypes?: readonly string[];
}

export interface RuntimeDecisionInputs {
    currentReviewType: string;
    classification: ReviewRemediationDecisionClassification;
    modePolicyValidationInputs: ReviewRemediationModePolicyValidationInputs | null;
}

interface BaselineSnapshotBinding {
    snapshotPath: string;
    snapshotSha256: string;
    reviewsRoot: string;
}

/** The failed or passed review a fix is measured from, authenticated by the task timeline. */
interface AuthenticatedRemediationOrigin extends BaselineSnapshotBinding {
    reviewType: string;
    history: ReturnType<typeof collectRemediationLaneHistory>;
    receiptPassed: boolean;
}

interface FullReviewRequirement {
    fullReviewReason: string;
}

function resolveBaselineSnapshotBinding(
    repoRoot: string,
    taskId: string,
    reviewType: string,
    recordedEventDetails: Record<string, unknown>
): BaselineSnapshotBinding | FullReviewRequirement {
    const recordedReviewExecutionMode = String(
        recordedEventDetails.review_execution_mode || ''
    ).trim().toUpperCase();
    if (!['FULL', 'DELTA'].includes(recordedReviewExecutionMode)) {
        return { fullReviewReason: `Review telemetry contains unsupported review execution mode `
            + `'${recordedReviewExecutionMode || 'missing'}'; FULL review is required.` };
    }
    if (
        !String(recordedEventDetails.remediation_baseline_snapshot_path || '').trim()
        || !String(recordedEventDetails.remediation_baseline_snapshot_sha256 || '').trim()
    ) {
        return { fullReviewReason: 'Latest authenticated review telemetry does not bind an immutable remediation snapshot; '
            + 'FULL review is required.' };
    }
    const snapshotPath = path.resolve(repoRoot, String(recordedEventDetails.remediation_baseline_snapshot_path));
    const snapshotSha256 = String(
        recordedEventDetails.remediation_baseline_snapshot_sha256 || ''
    ).trim().toLowerCase();
    const reviewsRoot = gateHelpers.joinOrchestratorPath(repoRoot, 'runtime/reviews');
    const expectedFileName = `${taskId}-${reviewType}-remediation-baseline-${snapshotSha256}.json`.toLowerCase();
    if (
        !/^[0-9a-f]{64}$/u.test(snapshotSha256)
        || !gateHelpers.isPathRealpathInsideRoot(snapshotPath, reviewsRoot, { allowMissing: false })
        || path.basename(snapshotPath).toLowerCase() !== expectedFileName
    ) {
        return { fullReviewReason:
            'Review telemetry contains an unsafe or invalid remediation snapshot binding; FULL review is required.' };
    }
    return { snapshotPath, snapshotSha256, reviewsRoot };
}

function readAuthenticatedRemediationOrigin(
    repoRoot: string,
    taskId: string,
    reviewType: string
): AuthenticatedRemediationOrigin | FullReviewRequirement {
    const baselineArtifactPath = getReviewRemediationBaselineArtifactPath(
        resolveDefaultReviewsPath(repoRoot, `${taskId}-${reviewType}.md`)
    );
    if (!fs.existsSync(baselineArtifactPath) || !fs.statSync(baselineArtifactPath).isFile()) {
        return { fullReviewReason: 'Authenticated remediation baseline is unavailable; FULL review is required.' };
    }
    const history = collectRemediationLaneHistory({ repoRoot, taskId });
    if (history.integrity.status !== 'PASS') {
        return { fullReviewReason:
            `Task timeline cannot authenticate remediation snapshot lineage (${history.integrity.status}); FULL review is required.` };
    }
    const details = history.lanes.get(reviewType)?.details;
    if (!details) {
        return { fullReviewReason: 'Review telemetry does not bind an immutable remediation snapshot; FULL review is required.' };
    }
    const receipt = details.receipt_sha256 ? readAuthenticatedRemediationLaneReceipt({
        repoRoot, taskId, reviewType, details, timingEvents: history.timingEvents, trustedReceipts: history.trustedReceipts
    }) : null;
    if (receipt && !receipt.authenticated) {
        return { fullReviewReason: 'The baseline review receipt cannot be authenticated; every required review needs FULL.' };
    }
    const binding = resolveBaselineSnapshotBinding(repoRoot, taskId, reviewType, details);
    return 'fullReviewReason' in binding ? binding
        : { ...binding, reviewType, history, receiptPassed: receipt?.passed === true };
}

/** Task-local test roles, granted only by the exact preflight bytes the task timeline authenticated. */
function readTaskLocalRoles(
    options: RuntimeDecisionOptions,
    authenticatedPreflightSha256: string | null
): { config: ResolvedClassificationConfig; preflightText: string } | null {
    const payload = options.preflightPayload as { declared_test_paths?: unknown } | null | undefined;
    if (!options.preflightPath || !authenticatedPreflightSha256 || !Array.isArray(payload?.declared_test_paths)
        || payload.declared_test_paths.length === 0) return null;
    try {
        const preflightText = readValidationFile(options.repoRoot,
            path.relative(options.repoRoot, options.preflightPath).replace(/\\/gu, '/'), 1024 * 1024).bytes.toString('utf8');
        const policy = readFrozenReviewTriggerPolicy(options.profilePolicySnapshot);
        const config = getClassificationConfig(options.repoRoot, policy ? { reviewTriggerPolicy: policy } : {});
        return {
            config: resolveRemediationTaskRoleConfig({ repoRoot: options.repoRoot, taskId: options.taskId,
                preflightText, authenticatedPreflightHashes: [authenticatedPreflightSha256],
                config: { ...config, file_roles: options.reviewTriggerPolicy.file_roles ?? config.file_roles,
                    test_trigger_regexes: [...options.reviewTriggerPolicy.test_path_regexes] } }),
            preflightText
        };
    } catch {
        // Missing, stale, foreign or unsafe declarations grant no task-local role.
        return null;
    }
}

function extendDeltaClassification(
    delta: ReviewRemediationDeltaClassification,
    fields: Pick<ReviewRemediationDeltaClassification, 'task_role_preflight_text' | 'lane_deltas'>
): ReviewRemediationDeltaClassification {
    const { classification_sha256: _previousHash, ...withoutHash } = delta;
    const extended = { ...withoutHash, ...fields };
    return { ...extended, classification_sha256: sha256RedactedJsonPayload(extended) };
}

/** The fix since the origin review, with the FULL/DELTA guards its changed files raise. */
function classifyDeltaSinceOrigin(
    options: RuntimeDecisionOptions,
    origin: AuthenticatedRemediationOrigin,
    modePolicyResolution: ReturnType<typeof resolveReviewRemediationModePolicyFromSnapshot>,
    taskLocalRoles: ReturnType<typeof readTaskLocalRoles>
): { delta: ReviewRemediationDeltaClassification; modeGuards: RuntimeReviewRemediationModeGuards } {
    let deltaModeGuards: RuntimeReviewRemediationModeGuards | null = null;
    const resolveDeltaModeGuards = (remediationDeltaFiles: readonly string[], remediationDeltaLines: readonly string[],
        fileDeltas: readonly ReviewRemediationFileDelta[] = [], redactedChangedLine = false, linkedTaskCardChanged = false,
        taskCriteriaBindingRecorded = false) => {
        const deltaTriggers = resolveRemediationDeltaReviewTriggers({
            repoRoot: options.repoRoot,
            remediationDeltaFiles,
            profilePolicySnapshot: options.profilePolicySnapshot,
            preflightPayload: options.preflightPayload,
            classificationConfig: taskLocalRoles?.config
        });
        deltaModeGuards = resolveRuntimeReviewRemediationModeGuards({
            repoRoot: options.repoRoot, remediationFileDeltas: fileDeltas,
            remediationDeltaFiles,
            remediationDeltaTriggers: deltaTriggers.triggersPayload,
            remediationDeltaClassified: deltaTriggers.classified,
            remediationDeltaSecretChanged: redactedChangedLine,
            remediationDeltaSecurityWord: deltaTriggers.classified && mentionsSecurityWord(
                remediationDeltaLines,
                getClassificationConfig(options.repoRoot).security_trigger_name_tokens ?? []
            ),
            authenticatedTaskCriteria: options.authenticatedTaskCriteria,
            currentTaskCriteria: options.currentTaskCriteria,
            linkedTaskCardChanged,
            taskCriteriaBindingRecorded
        });
        return deltaModeGuards;
    };
    const classified = classifyReviewRemediationDelta({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: origin.reviewType,
        baselineArtifactPath: origin.snapshotPath,
        baselineArtifactSha256: origin.snapshotSha256,
        currentChangedFiles: options.currentChangedFiles,
        testPathRegexes: options.reviewTriggerPolicy.test_path_regexes,
        fileRoles: taskLocalRoles?.config.file_roles ?? options.reviewTriggerPolicy.file_roles,
        structuralTestPathRegexes: options.reviewTriggerPolicy.test_refactor_structural_path_regexes,
        refactorPathRegexes: options.reviewTriggerPolicy.refactor_path_regexes,
        structuralTestChangedLinesThreshold: options.reviewTriggerPolicy.test_refactor_changed_lines_threshold,
        allowPrivateTestLineLimit: origin.reviewType === 'test' && resolveReviewRemediationRerunPolicyFromSnapshot(
            options.profilePolicySnapshot).policy.private_test_review_preservation === true,
        isOrdinaryDocument: taskLocalRoles
            ? (filePath) => isSafeOrdinaryDocumentationPath(filePath, taskLocalRoles.config)
            : resolveOrdinaryDocumentTest(options.repoRoot, options.profilePolicySnapshot),
        currentTaskIntent: options.currentTaskIntent,
        modePolicy: modePolicyResolution.policy,
        modePolicyLegacyFallback: modePolicyResolution.legacy_fallback,
        consecutiveDeltaReviews: origin.history.lanes.get(origin.reviewType)?.depth ?? 0,
        resolveModeGuards: resolveDeltaModeGuards
    });
    const delta = taskLocalRoles
        ? extendDeltaClassification(classified, { task_role_preflight_text: taskLocalRoles.preflightText }) : classified;
    return { delta, modeGuards: deltaModeGuards ?? resolveDeltaModeGuards(delta.documents_only ? [] : delta.changed_files, []) };
}

/** Why a review cannot continue in DELTA from its own last review; null when it can. */
function describeOwnFullReviewReason(
    reviewType: string,
    own: Extract<ReviewRemediationDecisionClassification, { source: 'delta' }>,
    originDelta: ReviewRemediationDeltaClassification,
    originPolicySha256: string
): string | null {
    const candidate = own.delta;
    const reached = resolveReviewRemediationScopeReviewTypes(candidate.mode_policy_assessment);
    if (candidate.full_review_required) return candidate.full_review_reasons.join('; ');
    if (!candidate.mode_policy_assessment?.delta_eligible_review_types.includes(reviewType)) {
        return `the fix since its own last review crosses a boundary '${reviewType}' owns`;
    }
    if (!reached?.includes(reviewType)) {
        return 'the fix since its own last review does not reach its scope, so that review cannot anchor a DELTA';
    }
    if (own.baselineProfilePolicySnapshotSha256 !== originPolicySha256) return 'the review policy changed since its own last review';
    return JSON.stringify(candidate.scope.full_review_scope) !== JSON.stringify(originDelta.scope.full_review_scope)
        ? 'the task scope changed since its own last review' : null;
}

/** Which reviews can run DELTA, from the origin's baseline or from their own last review, and why the others cannot. */
function measureReviewLanes(
    options: RuntimeDecisionOptions,
    origin: AuthenticatedRemediationOrigin,
    delta: ReviewRemediationDeltaClassification,
    originPolicySha256: string,
    maxConsecutiveDeltaReviews: number
): {
    laneDeltas: Record<string, ReviewRemediationDeltaClassification>;
    deltaReadyReviewTypes: string[];
    laneFullReviewReasons: Record<string, string>;
} {
    const { lanes, timingEvents, trustedReceipts } = origin.history;
    const laneDeltas: Record<string, ReviewRemediationDeltaClassification> = {};
    const deltaReadyReviewTypes: string[] = [];
    const laneFullReviewReasons: Record<string, string> = {};
    // When only the starting review's own reasons (its limits, its periodic FULL) make the fix FULL,
    // every other review is measured from its own last review instead of sharing that FULL.
    const originOwnFull = hasOnlyLaneOwnFullReviewReasons(delta);
    for (const [reviewType, review] of lanes) {
        const passedOnBaselineTree = laneRecordCoversTree(review, delta.baseline.review_tree_state_sha256) && (() => {
            const receipt = readAuthenticatedRemediationLaneReceipt({ repoRoot: options.repoRoot, taskId: options.taskId,
                reviewType, details: review.details, timingEvents, trustedReceipts });
            return receipt.authenticated && receipt.passed;
        })();
        // Equal trees do not imply equal findings. Bind pending items to this lane's own receipt.
        const disposition = review.details.review_findings_disposition_artifact;
        const pending = isPlainRecord(disposition) && Number(disposition.follow_up_pending_count) > 0;
        if (passedOnBaselineTree && review.depth < maxConsecutiveDeltaReviews && !originOwnFull
            && (!pending || reviewType === origin.reviewType)) {
            deltaReadyReviewTypes.push(reviewType);
            continue;
        }
        if (reviewType === origin.reviewType || !options.requiredReviewTypes.includes(reviewType)) continue;
        if (passedOnBaselineTree && review.depth >= maxConsecutiveDeltaReviews) {
            laneFullReviewReasons[reviewType] = `periodic FULL review is due after ${maxConsecutiveDeltaReviews} consecutive DELTA reviews`;
            continue;
        }
        // Only the restart's own decision measures the other reviews; that nested measurement passes no carried list.
        if (delta.full_review_required && !originOwnFull || !options.carriedInvalidatedReviewTypes) continue;
        // Each review is measured from its own last review, passed or failed, whichever review started the restart.
        const own = resolveRuntimeDecisionInputs({ ...options, remediationReviewType: reviewType,
            carriedInvalidatedReviewTypes: undefined }).classification;
        if (own.source !== 'delta') {
            laneFullReviewReasons[reviewType] = own.classification.category === 'unchanged_review_scope'
                ? 'nothing changed since its own last passed review, so there is no fix for a DELTA review to cover'
                : `its own last review gives no usable DELTA baseline: ${own.classification.reason.replace(/\.+$/u, '')}`;
            continue;
        }
        const ownFullReason = describeOwnFullReviewReason(reviewType, own, delta, originPolicySha256);
        if (ownFullReason) {
            laneFullReviewReasons[reviewType] = ownFullReason;
            continue;
        }
        laneDeltas[reviewType] = own.delta;
    }
    return { laneDeltas, deltaReadyReviewTypes, laneFullReviewReasons };
}

function measureRemediationFromOrigin(
    options: RuntimeDecisionOptions,
    origin: AuthenticatedRemediationOrigin
): RuntimeDecisionInputs {
    const currentReviewType = origin.reviewType;
    assertProtectedTriggerRegexesCompile(getClassificationConfig(options.repoRoot));
    const taskLocalRoles = readTaskLocalRoles(options, origin.history.authenticatedPreflightSha256);
    const modePolicyResolution = resolveReviewRemediationModePolicyFromSnapshot(options.profilePolicySnapshot);
    const { delta, modeGuards } = classifyDeltaSinceOrigin(options, origin, modePolicyResolution, taskLocalRoles);
    const baseline = JSON.parse(fs.readFileSync(origin.snapshotPath, 'utf8')) as Record<string, unknown>;
    const bindings = baseline.bindings as Record<string, unknown> | undefined;
    const policy = bindings?.policy as Record<string, unknown> | undefined;
    // An unchanged authenticated PASS needs no repair review. Empty deltas otherwise classify as
    // ambiguous, which would turn a wording-only restart into unrelated FULL reviews. Keep every
    // freshness, criteria, scope and policy guard; reuse still authenticates each lane separately.
    if (typeof options.currentTaskIntent === 'string' && origin.receiptPassed
        && delta.changed_files.length === 0 && delta.file_deltas.length === 0 && delta.scope.membership_unchanged
        && !modeGuards.taskCriteriaChanged && !modeGuards.policyChanged && !modeGuards.uncertainCrossFileImpact
        && modeGuards.scopeReviewTypes !== null && modeGuards.protectedBoundarySignals.length === 0
        && policy?.profile_policy_snapshot_sha256 === resolveProfilePolicySnapshotSha256(options.profilePolicySnapshot)
        && delta.full_review_reasons.every(reason => delta.mode_policy_assessment?.full_review_reasons.includes(reason))) {
        return { currentReviewType, modePolicyValidationInputs: null, classification: {
            source: 'runtime_fix', classification: { category: 'unchanged_review_scope',
                reason: `Authenticated passed baseline ${origin.snapshotSha256} has unchanged scope, content, criteria and policy.`,
                blocked_before_reuse: false, invalidated_review_types: [] }
        } };
    }
    const baselinePolicySha256 = String(policy?.profile_policy_snapshot_sha256 || '').trim().toLowerCase();
    const { laneDeltas, deltaReadyReviewTypes, laneFullReviewReasons } = measureReviewLanes(options, origin, delta,
        baselinePolicySha256, modePolicyResolution.policy.max_consecutive_delta_reviews);
    const measuredReviewTypes = Object.keys(laneDeltas);
    const finalDelta = measuredReviewTypes.length ? extendDeltaClassification(delta, { lane_deltas: laneDeltas }) : delta;
    return {
        currentReviewType,
        modePolicyValidationInputs: {
            consecutiveDeltaReviews: origin.history.lanes.get(currentReviewType)?.depth ?? 0,
            reviewedReviewTypes: [...origin.history.lanes.keys()],
            protectedBoundarySignals: modeGuards.protectedBoundarySignals,
            scopeReviewTypes: modeGuards.scopeReviewTypes,
            deltaReadyReviewTypes: deltaReadyReviewTypes.concat(measuredReviewTypes),
            laneFullReviewReasons,
            taskCriteriaChanged: modeGuards.taskCriteriaChanged,
            policyChanged: modeGuards.policyChanged,
            uncertainCrossFileImpact: modeGuards.uncertainCrossFileImpact,
            lostEvidenceReviewTypes: collectLostRecordedReviewEvidenceTypes({ repoRoot: options.repoRoot,
                reviewsRoot: origin.reviewsRoot, taskId: options.taskId })
                .filter((reviewType) => options.requiredReviewTypes.includes(reviewType)),
            // The baseline was validated against its recorded hash by the delta classification above.
            originReviewPassed: origin.receiptPassed
                && Array.isArray(baseline.fix_now_items) && baseline.fix_now_items.length === 0
        },
        classification: {
            source: 'delta',
            delta: finalDelta,
            profilePolicySnapshot: options.profilePolicySnapshot,
            baselineProfilePolicySnapshotSha256: baselinePolicySha256
        }
    };
}

export function resolveRuntimeDecisionInputs(options: RuntimeDecisionOptions): RuntimeDecisionInputs {
    const currentReviewType = options.remediationReviewType
        || options.remediationFixClassification.invalidated_review_types[0]
        || options.requiredReviewTypes[0]
        || '';
    if (!currentReviewType) {
        throw new Error('Review remediation decision requires at least one current required review lane.');
    }
    const buildFullFallback = (reason: string): RuntimeDecisionInputs => ({
        currentReviewType,
        modePolicyValidationInputs: null,
        classification: {
            source: 'runtime_fix',
            classification: {
                category: options.remediationFixClassification.category,
                reason,
                blocked_before_reuse: false,
                // Without an authenticated delta nothing proves which reviews the fix left unaffected.
                invalidated_review_types: [...new Set([...options.requiredReviewTypes, currentReviewType])]
            }
        }
    });
    if (options.allowAuthenticatedDelta && options.remediationReviewType) {
        const origin = readAuthenticatedRemediationOrigin(options.repoRoot, options.taskId, currentReviewType);
        if ('fullReviewReason' in origin) return buildFullFallback(origin.fullReviewReason);
        try {
            return measureRemediationFromOrigin(options, origin);
        } catch (error: unknown) {
            return buildFullFallback(
                `Authenticated remediation snapshot could not be validated: ${error instanceof Error ? error.message : String(error)} FULL review is required.`
            );
        }
    }
    if (options.allowAuthenticatedDelta) {
        return buildFullFallback('The fix has no authenticated failed-review origin; every required review needs FULL.');
    }
    return {
        currentReviewType,
        modePolicyValidationInputs: null,
        classification: {
            source: 'runtime_fix',
            classification: {
                category: options.remediationFixClassification.category,
                reason: options.remediationFixClassification.reason,
                blocked_before_reuse: options.remediationFixClassification.blocked_before_reuse,
                invalidated_review_types: options.remediationFixClassification.invalidated_review_types
            }
        }
    };
}

export function requireReadyAuthoritativeDecision(
    decision: AuthoritativeReviewRemediationDecision
): AuthoritativeReviewRemediationDecision {
    if (decision.status === 'BLOCKED') {
        throw new Error(
            `Review remediation authoritative decision is blocked: ${decision.blocked_reasons.join(' ')}`
        );
    }
    return decision;
}
