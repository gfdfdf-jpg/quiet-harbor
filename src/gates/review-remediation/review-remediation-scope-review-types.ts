import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { cloneFrozenJson } from '../../core/immutable-json';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { describeProcessInputs } from '../../core/next-step-measurement';
import { readReviewCatalogConfigFile } from '../../core/review-catalog';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { collectKnownReviewSkillIds, matchConfiguredReviewSignal } from '../../policy/effective-review-snapshot';
import { readSkillsHeadlinesIfPresent } from '../../runtime/skill-headlines-store';
import { readReviewArtifactJsonFile } from '../../gate-runtime/review-artifacts';
import { normalizeReviewReceiptReviewerProvenance } from '../../gate-runtime/review-context';
import { validateReviewFindingsValidationArtifactForReceipt } from '../review/review-findings-validation-artifact';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import { resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence, reviewFindingsValidationArtifactHasBlockingFindings } from '../review/review-finding-disposition';
import { evaluateHiddenReviewTimingTrust, stripReviewTimingProvenanceTimestamps, type ReviewTimingTrustEventLike } from '../review/review-timing-trust';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { isAuthenticatedReviewRestartEvent } from '../../gate-runtime/review/review-restart-boundary';
import { validateHistoricalReviewRecordedReceiptSnapshot } from '../review-reuse/review-reuse-telemetry';
import { resolveReviewRemediationModePolicyFromSnapshot, resolveReviewRemediationScopeReviewTypes } from '../../policy/review-remediation-mode-policy';
import { isPlainRecord } from '../../core/records';
import { PRIVATE_TEST_LINE_LIMIT_FULL_REASON, PRIVATE_TEST_LINE_LIMIT_SCOPE_REVIEWS, PROTECTED_BOUNDARY_SIGNAL_OWNERS, collectReviewRemediationProtectedBoundarySignals } from '../../policy/review-remediation-mode-policy';
import { resolveReviewRemediationRerunPolicyFromSnapshot } from '../../policy/review-remediation-rerun-policy';
import { resolveTaskProfileReviewTriggerPolicy } from '../../policy/task-profile-policy-snapshot';
import { classifyChange, getClassificationConfig } from '../preflight/classify-change';
import { isSafeOrdinaryDocumentationPath } from '../preflight/classify-change-doc-safety';
import { mentionsReviewSecurityWord } from '../preflight/trigger-name-tokens';
import { isOrchestratorSourceCheckout } from '../shared/helpers';
import { recheckRecordedReviewRemediationDelta, resolveRemediationTaskRoleConfig, reviewRemediationDeltaInternals, type ReviewRemediationDeltaClassification, type ReviewRemediationFileDelta } from './review-remediation-delta';
import { validateReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import { collectReviewRemediationChangedLineEvidence } from './review-remediation-readable-diff';
import { collectReviewRemediationDeltaBoundarySignals, isRemediationTestCode, isTestFixtureDataFile } from './review-remediation-scope-boundary';

const TRIGGERED_REVIEW_TYPES = ['db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency', 'test'];

interface RemediationScopeConfig {
    rawConfig: ReturnType<typeof getClassificationConfig>;
    config: ReturnType<typeof getClassificationConfig>;
    configSha256: string | null;
}
interface RemediationScopeInput {
    repoRoot: string;
    delta: ReviewRemediationDeltaClassification;
    profilePolicySnapshot: unknown;
    authenticatedPreflightSha256?: string;
}
const REMEDIATION_SCOPE_CONFIG = createInvocationReadMemoKey<RemediationScopeConfig>('remediation-scope-config');
const REMEDIATION_SCOPE_CLASSIFICATION = createInvocationReadMemoKey<ReturnType<typeof classifyChange>>('remediation-scope-classification');

function hasStableMemoProperties(value: object, names: readonly string[]): boolean {
    if (types.isProxy(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return names.every(name => {
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        return descriptor ? 'value' in descriptor : !(name in value);
    });
}

function readRemediationScopeConfig(options: RemediationScopeInput): RemediationScopeConfig {
    const { delta } = options;
    const snapshot = isPlainRecord(options.profilePolicySnapshot) ? options.profilePolicySnapshot : {};
    const reviewTriggerPolicy = snapshot.review_trigger_policy === undefined ? undefined
        : resolveTaskProfileReviewTriggerPolicy(snapshot as unknown as Parameters<typeof resolveTaskProfileReviewTriggerPolicy>[0]);
    const build = (): RemediationScopeConfig => {
        const rawConfig = getClassificationConfig(options.repoRoot);
        for (const patterns of [rawConfig.db_trigger_regexes, rawConfig.security_trigger_regexes, rawConfig.api_trigger_regexes,
            rawConfig.dependency_trigger_regexes, rawConfig.infra_trigger_regexes]) {
            patterns.forEach((pattern) => new RegExp(pattern, 'i'));
        }
        const baseConfig = getClassificationConfig(options.repoRoot, reviewTriggerPolicy ? { reviewTriggerPolicy } : {});
        const config = delta.task_role_preflight_text === undefined ? baseConfig : resolveRemediationTaskRoleConfig({
            repoRoot: options.repoRoot, taskId: delta.task_id, preflightText: delta.task_role_preflight_text,
            authenticatedPreflightHashes: options.authenticatedPreflightSha256 ? [options.authenticatedPreflightSha256] : [],
            config: baseConfig
        });
        const identity = describeProcessInputs(config);
        return { rawConfig, config, configSha256: identity.opaque ? null : createHash('sha256').update(identity.text).digest('hex') };
    };
    if (!isInvocationReadObservationActive()
        || !hasStableMemoProperties(options, ['repoRoot', 'delta', 'authenticatedPreflightSha256'])
        || !hasStableMemoProperties(delta, ['task_id', 'task_role_preflight_text'])) return build();
    const identity = describeProcessInputs([path.resolve(options.repoRoot), reviewTriggerPolicy, delta.task_id,
        delta.task_role_preflight_text, options.authenticatedPreflightSha256]);
    return identity.opaque ? build() : memoizeInvocationRead(REMEDIATION_SCOPE_CONFIG, identity.text,
        () => cloneFrozenJson(build())).value;
}

function classifyRemediationScope(repoRoot: string, files: string[], scope: RemediationScopeConfig): ReturnType<typeof classifyChange> {
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    const classify = () => classifyChange({ repoRoot, normalizedFiles: [...files], classificationConfig: scope.config, isSourceCheckout });
    if (!isInvocationReadObservationActive() || !scope.configSha256 || files.some(file => typeof file !== 'string')) return classify();
    const key = JSON.stringify([path.resolve(repoRoot), scope.configSha256, files, isSourceCheckout]);
    return memoizeInvocationRead(REMEDIATION_SCOPE_CLASSIFICATION, key, () => cloneFrozenJson(classify())).value;
}

export function resolveRemediationRepositoryRoot(baselineArtifactPath: string): string {
    const bundleRoot = path.resolve(path.dirname(baselineArtifactPath), '../..');
    if (fs.existsSync(path.join(bundleRoot, '.git'))) return bundleRoot;
    const parent = path.dirname(bundleRoot);
    return path.resolve(joinOrchestratorPath(parent, 'runtime/reviews')) === path.resolve(bundleRoot, 'runtime/reviews')
        ? parent : bundleRoot;
}

export { mentionsReviewSecurityWord };

export function collectReviewRemediationScopeReviewTypes(options: {
    repoRoot?: string;
    triggers: Record<string, unknown>;
    fileDeltas: readonly ReviewRemediationFileDelta[];
    securityWord: boolean;
    productionChanged?: boolean;
    scopeCategory?: string;
}): string[] {
    const { triggers, fileDeltas } = options;
    const testOnly = fileDeltas.length > 0 && fileDeltas.every(isRemediationTestCode);
    const fixturesOnly = fileDeltas.length > 0
        && fileDeltas.every(entry => entry.category === 'leaf_test' && isTestFixtureDataFile(entry.path));
    const lanes = testOnly ? ['test', ...TRIGGERED_REVIEW_TYPES.filter(lane =>
        ['infra', 'dependency', 'security'].includes(lane) && triggers[lane] === true)]
        : TRIGGERED_REVIEW_TYPES.filter(lane => triggers[lane] === true && !(fixturesOnly && lane === 'refactor'));
    if (fixturesOnly) lanes.push('test');
    if (options.repoRoot && fileDeltas.length) {
        const catalog = readReviewCatalogConfigFile(joinOrchestratorPath(options.repoRoot, 'live/config/review-catalog.json'), {
            knownSkillIds: collectKnownReviewSkillIds(readSkillsHeadlinesIfPresent(joinOrchestratorPath(options.repoRoot, ''))?.payload.skills)
        });
        for (const definition of catalog.review_types.filter((entry) => !entry.built_in)) {
            const signals = definition.trigger.signal_ids;
            const evaluable = definition.trigger.mode === 'signals' && signals.length > 0
                && signals.every((signal) => /^(?:trigger|path|paths|package)[.:]/u.test(signal)
                    || (options.scopeCategory !== undefined && /^scope[.:]/u.test(signal)));
            if (!evaluable || signals.some((signal) => matchConfiguredReviewSignal(signal, {
                scopeCategory: options.scopeCategory ?? '', taskIntent: '', changedFiles: fileDeltas.map((entry) => entry.path),
                taskTriggers: Object.fromEntries(Object.entries(triggers).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
            }))) lanes.push(definition.id);
        }
    }
    const productionChanged = fileDeltas.some((entry) => entry.category === 'production'
        && entry.reason !== 'path is a dependency manifest' && entry.reason !== 'path is infrastructure configuration'
        && entry.reason !== 'path is owned configuration');
    if (fileDeltas.length ? productionChanged : options.productionChanged || triggers.runtime_code_changed === true) lanes.push('code', 'test');
    if (fileDeltas.some((entry) => entry.category === 'structural_test' || entry.category === 'shared_test_helper_or_harness')) {
        lanes.push('refactor', 'test');
    }
    if (options.securityWord) lanes.push('security');
    // Missing changed lines cannot rule out security signals or a structural rewrite.
    if (fileDeltas.some(entry => entry.reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON)) lanes.push(...PRIVATE_TEST_LINE_LIMIT_SCOPE_REVIEWS);
    return [...new Set(lanes)].sort();
}

export function recheckPrivateTestLineLimitDelta(options: RemediationScopeInput, currentChangedFiles: readonly string[],
    config = readRemediationScopeConfig(options).config): ReviewRemediationDeltaClassification {
    const { delta } = options;
    return recheckRecordedReviewRemediationDelta({
        repoRoot: options.repoRoot, taskId: delta.task_id, reviewType: 'test',
        baselineArtifactPath: delta.baseline.artifact_path, baselineArtifactSha256: delta.baseline.artifact_sha256,
        currentChangedFiles, allowPrivateTestLineLimit: true,
        testPathRegexes: config.test_trigger_regexes, fileRoles: config.file_roles,
        structuralTestPathRegexes: config.test_refactor_structural_trigger_regexes,
        refactorPathRegexes: config.refactor_trigger_regexes,
        structuralTestChangedLinesThreshold: config.test_refactor_changed_lines_threshold,
        isOrdinaryDocument: (file) => isSafeOrdinaryDocumentationPath(file, config)
    }, delta.current_snapshot_sha256);
}

export function getReviewRemediationScopeReviewTypesViolations(options: RemediationScopeInput & {
    verifyCurrentLineLimit?: boolean;
}): string[] {
    const { delta } = options;
    const recorded = resolveReviewRemediationScopeReviewTypes(delta.mode_policy_assessment);
    if (recorded === null) return [];
    try {
        const scopeConfig = readRemediationScopeConfig(options);
        const { rawConfig, config } = scopeConfig;
        if (delta.documents_only && (!delta.changed_files.length || delta.changed_files.some((file) =>
            !isSafeOrdinaryDocumentationPath(file, config) || !delta.file_deltas.some((entry) => entry.path === file
                && ['text', 'missing'].includes(entry.baseline_status) && ['text', 'missing'].includes(entry.current_status)
                && !(entry.operation === 'modified' && entry.baseline_mode !== entry.current_mode))))) {
            return ['remediation documents-only marker does not match safe ordinary documentation paths.'];
        }
        const files = delta.documents_only ? [] : delta.changed_files;
        const classification = files.length ? classifyRemediationScope(options.repoRoot, [...files], scopeConfig) : null;
        const triggers = classification?.triggers as unknown as Record<string, unknown> ?? {};
        const changedLineEvidence = delta.documents_only ? { lines: [], redactedChangedLine: false }
            : collectReviewRemediationChangedLineEvidence(delta.readable_diff);
        const securityWord = !delta.documents_only && mentionsReviewSecurityWord(
            changedLineEvidence.lines,
            rawConfig.security_trigger_name_tokens ?? []
        );
        const structuralPatterns = reviewRemediationDeltaInternals.compilePatterns(
            config.test_refactor_structural_trigger_regexes, 'structural test paths');
        const projectRefactorPatterns = reviewRemediationDeltaInternals.compileProjectRefactorPatterns(config.refactor_trigger_regexes);
        const lineLimitedFiles = delta.file_deltas.filter(entry => entry.reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON);
        if (delta.full_review_reasons.includes(PRIVATE_TEST_LINE_LIMIT_FULL_REASON) !== (lineLimitedFiles.length > 0)) {
            return ['private test line-limit reason does not match the recorded file evidence.'];
        }
        if (lineLimitedFiles.length) {
            const baseline = validateReviewRemediationBaselineArtifact({
                artifactPath: delta.baseline.artifact_path, expectedArtifactSha256: delta.baseline.artifact_sha256,
                expectedTaskId: delta.task_id, expectedReviewType: 'test'
            });
            const baselineEntries = new Map(baseline.artifact?.delta_base?.entries.map(entry => [entry.path, entry]));
            if (!baseline.valid || delta.review_type !== 'test'
                || resolveReviewRemediationRerunPolicyFromSnapshot(options.profilePolicySnapshot).policy.private_test_review_preservation !== true
                || !delta.file_deltas.every(isRemediationTestCode) || lineLimitedFiles.some(entry => {
                    const original = baselineEntries.get(entry.path);
                    const evidence = entry.line_limit_evidence;
                    return !evidence || (evidence.baseline !== 'line_count_limit_exceeded' && evidence.current !== 'line_count_limit_exceeded')
                        || (evidence.current !== 'available' && evidence.current !== 'line_count_limit_exceeded')
                        || (evidence.baseline !== 'available' && evidence.baseline !== 'line_count_limit_exceeded')
                        || original?.line_analysis !== evidence.baseline || original.status !== 'text'
                        || original.line_count !== entry.baseline_line_count
                        || (evidence.current === 'available') !== (entry.current_line_count !== null)
                        || original.mode !== entry.baseline_mode || original.content_sha256 !== entry.baseline_content_sha256
                        || entry.baseline_mode === null || (entry.baseline_mode & 0o111) !== 0
                        || !entry.baseline_content_sha256 || !entry.current_content_sha256
                        || entry.baseline_content_sha256 === entry.current_content_sha256 || entry.changed_lines !== null;
                })) {
                return ['private test line-limit evidence does not match the authenticated baseline, frozen policy, or test scope.'];
            }
            if (options.verifyCurrentLineLimit) {
                const fresh = recheckPrivateTestLineLimitDelta(options, delta.scope.full_review_scope, config);
                if (JSON.stringify(fresh.file_deltas) !== JSON.stringify(delta.file_deltas)) {
                    return ['private test line-limit evidence does not match the current authenticated snapshot.'];
                }
            }
        }
        const fileDeltas = delta.documents_only ? [] : delta.file_deltas.map((entry) => ({
            ...entry,
            ...reviewRemediationDeltaInternals.categorizeFile({
                filePath: entry.path, operation: entry.operation, changedLines: entry.changed_lines,
                lineDeltaUnavailableReason: null, baselineStatus: entry.baseline_status, currentStatus: entry.current_status,
                testPathRegexes: config.test_trigger_regexes, fileRoles: config.file_roles, structuralPatterns,
                projectRefactorPatterns, previousPath: entry.previous_path,
                structuralThreshold: config.test_refactor_changed_lines_threshold,
                privateTestLineLimit: lineLimitedFiles.includes(entry),
                readableLines: delta.readable_diff.pages.filter(page => page.path === entry.path).flatMap(page => page.lines)
            })
        }));
        if ((delta.task_role_preflight_text !== undefined || lineLimitedFiles.length > 0) && !delta.documents_only
            && (delta.file_deltas.some((entry, index) => entry.category !== fileDeltas[index].category)
                || delta.category !== reviewRemediationDeltaInternals.aggregateFileCategories(fileDeltas))) {
            return ['remediation task-role categories do not match independently classified fix paths.'];
        }
        const signalInputs = { changedFiles: files, preflight: { triggers }, fileDeltas, securityWord };
        const signals = collectReviewRemediationDeltaBoundarySignals(signalInputs);
        // Previously recorded conservative assessments can still carry path signals attributable to the fix.
        const recordedSignals = delta.mode_policy_assessment?.protected_boundary_signals ?? [];
        const conservativeSignals = collectReviewRemediationProtectedBoundarySignals(signalInputs);
        signals.push(...recordedSignals.filter(signal => !signals.includes(signal) && conservativeSignals.includes(signal)));
        if (changedLineEvidence.redactedChangedLine) signals.push('secret');
        const owners = [...new Set(signals.flatMap((signal) => PROTECTED_BOUNDARY_SIGNAL_OWNERS[signal] ?? []))].sort();
        const expected = [...new Set([...owners, ...collectReviewRemediationScopeReviewTypes({
            repoRoot: options.repoRoot, triggers, fileDeltas, securityWord, scopeCategory: classification?.scope_category
        })])].sort();
        return JSON.stringify(expected) === JSON.stringify(recorded)
            && JSON.stringify(owners) === JSON.stringify(delta.mode_policy_assessment?.full_review_types ?? []) ? []
            : ['remediation scope lanes do not match recomputed fix paths and changed-line security signals'
                + ` (expected scopes: ${expected.join(', ') || 'none'}; recorded scopes: ${recorded.join(', ') || 'none'};`
                + ` expected owners: ${owners.join(', ') || 'none'}; recorded owners: ${(delta.mode_policy_assessment?.full_review_types ?? []).join(', ') || 'none'}).`];
    } catch (error) {
        return ['remediation scope lanes cannot be recomputed: ' + (error instanceof Error ? error.message : String(error))];
    }
}

interface RemediationLaneEvidenceOptions {
    repoRoot: string; taskId: string; reviewType: string; details: Record<string, unknown>;
    timingEvents: readonly ReviewTimingTrustEventLike[]; trustedReceipts: ReadonlySet<string>;
    historicalDeltaBase?: boolean;
}

/**
 * The follow-up policy of the receipt's own cycle: the task-mode profile policy snapshot carried by the signed
 * COMPILE_GATE_PASSED event of this task that was the latest compile before the receipt was first recorded
 * (REVIEW_RECORDED of this review type and receipt sha256), and whose preflight hash equals the receipt's preflight
 * binding. Local compile or preflight JSON is never consulted; a compile signed after the record, or a newer compile
 * of another preflight before it, never lends its policy. Returns undefined (per-finding, fail closed) otherwise.
 */
export function readReceiptCycleFollowUpPolicyPreflight(repoRoot: string, taskId: string, receipt: {
    preflightSha256: unknown; reviewType: string; receiptSha256: unknown;
}): Record<string, unknown> | undefined {
    const preflightSha256 = String(receipt.preflightSha256 || '').trim().toLowerCase();
    const receiptSha256 = String(receipt.receiptSha256 || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(preflightSha256) || !/^[0-9a-f]{64}$/u.test(receiptSha256)) return undefined;
    type CompilePolicy = { preflightSha256: string; snapshot: Record<string, unknown> | undefined } | null;
    let latestCompile: CompilePolicy = null as CompilePolicy;
    let recordedUnder: CompilePolicy | undefined = undefined as CompilePolicy | undefined;
    try {
        const inspection = inspectTaskEventFile(
            joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`)), taskId, {
                onIntegrityEvent: (event) => {
                    if (recordedUnder !== undefined || event.actor !== 'gate' || event.task_id !== taskId) return;
                    const details = isPlainRecord(event.details) ? event.details : null;
                    if (event.event_type === 'COMPILE_GATE_PASSED') {
                        const taskMode = isPlainRecord(details?.task_mode) ? details!.task_mode : null;
                        latestCompile = event.outcome === 'PASS' && details?.task_id === taskId ? {
                            preflightSha256: String(details.preflight_hash_sha256 || '').toLowerCase(),
                            snapshot: taskMode?.profile_policy_snapshot_status === 'PASS' && isPlainRecord(taskMode.profile_policy_snapshot)
                                ? taskMode.profile_policy_snapshot : undefined
                        } : null;
                    } else if (event.event_type === 'REVIEW_RECORDED' && details?.review_type === receipt.reviewType
                        && String(details.receipt_sha256 || '').toLowerCase() === receiptSha256) {
                        recordedUnder = latestCompile;
                    }
                }
            });
        if (!isAuthenticatedTaskHistoryStatus(inspection.status)) return undefined;
    } catch {
        return undefined;
    }
    const cycle = recordedUnder as CompilePolicy | undefined;
    return cycle && cycle.preflightSha256 === preflightSha256 && cycle.snapshot
        ? { profile_policy_snapshot: cycle.snapshot } : undefined;
}

function hasMatchingRemediationInvocation(options: RemediationLaneEvidenceOptions,
    provenance: ReturnType<typeof normalizeReviewReceiptReviewerProvenance>): boolean {
    if (provenance?.attestation_type !== 'reviewer_invocation_attestation') return false;
    return options.timingEvents.some((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
        && isPlainRecord(event.integrity) && isPlainRecord(event.details)
        && event.integrity.event_sha256 === provenance.event_sha256
        && event.integrity.task_sequence === provenance.task_sequence
        && event.integrity.prev_event_sha256 === provenance.prev_event_sha256
        && event.details.task_id === provenance.task_id && event.details.review_type === provenance.review_type
        && event.details.reviewer_identity === provenance.reviewer_identity
        && event.details.review_context_sha256 === provenance.review_context_sha256
        && event.details.review_tree_state_sha256 === provenance.review_tree_state_sha256
        && event.details.reviewer_launch_artifact_sha256 === provenance.reviewer_launch_artifact_sha256);
}

// Call only for integrity-verified native REVIEW_RECORDED events. Closed archive bytes cannot rewrite their chain facts.
export function readRemediationLaneEventTiming(options: RemediationLaneEvidenceOptions): {
    authenticated: boolean; reused: boolean; attemptSha256: string | null;
} {
    const details = options.details;
    const provenance = normalizeReviewReceiptReviewerProvenance(details.reviewer_provenance);
    const reused = details.reused_existing_review === true;
    const stringValue = (name: string): string | null => typeof details[name] === 'string' ? details[name] as string : null;
    const timingTrusted = reused
        ? options.trustedReceipts.has(options.reviewType + ':' + String(details.reused_from_receipt_sha256 || ''))
        : evaluateHiddenReviewTimingTrust({
            reviewType: options.reviewType, reusedExistingReview: false,
            reviewerProvenance: stripReviewTimingProvenanceTimestamps(provenance),
            reviewResultRecordedAtUtc: stringValue('review_result_recorded_at_utc'), recordedAtUtc: stringValue('recorded_at_utc'),
            reviewOutputSourceMtimeUtc: stringValue('review_output_source_mtime_utc'), timelineEvents: options.timingEvents
        }).trusted;
    return { reused, attemptSha256: provenance?.event_sha256 ?? null,
        authenticated: timingTrusted && hasMatchingRemediationInvocation(options, provenance)
            && /^[a-f0-9]{64}$/u.test(String(details.receipt_sha256 || ''))
            && ['FULL', 'DELTA'].includes(String(details.review_execution_mode))
            && details.task_id === options.taskId && details.review_type === options.reviewType
            && provenance?.attestation_type === 'reviewer_invocation_attestation'
            && provenance.task_id === options.taskId && provenance.review_type === options.reviewType
            && provenance.review_tree_state_sha256 === details[reused ? 'reused_from_review_tree_state_sha256' : 'review_tree_state_sha256'] };
}

export function readAuthenticatedRemediationLaneReceipt(options: RemediationLaneEvidenceOptions): {
    authenticated: boolean; passed: boolean; reused: boolean; attemptSha256: string | null;
} {
    try {
        const snapshot = validateHistoricalReviewRecordedReceiptSnapshot(options.details, options.repoRoot, {
            taskId: options.taskId, reviewType: options.reviewType
        });
        if (!snapshot.valid || !snapshot.resolvedPath) return { authenticated: false, passed: false, reused: false, attemptSha256: null };
        const receipt = readReviewArtifactJsonFile(snapshot.resolvedPath) as Record<string, unknown>;
        const reused = receipt.reused_existing_review === true;
        const stringValue = (name: string): string | null => typeof receipt[name] === 'string' ? receipt[name] as string : null;
        const validation = validateReviewFindingsValidationArtifactForReceipt({
            receipt, reviewArtifactPath: String(options.details.review_artifact_path || ''),
            expectedTaskId: options.taskId, expectedReviewType: options.reviewType,
            expectedReviewArtifactSha256: stringValue('review_artifact_sha256'),
            expectedReviewContextSha256: stringValue(reused ? 'reused_from_review_context_sha256' : 'review_context_sha256'),
            expectedReviewTreeStateSha256: stringValue(reused ? 'reused_from_review_tree_state_sha256' : 'review_tree_state_sha256'),
            preferSnapshot: true, requireAccepted: true
        });
        const provenance = normalizeReviewReceiptReviewerProvenance(receipt.reviewer_provenance);
        const timingTrusted = reused
            ? options.trustedReceipts.has(options.reviewType + ':' + String(receipt.reused_from_receipt_sha256 || ''))
            : evaluateHiddenReviewTimingTrust({
                reviewType: options.reviewType, reusedExistingReview: false,
                reviewerProvenance: stripReviewTimingProvenanceTimestamps(provenance),
                reviewResultRecordedAtUtc: stringValue('review_result_recorded_at_utc'), recordedAtUtc: stringValue('recorded_at_utc'),
                reviewOutputSourceMtimeUtc: stringValue('review_output_source_mtime_utc'), timelineEvents: options.timingEvents
            }).trusted;
        const policyResolution = resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receipt);
        const disposition = validation.artifact && validation.reference && validation.artifact_sha256
            ? validateReviewFindingsDispositionEvidence({
                repoRoot: options.repoRoot, receipt, receiptPath: snapshot.resolvedPath,
                reviewArtifactPath: String(options.details.review_artifact_path || ''),
                expectedTaskId: options.taskId, expectedReviewType: options.reviewType,
                validationArtifact: validation.artifact, validationArtifactPath: validation.reference.artifact_path,
                validationArtifactSha256: validation.artifact_sha256, policyResolution,
                expectedReceiptPath: reused ? stringValue('reused_from_receipt_path') || snapshot.resolvedPath
                    : String(options.details.receipt_path || snapshot.resolvedPath),
                expectedReceiptSha256: reused ? stringValue('reused_from_receipt_sha256') || snapshot.actualSha256!
                    : snapshot.actualSha256!, preferSnapshot: true, allowPendingGroupedFollowUp: true,
                // The published child binds the final receipt, never the superseded one being checked here.
                deferGroupedPublication: options.historicalDeltaBase === true,
                // A grouped follow-up is only published at completion. Without the policy the pending
                // follow-up of a passed review reads as a missing per-finding artifact, so the PASS
                // counts as failed and its retained semantic validation evidence is dropped.
                authenticatedPreflight: readReceiptCycleFollowUpPolicyPreflight(options.repoRoot, options.taskId, {
                    preflightSha256: receipt.preflight_sha256, reviewType: options.reviewType,
                    receiptSha256: options.details.receipt_sha256 })
            }) : null;
        const authenticated = validation.valid && timingTrusted && provenance?.attestation_type === 'reviewer_invocation_attestation'
            && snapshot.actualSha256 === options.details.receipt_sha256
            && receipt.review_execution_mode === options.details.review_execution_mode
            && reused === (options.details.reused_existing_review === true)
            && receipt.review_context_sha256 === options.details.review_context_sha256
            && receipt.review_artifact_sha256 === options.details.review_artifact_sha256
            && provenance.task_id === options.taskId && provenance.review_type === options.reviewType
            && provenance.reviewer_identity === receipt.reviewer_identity && receipt.reviewer_execution_mode === 'delegated_subagent'
            && provenance.review_context_sha256 === receipt[reused ? 'reused_from_review_context_sha256' : 'review_context_sha256']
            && provenance.review_tree_state_sha256 === receipt[reused ? 'reused_from_review_tree_state_sha256' : 'review_tree_state_sha256']
            && hasMatchingRemediationInvocation(options, provenance)
            && receipt.task_id === options.taskId
            && receipt.review_type === options.reviewType && receipt.review_tree_state_sha256 === options.details.review_tree_state_sha256;
        const passed = authenticated && disposition?.valid === true
            && !reviewFindingsValidationArtifactHasBlockingFindings(validation.artifact, policyResolution);
        return { authenticated, passed, reused, attemptSha256: provenance?.event_sha256 ?? null };
    } catch {
        return { authenticated: false, passed: false, reused: false, attemptSha256: null };
    }
}

/** Events that open a new task, preflight or review cycle; a review recorded before one belongs to an older cycle. */
const REMEDIATION_CYCLE_BOUNDARY_EVENT_TYPES: ReadonlySet<string> = new Set([
    'TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_STARTED', 'PREFLIGHT_CLASSIFIED',
    'REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED'
]);

export function collectRemediationLaneHistory(options: {
    repoRoot: string;
    taskId: string;
    untilClassificationSha256?: string;
    coverageReviewType?: string;
}) {
    const timelinePath = joinOrchestratorPath(options.repoRoot, 'runtime/task-events/' + options.taskId + '.jsonl');
    const seen = new Set<string>();
    const seenAttempts = new Set<string>();
    const lanes = new Map<string, RemediationLaneRecord>();
    const recordsByReceipt = new Map<string, RemediationLaneRecord>();
    let coverageByReceipt = new Map<string, readonly Record<string, unknown>[]>();
    let coverageChain: readonly Record<string, unknown>[] = [];
    let suspendedCoverage: { chain: typeof coverageChain; byReceipt: typeof coverageByReceipt; modePath: string } | null = null;
    const timingEvents: ReviewTimingTrustEventLike[] = [];
    const trustedReceipts = new Set<string>();
    let boundaryReached = false;
    let classifiedPreflight: { path: string; hash: string; criteria: unknown; failedCompile?: boolean } | null = null;
    let authenticatedPreflightSha256: string | null = null;
    let latestCycleBoundarySequence = 0;
    const pathKey = (value: unknown): string => {
        const resolved = path.resolve(options.repoRoot, String(value || ''));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const trackCoverageBoundary = (event: Readonly<Record<string, unknown>>) => {
        const criteria = classifiedPreflight?.criteria;
        const sameCriteria = () => criteria && suspendedCoverage?.chain.every(record => record.task_criteria_binding_sha256 === criteria);
        if (['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type))) {
            // A failed compile interrupts coherent recovery before it can publish its restart event.
            const modePath = event.event_type === 'TASK_MODE_ENTERED' && event.task_id === options.taskId
                && event.actor === 'gate' && event.outcome === 'PASS' && isPlainRecord(event.details)
                && typeof event.details.artifact_path === 'string' && event.details.artifact_path
                ? pathKey(event.details.artifact_path) : null;
            const retry = classifiedPreflight?.failedCompile && suspendedCoverage?.modePath === modePath && sameCriteria();
            if (!retry) suspendedCoverage = modePath && coverageChain.length
                ? { chain: coverageChain, byReceipt: coverageByReceipt, modePath } : null;
            coverageByReceipt = new Map();
            coverageChain = [];
        } else if (suspendedCoverage && event.event_type === 'COHERENT_CYCLE_RESTARTED') {
            // Entry clears the compile binding, so only a new classification and compile can restore it.
            if (authenticatedPreflightSha256 && isPlainRecord(event.details)
                && isAuthenticatedReviewRestartEvent(event, options.taskId)
                && event.details.preflight_sha256 === authenticatedPreflightSha256
                && pathKey(event.details.task_mode_path) === suspendedCoverage.modePath && sameCriteria()) {
                ({ chain: coverageChain, byReceipt: coverageByReceipt } = suspendedCoverage);
            }
            suspendedCoverage = null;
        } else if (event.event_type === 'REVIEW_RECORDED' || event.event_type === 'REVIEW_CYCLE_RESTARTED') {
            suspendedCoverage = null;
        }
    };
    const integrity = inspectTaskEventFile(timelinePath, options.taskId, {
        onIntegrityEvent: (event) => {
            if (!boundaryReached && options.coverageReviewType) trackCoverageBoundary(event);
            if (REMEDIATION_CYCLE_BOUNDARY_EVENT_TYPES.has(String(event.event_type))) {
                latestCycleBoundarySequence = Number(isPlainRecord(event.integrity) ? event.integrity.task_sequence : 0) || 0;
            }
            if (['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_STARTED', 'PREFLIGHT_FAILED'].includes(String(event.event_type))) {
                classifiedPreflight = null;
                authenticatedPreflightSha256 = null;
            } else if (event.event_type === 'PREFLIGHT_CLASSIFIED') {
                classifiedPreflight = event.actor === 'gate' && ['INFO', 'PASS'].includes(String(event.outcome))
                    && isPlainRecord(event.details) && typeof event.details.output_path === 'string' && event.details.output_path
                    ? { path: pathKey(event.details.output_path), hash: String(event.details.output_sha256 || '').toLowerCase(),
                        criteria: event.details.task_criteria_sha256 } : null;
                authenticatedPreflightSha256 = null;
            } else if (event.event_type === 'COMPILE_GATE_PASSED' || event.event_type === 'COMPILE_GATE_FAILED') {
                authenticatedPreflightSha256 = null;
                const failed = event.event_type === 'COMPILE_GATE_FAILED';
                if (classifiedPreflight) classifiedPreflight.failedCompile = false;
                if (event.actor === 'gate' && event.outcome === (failed ? 'FAIL' : 'PASS') && isPlainRecord(event.details) && classifiedPreflight) {
                    const hash = String(event.details.preflight_hash_sha256 || '').toLowerCase();
                    const matched = event.details.task_id === options.taskId
                        && typeof event.details.preflight_path === 'string' && pathKey(event.details.preflight_path) === classifiedPreflight.path
                        && /^[a-f0-9]{64}$/u.test(hash) && (!classifiedPreflight.hash || classifiedPreflight.hash === hash);
                    if (failed) classifiedPreflight.failedCompile = matched && classifiedPreflight.hash === hash;
                    else if (matched) authenticatedPreflightSha256 = hash;
                }
            } else if (event.event_type === 'COMPILE_GATE_REFUSED') {
                authenticatedPreflightSha256 = null;
                if (classifiedPreflight) classifiedPreflight.failedCompile = false;
            }
            if (!boundaryReached && event.event_type === 'REVIEWER_INVOCATION_ATTESTED') timingEvents.push(event);
            if (event.event_type === 'REVIEW_CYCLE_RESTARTED' && isPlainRecord(event.details)
                && isPlainRecord(event.details.authoritative_review_decision)
                && event.details.authoritative_review_decision.classification_sha256 === options.untilClassificationSha256) boundaryReached = true;
            if (boundaryReached || event.event_type !== 'REVIEW_RECORDED' || event.outcome !== 'PASS' || !isPlainRecord(event.details)) return;
            const details = event.details;
            const lane = String(details.review_type || '');
            const previous = lanes.get(lane);
            const key = lane + ':' + String(details.receipt_sha256 || details.remediation_baseline_snapshot_sha256 || '');
            const receipt = readRemediationLaneEventTiming({ repoRoot: options.repoRoot,
                taskId: options.taskId, reviewType: lane, details, timingEvents, trustedReceipts });
            const attemptKey = lane + ':' + String(receipt.attemptSha256 || '');
            const repeated = seen.has(key) || (receipt.attemptSha256 !== null && seenAttempts.has(attemptKey));
            seen.add(key);
            if (receipt.attemptSha256) seenAttempts.add(attemptKey);
            if (receipt.authenticated) trustedReceipts.add(key);
            if (lane === options.coverageReviewType) {
                if (!receipt.authenticated || event.actor !== 'gate') coverageChain = [];
                else if (receipt.reused) coverageChain = coverageByReceipt.get(String(details.reused_from_receipt_sha256)) ?? [];
                else if (details.review_execution_mode === 'FULL') coverageChain = [details];
                else if (coverageChain.length) coverageChain = [...coverageChain, details];
                coverageByReceipt.set(String(details.receipt_sha256), coverageChain);
            }
            // A kept (REUSE) review carries no baseline of its own: it stands for the review it reused, so it keeps
            // that review's baseline and reviewed tree and can still anchor a later fix in its scope.
            const reusedFrom = details.reused_existing_review === true
                ? recordsByReceipt.get(lane + ':' + String(details.reused_from_receipt_sha256 || '')) : undefined;
            const inheritsBaseline = !details.remediation_baseline_snapshot_sha256
                && Boolean(reusedFrom?.details.remediation_baseline_snapshot_sha256);
            const tree = String(details.review_tree_state_sha256 || '');
            const record: RemediationLaneRecord = {
                depth: repeated || receipt.reused ? previous?.depth ?? 0
                    : details.review_execution_mode === 'DELTA' ? Math.min(Number.MAX_SAFE_INTEGER, (previous?.depth ?? 0) + 1)
                    : details.review_execution_mode === 'FULL' ? 0 : Number.MAX_SAFE_INTEGER,
                tree,
                reviewedTree: reusedFrom?.reviewedTree ?? tree,
                sequence: Number(isPlainRecord(event.integrity) ? event.integrity.task_sequence : 0) || 0,
                details: inheritsBaseline ? { ...details,
                    remediation_baseline_snapshot_path: reusedFrom!.details.remediation_baseline_snapshot_path,
                    remediation_baseline_snapshot_sha256: reusedFrom!.details.remediation_baseline_snapshot_sha256 } : details
            };
            lanes.set(lane, record);
            if (details.receipt_sha256) recordsByReceipt.set(lane + ':' + String(details.receipt_sha256), record);
        }
    });
    return { integrity, lanes, timingEvents, trustedReceipts, authenticatedPreflightSha256, latestCycleBoundarySequence,
        coverageChain: boundaryReached ? coverageChain : [] };
}

/** The latest recorded review of a lane in the task timeline. */
export interface RemediationLaneRecord {
    depth: number;
    /** The tree the record was made on. */
    tree: string;
    /** The tree the reviewer reviewed: for a kept (REUSE) review, the tree of the review it reused. */
    reviewedTree: string;
    sequence: number;
    details: Record<string, unknown>;
}

/** A recorded review covers a baseline tree when it was recorded on it or reviewed it. */
export function laneRecordCoversTree(record: Pick<RemediationLaneRecord, 'tree' | 'reviewedTree'>, tree: string): boolean {
    return Boolean(tree) && (record.tree === tree || record.reviewedTree === tree);
}

export function getReviewRemediationDeltaHistoryViolations(options: {
    repoRoot: string;
    delta: ReviewRemediationDeltaClassification;
    reviewType: string;
    profilePolicySnapshot: unknown;
    timelineBoundaryClassificationSha256?: string;
}): string[] {
    if (!options.delta.mode_policy_assessment) return [];
    const { integrity, lanes, timingEvents, trustedReceipts } = collectRemediationLaneHistory({
        repoRoot: options.repoRoot, taskId: options.delta.task_id,
        untilClassificationSha256: options.timelineBoundaryClassificationSha256 ?? options.delta.classification_sha256
    });
    if (integrity.status === 'MISSING' || integrity.violations.some(reason =>
        /Task timeline read failed|snapshot changed or became unavailable/iu.test(reason))) {
        return ['DELTA history is unavailable. Have the launcher retry the unchanged report with access to task history before correcting coverage.'];
    }
    const originLane = lanes.get(options.delta.review_type);
    const originReached = originLane?.details.remediation_baseline_snapshot_sha256 === options.delta.baseline.artifact_sha256
        && laneRecordCoversTree(originLane, options.delta.baseline.review_tree_state_sha256);
    const lane = lanes.get(options.reviewType);
    const receipt = lane ? readAuthenticatedRemediationLaneReceipt({ ...options, taskId: options.delta.task_id,
        details: lane.details, timingEvents, trustedReceipts, historicalDeltaBase: true }) : null;
    const policy = resolveReviewRemediationModePolicyFromSnapshot(options.profilePolicySnapshot).policy;
    const origin = options.reviewType === options.delta.review_type;
    return isAuthenticatedTaskHistoryStatus(integrity.status) && originReached && receipt?.authenticated && lane
        && (origin ? lane.depth === options.delta.mode_policy_assessment.delta_chain_depth : receipt.passed)
        && laneRecordCoversTree(lane, options.delta.baseline.review_tree_state_sha256) && lane.depth < policy.max_consecutive_delta_reviews ? []
        : ['DELTA lane has no authenticated prior review on the failed review tree within its per-lane DELTA bound.'];
}
