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
import { isPlainRecord } from '../../core/records';
import { PRIVATE_TEST_LINE_LIMIT_FULL_REASON, PRIVATE_TEST_LINE_LIMIT_SCOPE_REVIEWS, PROTECTED_BOUNDARY_SIGNAL_OWNERS, collectReviewRemediationProtectedBoundarySignals, resolveReviewRemediationScopeReviewTypes } from '../../policy/review-remediation-mode-policy';
import { resolveReviewRemediationRerunPolicyFromSnapshot } from '../../policy/review-remediation-rerun-policy';
import { resolveTaskProfileReviewTriggerPolicy } from '../../policy/task-profile-policy-snapshot';
import { classifyChange, getClassificationConfig } from '../preflight/classify-change';
import { isSafeOrdinaryDocumentationPath } from '../preflight/classify-change-doc-safety';
import { mentionsReviewSecurityWord } from '../preflight/trigger-name-tokens';
import { isOrchestratorSourceCheckout } from '../shared/helpers';
import { recheckRecordedReviewRemediationDelta, resolveRemediationTaskRoleConfig, reviewRemediationDeltaInternals, type ReviewRemediationDeltaClassification, type ReviewRemediationFileDelta } from './review-remediation-delta';
import { validateReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import type { ReviewRemediationDeltaBaseEntry } from './review-remediation-delta-contract';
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
export {
    collectRemediationLaneHistory, getReviewRemediationDeltaHistoryViolations, laneRecordCoversTree,
    readAuthenticatedRemediationLaneReceipt, readReceiptCycleFollowUpPolicyPreflight, readRemediationLaneEventTiming,
    type RemediationLaneRecord
} from './review-remediation-lane-history';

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

/** A line-limited test file must be a text edit of the baseline entry that recorded the exceeded limit. */
function contradictsLineLimitedBaseline(entry: ReviewRemediationFileDelta, original: ReviewRemediationDeltaBaseEntry | undefined): boolean {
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
}

function findPrivateTestLineLimitViolation(options: RemediationScopeInput & { verifyCurrentLineLimit?: boolean },
    lineLimitedFiles: readonly ReviewRemediationFileDelta[], config: RemediationScopeConfig['config']): string | null {
    const { delta } = options;
    if (delta.full_review_reasons.includes(PRIVATE_TEST_LINE_LIMIT_FULL_REASON) !== (lineLimitedFiles.length > 0)) {
        return 'private test line-limit reason does not match the recorded file evidence.';
    }
    if (!lineLimitedFiles.length) return null;
    const baseline = validateReviewRemediationBaselineArtifact({
        artifactPath: delta.baseline.artifact_path, expectedArtifactSha256: delta.baseline.artifact_sha256,
        expectedTaskId: delta.task_id, expectedReviewType: 'test'
    });
    const baselineEntries = new Map(baseline.artifact?.delta_base?.entries.map(entry => [entry.path, entry]));
    if (!baseline.valid || delta.review_type !== 'test'
        || resolveReviewRemediationRerunPolicyFromSnapshot(options.profilePolicySnapshot).policy.private_test_review_preservation !== true
        || !delta.file_deltas.every(isRemediationTestCode)
        || lineLimitedFiles.some(entry => contradictsLineLimitedBaseline(entry, baselineEntries.get(entry.path)))) {
        return 'private test line-limit evidence does not match the authenticated baseline, frozen policy, or test scope.';
    }
    if (options.verifyCurrentLineLimit) {
        const fresh = recheckPrivateTestLineLimitDelta(options, delta.scope.full_review_scope, config);
        if (JSON.stringify(fresh.file_deltas) !== JSON.stringify(delta.file_deltas)) {
            return 'private test line-limit evidence does not match the current authenticated snapshot.';
        }
    }
    return null;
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
        const lineLimitViolation = findPrivateTestLineLimitViolation(options, lineLimitedFiles, config);
        if (lineLimitViolation) return [lineLimitViolation];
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
