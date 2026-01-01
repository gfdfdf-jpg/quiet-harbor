import { handleRecordReviewResult } from '../../../../../../src/cli/commands/gate-review-handlers';
import { handleRestartReviewCycle } from '../../../../../../src/cli/commands/gate-task-handlers';
import { splitCommandLine } from '../../../../../../src/core/command-line';
import {
    buildReviewOutputCorrectionArtifact,
    getReviewOutputCorrectionArtifactPath,
    persistReviewOutputCorrection,
    type ReviewOutputCorrectionArtifact
} from '../../../../../../src/gates/review/review-output-correction';
import { randomUUID } from 'node:crypto';
import { authenticateRemediationReceiptFixture } from '../../../../gates/review-remediation/remediation-history-fixture';
import {
    EXIT_GATE_FAILURE,
    appendTaskEvent,
    assert,
    cloneRunScopedTempRepo,
    createTempRepo,
    describe,
    fileSha256,
    findLastTimelineEventIndex,
    fs,
    getReviewsRoot,
    getOrchestratorRoot,
    initializeGitRepo,
    it,
    loadPostPreflightRulePack,
    loadTaskEntryRulePack,
    markAsSourceCheckout,
    path,
    prepareScopedDiffFixture,
    readTaskTimelineEvents,
    runBuildReviewContextCommand,
    prepareCurrentReviewCycleValidation,
    observeCurrentReviewCycleValidation,
    assertDeferredReviewValidation,
    buildCurrentReviewCycleCaseResolutions,
    writeCurrentReviewCycleValidationSource,
    runEnterTaskMode,
    runExplicitPreflight,
    runGit,
    runHandshakeForTask,
    runRestartReviewCycleCommandRaw,
    runRestartReviewCycleCommand,
    runShellSmokeForTask,
    seedInitAnswers,
    seedQualityChecklistIfRequired,
    seedRemediationRepoBase,
    seedReusableReviewEvidence,
    seedTaskQueue,
    writeProtectedControlPlaneManifest,
    writeCompilePassEvidence,
    writeProfilesConfig,
    writeWorkflowConfig,
    writeReviewCapabilitiesConfig,
    writeReceiptBackedReviewArtifact,
    writeSimpleCompileCommandsFile
} from './gates-review-cycle-fixtures';
import { executeNextStepEffects, resolveNextStep } from '../../../../../../src/gates/next-step';
import { assertReviewContextContractOrThrow } from '../../../../../../src/cli/commands/gate-review-handlers/context/review-context-runtime-validation';
import { classifyReviewRemediationFix } from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-remediation';
import {
    buildReviewEvidenceOnlyRestartPlan,
    resolveRuntimeDecisionInputs,
    resolveRemediationDeltaReviewTriggers,
    resolveRuntimeReviewRemediationModeGuards
} from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-review-cycle';
import { collectReviewRemediationScopeReviewTypes, mentionsReviewSecurityWord, readAuthenticatedRemediationLaneReceipt } from '../../../../../../src/gates/review-remediation/review-remediation-scope-review-types';
import { getClassificationConfig } from '../../../../../../src/gates/preflight/classify-change';
import {
    bindAuthoritativeRemediationDecisionToPreflight,
    buildAuthenticatedRemediationReviewExecution,
    readPersistedRemediationReviewContextRefusal,
    resolvePersistedRemediationReusePolicy
} from '../../../../../../src/cli/commands/gate-flows/review-context/review-context-flow';
import { sha256RedactedJsonPayload } from '../../../../../../src/core/redaction';
import {
    getReviewDependencyTimelineOrderViolations,
    resolveCompiledReviewDependencyGraphFromPreflight
} from '../../../../../../src/core/review-dependency-graph';
import type {
    ReviewFindingsDispositionArtifact
} from '../../../../../../src/gates/review/review-findings-disposition-artifact';
import type {
    ReviewFindingsValidationArtifact
} from '../../../../../../src/gates/review/review-findings-validation-artifact';
import {
    buildReviewRemediationBaselineArtifact,
    validateReviewRemediationBaselineArtifact
} from '../../../../../../src/gates/review-remediation/review-remediation-baseline';
import {
    classifyReviewRemediationDelta,
    ReviewRemediationDeltaClassification
} from '../../../../../../src/gates/review-remediation/review-remediation-delta';
import { mock } from 'node:test';
import {
    buildReviewRemediationDeltaBase
} from '../../../../../../src/gates/review-remediation/review-remediation-delta-contract';
import * as deltaContractModule from '../../../../../../src/gates/review-remediation/review-remediation-delta-contract';
import {
    resolveAuthoritativeReviewRemediationDecision
} from '../../../../../../src/gates/review-remediation/review-remediation-recovery-routing';
import {
    getReviewRemediationReviewContractViolations
} from '../../../../../../src/gates/review-remediation/review-remediation-review-contract';
import {
    buildDefaultReviewRemediationRerunPolicy
} from '../../../../../../src/policy/review-remediation-rerun-policy';
import {
    buildDefaultReviewRemediationModePolicy
} from '../../../../../../src/policy/review-remediation-mode-policy';
import { compileReviewDependencyGraph } from '../../../../../../src/core/review-dependency-graph';
import { writeReviewClassificationSnapshot } from '../../../../../../src/gates/review-remediation/review-remediation-classification-evidence';
import { resolvePersistedRemediationReviewExecutionAuthority } from '../../../../../../src/gates/review-remediation/review-remediation-execution-authority';
import { tryAcceptCurrentPassReviewEvidence } from '../../../../../../src/cli/commands/gate-flows/review-context/review-context-flow-current-pass-reuse';

const IGNORED_CHANGELOG_PATH = 'garda-agent-orchestrator/live/docs/changes/CHANGELOG.md';
const ROOT_IGNORED_CHANGELOG_PATH = 'CHANGELOG.md';

function resolveNextStepAfterEffects(taskId: string, repoRoot: string): ReturnType<typeof resolveNextStep> {
    let nextStep = resolveNextStep({ taskId, repoRoot });
    for (let effectBatch = 0; effectBatch < 16 && nextStep.next_gate === 'next-step-effect'; effectBatch += 1) {
        const planSha256 = (nextStep.commands[0]?.command || '')
            .match(/--effect-plan-sha256\s+["']?([a-f0-9]{64})/u)?.[1] || '';
        assert.match(planSha256, /^[a-f0-9]{64}$/u, nextStep.reason);
        nextStep = executeNextStepEffects({ taskId, repoRoot }, planSha256);
    }
    return nextStep;
}
const REMEDIATION_PART_ENV = 'GARDA_REVIEW_CYCLE_REMEDIATION_PART';
const SHARED_IGNORED_CHANGELOG_TASK_ID = 'T-940-ignored-changelog-shared';

function buildLeafTestDeltaClassification(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    changedFile: string;
    preflightPath: string;
    preflightSha256: string;
    profilePolicySnapshot: unknown;
    modePolicy?: ReturnType<typeof buildDefaultReviewRemediationModePolicy>;
    /** Persist the delta base as a release before aligned line evidence wrote it: no line_evidence_version. */
    legacyLineEvidence?: boolean;
}): ReviewRemediationDeltaClassification {
    const reviewsRoot = getReviewsRoot(options.repoRoot);
    writeRepoFile(options.repoRoot, options.changedFile, 'assert.equal(actual, expected);\n');
    const reviewArtifactPath = path.join(reviewsRoot, `${options.taskId}-${options.reviewType}.md`);
    const receiptPath = path.join(reviewsRoot, `${options.taskId}-${options.reviewType}-receipt.json`);
    const validationArtifactPath = path.join(
        reviewsRoot,
        `${options.taskId}-${options.reviewType}-findings-validation.json`
    );
    const dispositionArtifactPath = path.join(
        reviewsRoot,
        `${options.taskId}-${options.reviewType}-findings-disposition.json`
    );
    const baselinePath = path.join(
        reviewsRoot,
        `${options.taskId}-${options.reviewType}-remediation-baseline.json`
    );
    const treeSha256 = sha256RedactedJsonPayload({ task_id: options.taskId, tree: 'baseline' });
    const scopeSha256 = sha256RedactedJsonPayload({ changed_files: [options.changedFile] });
    const reviewScopeSha256 = sha256RedactedJsonPayload({ review_scope: [options.changedFile] });
    const contextPath = path.join(reviewsRoot, `${options.taskId}-${options.reviewType}-context.json`);
    fs.writeFileSync(contextPath, JSON.stringify({ review_type: options.reviewType, attempt: randomUUID() }));
    const contextSha256 = fileSha256(contextPath)!;
    const finding = {
        id: 'F-001',
        severity: 'high' as const,
        title: 'Leaf-test assertion needs remediation',
        description: 'The focused assertion must be corrected and reviewed as an exact DELTA.',
        evidence_locations: [`${options.changedFile}:1`],
        coverage_obligation_ids: []
    };
    const validationResult = {
        status: 'accepted' as const,
        accepted: true,
        detected: true,
        violations: [],
        coverage_status: null,
        normalized_inventory: {
            finding_count: 1,
            residual_risk_count: 0,
            findings_by_severity: {
                critical: [],
                high: [finding],
                medium: [],
                low: []
            },
            residual_risks: []
        },
        evidence_diagnostics: {
            validation_note_evidence_locations: [],
            coverage_evidence_locations: [finding.evidence_locations[0]],
            finding_evidence_locations: [finding.evidence_locations[0]],
            residual_risk_evidence_locations: [],
            total_evidence_locations: 1
        },
        bindings: {
            input: { review_output_sha256: sha256RedactedJsonPayload('review-output') },
            output: {
                review_artifact_path: reviewArtifactPath.replace(/\\/gu, '/'),
                review_artifact_sha256: ''
            },
            context: {
                review_context_path: path.join(reviewsRoot, `${options.taskId}-${options.reviewType}-context.json`)
                    .replace(/\\/gu, '/'),
                review_context_sha256: contextSha256
            },
            scope: {
                preflight_path: options.preflightPath.replace(/\\/gu, '/'),
                preflight_sha256: options.preflightSha256,
                scope_sha256: scopeSha256,
                review_scope_sha256: reviewScopeSha256,
                code_scope_sha256: null
            },
            tree: { review_tree_state_sha256: treeSha256 },
            coverage_contract_sha256: sha256RedactedJsonPayload('coverage')
        }
    };
    fs.writeFileSync(reviewArtifactPath, 'authenticated failed test review\n', 'utf8');
    const reviewArtifactSha256 = fileSha256(reviewArtifactPath);
    assert.ok(reviewArtifactSha256);
    validationResult.bindings.output.review_artifact_sha256 = reviewArtifactSha256;
    const validationArtifact: ReviewFindingsValidationArtifact = {
        schema_version: 1,
        artifact_type: 'review_findings_validation',
        task_id: options.taskId,
        review_type: options.reviewType,
        validation_result: validationResult,
        validation_result_sha256: sha256RedactedJsonPayload(validationResult)
    };
    fs.writeFileSync(validationArtifactPath, `${JSON.stringify(validationArtifact, null, 2)}\n`, 'utf8');
    const validationArtifactSha256 = fileSha256(validationArtifactPath);
    assert.ok(validationArtifactSha256);
    const reviewFindingPolicy = {
        schema_version: 1 as const,
        policy_id: 'balanced' as const,
        findings: {
            critical: 'fix_now' as const,
            high: 'fix_now' as const,
            medium: 'create_follow_up' as const,
            low: 'create_follow_up' as const
        },
        residual_risk: 'create_follow_up' as const
    };
    const dispositionResult = {
        schema_version: 1 as const,
        policy_id: 'balanced' as const,
        policy_source: 'preflight_profile_policy_snapshot' as const,
        policy_diagnostics: [],
        findings: {
            critical: { action: 'fix_now' as const, ids: [], count: 0 },
            high: { action: 'fix_now' as const, ids: [finding.id], count: 1 },
            medium: { action: 'create_follow_up' as const, ids: [], count: 0 },
            low: { action: 'create_follow_up' as const, ids: [], count: 0 }
        },
        residual_risks: { action: 'create_follow_up' as const, ids: [], count: 0 },
        counts_by_action: { fix_now: 1, create_follow_up: 0, ignore: 0 },
        blocking_count: 1,
        blocking_ids: [finding.id],
        non_blocking_count: 0,
        total_count: 1,
        verdict: 'fail_for_fix_now' as const
    };
    const dispositionArtifact: ReviewFindingsDispositionArtifact = {
        schema_version: 1,
        artifact_type: 'review_findings_disposition',
        task_id: options.taskId,
        review_type: options.reviewType,
        derivation_source: 'garda_locked_policy_evaluation',
        source_validation: {
            artifact_path: validationArtifactPath.replace(/\\/gu, '/'),
            artifact_sha256: validationArtifactSha256,
            validation_result_sha256: validationArtifact.validation_result_sha256,
            status: 'accepted',
            accepted: true
        },
        policy: {
            policy_id: 'balanced',
            policy_source: 'preflight_profile_policy_snapshot',
            policy_diagnostics: [],
            review_finding_policy: reviewFindingPolicy
        },
        disposition_result: dispositionResult,
        disposition_result_sha256: sha256RedactedJsonPayload(dispositionResult),
        items: [{
            id: finding.id,
            kind: 'finding',
            severity: finding.severity,
            action: 'fix_now',
            source_rule: 'review_finding_policy.findings.high',
            policy_source: 'preflight_profile_policy_snapshot',
            blocking: true,
            materialization_status: 'requires_fix_now',
            audit_status: 'retained_in_disposition_artifact'
        }],
        summary: {
            item_count: 1,
            fix_now_count: 1,
            follow_up_pending_count: 0,
            ignored_count: 0,
            blocking_count: 1,
            non_blocking_count: 0
        }
    };
    fs.writeFileSync(dispositionArtifactPath, `${JSON.stringify(dispositionArtifact, null, 2)}\n`, 'utf8');
    const dispositionArtifactSha256 = fileSha256(dispositionArtifactPath);
    assert.ok(dispositionArtifactSha256);
    const receipt = {
        task_id: options.taskId,
        review_type: options.reviewType,
        review_artifact_sha256: reviewArtifactSha256,
        review_context_sha256: contextSha256,
        review_tree_state_sha256: treeSha256,
        review_findings_report_sha256: sha256RedactedJsonPayload('findings-report')
    };
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    const recordBaseline = options.modePolicy ? authenticateRemediationReceiptFixture({ ...options, receipt, receiptPath,
        contextPath, artifactPath: reviewArtifactPath, validationPath: validationArtifactPath, dispositionPath: dispositionArtifactPath,
        fullReviewScope: [options.changedFile], validationArtifact, dispositionArtifact }) : null;
    const receiptSha256 = fileSha256(receiptPath);
    assert.ok(receiptSha256);
    const deltaBase = buildReviewRemediationDeltaBase({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewTreeStateSha256: treeSha256,
        changedFiles: [options.changedFile]
    });
    if (options.legacyLineEvidence) {
        delete deltaBase.line_evidence_version;
        const { snapshot_sha256: _snapshotSha256, ...legacyPayload } = deltaBase;
        deltaBase.snapshot_sha256 = sha256RedactedJsonPayload(legacyPayload);
    }
    const baseline = buildReviewRemediationBaselineArtifact({
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewArtifactPath,
        reviewArtifactSha256,
        receiptPath,
        receiptSha256,
        receipt,
        validationArtifactPath,
        validationArtifactSha256: fileSha256(validationArtifactPath)!,
        validationArtifact,
        dispositionArtifactPath,
        dispositionArtifactSha256: fileSha256(dispositionArtifactPath)!,
        dispositionArtifact,
        profilePolicySnapshot: options.profilePolicySnapshot,
        deltaBase
    });
    fs.copyFileSync(receiptPath, baseline.bindings.receipt.snapshot_path);
    fs.copyFileSync(reviewArtifactPath, baseline.bindings.review_artifact.snapshot_path);
    fs.copyFileSync(validationArtifactPath, baseline.bindings.findings_validation.snapshot_path);
    fs.copyFileSync(dispositionArtifactPath, baseline.bindings.findings_disposition.snapshot_path);
    fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
    const authenticatedBaselinePath = recordBaseline?.(baselinePath) ?? baselinePath;
    const baselineSha256 = fileSha256(authenticatedBaselinePath);
    assert.ok(baselineSha256);
    writeRepoFile(
        options.repoRoot,
        options.changedFile,
        'assert.equal(actual, expected);\nassert.equal(receipt.mode, "DELTA");\n'
    );
    return classifyReviewRemediationDelta({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        baselineArtifactPath: authenticatedBaselinePath,
        baselineArtifactSha256: baselineSha256,
        currentChangedFiles: [options.changedFile],
        structuralTestChangedLinesThreshold: 20,
        modePolicy: options.modePolicy,
        resolveModeGuards(files, lines, fileDeltas) {
            const triggers = resolveRemediationDeltaReviewTriggers({ repoRoot: options.repoRoot,
                remediationDeltaFiles: files, profilePolicySnapshot: options.profilePolicySnapshot });
            const securityWord = mentionsReviewSecurityWord(lines, getClassificationConfig(options.repoRoot).security_trigger_name_tokens ?? []);
            return { ...resolveRuntimeReviewRemediationModeGuards({ remediationDeltaFiles: files,
                remediationDeltaTriggers: triggers.triggersPayload, remediationDeltaClassified: triggers.classified,
                remediationDeltaSecurityWord: securityWord }),
                scopeReviewTypes: collectReviewRemediationScopeReviewTypes({
                    triggers: (triggers.triggersPayload as { triggers: Record<string, unknown> }).triggers, fileDeltas, securityWord }) };
        }
    });
}

function seedBaselineCompileGatePass(options: {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    commandsPath?: string;
    outputFiltersPath?: string;
    emitMetrics?: boolean;
}): { exitCode: number; outputLines: string[] } {
    writeCompilePassEvidence(options.repoRoot, options.taskId, options.preflightPath);
    return {
        exitCode: 0,
        outputLines: ['COMPILE_GATE_PASSED']
    };
}

function writeRepoFile(repoRoot: string, relativePath: string, content: string): void {
    const filePath = path.join(repoRoot, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
}

function appendIgnoredChangelogRule(repoRoot: string, changelogPath = IGNORED_CHANGELOG_PATH): void {
    fs.appendFileSync(
        path.join(repoRoot, '.gitignore'),
        `${changelogPath}\n`,
        'utf8'
    );
}

describe('cli/commands/gates – authenticated remediation execution persistence', {
    skip: Boolean(process.env[REMEDIATION_PART_ENV])
}, () => {
    it('reloads origin and non-origin FULL authority and rejects forged persisted remediation authority', () => {
        const taskId = 'T-992-3-2-persisted-authority';
        const preflightSha256 = 'a'.repeat(64);
        const fullReviewScope = ['src/app.ts', 'tests/app.test.ts'];
        const classification = {
            source: 'runtime_fix' as const,
            classification: {
                category: 'production',
                reason: 'Production remediation invalidates origin and downstream lanes.',
                blocked_before_reuse: false,
                invalidated_review_types: ['code', 'security']
            }
        };
        const decision = bindAuthoritativeRemediationDecisionToPreflight(
            resolveAuthoritativeReviewRemediationDecision({
                taskId,
                currentReviewType: 'code',
                classification,
                requiredReviews: { code: true, security: true },
                reviewExecutionPolicyMode: 'strict_sequential'
            }),
            preflightSha256
        );
        const persistedDecision = JSON.parse(JSON.stringify(decision)) as typeof decision;
        const originExecution = buildAuthenticatedRemediationReviewExecution({
            taskId,
            reviewType: 'code',
            preflightSha256,
            fullReviewScope,
            authoritativeDecision: persistedDecision,
            authoritativeClassification: classification
        });
        const nonOriginExecution = buildAuthenticatedRemediationReviewExecution({
            taskId,
            reviewType: 'security',
            preflightSha256,
            fullReviewScope,
            authoritativeDecision: persistedDecision,
            authoritativeClassification: classification
        });

        assert.equal(originExecution.contract.mode, 'FULL');
        assert.equal(nonOriginExecution.contract.mode, 'FULL');
        assert.equal(originExecution.contract.authoritative_decision_sha256, decision.decision_sha256);
        assert.equal(nonOriginExecution.contract.authoritative_decision_sha256, decision.decision_sha256);

        const forgedDecision = JSON.parse(JSON.stringify(persistedDecision)) as typeof persistedDecision;
        forgedDecision.lane_decisions[1].mode = 'REUSE';
        assert.throws(
            () => buildAuthenticatedRemediationReviewExecution({
                taskId,
                reviewType: 'security',
                preflightSha256,
                fullReviewScope,
                authoritativeDecision: forgedDecision,
                authoritativeClassification: classification
            }),
            /persisted authoritative remediation decision is invalid.*hash is invalid/iu
        );
    });

    it('reloads a persisted DELTA restart and rejects stale or forged DELTA authority', () => {
        const repoRoot = createTempRepo();
        const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
        const reviewsRoot = getReviewsRoot(repoRoot);
        const taskId = 'T-992-3-2-persisted-delta-authority';
        const reviewType = 'test';
        const changedFile = 'tests/node/example.test.ts';
        const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
        const preflightPayload = { changed_files: [changedFile] };
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.writeFileSync(preflightPath, `${JSON.stringify(preflightPayload)}\n`, 'utf8');
        const preflightSha256 = fileSha256(preflightPath);
        assert.ok(preflightSha256);
        const legacyProfilePolicySnapshot = {
            review_remediation_rerun_policy: buildDefaultReviewRemediationRerunPolicy(),
            review_remediation_rerun_policy_diagnostics: ['persisted DELTA fixture policy']
        };
        const legacyClassification = {
            source: 'delta' as const,
            delta: buildLeafTestDeltaClassification({
                repoRoot,
                taskId,
                reviewType,
                changedFile,
                preflightPath,
                preflightSha256,
                profilePolicySnapshot: legacyProfilePolicySnapshot
            }),
            profilePolicySnapshot: legacyProfilePolicySnapshot,
            baselineProfilePolicySnapshotSha256: sha256RedactedJsonPayload(legacyProfilePolicySnapshot)
        };
        const legacyDecision = bindAuthoritativeRemediationDecisionToPreflight(
            resolveAuthoritativeReviewRemediationDecision({
                taskId,
                currentReviewType: reviewType,
                classification: legacyClassification,
                requiredReviews: { test: true },
                reviewExecutionPolicyMode: 'strict_sequential'
            }),
            preflightSha256
        );

        try {
            appendTaskEvent(bundleRoot, taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Review cycle restarted.', {
                task_id: taskId,
                event_type: 'REVIEW_CYCLE_RESTARTED',
                status: 'PASSED',
                preflight_sha256: preflightSha256,
                authoritative_review_decision: legacyDecision,
                authoritative_review_classification: legacyClassification
            });
            const timelinePath = path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`);
            const legacyPersisted = resolvePersistedRemediationReusePolicy({
                events: readTaskTimelineEvents(repoRoot, taskId),
                taskId,
                reviewType,
                preflightPath,
                timelinePath,
                preflightPayload
            });
            assert.match(legacyPersisted.blockedReason, /FULL review.*legacy remediation evidence/iu);
            assert.equal(legacyPersisted.reviewExecutionContract?.mode, 'FULL');
            assert.equal(legacyPersisted.reviewExecutionContract?.source, 'remediation_full');

            const modePolicy = buildDefaultReviewRemediationModePolicy();
            const profilePolicySnapshot = {
                ...legacyProfilePolicySnapshot,
                review_remediation_mode_policy: modePolicy,
                review_remediation_mode_policy_diagnostics: ['persisted DELTA fixture mode policy']
            };
            const classification = {
                source: 'delta' as const,
                delta: buildLeafTestDeltaClassification({
                    repoRoot,
                    taskId,
                    reviewType,
                    changedFile,
                    preflightPath,
                    preflightSha256,
                    profilePolicySnapshot,
                    modePolicy
                }),
                profilePolicySnapshot,
                baselineProfilePolicySnapshotSha256: sha256RedactedJsonPayload(profilePolicySnapshot)
            };
            const receiptEvents = readTaskTimelineEvents(repoRoot, taskId);
            const recorded = receiptEvents.filter((event) => event.event_type === 'REVIEW_RECORDED').at(-1)!;
            const receiptOptions = { repoRoot, taskId, reviewType, details: recorded.details as Record<string, unknown>,
                timingEvents: receiptEvents.filter((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED'),
                trustedReceipts: new Set<string>() };
            assert.equal(readAuthenticatedRemediationLaneReceipt(receiptOptions).authenticated, true);
            for (const patch of [{ review_execution_mode: 'DELTA' }, { receipt_sha256: 'f'.repeat(64) }, { reused_existing_review: true }]) {
                assert.equal(readAuthenticatedRemediationLaneReceipt({ ...receiptOptions,
                    details: { ...receiptOptions.details, ...patch } }).authenticated, false);
            }
            const decision = bindAuthoritativeRemediationDecisionToPreflight(
                resolveAuthoritativeReviewRemediationDecision({
                    taskId,
                    currentReviewType: reviewType,
                    classification,
                    modePolicyValidationInputs: {
                        consecutiveDeltaReviews: 0,
                        protectedBoundarySignals: classification.delta.mode_policy_assessment!.protected_boundary_signals,
                        scopeReviewTypes: classification.delta.mode_policy_assessment!.scope_review_types,
                        taskCriteriaChanged: false,
                        policyChanged: false,
                        uncertainCrossFileImpact: false
                    },
                    requiredReviews: { test: true },
                    reviewExecutionPolicyMode: 'strict_sequential'
                }),
                preflightSha256
            );
            appendTaskEvent(bundleRoot, taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Authenticated review cycle restarted.', {
                task_id: taskId,
                event_type: 'REVIEW_CYCLE_RESTARTED',
                status: 'PASSED',
                preflight_sha256: preflightSha256,
                authoritative_review_decision: decision,
                authoritative_review_classification: classification
            });
            const events = readTaskTimelineEvents(repoRoot, taskId);
            const persisted = resolvePersistedRemediationReusePolicy({
                events,
                taskId,
                reviewType,
                preflightPath,
                timelinePath,
                preflightPayload
            });
            assert.match(persisted.blockedReason, /bounded DELTA review is required/iu);
            assert.equal(persisted.reviewExecutionContract?.mode, 'DELTA');
            assert.equal(persisted.reviewExecutionContract?.source, 'remediation_delta');
            assert.equal(readPersistedRemediationReviewContextRefusal({ repoRoot, taskId, reviewType, preflightPath,
                preflightPayload, timelinePath,
                reviewContextPath: path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`) }), null);
            assert.equal(
                persisted.reviewExecutionValidationAuthority?.authoritativeDecisionSha256,
                decision.decision_sha256
            );

            const reference = writeReviewClassificationSnapshot({ reviewsRoot, taskId, classification });
            appendTaskEvent(bundleRoot, taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Referenced review classification.', {
                task_id: taskId, event_type: 'REVIEW_CYCLE_RESTARTED', status: 'PASSED',
                preflight_sha256: preflightSha256, authoritative_review_decision: decision,
                authoritative_review_classification_reference: reference
            });
            const referenceEvents = readTaskTimelineEvents(repoRoot, taskId);
            const referenceOptions = { events: referenceEvents, taskId, reviewType, preflightPath, timelinePath, preflightPayload };
            const referenced = resolvePersistedRemediationReusePolicy(referenceOptions);
            assert.equal(referenced.reviewExecutionContract?.mode, 'DELTA', referenced.blockedReason);
            assert.ok(referenced.reviewExecutionContract);
            const authorityOptions = {
                reviewsRoot, taskId, reviewType, preflightSha256,
                fullReviewScope: [changedFile], reviewExecution: referenced.reviewExecutionContract
            };
            assert.deepEqual(
                resolvePersistedRemediationReviewExecutionAuthority(authorityOptions)?.authoritativeClassification,
                classification
            );
            const originalSnapshot = fs.readFileSync(reference.artifact_path);
            fs.appendFileSync(reference.artifact_path, ' ');
            const tampered = resolvePersistedRemediationReusePolicy(referenceOptions);
            assert.equal(tampered.failClosed, true);
            assert.match(tampered.blockedReason, /classification evidence is invalid.*hash does not match/iu);
            assert.equal(resolvePersistedRemediationReviewExecutionAuthority(authorityOptions), null);
            fs.writeFileSync(reference.artifact_path, originalSnapshot);

            fs.writeFileSync(preflightPath, `${JSON.stringify({ changed_files: [changedFile], stale: true })}\n`, 'utf8');
            const stale = resolvePersistedRemediationReusePolicy({
                events,
                taskId,
                reviewType,
                preflightPath,
                timelinePath,
                preflightPayload
            });
            assert.equal(stale.reviewExecutionContract, undefined);

            fs.writeFileSync(preflightPath, `${JSON.stringify(preflightPayload)}\n`, 'utf8');
            const forgedDecision = JSON.parse(JSON.stringify(decision)) as typeof decision;
            forgedDecision.lane_decisions[0].mode = 'FULL';
            appendTaskEvent(bundleRoot, taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Forged restart.', {
                task_id: taskId,
                event_type: 'REVIEW_CYCLE_RESTARTED',
                status: 'PASSED',
                preflight_sha256: preflightSha256,
                authoritative_review_decision: forgedDecision,
                authoritative_review_classification: classification
            });
            const forged = resolvePersistedRemediationReusePolicy({
                events: readTaskTimelineEvents(repoRoot, taskId),
                taskId,
                reviewType,
                preflightPath,
                timelinePath,
                preflightPayload
            });
            assert.equal(forged.failClosed, true);
            assert.match(forged.blockedReason, /persisted authoritative remediation decision failed validation/iu);
            // The navigator predicts the same refusal, so it never offers build-review-context for this state.
            const refusalOptions = { repoRoot, taskId, reviewType, preflightPath, preflightPayload, timelinePath,
                reviewContextPath: path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`) };
            assert.match(readPersistedRemediationReviewContextRefusal(refusalOptions) ?? '',
                /persisted authoritative remediation decision failed validation/iu);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('completes a DELTA scheduled before the upgrade on an unversioned base, and decides any new fix on it as FULL', () => {
        const repoRoot = createTempRepo();
        const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
        const reviewsRoot = getReviewsRoot(repoRoot);
        const taskId = 'T-992-3-2-legacy-line-evidence';
        const reviewType = 'test';
        const changedFile = 'tests/node/example.test.ts';
        const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
        const preflightPayload = { changed_files: [changedFile] };
        const timelinePath = path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`);
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.writeFileSync(preflightPath, `${JSON.stringify(preflightPayload)}\n`, 'utf8');
        const preflightSha256 = fileSha256(preflightPath);
        assert.ok(preflightSha256);
        const modePolicy = buildDefaultReviewRemediationModePolicy();
        const profilePolicySnapshot = {
            review_remediation_rerun_policy: buildDefaultReviewRemediationRerunPolicy(),
            review_remediation_rerun_policy_diagnostics: ['legacy line evidence fixture policy'],
            review_remediation_mode_policy: modePolicy,
            review_remediation_mode_policy_diagnostics: ['legacy line evidence fixture mode policy']
        };
        const policyOptions = { taskId, reviewType, preflightPath, timelinePath, preflightPayload };
        let preUpgradeDecision: {
            decision: ReturnType<typeof bindAuthoritativeRemediationDecisionToPreflight>;
            classification: Parameters<typeof resolveAuthoritativeReviewRemediationDecision>[0]['classification'];
        } | null = null;
        try {
            // Before the upgrade Garda accepted an unversioned base, so the restart scheduled a DELTA on it.
            const preUpgrade = mock.method(deltaContractModule, 'hasAlignedLineEvidence', () => true);
            try {
                const delta = buildLeafTestDeltaClassification({ repoRoot, taskId, reviewType, changedFile, preflightPath,
                    preflightSha256, profilePolicySnapshot, modePolicy, legacyLineEvidence: true });
                assert.equal(delta.full_review_required, false, delta.reason);
                const legacyBaseline = validateReviewRemediationBaselineArtifact({ artifactPath: delta.baseline.artifact_path,
                    expectedArtifactSha256: delta.baseline.artifact_sha256, expectedTaskId: taskId, expectedReviewType: reviewType });
                assert.equal(legacyBaseline.valid, true, legacyBaseline.violations.join(' '));
                assert.equal(legacyBaseline.artifact?.delta_base?.line_evidence_version, undefined);
                const classification = { source: 'delta' as const, delta, profilePolicySnapshot,
                    baselineProfilePolicySnapshotSha256: sha256RedactedJsonPayload(profilePolicySnapshot) };
                const decision = bindAuthoritativeRemediationDecisionToPreflight(resolveAuthoritativeReviewRemediationDecision({
                    taskId, currentReviewType: reviewType, classification,
                    modePolicyValidationInputs: {
                        consecutiveDeltaReviews: 0,
                        protectedBoundarySignals: delta.mode_policy_assessment!.protected_boundary_signals,
                        scopeReviewTypes: delta.mode_policy_assessment!.scope_review_types,
                        taskCriteriaChanged: false, policyChanged: false, uncertainCrossFileImpact: false
                    },
                    requiredReviews: { test: true },
                    reviewExecutionPolicyMode: 'strict_sequential'
                }), preflightSha256);
                appendTaskEvent(bundleRoot, taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Pre-upgrade DELTA restart.', {
                    task_id: taskId, event_type: 'REVIEW_CYCLE_RESTARTED', status: 'PASSED', preflight_sha256: preflightSha256,
                    authoritative_review_decision: decision, authoritative_review_classification: classification
                });
                const scheduled = resolvePersistedRemediationReusePolicy({ events: readTaskTimelineEvents(repoRoot, taskId), ...policyOptions });
                assert.equal(scheduled.reviewExecutionContract?.mode, 'DELTA', scheduled.blockedReason);
                preUpgradeDecision = { decision, classification };
            } finally {
                preUpgrade.mock.restore();
            }

            // Transition rule: what was decided before the upgrade completes as before. The resumed context build
            // still gets its DELTA and the navigator predicts no refusal.
            const resumed = resolvePersistedRemediationReusePolicy({ events: readTaskTimelineEvents(repoRoot, taskId), ...policyOptions });
            assert.notEqual(resumed.failClosed, true, resumed.blockedReason);
            assert.equal(resumed.reviewExecutionContract?.mode, 'DELTA', resumed.blockedReason);
            assert.equal(readPersistedRemediationReviewContextRefusal({ repoRoot, ...policyOptions,
                reviewContextPath: path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`) }), null);
            // Historical verification (task audit, owner-first checks, carry-forward authority) accepts that DELTA too.
            const historical = buildAuthenticatedRemediationReviewExecution({ taskId, reviewType, preflightSha256,
                fullReviewScope: [changedFile], authoritativeDecision: preUpgradeDecision!.decision,
                authoritativeClassification: preUpgradeDecision!.classification,
                persistedDecisionSha256: preUpgradeDecision!.decision.decision_sha256 });
            assert.equal(historical.contract.mode, 'DELTA');
            assert.deepEqual(getReviewRemediationReviewContractViolations(historical.contract, historical.validationAuthority), []);
            assert.deepEqual(resolvePersistedRemediationReviewExecutionAuthority({ reviewsRoot, taskId, reviewType, preflightSha256,
                fullReviewScope: [changedFile], reviewExecution: resumed.reviewExecutionContract! })?.authoritativeClassification,
            preUpgradeDecision!.classification);

            // Only a NEW decision requires aligned line evidence: reclassifying a fix against the unversioned base is FULL.
            const restarted = resolveRuntimeDecisionInputs({
                repoRoot, taskId, remediationReviewType: reviewType, requiredReviewTypes: [reviewType],
                remediationFixClassification: { category: 'leaf_test', reason: 'legacy line evidence fixture',
                    blocked_before_reuse: false, invalidated_review_types: [reviewType] },
                profilePolicySnapshot, currentChangedFiles: [changedFile],
                reviewTriggerPolicy: { test_path_regexes: ['(^|/)tests?/'],
                    test_refactor_structural_path_regexes: ['(^|/)tests?/helpers?/'], test_refactor_changed_lines_threshold: 20 },
                allowAuthenticatedDelta: true
            }).classification as { source: string; classification: { reason: string; invalidated_review_types: string[] } };
            assert.equal(restarted.source, 'runtime_fix');
            assert.deepEqual(restarted.classification.invalidated_review_types, [reviewType]);
            assert.match(restarted.classification.reason, /predates aligned line evidence.*FULL review is required/iu);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('authenticates a lane moved to FULL against its own preflight scope, not the failed lane DELTA union', () => {
        const repoRoot = createTempRepo();
        const reviewsRoot = getReviewsRoot(repoRoot);
        const taskId = 'T-992-3-2-full-own-scope';
        const changedFile = 'tests/node/example.test.ts';
        const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
        // The current preflight names more files than the failed test lane's DELTA union.
        const currentScope = ['src/app.ts', changedFile];
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.writeFileSync(preflightPath, `${JSON.stringify({ changed_files: currentScope })}\n`, 'utf8');
        const preflightSha256 = fileSha256(preflightPath)!;
        const profilePolicySnapshot = {
            review_remediation_rerun_policy: buildDefaultReviewRemediationRerunPolicy(),
            review_remediation_rerun_policy_diagnostics: ['FULL own-scope fixture policy']
        };
        const classification = {
            source: 'delta' as const,
            delta: buildLeafTestDeltaClassification({
                repoRoot, taskId, reviewType: 'test', changedFile, preflightPath, preflightSha256, profilePolicySnapshot
            }),
            profilePolicySnapshot,
            baselineProfilePolicySnapshotSha256: sha256RedactedJsonPayload(profilePolicySnapshot)
        };
        assert.deepEqual(classification.delta.scope.full_review_scope, [changedFile]);
        const decision = bindAuthoritativeRemediationDecisionToPreflight(
            resolveAuthoritativeReviewRemediationDecision({
                taskId, currentReviewType: 'test', classification,
                requiredReviews: { code: true, test: true }, reviewExecutionPolicyMode: 'strict_sequential'
            }),
            preflightSha256
        );
        try {
            for (const reviewType of ['code', 'test']) {
                const execution = buildAuthenticatedRemediationReviewExecution({
                    taskId, reviewType, preflightSha256, fullReviewScope: currentScope,
                    authoritativeDecision: decision, authoritativeClassification: classification
                });
                assert.equal(execution.contract.mode, 'FULL');
                assert.deepEqual(execution.contract.full_review_scope, currentScope);
                // A FULL contract that narrows its scope to the DELTA union is still refused.
                const narrowed = { ...execution.contract, full_review_scope: [changedFile],
                    full_review_scope_sha256: sha256RedactedJsonPayload({ forged: reviewType }) };
                assert.match(getReviewRemediationReviewContractViolations(narrowed, execution.validationAuthority).join(' '),
                    /does not match the authoritative current preflight scope/u);
            }
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('routes next-step after a successful DELTA review replaces canonical baseline artifacts', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
        const reviewsRoot = getReviewsRoot(repoRoot);
        const taskId = 'T-992-delta-closeout';
        const reviewType = 'test';
        const changedFile = 'tests/node/delta-closeout.test.ts';
        try {
            seedRemediationRepoBase(repoRoot);
            writeCurrentReviewCycleValidationSource(repoRoot);
            writeReviewCapabilitiesConfig(repoRoot);
            const profilesPath = writeProfilesConfig(repoRoot);
            const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
            profiles.built_in_profiles.balanced.review_policy = { code: false, security: false, test: true };
            profiles.built_in_profiles.balanced.review_remediation_mode_policy = buildDefaultReviewRemediationModePolicy();
            fs.writeFileSync(profilesPath, `${JSON.stringify(profiles, null, 2)}\n`, 'utf8');
            const workflowConfigPath = writeWorkflowConfig(repoRoot, 'strict_sequential');
            const workflowConfig = JSON.parse(fs.readFileSync(workflowConfigPath, 'utf8'));
            workflowConfig.optional_quality_checks = { enabled: false };
            fs.writeFileSync(workflowConfigPath, `${JSON.stringify(workflowConfig, null, 2)}\n`, 'utf8');
            writeRepoFile(repoRoot, changedFile, 'assert.equal(actual, 0);\n');
            initializeGitRepo(repoRoot);
            writeRepoFile(repoRoot, changedFile, 'assert.equal(actual, expected);\n');
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced');
            seedInitAnswers(repoRoot, 'Codex');
            runEnterTaskMode({
                repoRoot,
                taskId,
                taskSummary: 'Close a successful DELTA review after canonical artifact replacement',
                plannedChangedFiles: [changedFile]
            });
            loadTaskEntryRulePack(repoRoot, taskId);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            let preflightPath = runExplicitPreflight(repoRoot, taskId, 'Close DELTA review', [changedFile]);
            await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            writeCompilePassEvidence(repoRoot, taskId, preflightPath);
            const taskMode = JSON.parse(fs.readFileSync(
                path.join(reviewsRoot, `${taskId}-task-mode.json`), 'utf8'
            )) as Record<string, unknown>;
            const profilePolicySnapshot = taskMode.profile_policy_snapshot as { snapshot_hash: string };
            assert.ok(profilePolicySnapshot.snapshot_hash);
            const modePolicy = buildDefaultReviewRemediationModePolicy();
            const initialPreflightSha256 = fileSha256(preflightPath);
            assert.ok(initialPreflightSha256);
            const delta = buildLeafTestDeltaClassification({
                repoRoot,
                taskId,
                reviewType,
                changedFile,
                preflightPath,
                preflightSha256: initialPreflightSha256,
                profilePolicySnapshot,
                modePolicy
            });
            assert.equal(delta.full_review_required, false);
            const baselinePath = path.join(reviewsRoot, `${taskId}-${reviewType}-remediation-baseline.json`);
            const baselineSha256 = fileSha256(baselinePath);
            assert.ok(baselineSha256);

            preflightPath = runExplicitPreflight(repoRoot, taskId, 'Close DELTA review', [changedFile]);
            await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            writeCompilePassEvidence(repoRoot, taskId, preflightPath);
            const classification = {
                source: 'delta' as const,
                delta,
                profilePolicySnapshot,
                baselineProfilePolicySnapshotSha256: profilePolicySnapshot.snapshot_hash
            };
            const currentPreflightSha256 = fileSha256(preflightPath);
            assert.ok(currentPreflightSha256);
            const decision = bindAuthoritativeRemediationDecisionToPreflight(
                resolveAuthoritativeReviewRemediationDecision({
                    taskId,
                    currentReviewType: reviewType,
                    classification,
                    modePolicyValidationInputs: {
                        consecutiveDeltaReviews: 0,
                        protectedBoundarySignals: classification.delta.mode_policy_assessment!.protected_boundary_signals,
                        scopeReviewTypes: classification.delta.mode_policy_assessment!.scope_review_types,
                        taskCriteriaChanged: false,
                        policyChanged: false,
                        uncertainCrossFileImpact: false
                    },
                    requiredReviews: { test: true },
                    reviewExecutionPolicyMode: 'strict_sequential'
                }),
                currentPreflightSha256
            );
            assert.equal(decision.lane_decisions.find((entry) => entry.review_type === reviewType)?.mode,
                'DELTA', JSON.stringify(decision.lane_decisions));
            appendTaskEvent(bundleRoot, taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'DELTA review cycle restarted.', {
                task_id: taskId,
                event_type: 'REVIEW_CYCLE_RESTARTED',
                status: 'PASSED',
                preflight_sha256: fileSha256(preflightPath),
                authoritative_review_decision: decision,
                authoritative_review_classification: classification
            });
            seedQualityChecklistIfRequired(repoRoot, taskId);
            prepareScopedDiffFixture(repoRoot, preflightPath, reviewType);
            const contextResult = await runBuildReviewContextCommand({
                repoRoot,
                reviewType,
                depth: 2,
                preflightPath,
                outputPath: path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`)
            });
            const reviewContext = JSON.parse(fs.readFileSync(contextResult.outputPath, 'utf8')) as {
                review_execution?: { mode?: string };
            };
            assert.equal(reviewContext.review_execution?.mode, 'DELTA');
            writeReceiptBackedReviewArtifact(repoRoot, taskId, reviewType, 'TEST REVIEW PASSED', undefined, {
                preserveExistingReviewContext: true, authenticatedNavigatorLaunch: true,
                caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId)
            });
            assert.equal(validateReviewRemediationBaselineArtifact({
                artifactPath: baselinePath,
                expectedArtifactSha256: baselineSha256,
                expectedTaskId: taskId,
                expectedReviewType: reviewType
            }).valid, true);
            const acceptedReview = await runBuildReviewContextCommand({
                repoRoot,
                reviewType,
                depth: 2,
                preflightPath,
                outputPath: contextResult.outputPath
            });
            assert.equal(acceptedReview.acceptedReviewEvidenceKind, 'FRESH');
            const nextStep = resolveNextStepAfterEffects(taskId, repoRoot);
            assert.equal(nextStep.next_gate, 'record-review-routing', nextStep.reason);
            assert.ok(nextStep.commands[0].command.includes('gate record-review-routing'));
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('launches and records a DELTA context sealed before the upgrade, and reviews a new fix on that baseline in FULL', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
        const reviewsRoot = getReviewsRoot(repoRoot);
        const taskId = 'T-992-legacy-delta-context';
        const reviewType = 'test';
        const changedFile = 'tests/node/legacy-delta-context.test.ts';
        try {
            seedRemediationRepoBase(repoRoot);
            writeCurrentReviewCycleValidationSource(repoRoot);
            writeReviewCapabilitiesConfig(repoRoot);
            const profilesPath = writeProfilesConfig(repoRoot);
            const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
            profiles.built_in_profiles.balanced.review_policy = { code: false, security: false, test: true };
            profiles.built_in_profiles.balanced.review_remediation_mode_policy = buildDefaultReviewRemediationModePolicy();
            fs.writeFileSync(profilesPath, `${JSON.stringify(profiles, null, 2)}\n`, 'utf8');
            const workflowConfigPath = writeWorkflowConfig(repoRoot, 'strict_sequential');
            const workflowConfig = JSON.parse(fs.readFileSync(workflowConfigPath, 'utf8'));
            workflowConfig.optional_quality_checks = { enabled: false };
            fs.writeFileSync(workflowConfigPath, `${JSON.stringify(workflowConfig, null, 2)}\n`, 'utf8');
            writeRepoFile(repoRoot, changedFile, 'assert.equal(actual, 0);\n');
            initializeGitRepo(repoRoot);
            writeRepoFile(repoRoot, changedFile, 'assert.equal(actual, expected);\n');
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced');
            seedInitAnswers(repoRoot, 'Codex');
            runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Repeat a pre-upgrade DELTA review in FULL',
                plannedChangedFiles: [changedFile] });
            loadTaskEntryRulePack(repoRoot, taskId);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            let preflightPath = runExplicitPreflight(repoRoot, taskId, 'Repeat pre-upgrade DELTA', [changedFile]);
            await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            writeCompilePassEvidence(repoRoot, taskId, preflightPath);
            const taskMode = JSON.parse(fs.readFileSync(path.join(reviewsRoot, `${taskId}-task-mode.json`), 'utf8')) as Record<string, unknown>;
            const profilePolicySnapshot = taskMode.profile_policy_snapshot as { snapshot_hash: string };
            const modePolicy = buildDefaultReviewRemediationModePolicy();
            const contextPath = path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`);

            // Before the upgrade: an unversioned base was accepted, the restart scheduled DELTA and its context was sealed.
            const preUpgrade = mock.method(deltaContractModule, 'hasAlignedLineEvidence', () => true);
            try {
                const delta = buildLeafTestDeltaClassification({ repoRoot, taskId, reviewType, changedFile, preflightPath,
                    preflightSha256: fileSha256(preflightPath)!, profilePolicySnapshot, modePolicy, legacyLineEvidence: true });
                assert.equal(delta.full_review_required, false, delta.reason);
                preflightPath = runExplicitPreflight(repoRoot, taskId, 'Repeat pre-upgrade DELTA', [changedFile]);
                await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
                loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
                writeCompilePassEvidence(repoRoot, taskId, preflightPath);
                const classification = { source: 'delta' as const, delta, profilePolicySnapshot,
                    baselineProfilePolicySnapshotSha256: profilePolicySnapshot.snapshot_hash };
                const decision = bindAuthoritativeRemediationDecisionToPreflight(resolveAuthoritativeReviewRemediationDecision({
                    taskId, currentReviewType: reviewType, classification,
                    modePolicyValidationInputs: {
                        consecutiveDeltaReviews: 0,
                        protectedBoundarySignals: delta.mode_policy_assessment!.protected_boundary_signals,
                        scopeReviewTypes: delta.mode_policy_assessment!.scope_review_types,
                        taskCriteriaChanged: false, policyChanged: false, uncertainCrossFileImpact: false
                    },
                    requiredReviews: { test: true },
                    reviewExecutionPolicyMode: 'strict_sequential'
                }), fileSha256(preflightPath)!);
                appendTaskEvent(bundleRoot, taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Pre-upgrade DELTA restart.', {
                    task_id: taskId, event_type: 'REVIEW_CYCLE_RESTARTED', status: 'PASSED', preflight_sha256: fileSha256(preflightPath),
                    authoritative_review_decision: decision, authoritative_review_classification: classification
                });
                seedQualityChecklistIfRequired(repoRoot, taskId);
                prepareScopedDiffFixture(repoRoot, preflightPath, reviewType);
                await runBuildReviewContextCommand({ repoRoot, reviewType, depth: 2, preflightPath, outputPath: contextPath });
            } finally {
                preUpgrade.mock.restore();
            }
            const sealedContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as Record<string, unknown>;
            assert.equal((sealedContext.review_execution as { mode?: string } | undefined)?.mode, 'DELTA');

            // After the upgrade: the DELTA decided and sealed before it still launches and records as 1.4.4 would...
            assert.doesNotThrow(() => assertReviewContextContractOrThrow({ taskId, reviewType, contextPath, reviewContext: sealedContext,
                preflightPath, preflightSha256: fileSha256(preflightPath),
                preflightPayload: JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>, repoRoot
            }));
            const beforeRecord = resolveNextStepAfterEffects(taskId, repoRoot);
            assert.notEqual(beforeRecord.next_gate, 'restart-coherent-cycle', beforeRecord.reason);
            assert.doesNotMatch(beforeRecord.reason, /aligned line evidence/iu);
            assert.ok(beforeRecord.commands.length > 0, beforeRecord.reason);
            // Meanwhile a new fix decided after the upgrade against the same unversioned baseline is reviewed in FULL.
            const newDecision = resolveRuntimeDecisionInputs({
                repoRoot, taskId, remediationReviewType: reviewType, requiredReviewTypes: [reviewType],
                remediationFixClassification: { category: 'leaf_test', reason: 'legacy line evidence fixture',
                    blocked_before_reuse: false, invalidated_review_types: [reviewType] },
                profilePolicySnapshot, currentChangedFiles: [changedFile],
                reviewTriggerPolicy: { test_path_regexes: ['(^|/)tests?/'],
                    test_refactor_structural_path_regexes: ['(^|/)tests?/helpers?/'], test_refactor_changed_lines_threshold: 20 },
                allowAuthenticatedDelta: true
            }).classification as { source: string; classification: { reason: string; invalidated_review_types: string[] } };
            assert.equal(newDecision.source, 'runtime_fix');
            assert.deepEqual(newDecision.classification.invalidated_review_types, [reviewType]);
            assert.match(newDecision.classification.reason, /predates aligned line evidence.*FULL review is required/iu);
            writeReceiptBackedReviewArtifact(repoRoot, taskId, reviewType, 'TEST REVIEW PASSED', undefined, {
                preserveExistingReviewContext: true, authenticatedNavigatorLaunch: true,
                caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId)
            });
            const acceptedReview = await runBuildReviewContextCommand({ repoRoot, reviewType, depth: 2, preflightPath, outputPath: contextPath });
            assert.equal(acceptedReview.acceptedReviewEvidenceKind, 'FRESH');
            // ...and the finished DELTA pass moves the task on, with no dead end and no forced restart.
            const afterRecord = resolveNextStepAfterEffects(taskId, repoRoot);
            assert.equal(afterRecord.next_gate, 'record-review-routing', afterRecord.reason);
            assert.ok(afterRecord.commands[0].command.includes('gate record-review-routing'));
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('forces FULL and re-opens every required review for unsupported authenticated review execution telemetry', () => {
        const repoRoot = createTempRepo();
        const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
        const reviewsRoot = getReviewsRoot(repoRoot);
        const taskId = 'T-1013-4-2-unsupported-review-mode';
        const reviewType = 'test';
        const changedFile = 'tests/node/example.test.ts';
        const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
        const preflightPayload = { changed_files: [changedFile] };
        const profilePolicySnapshot = {
            review_remediation_rerun_policy: buildDefaultReviewRemediationRerunPolicy(),
            review_remediation_rerun_policy_diagnostics: ['fixture rerun policy'],
            review_remediation_mode_policy: buildDefaultReviewRemediationModePolicy(),
            review_remediation_mode_policy_diagnostics: ['fixture mode policy']
        };
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.writeFileSync(preflightPath, `${JSON.stringify(preflightPayload)}\n`, 'utf8');
        const preflightSha256 = fileSha256(preflightPath);
        assert.ok(preflightSha256);
        buildLeafTestDeltaClassification({
            repoRoot,
            taskId,
            reviewType,
            changedFile,
            preflightPath,
            preflightSha256,
            profilePolicySnapshot
        });
        const mutableBaselinePath = path.join(
            reviewsRoot,
            `${taskId}-${reviewType}-remediation-baseline.json`
        );
        const baselineSha256 = fileSha256(mutableBaselinePath);
        assert.ok(baselineSha256);
        const immutableBaselinePath = path.join(
            reviewsRoot,
            `${taskId}-${reviewType}-remediation-baseline-${baselineSha256}.json`
        );
        fs.copyFileSync(mutableBaselinePath, immutableBaselinePath);
        appendTaskEvent(bundleRoot, taskId, 'REVIEW_RECORDED', 'PASS', 'Unsupported mode fixture.', {
            review_type: reviewType,
            review_execution_mode: 'UNKNOWN',
            remediation_baseline_snapshot_path: immutableBaselinePath,
            remediation_baseline_snapshot_sha256: baselineSha256
        });

        try {
            const result = resolveRuntimeDecisionInputs({
                repoRoot,
                taskId,
                remediationReviewType: reviewType,
                requiredReviewTypes: ['code', 'test'],
                remediationFixClassification: {
                    category: 'leaf_test',
                    reason: 'fixture leaf-test remediation',
                    blocked_before_reuse: false,
                    invalidated_review_types: [reviewType]
                },
                profilePolicySnapshot,
                currentChangedFiles: [changedFile],
                reviewTriggerPolicy: {
                    test_path_regexes: ['(^|/)tests?/'],
                    test_refactor_structural_path_regexes: ['(^|/)tests?/helpers?/'],
                    test_refactor_changed_lines_threshold: 20
                },
                allowAuthenticatedDelta: true,
                preflightPayload
            });
            const classification = result.classification as {
                source: 'runtime_fix';
                classification: { reason: string; invalidated_review_types: string[] };
            };
            assert.equal(classification.source, 'runtime_fix');
            assert.deepEqual(classification.classification.invalidated_review_types, ['code', reviewType]);
            assert.match(classification.classification.reason, /unsupported review execution mode.*FULL/iu);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });
});

interface IgnoredChangelogTemplate {
    readonly repoRoot: string;
    readonly commandsRelativePath: string;
    readonly outputFiltersRelativePath: string;
}

const ignoredChangelogTemplates = new Map<string, IgnoredChangelogTemplate>();

function getIgnoredChangelogTemplate(changelogPath: string): IgnoredChangelogTemplate {
    const cached = ignoredChangelogTemplates.get(changelogPath);
    if (cached) {
        return cached;
    }
    const repoRoot = createTempRepo();
    seedRemediationRepoBase(repoRoot);
    writeCurrentReviewCycleValidationSource(repoRoot);
    appendIgnoredChangelogRule(repoRoot, changelogPath);
    writeReviewCapabilitiesConfig(repoRoot);
    writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 0;\n');
    writeRepoFile(repoRoot, changelogPath, '# Changelog\n\n- Initial ignored release note.\n');
    const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
        repoRoot,
        'ignored-changelog-template'
    );
    initializeGitRepo(repoRoot);
    writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 1;\n');
    const snapshotRoot = cloneRunScopedTempRepo(repoRoot);
    const template = {
        repoRoot: snapshotRoot,
        commandsRelativePath: path.relative(repoRoot, commandsPath),
        outputFiltersRelativePath: path.relative(repoRoot, outputFiltersPath)
    };
    ignoredChangelogTemplates.set(changelogPath, template);
    return template;
}

interface PreparedIgnoredChangelogFixture {
    readonly repoRoot: string;
    readonly resetSnapshotRoot: string;
    readonly preflightRelativePath: string;
    readonly commandsRelativePath: string;
    readonly outputFiltersRelativePath: string;
    useCount: number;
}

const preparedIgnoredChangelogFixtures =
    new Map<string, Promise<PreparedIgnoredChangelogFixture>>();

function restorePreparedRepo(sourceRoot: string, targetRoot: string): void {
    assert.notEqual(path.resolve(sourceRoot), path.resolve(targetRoot));
    fs.mkdirSync(targetRoot, { recursive: true });
    for (const entry of fs.readdirSync(targetRoot)) {
        fs.rmSync(path.join(targetRoot, entry), {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50
        });
    }
    for (const entry of fs.readdirSync(sourceRoot)) {
        fs.cpSync(path.join(sourceRoot, entry), path.join(targetRoot, entry), { recursive: true });
    }
}

async function getPreparedIgnoredChangelogFixture(
    taskId: string,
    changelogPath: string,
    plannedChangedFiles: readonly string[]
): Promise<PreparedIgnoredChangelogFixture> {
    const fixtureKey = JSON.stringify({ taskId, changelogPath, plannedChangedFiles });
    let fixturePromise = preparedIgnoredChangelogFixtures.get(fixtureKey);
    if (!fixturePromise) {
        fixturePromise = (async () => {
            const template = getIgnoredChangelogTemplate(changelogPath);
            const repoRoot = cloneRunScopedTempRepo(template.repoRoot);
            const commandsPath = path.join(repoRoot, template.commandsRelativePath);
            const outputFiltersPath = path.join(repoRoot, template.outputFiltersRelativePath);
            seedTaskQueue(repoRoot, taskId);
            seedInitAnswers(repoRoot, 'Codex');

            runEnterTaskMode({
                repoRoot,
                taskId,
                taskSummary: 'Restart review cycle with explicit ignored changelog remediation',
                plannedChangedFiles
            });
            loadTaskEntryRulePack(repoRoot, taskId);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            const preflightPath = runExplicitPreflight(
                repoRoot,
                taskId,
                'Restart review cycle with explicit ignored changelog remediation',
                ['src/app.ts']
            );
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            const compileResult = await seedBaselineCompileGatePass({
                repoRoot,
                taskId,
                preflightPath,
                commandsPath,
                outputFiltersPath,
                emitMetrics: false
            });
            assert.equal(compileResult.exitCode, 0);
            return {
                repoRoot,
                resetSnapshotRoot: cloneRunScopedTempRepo(repoRoot),
                preflightRelativePath: path.relative(repoRoot, preflightPath),
                commandsRelativePath: template.commandsRelativePath,
                outputFiltersRelativePath: template.outputFiltersRelativePath,
                useCount: 0
            };
        })();
        preparedIgnoredChangelogFixtures.set(fixtureKey, fixturePromise);
    }
    return fixturePromise;
}

async function prepareIgnoredChangelogFixture(
    taskId: string,
    _suffix: string,
    changelogPath = IGNORED_CHANGELOG_PATH,
    plannedChangedFiles = ['src/app.ts']
): Promise<{
    repoRoot: string;
    preflightPath: string;
    commandsPath: string;
    outputFiltersPath: string;
}> {
    const fixture = await getPreparedIgnoredChangelogFixture(
        taskId,
        changelogPath,
        plannedChangedFiles
    );
    if (fixture.useCount > 0) {
        restorePreparedRepo(fixture.resetSnapshotRoot, fixture.repoRoot);
    }
    fixture.useCount += 1;
    return {
        repoRoot: fixture.repoRoot,
        preflightPath: path.join(fixture.repoRoot, fixture.preflightRelativePath),
        commandsPath: path.join(fixture.repoRoot, fixture.commandsRelativePath),
        outputFiltersPath: path.join(fixture.repoRoot, fixture.outputFiltersRelativePath)
    };
}

function writeFailedIgnoredChangelogReviewRequest(
    repoRoot: string,
    taskId: string,
    changelogPath = IGNORED_CHANGELOG_PATH
): void {
    writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'CODE REVIEW FAILED', [
        '# Code Review',
        '',
        `Finding: failed review requires release-note remediation in ${changelogPath}.`,
        '',
        'CODE REVIEW FAILED',
        '',
        '## Findings by Severity',
        `- Blocking: add the explicit ignored changelog target ${changelogPath}.`,
        '',
        '## Residual Risks',
        'The release-note artifact remains missing from the current review-cycle recovery scope.',
        '',
        '## Verdict',
        'CODE REVIEW FAILED'
    ]);
}

function writeFailedIgnoredChangelogPathFirstReviewRequest(
    repoRoot: string,
    taskId: string,
    changelogPath = IGNORED_CHANGELOG_PATH
): void {
    writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'CODE REVIEW FAILED', [
        '# Code Review',
        '',
        `${changelogPath} is missing the required release-note entry for this failed review.`,
        '',
        'CODE REVIEW FAILED',
        '',
        '## Findings by Severity',
        `- Blocking: ${changelogPath} is required for release-note remediation.`,
        '',
        '## Residual Risks',
        'The release-note artifact remains missing from the current review-cycle recovery scope.',
        '',
        '## Verdict',
        'CODE REVIEW FAILED'
    ]);
}

function writeFailedIgnoredChangelogExampleOnlyReviewRequest(
    repoRoot: string,
    taskId: string,
    changelogPath = IGNORED_CHANGELOG_PATH
): void {
    writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'CODE REVIEW FAILED', [
        '# Code Review',
        '',
        `High: support path-first findings such as ${changelogPath} is missing the required release-note entry.`,
        '',
        'CODE REVIEW FAILED',
        '',
        '## Findings by Severity',
        'High: update the parser behavior; the example path is not the requested remediation target.',
        '',
        '## Residual Risks',
        'none',
        '',
        '## Verdict',
        'CODE REVIEW FAILED'
    ]);
}

function writeFailedSourceOnlyReviewRequest(repoRoot: string, taskId: string): void {
    writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'CODE REVIEW FAILED', [
        '# Code Review',
        '',
        'Finding: failed review requires source remediation in src/app.ts.',
        '',
        'CODE REVIEW FAILED',
        '',
        '## Findings by Severity',
        '- Blocking: update src/app.ts for the failed review.',
        '',
        '## Residual Risks',
        'The source remediation remains incomplete.',
        '',
        '## Verdict',
        'CODE REVIEW FAILED'
    ]);
}

function replaceReceiptBoundReviewIdentity(
    repoRoot: string,
    taskId: string,
    identity: { taskId?: string; reviewType?: string }
): void {
    const reviewsRoot = getReviewsRoot(repoRoot);
    const artifactPath = path.join(reviewsRoot, `${taskId}-code.md`);
    const report = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as Record<string, unknown>;
    if (identity.taskId) {
        report.task_id = identity.taskId;
    }
    if (identity.reviewType) {
        report.review_type = identity.reviewType;
    }
    fs.writeFileSync(artifactPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    const receiptPath = path.join(reviewsRoot, `${taskId}-code-receipt.json`);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    receipt.review_artifact_sha256 = fileSha256(artifactPath);
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
}

async function resumeReviewReuseAfterChecklist(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    reviewTypes: string[],
    currentValidation = false,
    completeCurrentCodeReview = false
): Promise<{ reusedReviewTypes: string[]; launchRequiredReviewTypes: string[]; reuseDiagnostics?: string[] }> {
    if (currentValidation) {
        // Recovery already classified the new cycle. Refresh its execution and
        // checklist through native gates without rewriting authenticated preflight.
        await observeCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
    }
    else seedQualityChecklistIfRequired(repoRoot, taskId);
    const reusedReviewTypes: string[] = [];
    const launchRequiredReviewTypes: string[] = [];
    const reuseDiagnostics: string[] = [];
    for (const reviewType of reviewTypes) {
        prepareScopedDiffFixture(repoRoot, preflightPath, reviewType);
        const result = await runBuildReviewContextCommand({
            repoRoot,
            reviewType,
            depth: 3,
            preflightPath,
            outputPath: path.join(
                getReviewsRoot(repoRoot),
                `${taskId}-${reviewType}-review-context.json`
            )
        });
        if (currentValidation) {
            reuseDiagnostics.push(...result.outputLines
                .filter(line => /^(?:ReviewReuseReason|CurrentPassReviewEvidenceReason):/u.test(line))
                .map(line => `${reviewType}: ${line}`));
        }
        if (result.reusedReviewEvidence) {
            reusedReviewTypes.push(reviewType);
        } else {
            launchRequiredReviewTypes.push(reviewType);
            if (completeCurrentCodeReview && reviewType === 'code') {
                seedReusableReviewEvidence(
                    repoRoot,
                    taskId,
                    reviewType,
                    'REVIEW PASSED',
                    preflightPath,
                    path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`),
                    'agent:current-code-reviewer',
                    { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
                );
            }
        }
    }
    return { reusedReviewTypes, launchRequiredReviewTypes, ...(currentValidation ? { reuseDiagnostics } : {}) };
}

async function recordFailedTestRemediationFixture(repoRoot: string, taskId: string, preflightPath: string, testFile: string,
    hasValidationCases = true): Promise<void> {
    const reviewsRoot = getReviewsRoot(repoRoot);
    writeReceiptBackedReviewArtifact(repoRoot, taskId, 'test', 'TEST REVIEW FAILED',
        [`The assertion in ${testFile}:1 needs remediation.`], { authenticatedNavigatorLaunch: true, skipReceipt: true,
            findingSeverity: 'high', findingEvidenceFile: testFile,
            caseResolutions: hasValidationCases ? buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) : undefined });
    const launchPath = path.join(getOrchestratorRoot(repoRoot), 'runtime/tmp/reviews', taskId, 'test/reviewer-launch.json');
    const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as { review_output_path: string };
    const outputPath = path.resolve(repoRoot, launch.review_output_path);
    fs.copyFileSync(path.join(reviewsRoot, taskId + '-test.md'), outputPath);
    await handleRecordReviewResult(['--task-id', taskId, '--review-type', 'test', '--preflight-path', preflightPath,
        '--review-context-path', path.join(reviewsRoot, taskId + '-test-review-context.json'), '--review-output-path', outputPath,
        '--reviewer-execution-mode', 'delegated_subagent', '--reviewer-identity', 'agent:test-reviewer', '--repo-root', repoRoot]);
}

describe('cli/commands/gates – review-cycle remediation reuse basics', {
    skip: process.env[REMEDIATION_PART_ENV] !== 'reuse-basic'
}, () => {
    it('restart-review-cycle requires FULL without an authenticated fix and rejects forged persisted remediation authority', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        markAsSourceCheckout(repoRoot);
        const taskId = 'T-903b-restart-review-cycle-reuse';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'test_after_code');
        writeCurrentReviewCycleValidationSource(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 3;\nconsole.log(a + b);\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-reuse');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart the review cycle and reuse code review evidence before rebuilding downstream test context',
            plannedChangedFiles: [
                'commands-restart-review-cycle-reuse.md',
                'garda-agent-orchestrator/live/config/review-capabilities.json',
                'src/app.ts',
                'tests/app.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart the review cycle and reuse code review evidence before rebuilding downstream test context',
            ['src/app.ts', 'tests/app.test.ts']
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const codeReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`);
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'code',
            'REVIEW PASSED',
            preflightPath,
            codeReviewContextPath,
            'agent:code-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        const securityReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-security-review-context.json`);
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'security',
            'SECURITY REVIEW PASSED',
            preflightPath,
            securityReviewContextPath,
            'agent:security-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        const refactorReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-refactor-review-context.json`);
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'refactor',
            'REFACTOR REVIEW PASSED',
            preflightPath,
            refactorReviewContextPath,
            'agent:refactor-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assert.match(output, /RemediationFixClassification: runtime_behavior; invalidated_review_types=code, security, refactor, test; preserved_review_types=none/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);
        // The restart completes before current validation; all invalidated contexts stay owed.
        assert.match(output, /NextStep: Rerun next-step and follow the current required gate/);
        assert.doesNotMatch(output, /NextStep: Launch/);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /PendingReviewTypes: code, security, refactor, test/);
        const resumedReuse = await resumeReviewReuseAfterChecklist(
            repoRoot,
            taskId,
            preflightPath,
            ['code', 'security', 'refactor'],
            true
        );
        assert.deepEqual(resumedReuse.launchRequiredReviewTypes, ['code', 'security', 'refactor']);
        assert.deepEqual(resumedReuse.reusedReviewTypes, []);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)),
            true
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-test-review-context.json`)),
            false
        );

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const authoritativeDecision = remediationArtifact.authoritative_review_decision as Record<string, unknown>;
        const authoritativeClassification = remediationArtifact.authoritative_review_classification as Record<string, unknown>;
        assert.equal(authoritativeClassification.source, 'runtime_fix');
        assert.equal(
            (authoritativeClassification.classification as Record<string, unknown>).category,
            'runtime_behavior'
        );
        const codeReviewContext = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`),
            'utf8'
        )) as Record<string, unknown>;
        const codeReviewExecution = codeReviewContext.review_execution as Record<string, unknown>;
        assert.equal(codeReviewExecution.mode, 'FULL');
        assert.equal(codeReviewExecution.source, 'remediation_full');
        assert.equal(
            codeReviewExecution.authoritative_decision_sha256,
            authoritativeDecision.decision_sha256
        );

        const events = readTaskTimelineEvents(repoRoot, taskId);
        const handshakeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const shellSmokeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const firstCompileIndex = events.findIndex((event) => event.event_type === 'COMPILE_GATE_PASSED');
        const lastCompileIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'COMPILE_GATE_PASSED');
        const lastCodeReviewPhaseIndex = findLastTimelineEventIndex(events, (event) => (
            event.event_type === 'REVIEW_PHASE_STARTED'
            && String((event.details as Record<string, unknown> | undefined)?.review_type || '').toLowerCase() === 'code'
        ));
        const lastHandshakeIndex = handshakeIndexes.at(-1) ?? -1;
        const lastShellSmokeIndex = shellSmokeIndexes.at(-1) ?? -1;
        const restartEvent = events.find((event) => event.event_type === 'REVIEW_CYCLE_RESTARTED');
        assert.deepEqual(
            (restartEvent?.details as Record<string, unknown>)?.authoritative_review_classification,
            authoritativeClassification
        );
        assert.ok(lastCompileIndex >= 0);
        assert.equal(handshakeIndexes.length, 2);
        assert.equal(shellSmokeIndexes.length, 2);
        assert.ok(firstCompileIndex >= 0);
        assert.ok(firstCompileIndex > shellSmokeIndexes[0]);
        assert.ok(lastHandshakeIndex > firstCompileIndex);
        assert.ok(lastShellSmokeIndex > lastHandshakeIndex);
        assert.ok(lastCompileIndex > lastShellSmokeIndex);
        assert.ok(lastCodeReviewPhaseIndex > lastCompileIndex);

        appendTaskEvent(
            path.join(repoRoot, 'garda-agent-orchestrator'),
            taskId,
            'REVIEW_RECORDED',
            'PASS',
            'Fresh code review with non-blocking follow-up recorded after remediation.',
            {
                task_id: taskId,
                review_type: 'code',
                preflight_sha256: fileSha256(preflightPath),
                reused_existing_review: false,
                review_findings_disposition: {
                    verdict: 'pass_with_follow_up_or_ignored_findings',
                    blocking_count: 0,
                    follow_up_pending_count: 1
                }
            }
        );
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        const freshFollowUpPassResult = await runBuildReviewContextCommand({
            repoRoot,
            reviewType: 'code',
            depth: 3,
            preflightPath,
            outputPath: path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)
        });
        assert.match(
            freshFollowUpPassResult.outputLines.join('\n'),
            /invalidated 'code'.*FULL review is required/su
        );
        writeReceiptBackedReviewArtifact(
            repoRoot,
            taskId,
            'code',
            'REVIEW PASSED',
            undefined,
            {
            preserveExistingReviewContext: true,
            caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId)
        }
        );
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        const authenticatedFreshPassResult = await runBuildReviewContextCommand({
            repoRoot,
            reviewType: 'code',
            depth: 3,
            preflightPath,
            outputPath: path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)
        });
        assert.equal(
            authenticatedFreshPassResult.acceptedReviewEvidenceKind,
            'FRESH',
            authenticatedFreshPassResult.outputLines.join('\n')
        );
        assert.equal(authenticatedFreshPassResult.reusedReviewEvidence, false);

        const timelinePath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${taskId}.jsonl`
        );
        const timelineLines = fs.readFileSync(timelinePath, 'utf8').trimEnd().split('\n');
        const restartLineIndex = timelineLines.findIndex((line) => (
            (JSON.parse(line) as Record<string, unknown>).event_type === 'REVIEW_CYCLE_RESTARTED'
        ));
        assert.ok(restartLineIndex >= 0);
        const tamperedRestartEvent = JSON.parse(timelineLines[restartLineIndex]) as Record<string, unknown>;
        const tamperedRestartDetails = tamperedRestartEvent.details as Record<string, unknown>;
        const tamperedAuthoritativeClassification =
            tamperedRestartDetails.authoritative_review_classification as Record<string, unknown>;
        const tamperedRuntimeClassification =
            tamperedAuthoritativeClassification.classification as Record<string, unknown>;
        tamperedRuntimeClassification.category = 'forged_preserved_scope';
        timelineLines[restartLineIndex] = JSON.stringify(tamperedRestartEvent);
        fs.writeFileSync(timelinePath, `${timelineLines.join('\n')}\n`, 'utf8');

        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await assert.rejects(
            () => runBuildReviewContextCommand({
                repoRoot,
                reviewType: 'code',
                depth: 3,
                preflightPath,
                outputPath: path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)
            }),
            /persisted remediation timeline failed hash-chain integrity validation/
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle blocks review reuse for fail-closed remediation classifications', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        markAsSourceCheckout(repoRoot);
        const taskId = 'T-903b-restart-review-cycle-fail-closed-reuse';
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-fail-closed-reuse');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart the review cycle without reusing fail-closed runtime remediation evidence',
            plannedChangedFiles: [
                'commands-restart-review-cycle-fail-closed-reuse.md',
                'garda-agent-orchestrator/live/config/review-capabilities.json',
                'src/app.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart the review cycle without reusing fail-closed runtime remediation evidence',
            ['src/app.ts']
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const codeReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`);
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'code',
            'REVIEW PASSED',
            preflightPath,
            codeReviewContextPath,
            'agent:code-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        const securityReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-security-review-context.json`);
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'security',
            'SECURITY REVIEW PASSED',
            preflightPath,
            securityReviewContextPath,
            'agent:security-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        const refactorReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-refactor-review-context.json`);
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'refactor',
            'REFACTOR REVIEW PASSED',
            preflightPath,
            refactorReviewContextPath,
            'agent:refactor-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /RemediationFixClassification: runtime_behavior; invalidated_review_types=code, security, refactor; preserved_review_types=none/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.match(output, /ReusedReviewTypes: none/u);

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const reviewReuse = remediationArtifact.review_reuse as Record<string, unknown>;
        assert.deepEqual(reviewReuse.reused_review_types, []);
        assert.deepEqual(reviewReuse.launch_required_review_types, []);
        assert.deepEqual(reviewReuse.pending_review_types, ['code', 'security', 'refactor']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle refreshes expanded non-test scope and requires every review in FULL', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-expanded-source';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-expanded-source');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle refuses expanded source remediation',
            plannedChangedFiles: ['src/app.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle refuses expanded source remediation',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        fs.writeFileSync(path.join(repoRoot, 'src', 'extra.ts'), 'export const extra = true;\n', 'utf8');

        const blockedBundleResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: [
                'src/app.ts',
                `garda-agent-orchestrator/runtime/manual-validation/${taskId}/gradle-test.log`,
                `garda-agent-orchestrator/runtime/manual-validation/${taskId}/review-evidence.json`
            ],
            emitMetrics: false
        });
        assert.equal(blockedBundleResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(blockedBundleResult.outputLines.join('\n'), /Installed Garda bundle cannot be task scope/u);
        const restartResult = await runRestartReviewCycleCommand({ repoRoot, taskId, preflightPath, commandsPath,
            outputFiltersPath, changedFiles: ['src/app.ts', 'src/extra.ts'], emitMetrics: false });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const reviewsIndex = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), 'reviews-index.json'),
            'utf8'
        )) as Record<string, unknown>;
        assert.equal(remediationArtifact.status, 'PASSED');
        const decision = remediationArtifact.authoritative_review_decision as { lane_decisions: Array<{
            mode: string; invalidated: boolean; reuse_eligible: boolean;
        }> };
        assert.ok(decision.lane_decisions.length > 0);
        assert.ok(decision.lane_decisions.every((lane) => lane.mode === 'FULL' && lane.invalidated && !lane.reuse_eligible));
        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as { changed_files: string[] };
        assert.ok(refreshedPreflight.changed_files.includes('src/extra.ts'));
        assert.equal(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).category,
            'runtime_behavior'
        );
        assert.equal(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).scope_category,
            'expanded_non_test_blocked'
        );
        assert.equal(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).blocked_before_reuse,
            true
        );
        assert.equal(
            (remediationArtifact.remediation_scope as Record<string, unknown>).status,
            'BLOCKED'
        );
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).expanded_non_test_files,
            ['src/extra.ts']
        );
        assert.ok((reviewsIndex.entries as Array<Record<string, unknown>>).some((entry) => (
            entry.fileName === `${taskId}-review-remediation-cycle.json`
            && entry.taskId === taskId
            && entry.artifactType === 'review-remediation-cycle.json'
        )));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle allows task-scoped manual-validation evidence refresh files in Garda source development', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        markAsSourceCheckout(repoRoot);
        const taskId = 'T-903b-restart-review-cycle-manual-validation';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-manual-validation');
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle after refreshing manual validation evidence',
            plannedChangedFiles: ['src/app.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle after refreshing manual validation evidence',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const manualValidationRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'manual-validation', taskId);
        fs.mkdirSync(manualValidationRoot, { recursive: true });
        fs.writeFileSync(path.join(manualValidationRoot, 'gradle-test.log'), 'BUILD SUCCESSFUL\n', 'utf8');
        fs.writeFileSync(path.join(manualValidationRoot, 'review-evidence.json'), JSON.stringify({
            schema_version: 1,
            task_id: taskId,
            selected_logs: [
                {
                    path: 'gradle-test.log',
                    command: './gradlew test',
                    exit_code: 0,
                    review_types: ['test']
                }
            ]
        }, null, 2), 'utf8');

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: [
                'src/app.ts',
                `garda-agent-orchestrator/runtime/manual-validation/${taskId}/gradle-test.log`,
                `garda-agent-orchestrator/runtime/manual-validation/${taskId}/review-evidence.json`
            ],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const remediationScope = remediationArtifact.remediation_scope as Record<string, unknown>;
        assert.equal(remediationScope.status, 'OK');
        assert.deepEqual(remediationScope.expanded_non_test_files, []);
        assert.ok((remediationScope.current_changed_files as string[]).includes(
            `garda-agent-orchestrator/runtime/manual-validation/${taskId}/review-evidence.json`
        ));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle includes allowed test-only expansion in explicit refresh scope', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-explicit-test-expansion';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-explicit-test-expansion');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle preserves explicit test-only remediation scope',
            plannedChangedFiles: ['src/app.ts', 'tests/app.test.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle preserves explicit test-only remediation scope',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /DetectionSource: explicit_changed_files/);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.ts', 'tests/app.test.ts']);
        assert.equal((refreshedPreflight.required_reviews as Record<string, boolean>).test, true);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).allowed_test_only_expansion_files,
            ['tests/app.test.ts']
        );
        assert.equal(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).category,
            'test_coverage_only'
        );
        assert.equal(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).scope_category,
            'test_only_expansion'
        );
        assert.deepEqual(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).invalidated_review_types,
            ['test']
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle uses expanded remediation files for semantic classification', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-892-restart-review-cycle-semantic-test-expansion';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-semantic-test-expansion');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle classifies only the remediation delta',
            plannedChangedFiles: ['src/app.ts', 'tests/app.test.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle classifies only the remediation delta',
            ['src/app.ts', 'tests/app.test.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        fs.writeFileSync(
            path.join(repoRoot, 'tests', 'remediation-only.test.ts'),
            'it("covers the failed review path", () => {});\n',
            'utf8'
        );

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', 'tests/app.test.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, [
            'src/app.ts',
            'tests/app.test.ts',
            'tests/remediation-only.test.ts'
        ]);

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const classification = remediationArtifact.remediation_fix_classification as Record<string, unknown>;
        const evidence = classification.evidence as Record<string, unknown>;
        assert.equal(classification.category, 'test_coverage_only');
        assert.equal(classification.scope_category, 'test_only_expansion');
        assert.deepEqual(classification.invalidated_review_types, ['test']);
        assert.deepEqual(evidence.semantic_changed_files, ['tests/remediation-only.test.ts']);
        assert.equal(evidence.semantic_scope_source, 'expanded_files');
        assert.equal(evidence.test_refactor_trigger_reason, 'new_test_file');
        assert.deepEqual(evidence.test_refactor_trigger_files, ['tests/remediation-only.test.ts']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle keeps new tests out of refactor scope but requires FULL when the fix is unauthenticated', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-892-restart-review-cycle-test-only-rerun';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'test_after_code');
        writeCurrentReviewCycleValidationSource(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-test-only-rerun');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle returns test-only remediation to test review',
            plannedChangedFiles: ['src/app.ts', 'tests/app.test.ts', 'tests/remediation-only.test.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle returns test-only remediation to test review',
            ['src/app.ts', 'tests/app.test.ts']
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'code',
            'REVIEW PASSED',
            preflightPath,
            path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`),
            'agent:code-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'security',
            'SECURITY REVIEW PASSED',
            preflightPath,
            path.join(getReviewsRoot(repoRoot), `${taskId}-security-review-context.json`),
            'agent:security-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'refactor',
            'REFACTOR REVIEW PASSED',
            preflightPath,
            path.join(getReviewsRoot(repoRoot), `${taskId}-refactor-review-context.json`),
            'agent:refactor-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );

        fs.writeFileSync(
            path.join(repoRoot, 'tests', 'remediation-only.test.ts'),
            'it("covers the failed test review rerun", () => {});\n',
            'utf8'
        );

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', 'tests/app.test.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const resumedReuse = await resumeReviewReuseAfterChecklist(
            repoRoot,
            taskId,
            preflightPath,
            ['code', 'security', 'refactor'],
            true
        );

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const classification = remediationArtifact.remediation_fix_classification as Record<string, unknown>;
        const evidence = classification.evidence as Record<string, unknown>;
        assert.equal(classification.category, 'test_coverage_only');
        assert.equal(classification.scope_category, 'test_only_expansion');
        assert.deepEqual(classification.invalidated_review_types, ['test']);
        assert.equal(evidence.test_refactor_trigger_reason, 'new_test_file');
        assert.deepEqual(
            [...((classification.preserved_review_types as string[]) || [])].sort(),
            ['code', 'refactor', 'security']
        );
        assert.deepEqual(
            [...resumedReuse.reusedReviewTypes].sort(),
            [],
            JSON.stringify(resumedReuse.reuseDiagnostics)
        );
        assert.deepEqual(
            [...resumedReuse.launchRequiredReviewTypes].sort(),
            ['code', 'refactor', 'security']
        );
        const codeReuseReason = resumedReuse.reuseDiagnostics?.find(line => line.startsWith('code: ReviewReuseReason:')) || '';
        assert.match(codeReuseReason, /invalidated 'code'.*FULL review is required/su);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

});

describe('cli/commands/gates – review-cycle remediation reuse policy', {
    skip: process.env[REMEDIATION_PART_ENV] !== 'reuse-policy'
}, () => {
    it('restarts only security evidence after losing reviewer identity before transport selection', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-security-correction-lost-identity';
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        writeWorkflowConfig(repoRoot, 'parallel_all');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'lost-reviewer-identity');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');
        const changedFiles = ['src/app.ts', 'tests/app.test.ts'];
        runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Recover the security reviewer identity',
            plannedChangedFiles: changedFiles });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        fs.writeFileSync(path.join(repoRoot, 'src/app.ts'), 'export const value = 1;\n');
        fs.writeFileSync(path.join(repoRoot, 'tests/app.test.ts'), 'it("checks the app", () => {});\n');
        const preflightPath = runExplicitPreflight(repoRoot, taskId, 'Recover the security reviewer identity', changedFiles);
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        seedBaselineCompileGatePass({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath });
        const reviewsRoot = getReviewsRoot(repoRoot);
        for (const lane of ['code', 'test', 'refactor']) {
            writeReceiptBackedReviewArtifact(repoRoot, taskId, lane, `${lane.toUpperCase()} REVIEW PASSED`, undefined,
                { authenticatedNavigatorLaunch: true, skipReceipt: true,
                    caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) });
            const passedLaunch = JSON.parse(fs.readFileSync(path.join(getOrchestratorRoot(repoRoot),
                'runtime/tmp/reviews', taskId, lane, 'reviewer-launch.json'), 'utf8'));
            const passedOutputPath = path.resolve(repoRoot, passedLaunch.review_output_path);
            fs.copyFileSync(path.join(reviewsRoot, `${taskId}-${lane}.md`), passedOutputPath);
            await handleRecordReviewResult([
                '--task-id', taskId, '--review-type', lane, '--preflight-path', preflightPath,
                '--review-context-path', path.join(reviewsRoot, `${taskId}-${lane}-review-context.json`),
                '--review-output-path', passedOutputPath, '--reviewer-execution-mode', 'delegated_subagent',
                '--reviewer-identity', passedLaunch.reviewer_identity, '--repo-root', repoRoot
            ]);
        }
        // A rejected report has invocation provenance but creates no REVIEW_RECORDED or remediation baseline.
        writeReceiptBackedReviewArtifact(repoRoot, taskId, 'security', 'SECURITY REVIEW PASSED', undefined,
            { authenticatedNavigatorLaunch: true, skipReceipt: true,
                caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) });
        const contextPath = path.join(reviewsRoot, `${taskId}-security-review-context.json`);
        const artifactPath = path.join(reviewsRoot, `${taskId}-security.md`);
        const launchPath = path.join(getOrchestratorRoot(repoRoot), 'runtime/tmp/reviews', taskId, 'security/reviewer-launch.json');
        const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as {
            review_output_path: string; reviewer_identity: string; launch_completed_at_utc: string; provider_invocation_id: string;
        };
        const outputPath = path.resolve(repoRoot, launch.review_output_path);
        const rejectedOutput = JSON.stringify({ ...JSON.parse(fs.readFileSync(artifactPath, 'utf8')), unexpected: true });
        fs.writeFileSync(outputPath, rejectedOutput);
        const completedAt = new Date(launch.launch_completed_at_utc);
        fs.utimesSync(outputPath, completedAt, completedAt);
        await assert.rejects(() => handleRecordReviewResult([
            '--task-id', taskId, '--review-type', 'security', '--preflight-path', preflightPath,
            '--review-context-path', contextPath, '--review-output-path', outputPath,
            '--reviewer-execution-mode', 'delegated_subagent', '--reviewer-identity', launch.reviewer_identity,
            '--repo-root', repoRoot
        ]), /unknown field 'unexpected'/u);
        const correctionPath = getReviewOutputCorrectionArtifactPath(artifactPath);
        const rejectedCorrection = JSON.parse(fs.readFileSync(correctionPath, 'utf8')) as ReviewOutputCorrectionArtifact;
        // Seed the persisted interruption boundary before non-live transport selection, as in the navigator fixtures.
        // Native non-live rejection immediately records a stateless fallback; this recovery state predates that step.
        const pendingCorrection = buildReviewOutputCorrectionArtifact({
            taskId, reviewType: 'security', rejectedOutputPath: rejectedCorrection.binding.original_output_path,
            rejectedOutputSha256: rejectedCorrection.binding.original_output_sha256,
            reviewContextPath: contextPath, reviewContextSha256: fileSha256(contextPath)!,
            reviewTreeStateSha256: rejectedCorrection.binding.review_tree_state_sha256,
            reviewerIdentity: launch.reviewer_identity, reviewerAttemptId: rejectedCorrection.binding.reviewer_attempt_id,
            reviewerInvocationEventSha256: rejectedCorrection.binding.reviewer_invocation_event_sha256,
            validationArtifactPath: rejectedCorrection.binding.validation_artifact_path,
            validationArtifactSha256: rejectedCorrection.binding.validation_artifact_sha256,
            violations: ["report contains unknown field 'unexpected'"],
            capabilities: { live_reviewer_continuation: false, api_conversation_continuation: true, correction_only_invocation: false },
            providerId: 'Codex', providerInvocationId: launch.provider_invocation_id, sessionAvailability: 'pending'
        });
        const persistedCorrection = persistReviewOutputCorrection({ repoRoot, reviewArtifactPath: artifactPath,
            rawOutput: rejectedOutput, artifact: pendingCorrection });
        appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'REVIEW_OUTPUT_CORRECTION_REQUIRED', 'INFO',
            'Persisted pre-transport correction recovery fixture.', { task_id: taskId, review_type: 'security',
                correction_artifact_path: persistedCorrection.artifactPath,
                correction_package_sha256: fileSha256(persistedCorrection.artifactPath) }, { actor: 'orchestrator' });
        // Any provider: the calling agent asks its own reviewer to correct the report, with a FULL rerun fallback.
        const transportRoute = resolveNextStepAfterEffects(taskId, repoRoot);
        assert.equal(transportRoute.next_gate, 'record-review-result', transportRoute.reason);
        assert.match(transportRoute.reason, /Ask your reviewer to correct its report/u);
        assert.match(transportRoute.commands[1]?.command || '', /--review-type "security".*--review-evidence-only/u);
        const correction = persistedCorrection.artifact;
        const rejectedPath = path.resolve(repoRoot, correction.binding.original_output_path);
        const auditBytes = fs.readFileSync(rejectedPath);
        const correctionBytes = fs.readFileSync(correctionPath);
        fs.unlinkSync(launchPath);
        const route = resolveNextStepAfterEffects(taskId, repoRoot);
        assert.equal(route.next_gate, 'restart-review-cycle', route.reason);
        // A lost launch record cannot bind a correction: only this review reruns FULL.
        assert.match(route.title, /fresh full 'security' reviewer/u);
        assert.match(route.commands[0].command, /--review-type "security".*--review-evidence-only/u);
        const preservedPaths = [preflightPath, path.join(reviewsRoot, `${taskId}-compile-gate.json`),
            ...['code', 'test', 'refactor'].map(lane => path.join(reviewsRoot, `${taskId}-${lane}-receipt.json`))];
        const preservedBytes = preservedPaths.map(file => fs.readFileSync(file));
        const eventsBeforeRestart = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(eventsBeforeRestart.some(event => event.event_type === 'REVIEW_RECORDED'
            && (event.details as Record<string, unknown>)?.review_type === 'security'), false);
        assert.equal(fs.existsSync(path.join(reviewsRoot, `${taskId}-security-remediation-baseline.json`)), false);
        // Execute the navigator's restart through the real CLI handler as printed.
        const argv = splitCommandLine(route.commands[0].command);
        // Printed paths are relative to the fixture workspace, while the test process runs in the source checkout.
        argv[argv.indexOf('--repo-root') + 1] = repoRoot;
        await handleRestartReviewCycle(argv.slice(argv.indexOf('restart-review-cycle') + 1));
        const remediation = JSON.parse(fs.readFileSync(path.join(reviewsRoot, `${taskId}-review-remediation-cycle.json`), 'utf8'));
        assert.deepEqual(remediation.authoritative_review_decision.invalidated_review_types, ['security']);
        assert.deepEqual([...remediation.authoritative_review_decision.preserved_review_types].sort(), ['code', 'refactor', 'test']);
        assert.deepEqual(remediation.review_reuse.launch_required_review_types, ['security']);
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).filter(event => event.event_type === 'COMPILE_GATE_PASSED').length,
            eventsBeforeRestart.filter(event => event.event_type === 'COMPILE_GATE_PASSED').length);
        for (let index = 0; index < preservedPaths.length; index += 1) {
            assert.deepEqual(fs.readFileSync(preservedPaths[index]), preservedBytes[index]);
        }
        assert.deepEqual(fs.readFileSync(rejectedPath), auditBytes);
        assert.deepEqual(fs.readFileSync(correctionPath), correctionBytes);
        for (const lane of ['code', 'test', 'refactor', 'security']) {
            prepareScopedDiffFixture(repoRoot, preflightPath, lane);
            const rebuilt = await runBuildReviewContextCommand({ repoRoot, reviewType: lane, depth: 3, preflightPath,
                outputPath: path.join(reviewsRoot, `${taskId}-${lane}-review-context.json`) });
            const passRetained = rebuilt.reusedReviewEvidence
                || rebuilt.outputLines.includes('CurrentPassReviewEvidence: True');
            assert.equal(passRetained, lane !== 'security', rebuilt.outputLines.join('\n'));
        }
        const nextLaunch = resolveNextStepAfterEffects(taskId, repoRoot);
        assert.equal(nextLaunch.review.next_review_type, 'security', nextLaunch.reason);
        assert.match(nextLaunch.commands[0].command, /--review-type "security"/u);
        for (let index = 2; index < preservedPaths.length; index += 1) {
            assert.deepEqual(fs.readFileSync(preservedPaths[index]), preservedBytes[index], 'passed receipt remains intact after reuse');
        }
        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('review-evidence-only restart ignores an unchanged dirty-workspace baseline file', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-review-evidence-only-dirty-baseline';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'review-evidence-only-dirty-baseline'
        );
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'user-change.test.ts'), 'it("belongs to the user", () => {});\n', 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart only invalid delegated review evidence with an unchanged dirty baseline',
            plannedChangedFiles: ['src/app.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart only invalid delegated review evidence with an unchanged dirty baseline',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            reviewEvidenceOnly: true,
            reviewType: 'code',
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /DetectionSource: review_evidence_only/u);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.equal(remediationArtifact.status, 'PASSED');
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).previous_changed_files,
            ['src/app.ts']
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('review-evidence-only restart compares resumed task scope after symmetric dirty-baseline exclusion', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-review-evidence-only-resumed-dirty-scope';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'review-evidence-only-resumed-dirty-scope'
        );
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const resumedValue = 1;\n', 'utf8');
        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Resume invalid delegated review evidence with task scope already present in the dirty baseline',
            plannedChangedFiles: ['src/app.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Resume invalid delegated review evidence with task scope already present in the dirty baseline',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            reviewEvidenceOnly: true,
            reviewType: 'code',
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /DetectionSource: review_evidence_only/u);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('schedules every graph-invalidated descendant after evidence-only reviewer failure', () => {
        const dependencyGraph = compileReviewDependencyGraph({
            catalogLaneIds: ['code', 'architecture-boundary', 'test'],
            activeLaneIds: ['code', 'architecture-boundary', 'test'],
            requiredReviewIds: ['code', 'architecture-boundary', 'test'],
            mode: 'parallel_all',
            declaration: {
                preparation_order: ['code', 'architecture-boundary', 'test'],
                dependencies: {
                    'architecture-boundary': ['code'],
                    test: ['architecture-boundary']
                }
            }
        });
        const classification = classifyReviewRemediationFix(
            {
                status: 'OK',
                previousChangedFiles: ['src/app.ts'],
                currentChangedFiles: [],
                expandedFiles: [],
                expandedNonTestFiles: [],
                allowedTestOnlyExpansionFiles: []
            },
            ['code', 'architecture-boundary', 'test'],
            ['(^|/)tests?/'],
            undefined,
            {
                reviewEvidenceOnly: true,
                remediationReviewType: 'code',
                reviewDependencyGraph: dependencyGraph
            }
        );

        assert.deepEqual(classification.invalidated_review_types, ['code', 'architecture-boundary', 'test']);
        assert.deepEqual(buildReviewEvidenceOnlyRestartPlan(
            classification.invalidated_review_types,
            'code'
        ), {
            launchRequiredReviewTypes: ['code', 'architecture-boundary', 'test'],
            pendingReviewTypes: ['code', 'architecture-boundary', 'test'],
            pendingReason: "failed delegated reviewer evidence repeats 'code' and the reviews that depend on it in the declared review graph ('architecture-boundary', 'test')",
            nextStep: 'Rerun next-step to materialize preserved review evidence and prepare fresh reviewer launches for invalidated lanes: code, architecture-boundary, test.'
        });
    });

    it('restart-review-cycle preserves upstream lanes when failed test remediation edits an existing test file', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-902-existing-test-remediation-reuse';
        const sourceFile = 'src/api/orders.ts';
        const performanceFile = 'perf/review-routing.ts';
        const testFile = 'tests/node/gates/quality-checklist/quality-checklist.test.ts';
        const changedFiles = [sourceFile, performanceFile, testFile];
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'existing-test-remediation-reuse');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle after failed test review edits existing test coverage only',
            plannedChangedFiles: changedFiles
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.mkdirSync(path.join(repoRoot, 'src', 'api'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, sourceFile), 'export const orderStatus = "draft";\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'perf'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, performanceFile), 'export const routingBudgetMs = 25;\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, testFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, testFile), 'it("keeps review routing covered", () => {});\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle after failed test review edits existing test coverage only',
            changedFiles
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        for (const reviewType of ['api', 'code', 'performance', 'refactor', 'security']) {
            seedReusableReviewEvidence(
                repoRoot,
                taskId,
                reviewType,
                `${reviewType.toUpperCase()} REVIEW PASSED`,
                preflightPath,
                path.join(getReviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`),
                `agent:${reviewType}-reviewer`,
                { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
            );
        }

        await recordFailedTestRemediationFixture(repoRoot, taskId, preflightPath, testFile);

        fs.writeFileSync(
            path.join(repoRoot, testFile),
            'it("keeps review routing covered", () => { assert.equal(1, 1); });\n',
            'utf8'
        );

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            reviewType: 'test',
            commandsPath,
            outputFiltersPath,
            changedFiles,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const resumedReuse = await resumeReviewReuseAfterChecklist(
            repoRoot,
            taskId,
            preflightPath,
            ['code', 'security', 'refactor', 'api', 'performance'],
            true,
            true
        );

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const classification = remediationArtifact.remediation_fix_classification as Record<string, unknown>;
        const authoritativeDecision = remediationArtifact.authoritative_review_decision as Record<string, unknown>;
        const authoritativeLaneDecisions = authoritativeDecision.lane_decisions as Array<Record<string, unknown>>;
        const authoritativeLaneByType = new Map(
            authoritativeLaneDecisions.map((lane) => [String(lane.review_type), lane])
        );
        const evidence = classification.evidence as Record<string, unknown>;
        const expectedPreservedReviews = ['api', 'code', 'performance', 'refactor', 'security'];
        assert.equal(classification.category, 'runtime_behavior');
        assert.equal(classification.scope_category, 'previous_scope_only');
        assert.deepEqual(evidence.semantic_changed_files, [...changedFiles].sort());
        assert.equal(evidence.semantic_scope_source, 'current_changed_files');
        assert.equal(authoritativeDecision.status, 'READY');
        assert.match(restartResult.outputLines.join('\n'),
            /RemediationFixClassification: leaf_test; invalidated_review_types=security, test; preserved_review_types=/u);
        // Every kept review passed before the restart, so none is reported as not run.
        assert.doesNotMatch(restartResult.outputLines.join('\n'), /not_run_yet_review_types=/u);
        assert.equal(authoritativeDecision.classification_source, 'delta');
        assert.deepEqual(authoritativeDecision.invalidated_review_types, ['security', 'test']);
        assert.equal(authoritativeLaneByType.get('security')?.mode, 'FULL');
        assert.equal(authoritativeLaneByType.get('test')?.mode, 'FULL');
        assert.equal(authoritativeLaneByType.get('test')?.reuse_eligible, false);
        assert.ok(expectedPreservedReviews.filter((reviewType) => reviewType !== 'security').every((reviewType) => (
            authoritativeLaneByType.get(reviewType)?.reuse_eligible === true
        )));
        assert.match(String(authoritativeDecision.decision_sha256), /^[0-9a-f]{64}$/u);
        const timelineEvents = readTaskTimelineEvents(repoRoot, taskId);
        const restartEventIndex = findLastTimelineEventIndex(
            timelineEvents,
            (event) => event.event_type === 'REVIEW_CYCLE_RESTARTED'
        );
        const restartEvent = timelineEvents[restartEventIndex];
        assert.equal(
            ((restartEvent?.details as Record<string, unknown>)
                ?.authoritative_review_decision as Record<string, unknown>)?.decision_sha256,
            authoritativeDecision.decision_sha256
        );
        assert.deepEqual(
            [...resumedReuse.reusedReviewTypes].sort(),
            expectedPreservedReviews.filter(reviewType => reviewType !== 'security'),
            restartResult.outputLines.join('\n')
        );
        assert.deepEqual(resumedReuse.launchRequiredReviewTypes, ['security']);

        const codeReviewContextPath = path.join(
            getReviewsRoot(repoRoot),
            `${taskId}-code-review-context.json`
        );
        const countFreshCodeReviews = () => readTaskTimelineEvents(repoRoot, taskId).filter(event =>
            event.event_type === 'REVIEW_RECORDED' && (event.details as Record<string, unknown> | undefined)?.review_type === 'code'
            && (event.details as Record<string, unknown> | undefined)?.reused_existing_review !== true).length;
        const freshCodeReviewsBeforeEvidenceRestart = countFreshCodeReviews();
        const evidenceRestart = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            reviewEvidenceOnly: true,
            reviewType: 'test',
            emitMetrics: false
        });
        assert.equal(evidenceRestart.exitCode, 0, evidenceRestart.outputLines.join('\n'));
        assert.match(evidenceRestart.outputLines.join('\n'), /DetectionSource: review_evidence_only/u);
        // The kept code review is itself a reused receipt. The navigator offers its context build once.
        const navigatorBeforeCodeReuse = resolveNextStepAfterEffects(taskId, repoRoot);
        assert.equal(navigatorBeforeCodeReuse.next_gate, 'build-review-context', navigatorBeforeCodeReuse.reason);
        assert.match(navigatorBeforeCodeReuse.commands[0].command, /--review-type "?code"?/u, navigatorBeforeCodeReuse.reason);

        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        const codeRebuildAfterEvidenceRestart = await runBuildReviewContextCommand({
            repoRoot,
            reviewType: 'code',
            depth: 3,
            preflightPath,
            outputPath: codeReviewContextPath
        });
        const codeRebuildOutput = codeRebuildAfterEvidenceRestart.outputLines.join('\n');
        assert.equal(codeRebuildAfterEvidenceRestart.reusedReviewEvidence, true, codeRebuildOutput);
        assert.ok(
            codeRebuildAfterEvidenceRestart.outputLines.includes('ReviewReuseEvidence: REUSED'),
            codeRebuildOutput
        );
        assert.ok(
            codeRebuildAfterEvidenceRestart.outputLines.includes('ReviewReuseDecision: accepted'),
            codeRebuildOutput
        );
        const codeReceipt = JSON.parse(fs.readFileSync(path.join(
            getReviewsRoot(repoRoot), `${taskId}-code-receipt.json`), 'utf8')) as Record<string, unknown>;
        assert.equal(codeReceipt.reused_existing_review, true);
        assert.equal(countFreshCodeReviews(), freshCodeReviewsBeforeEvidenceRestart,
            'test evidence restart must keep the passed code review without a fresh reviewer');
        // After that build the navigator accepts the kept review and moves on instead of offering the same build again.
        const navigatorAfterCodeReuse = resolveNextStepAfterEffects(taskId, repoRoot);
        const navigatorAfterCodeReuseText = [navigatorAfterCodeReuse.reason,
            ...navigatorAfterCodeReuse.commands.map(entry => entry.command)].join('\n');
        assert.doesNotMatch(navigatorAfterCodeReuseText,
            /--review-type "?code"?|review_execution_(?:contract|full_scope|complete_scope_lineage)_sha256/u,
            navigatorAfterCodeReuseText);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('materializes preserved modern FULL authority before admitting a dependent reviewer', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-911-preserved-full-native';
        try {
            seedRemediationRepoBase(repoRoot);
            writeReviewCapabilitiesConfig(repoRoot);
            const pathsPath = path.join(getOrchestratorRoot(repoRoot), 'live', 'config', 'paths.json');
            const pathsConfig = JSON.parse(fs.readFileSync(pathsPath, 'utf8')) as { triggers: Record<string, string[]> };
            pathsConfig.triggers.security = [];
            pathsConfig.triggers.refactor = [];
            fs.writeFileSync(pathsPath, JSON.stringify(pathsConfig) + '\n');
            writeWorkflowConfig(repoRoot, 'strict_sequential');
            const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'preserved-full-native');
            initializeGitRepo(repoRoot);
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced');
            seedInitAnswers(repoRoot, 'Codex');
            runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Update displayed total' });
            loadTaskEntryRulePack(repoRoot, taskId);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            const changedFiles = ['src/app.ts', 'tests/app.test.ts'];
            fs.writeFileSync(path.join(repoRoot, changedFiles[0]), 'export const value = 2;\n');
            fs.mkdirSync(path.dirname(path.join(repoRoot, changedFiles[1])), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, changedFiles[1]), 'it("covers value", () => {});\n');
            const preflightPath = runExplicitPreflight(repoRoot, taskId, 'Update displayed total', changedFiles);
            seedQualityChecklistIfRequired(repoRoot, taskId);
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            const compiled = await seedBaselineCompileGatePass({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false });
            assert.equal(compiled.exitCode, 0, compiled.outputLines.join('\n'));
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as { required_reviews: Record<string, boolean> };
            const classification = { source: 'runtime_fix' as const, classification: {
                category: 'production', reason: 'Original runtime fix needs a complete code inspection.',
                blocked_before_reuse: false, invalidated_review_types: ['code']
            } };
            const preflightSha256 = fileSha256(preflightPath)!;
            const originDecision = bindAuthoritativeRemediationDecisionToPreflight(resolveAuthoritativeReviewRemediationDecision({
                taskId, currentReviewType: 'code', classification,
                requiredReviews: preflight.required_reviews, reviewExecutionPolicyMode: 'strict_sequential'
            }), preflightSha256);
            const compilePath = path.join(getReviewsRoot(repoRoot), `${taskId}-compile-gate.json`);
            appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Authenticated FULL origin fixture.', {
                task_id: taskId, event_type: 'REVIEW_CYCLE_RESTARTED', status: 'PASSED', preflight_sha256: preflightSha256,
                compile_evidence_path: compilePath, compile_evidence_sha256: fileSha256(compilePath),
                authoritative_review_decision: originDecision, authoritative_review_classification: classification
            });
            const execution = buildAuthenticatedRemediationReviewExecution({
                taskId, reviewType: 'code', preflightSha256, fullReviewScope: changedFiles,
                authoritativeDecision: originDecision, authoritativeClassification: classification,
                persistedDecisionSha256: originDecision.decision_sha256
            });
            writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED', undefined, {
                reviewExecutionContract: execution.contract, reviewExecutionValidationAuthority: execution.validationAuthority,
                caseResolutions: {}
            });
            const reviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`);
            const receiptPath = path.join(getReviewsRoot(repoRoot), `${taskId}-code-receipt.json`);
            const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
            assert.equal(receipt.review_output_format, 'findings_json');
            const contextSha256 = fileSha256(reviewContextPath);
            const receiptSha256 = fileSha256(receiptPath);
            const authorityOptions = { reviewsRoot: getReviewsRoot(repoRoot), taskId, reviewType: 'code', preflightPath,
                preflightSha256, fullReviewScope: changedFiles, reviewExecution: execution.contract, reviewContextPath, receiptPath };
            for (let cycle = 0; cycle < 2; cycle += 1) {
                const restarted = await runRestartReviewCycleCommand({ repoRoot, taskId, preflightPath,
                    commandsPath, outputFiltersPath, reviewEvidenceOnly: true, reviewType: 'test', emitMetrics: false });
                assert.equal(restarted.exitCode, 0, restarted.outputLines.join('\n'));
                assert.equal(resolvePersistedRemediationReviewExecutionAuthority(authorityOptions), null,
                    'a new restart must not inherit an earlier carry-forward attestation');
                const prepared = await runBuildReviewContextCommand({ repoRoot, reviewType: 'code', depth: 2, preflightPath, outputPath: reviewContextPath });
                assert.ok(prepared.acceptedReviewEvidenceKind, prepared.outputLines.join('\n'));
                assert.ok(resolvePersistedRemediationReviewExecutionAuthority(authorityOptions),
                    'default readers must accept the newly materialized carry-forward attestation');
                assert.equal(fileSha256(reviewContextPath), contextSha256);
                assert.equal(fileSha256(receiptPath), receiptSha256);
                const dependent = await runBuildReviewContextCommand({ repoRoot, reviewType: 'test', depth: 2, preflightPath });
                assert.ok(dependent.outputPath, dependent.outputLines.join('\n'));
            }
            const validation = receipt.review_findings_validation as { artifact_path: string };
            const validationBytes = fs.readFileSync(validation.artifact_path);
            fs.unlinkSync(validation.artifact_path);
            assert.equal(resolvePersistedRemediationReviewExecutionAuthority(authorityOptions), null);
            assert.equal(tryAcceptCurrentPassReviewEvidence({ repoRoot, taskId, reviewType: 'code', preflightPath,
                preflightPayload: preflight, reviewContextPath }).accepted, false);
            fs.writeFileSync(validation.artifact_path, validationBytes);
            const disposition = receipt.review_findings_disposition_artifact as { artifact_path: string };
            const dispositionBytes = fs.readFileSync(disposition.artifact_path);
            fs.unlinkSync(disposition.artifact_path);
            assert.equal(resolvePersistedRemediationReviewExecutionAuthority(authorityOptions), null);
            fs.writeFileSync(disposition.artifact_path, dispositionBytes);
            appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'REVIEW_RECORDED', 'FAIL', 'Conflicting newer review fixture.', { review_type: 'code' }, { actor: 'gate' });
            assert.equal(resolvePersistedRemediationReviewExecutionAuthority({ ...authorityOptions, acceptPreservedOriginReuse: true }), null);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('preserves upstream findings receipts for mixed leaf and added-test remediation', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-913-mixed-test-coverage';
        try {
            seedRemediationRepoBase(repoRoot);
            writeReviewCapabilitiesConfig(repoRoot);
            const configRoot = path.join(getOrchestratorRoot(repoRoot), 'live/config');
            const pathsPath = path.join(configRoot, 'paths.json');
            const paths = JSON.parse(fs.readFileSync(pathsPath, 'utf8')) as { triggers: Record<string, string[]> };
            paths.triggers.security = ['^src/security/'];
            paths.triggers.refactor = [];
            fs.writeFileSync(pathsPath, JSON.stringify(paths) + '\n');
            const workflowPath = writeWorkflowConfig(repoRoot, 'strict_sequential');
            const workflow = JSON.parse(fs.readFileSync(workflowPath, 'utf8'));
            workflow.optional_quality_checks = { enabled: false };
            fs.writeFileSync(workflowPath, JSON.stringify(workflow, null, 2) + '\n');
            const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'mixed-test-coverage');
            initializeGitRepo(repoRoot);
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced');
            const queuePath = path.join(repoRoot, 'TASK.md');
            const queue = fs.readFileSync(queuePath, 'utf8');
            fs.writeFileSync(queuePath, queue.replace('| fixture |', '| Required reviews: code, db, security, test. |'));

            seedInitAnswers(repoRoot, 'Codex');
            runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Update customer total' });
            loadTaskEntryRulePack(repoRoot, taskId);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            const files = ['src/total.ts', 'db/totals.sql', 'tests/total.test.ts'];
            for (const file of files) {
                fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
                fs.writeFileSync(path.join(repoRoot, file), file.endsWith('.sql')
                    ? 'create table totals(id integer primary key);\n' : '// original task content\n');
            }
            const preflightPath = runExplicitPreflight(repoRoot, taskId, 'Update customer total', files);
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            const compiled = await seedBaselineCompileGatePass({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false });
            assert.equal(compiled.exitCode, 0, compiled.outputLines.join('\n'));
            const reviewsRoot = getReviewsRoot(repoRoot);
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
            for (const [lane, verdict] of [['code', 'REVIEW PASSED'], ['db', 'DB REVIEW PASSED'], ['security', 'SECURITY REVIEW PASSED']]) {
                assert.equal((preflight.required_reviews as Record<string, boolean>)[lane], true);
                seedReusableReviewEvidence(repoRoot, taskId, lane, verdict, preflightPath,
                    path.join(reviewsRoot, taskId + '-' + lane + '-review-context.json'), 'agent:' + lane + '-original');
            }
            writeReceiptBackedReviewArtifact(repoRoot, taskId, 'test', 'TEST REVIEW FAILED',
                ['The assertion in tests/total.test.ts:1 needs corrected and additional persistence coverage.'],
                { authenticatedNavigatorLaunch: true, skipReceipt: true, findingSeverity: 'high', findingEvidenceFile: files[2], caseResolutions: {} });
            const launchPath = path.join(getOrchestratorRoot(repoRoot), 'runtime/tmp/reviews', taskId, 'test/reviewer-launch.json');
            const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as { review_output_path: string };
            const outputPath = path.resolve(repoRoot, launch.review_output_path);
            fs.copyFileSync(path.join(reviewsRoot, taskId + '-test.md'), outputPath);
            await handleRecordReviewResult(['--task-id', taskId, '--review-type', 'test',
                '--preflight-path', preflightPath, '--review-context-path', path.join(reviewsRoot, taskId + '-test-review-context.json'),
                '--review-output-path', outputPath, '--reviewer-execution-mode', 'delegated_subagent',
                '--reviewer-identity', 'agent:test-reviewer', '--repo-root', repoRoot]);
            fs.appendFileSync(path.join(repoRoot, files[2]), '// corrected assertion\n');
            const added = 'tests/customer-integration.test.ts';
            fs.writeFileSync(path.join(repoRoot, added), '// additional persistence assertions\n');
            const restarted = await runRestartReviewCycleCommand({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath,
                changedFiles: [...files, added], reviewType: 'test', emitMetrics: false });
            assert.equal(restarted.exitCode, 0, restarted.outputLines.join('\n'));
            // Losing the restart's persisted classification snapshot makes every context build of this cycle fail the
            // same way, so the navigator offers a fresh coherent cycle instead of that build.
            const snapshots = new Map(fs.readdirSync(reviewsRoot)
                .filter(name => name.startsWith(taskId + '-review-classification-') && /-[a-f0-9]{64}\.json$/u.test(name))
                .map(name => [name, fs.readFileSync(path.join(reviewsRoot, name))] as const));
            assert.ok(snapshots.size > 0, 'The delta restart persisted its classification snapshot');
            for (const name of snapshots.keys()) fs.unlinkSync(path.join(reviewsRoot, name));
            try {
                const lost = resolveNextStepAfterEffects(taskId, repoRoot);
                assert.equal(lost.next_gate, 'restart-coherent-cycle', lost.reason);
                assert.match(lost.title, /^Restart the coherent cycle: the '\w+' review context cannot be built for this state\.$/u);
                assert.match(lost.reason, /build-review-context refuses the '\w+' lane: .*classification/isu);
                assert.match(lost.commands[0]?.command ?? '', /gate restart-coherent-cycle /u);
            } finally {
                for (const [name, bytes] of snapshots) fs.writeFileSync(path.join(reviewsRoot, name), bytes);
            }
            const resumed = { reusedReviewTypes: [] as string[], launchRequiredReviewTypes: [] as string[] };
            for (const lane of ['code', 'db', 'security']) {
                prepareScopedDiffFixture(repoRoot, preflightPath, lane);
                const reused = await runBuildReviewContextCommand({ repoRoot, reviewType: lane, depth: 2, preflightPath });
                assert.equal(reused.reusedReviewEvidence, true, lane + ': ' + reused.outputLines.join('\n'));
                resumed.reusedReviewTypes.push(lane);
            }
            const artifact = JSON.parse(fs.readFileSync(path.join(reviewsRoot, taskId + '-review-remediation-cycle.json'), 'utf8')) as {
                authoritative_review_decision: { classification_source: string; category: string; invalidated_review_types: string[]; preserved_review_types: string[] };
                review_reuse: { reused_review_types: string[]; launch_required_review_types: string[] }
            };
            assert.equal(artifact.authoritative_review_decision.classification_source, 'delta');
            assert.equal(artifact.authoritative_review_decision.category, 'leaf_test');
            assert.deepEqual(artifact.authoritative_review_decision.invalidated_review_types, ['test']);
            assert.deepEqual(artifact.authoritative_review_decision.preserved_review_types, ['code', 'db', 'security']);
            // One decision: the restart artifact and next-step name the same lanes.
            const restartArtifact = JSON.parse(fs.readFileSync(path.join(reviewsRoot, taskId + '-review-cycle-restart.json'), 'utf8')) as {
                invalidated_review_types?: string[]; details?: { invalidated_review_types?: string[] } };
            const restartLanes = restartArtifact.invalidated_review_types ?? restartArtifact.details?.invalidated_review_types;
            assert.deepEqual(restartLanes, artifact.authoritative_review_decision.invalidated_review_types);
            const afterRestart = resolveNextStepAfterEffects(taskId, repoRoot);
            assert.deepEqual(afterRestart.review.launchable_review_types, restartLanes, afterRestart.reason);
            for (const lane of ['code', 'db', 'security']) {
                assert.ok(resumed.reusedReviewTypes.includes(lane), JSON.stringify(resumed));
                assert.ok(!resumed.launchRequiredReviewTypes.includes(lane));
            }
        } catch (error) {
            const preserved = path.join(process.cwd(), 'runtime', 'mixed-test-failure-' + Date.now());
            for (const part of ['runtime/reviews', 'runtime/task-events', 'live/config']) {
                const source = path.join(getOrchestratorRoot(repoRoot), part);
                if (fs.existsSync(source)) fs.cpSync(source, path.join(preserved, part), { recursive: true });
            }
            throw error;
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('reuses the reviews between re-opened lanes in strict order after a shared test helper fix', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-914-shared-helper-strict-order';
        try {
            seedRemediationRepoBase(repoRoot);
            writeReviewCapabilitiesConfig(repoRoot);
            const configRoot = path.join(getOrchestratorRoot(repoRoot), 'live/config');
            const pathsPath = path.join(configRoot, 'paths.json');
            const paths = JSON.parse(fs.readFileSync(pathsPath, 'utf8')) as { triggers: Record<string, string[]> };
            paths.triggers.security = ['^src/security/'];
            paths.triggers.refactor = [];
            fs.writeFileSync(pathsPath, JSON.stringify(paths) + '\n');
            const workflowPath = writeWorkflowConfig(repoRoot, 'strict_sequential');
            const workflow = JSON.parse(fs.readFileSync(workflowPath, 'utf8'));
            workflow.optional_quality_checks = { enabled: false };
            fs.writeFileSync(workflowPath, JSON.stringify(workflow, null, 2) + '\n');
            const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'shared-helper-order');
            initializeGitRepo(repoRoot);
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced');
            const queuePath = path.join(repoRoot, 'TASK.md');
            const queue = fs.readFileSync(queuePath, 'utf8');
            fs.writeFileSync(queuePath, queue.replace('| fixture |', '| Required reviews: code, db, security, test. |'));

            seedInitAnswers(repoRoot, 'Codex');
            runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Update customer total' });
            loadTaskEntryRulePack(repoRoot, taskId);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            const files = ['src/total.ts', 'db/totals.sql', 'tests/helpers/render.ts'];
            for (const file of files) {
                fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
                fs.writeFileSync(path.join(repoRoot, file), file.endsWith('.sql')
                    ? 'create table totals(id integer primary key);\n' : '// original task content\n');
            }
            const preflightPath = runExplicitPreflight(repoRoot, taskId, 'Update customer total', files);
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            const compiled = await seedBaselineCompileGatePass({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false });
            assert.equal(compiled.exitCode, 0, compiled.outputLines.join('\n'));
            const reviewsRoot = getReviewsRoot(repoRoot);
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
            for (const [lane, verdict] of [['code', 'REVIEW PASSED'], ['db', 'DB REVIEW PASSED'], ['security', 'SECURITY REVIEW PASSED']]) {
                assert.equal((preflight.required_reviews as Record<string, boolean>)[lane], true);
                seedReusableReviewEvidence(repoRoot, taskId, lane, verdict, preflightPath,
                    path.join(reviewsRoot, taskId + '-' + lane + '-review-context.json'), 'agent:' + lane + '-original');
            }
            writeReceiptBackedReviewArtifact(repoRoot, taskId, 'test', 'TEST REVIEW FAILED',
                ['The helper in tests/helpers/render.ts:1 hides a failed assertion.'],
                { authenticatedNavigatorLaunch: true, skipReceipt: true, findingSeverity: 'high', findingEvidenceFile: files[2], caseResolutions: {} });
            const launchPath = path.join(getOrchestratorRoot(repoRoot), 'runtime/tmp/reviews', taskId, 'test/reviewer-launch.json');
            const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as { review_output_path: string };
            const outputPath = path.resolve(repoRoot, launch.review_output_path);
            fs.copyFileSync(path.join(reviewsRoot, taskId + '-test.md'), outputPath);
            await handleRecordReviewResult(['--task-id', taskId, '--review-type', 'test',
                '--preflight-path', preflightPath, '--review-context-path', path.join(reviewsRoot, taskId + '-test-review-context.json'),
                '--review-output-path', outputPath, '--reviewer-execution-mode', 'delegated_subagent',
                '--reviewer-identity', 'agent:test-reviewer', '--repo-root', repoRoot]);
            fs.appendFileSync(path.join(repoRoot, files[2]), '// corrected helper\n');
            const restarted = await runRestartReviewCycleCommand({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath,
                changedFiles: files, reviewType: 'test', emitMetrics: false });
            assert.equal(restarted.exitCode, 0, restarted.outputLines.join('\n'));
            const artifact = JSON.parse(fs.readFileSync(path.join(reviewsRoot, taskId + '-review-remediation-cycle.json'), 'utf8')) as {
                authoritative_review_decision: { category: string; invalidated_review_types: string[]; preserved_review_types: string[] };
            };
            assert.equal(artifact.authoritative_review_decision.category, 'shared_test_helper_or_harness');
            assert.deepEqual(artifact.authoritative_review_decision.invalidated_review_types, ['test']);
            assert.deepEqual(artifact.authoritative_review_decision.preserved_review_types, ['code', 'db', 'security']);

            for (const lane of ['code', 'db', 'security']) {
                prepareScopedDiffFixture(repoRoot, preflightPath, lane);
                const reused = await runBuildReviewContextCommand({ repoRoot, reviewType: lane, depth: 2, preflightPath });
                assert.equal(reused.reusedReviewEvidence, true, lane + ': ' + reused.outputLines.join('\n'));
            }
            const dependent = await runBuildReviewContextCommand({ repoRoot, reviewType: 'test', depth: 2, preflightPath });
            assert.ok(dependent.outputPath, dependent.outputLines.join('\n'));
            const graph = resolveCompiledReviewDependencyGraphFromPreflight(
                JSON.parse(fs.readFileSync(preflightPath, 'utf8')), 'strict_sequential'
            );
            assert.equal(graph?.source, 'compatibility_mode');
            const timeline = readTaskTimelineEvents(repoRoot, taskId).map((event, sequence) => ({ ...event, sequence }));
            assert.deepEqual(getReviewDependencyTimelineOrderViolations(
                graph!, timeline as unknown as Parameters<typeof getReviewDependencyTimelineOrderViolations>[1]
            ), []);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('reuses a scoped DB PASS after an unrelated existing test edit', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-912-scoped-db-leaf';
        try {
            seedRemediationRepoBase(repoRoot);
            writeReviewCapabilitiesConfig(repoRoot);
            const configRoot = path.join(getOrchestratorRoot(repoRoot), 'live', 'config');
            const pathsPath = path.join(configRoot, 'paths.json');
            const config = JSON.parse(fs.readFileSync(pathsPath, 'utf8')) as { triggers: Record<string, string[]> };
            config.triggers.security = [];
            config.triggers.refactor = [];
            fs.writeFileSync(pathsPath, JSON.stringify(config) + '\n');
            fs.writeFileSync(path.join(configRoot, 'token-economy.json'), JSON.stringify({
                enabled: true, enabled_depths: [1, 2, 3], scoped_diffs: true,
                strip_examples: true, strip_code_blocks: true, compact_reviewer_output: true
            }) + '\n');
            writeWorkflowConfig(repoRoot, 'strict_sequential');
            const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'scoped-db-leaf');
            initializeGitRepo(repoRoot);
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced');
            seedInitAnswers(repoRoot, 'Codex');
            runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Update order totals' });
            loadTaskEntryRulePack(repoRoot, taskId);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            const files = ['src/total.ts', 'db/totals.sql', 'tests/FlywayMigrationTest.java', 'tests/total.test.ts'];
            for (const file of files) {
                fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
                fs.writeFileSync(path.join(repoRoot, file), file.endsWith('.sql')
                    ? 'create table totals(id integer primary key);\n' : '// original task content\n');
            }
            const preflightPath = runExplicitPreflight(repoRoot, taskId, 'Update order totals', files);
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
            const compiled = await seedBaselineCompileGatePass({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false });
            assert.equal(compiled.exitCode, 0, compiled.outputLines.join('\n'));
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as { required_reviews: Record<string, boolean> };
            assert.equal(preflight.required_reviews.db, true);
            assert.equal(preflight.required_reviews.security, false);
            for (const [lane, verdict] of [['code', 'REVIEW PASSED'], ['db', 'DB REVIEW PASSED']]) {
                seedReusableReviewEvidence(repoRoot, taskId, lane, verdict, preflightPath,
                    path.join(getReviewsRoot(repoRoot), `${taskId}-${lane}-review-context.json`), `agent:${lane}-original`);
            }
            const scoped = JSON.parse(fs.readFileSync(path.join(getReviewsRoot(repoRoot), `${taskId}-db-scoped.json`), 'utf8')) as Record<string, unknown>;
            assert.equal(scoped.fallback_to_full_diff, false);
            await recordFailedTestRemediationFixture(repoRoot, taskId, preflightPath, 'tests/total.test.ts', false);
            fs.appendFileSync(path.join(repoRoot, 'tests/total.test.ts'), '// one corrected assertion\n');
            const restarted = await runRestartReviewCycleCommand({ repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath,
                changedFiles: files, reviewType: 'test', emitMetrics: false });
            assert.equal(restarted.exitCode, 0, restarted.outputLines.join('\n'));
            const artifact = JSON.parse(fs.readFileSync(path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`), 'utf8')) as {
                review_reuse: { reused_review_types: string[]; launch_required_review_types: string[] }
            };
            assert.ok(artifact.review_reuse.reused_review_types.includes('db'), restarted.outputLines.join('\n'));
            assert.ok(!artifact.review_reuse.launch_required_review_types.includes('db'));
            const events = readTaskTimelineEvents(repoRoot, taskId);
            const lastCompile = events.reduce((last, event, index) => event.event_type === 'COMPILE_GATE_PASSED' ? index : last, -1);
            assert.ok(events.some((event, index) => index > lastCompile && event.event_type === 'REVIEW_RECORDED'
                && (event.details as Record<string, unknown>)?.review_type === 'db'
                && (event.details as Record<string, unknown>)?.reused_existing_review === true));
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('restart-review-cycle preserves unaffected supported lanes and repeats matched security after test remediation', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-910-all-supported-lanes-test-remediation';
        const sourceFile = 'src/app.ts';
        const dbFile = 'db/schema.sql';
        const infraFile = 'scripts/deploy.ps1';
        const dependencyFile = 'package.json';
        const testFile = 'tests/app.test.ts';
        const changedFiles = [sourceFile, dbFile, infraFile, dependencyFile, testFile];
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot, { infra: true });
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'all-supported-lanes-test-remediation');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle preserves every supported code-dependent lane after test-only remediation',
            plannedChangedFiles: changedFiles
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, sourceFile), 'export const value = 1;\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, dbFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, dbFile), 'create table orders(id integer primary key);\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, infraFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, infraFile), 'Write-Output "deploy"\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, dependencyFile), JSON.stringify({ dependencies: { leftpad: '1.0.0' } }, null, 2) + '\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, testFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, testFile), 'it("keeps the baseline path covered", () => {});\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle preserves every supported code-dependent lane after test-only remediation',
            changedFiles
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.equal((preflight.required_reviews as Record<string, boolean>).db, true);
        assert.equal((preflight.required_reviews as Record<string, boolean>).dependency, true);
        assert.equal((preflight.required_reviews as Record<string, boolean>).infra, true);
        const upstreamReviews: Array<[string, string]> = [
            ['code', 'REVIEW PASSED'],
            ['db', 'DB REVIEW PASSED'],
            ['dependency', 'DEPENDENCY REVIEW PASSED'],
            ['infra', 'INFRA REVIEW PASSED'],
            ['refactor', 'REFACTOR REVIEW PASSED'],
            ['security', 'SECURITY REVIEW PASSED']
        ];
        for (const [reviewType, verdict] of upstreamReviews) {
            seedReusableReviewEvidence(
                repoRoot,
                taskId,
                reviewType,
                verdict,
                preflightPath,
                path.join(getReviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`),
                `agent:${reviewType}-reviewer`,
                { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
            );
        }

        await recordFailedTestRemediationFixture(repoRoot, taskId, preflightPath, testFile);

        fs.writeFileSync(
            path.join(repoRoot, testFile),
            'it("keeps the baseline path covered", () => { assert.equal(1, 1); });\n',
            'utf8'
        );

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            reviewType: 'test',
            commandsPath,
            outputFiltersPath,
            changedFiles,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const resumedReuse = await resumeReviewReuseAfterChecklist(
            repoRoot,
            taskId,
            preflightPath,
            ['code', 'security', 'refactor', 'db', 'dependency', 'infra'],
            true,
            true
        );

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const classification = remediationArtifact.remediation_fix_classification as Record<string, unknown>;
        const evidence = classification.evidence as Record<string, unknown>;
        const expectedPreservedReviews = ['code', 'db', 'dependency', 'infra', 'refactor', 'security'];
        assert.equal(classification.category, 'runtime_behavior');
        assert.equal(classification.scope_category, 'previous_scope_only');
        assert.deepEqual(evidence.semantic_changed_files, [...changedFiles].sort());
        assert.equal(evidence.semantic_scope_source, 'current_changed_files');
        const authoritativeDecision = remediationArtifact.authoritative_review_decision as Record<string, unknown>;
        assert.equal(authoritativeDecision.classification_source, 'delta');
        assert.deepEqual(authoritativeDecision.invalidated_review_types, ['security', 'test']);
        assert.deepEqual(
            [...resumedReuse.reusedReviewTypes].sort(),
            expectedPreservedReviews.filter(reviewType => reviewType !== 'security'),
            restartResult.outputLines.join('\n')
        );
        assert.deepEqual(resumedReuse.launchRequiredReviewTypes, ['security']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle preserves refactor when existing assertion remediation exceeds the configured churn threshold', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-910-large-test-remediation-refactor';
        const sourceFile = 'src/app.ts';
        const testFile = 'tests/app.test.ts';
        const changedFiles = [sourceFile, testFile];
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'large-test-remediation-refactor');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle after large test-only remediation',
            plannedChangedFiles: changedFiles
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, sourceFile), 'export const value = 1;\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, testFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, testFile), 'it("works", () => {\n    assert.equal(0, 0);\n});\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle after large test-only remediation',
            changedFiles
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        for (const [reviewType, verdict] of [
            ['code', 'REVIEW PASSED'],
            ['refactor', 'REFACTOR REVIEW PASSED'],
            ['security', 'SECURITY REVIEW PASSED']
        ] as Array<[string, string]>) {
            seedReusableReviewEvidence(
                repoRoot,
                taskId,
                reviewType,
                verdict,
                preflightPath,
                path.join(getReviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`),
                `agent:${reviewType}-reviewer`,
                { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
            );
        }

        await recordFailedTestRemediationFixture(repoRoot, taskId, preflightPath, testFile);

        fs.writeFileSync(
            path.join(repoRoot, testFile),
            'it("works", () => {\n'
                + Array.from({ length: 60 }, (_, index) => `    assert.equal(${index}, ${index});`).join('\n')
                + '\n});\n',
            'utf8'
        );

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            reviewType: 'test',
            commandsPath,
            outputFiltersPath,
            changedFiles,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const resumedReuse = await resumeReviewReuseAfterChecklist(
            repoRoot,
            taskId,
            preflightPath,
            ['code', 'security', 'refactor'],
            true
        );

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const authoritative = remediationArtifact.authoritative_review_decision as {
            classification_source: string; category: string; invalidated_review_types: string[];
            preserved_review_types: string[];
        };
        assert.equal(authoritative.classification_source, 'delta');
        assert.equal(authoritative.category, 'leaf_test');
        assert.deepEqual(authoritative.invalidated_review_types, ['security', 'test']);
        assert.deepEqual(authoritative.preserved_review_types, ['code', 'refactor']);
        assert.deepEqual(
            [...resumedReuse.reusedReviewTypes].sort(),
            // A test-coverage fix keeps the code review; a test-only change keeps the refactor review.
            ['code', 'refactor']
        );
        assert.deepEqual(
            [...resumedReuse.launchRequiredReviewTypes].sort(),
            ['security']
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle reuses accepted API review after Java API-package and structural test edits', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-910-api-test-review-reuse';
        const sourceFile = 'src/api/PublicationEndpoint.ts';
        const apiTestFile = 'catalog/src/test/java/catalog/api/CatalogRevisionApiTest.java';
        const testFile = 'catalog/src/test/java/catalog/ProductPublicationPostgresIntegrationTest.java';
        const changedFiles = [sourceFile, apiTestFile, testFile];
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'large-test-remediation-refactor');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle after large test-only remediation',
            plannedChangedFiles: changedFiles
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.mkdirSync(path.dirname(path.join(repoRoot, sourceFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, sourceFile), 'export const value = 1;\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, apiTestFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, apiTestFile), 'class CatalogRevisionApiTest {}\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, testFile), 'class ProductPublicationPostgresIntegrationTest {}\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle after large test-only remediation',
            changedFiles
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        for (const [reviewType, verdict] of [
            ['api', 'API REVIEW PASSED'],
            ['code', 'REVIEW PASSED'],
            ['refactor', 'REFACTOR REVIEW PASSED'],
            ['security', 'SECURITY REVIEW PASSED']
        ] as Array<[string, string]>) {
            seedReusableReviewEvidence(
                repoRoot,
                taskId,
                reviewType,
                verdict,
                preflightPath,
                path.join(getReviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`),
                `agent:${reviewType}-reviewer`,
                { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
            );
        }

        await recordFailedTestRemediationFixture(repoRoot, taskId, preflightPath, testFile);

        fs.writeFileSync(path.join(repoRoot, apiTestFile),
            'class CatalogRevisionApiTest { void readsRevision() { assert 1 == 1; } }\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, testFile), [
            'class ProductPublicationPostgresIntegrationTest {',
            ...Array.from({ length: 60 }, (_, index) => `    void coversPath${index}() { assert ${index} == ${index}; }`),
            '}\n'
        ].join('\n'), 'utf8');

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            reviewType: 'test',
            commandsPath,
            outputFiltersPath,
            changedFiles,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const resumedReuse = await resumeReviewReuseAfterChecklist(
            repoRoot,
            taskId,
            preflightPath,
            ['code', 'security', 'refactor', 'api'],
            true
        );

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const decision = remediationArtifact.authoritative_review_decision as {
            classification_source: string;
            lane_decisions: Array<{ review_type: string; invalidated: boolean; reuse_eligible: boolean }>;
        };
        assert.equal(decision.classification_source, 'delta');
        const apiLane = decision.lane_decisions.find((lane) => lane.review_type === 'api');
        assert.ok(apiLane);
        assert.equal(apiLane.invalidated, false);
        assert.equal(apiLane.reuse_eligible, true);
        assert.ok(resumedReuse.reusedReviewTypes.includes('api'), resumedReuse.reuseDiagnostics?.join('\n'));
        assert.equal(resumedReuse.launchRequiredReviewTypes.includes('api'), false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('keeps refactor review reusable when structural test triggers are explicitly disabled', () => {
        const testFile = 'tests/helpers/recovery-fixture.ts';
        const classification = classifyReviewRemediationFix(
            {
                status: 'OK',
                previousChangedFiles: [testFile],
                currentChangedFiles: [testFile],
                expandedFiles: [],
                expandedNonTestFiles: [],
                allowedTestOnlyExpansionFiles: []
            },
            ['code', 'refactor', 'test'],
            ['(^|/)tests?/'],
            undefined,
            {
                testRefactorChangedLinesThreshold: 100,
                testRefactorStructuralPathRegexes: [],
                changedFileStats: { [testFile]: { changed_lines: 1 } }
            }
        );

        assert.equal(classification.category, 'test_coverage_only');
        assert.deepEqual(classification.invalidated_review_types, ['test']);
        assert.deepEqual(classification.preserved_review_types, ['code', 'refactor']);
        assert.equal(classification.evidence.test_refactor_trigger_reason, null);
        assert.deepEqual(classification.evidence.test_refactor_trigger_files, []);
        assert.equal(classification.evidence.test_refactor_changed_lines_threshold, 100);
    });

    it('expands an upstream remediation classification through custom graph descendants only', () => {
        const reviewDependencyGraph = compileReviewDependencyGraph({
            catalogLaneIds: ['code', 'refactor', 'architecture-boundary', 'test'],
            activeLaneIds: ['code', 'refactor', 'architecture-boundary', 'test'],
            requiredReviewIds: ['code', 'refactor', 'architecture-boundary', 'test'],
            mode: 'parallel_all',
            declaration: {
                preparation_order: ['code', 'refactor', 'architecture-boundary', 'test'],
                dependencies: {
                    'architecture-boundary': ['refactor'],
                    test: ['architecture-boundary']
                }
            }
        });
        const testFile = 'tests/helpers/recovery-fixture.ts';
        const classification = classifyReviewRemediationFix(
            {
                status: 'OK',
                previousChangedFiles: [testFile],
                currentChangedFiles: [testFile],
                expandedFiles: [],
                expandedNonTestFiles: [],
                allowedTestOnlyExpansionFiles: []
            },
            ['code', 'refactor', 'architecture-boundary', 'test'],
            ['(^|/)tests?/'],
            undefined,
            { reviewDependencyGraph, testRefactorStructuralPathRegexes: ['(^|/)tests/helpers/'] }
        );

        assert.equal(classification.category, 'test_coverage_only');
        assert.deepEqual(classification.invalidated_review_types, ['refactor', 'architecture-boundary', 'test']);
        assert.deepEqual(classification.preserved_review_types, ['code']);
    });

    it('restart-review-cycle fails closed when live test-trigger policy drifts after task entry', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-979-frozen-recovery-trigger-policy';
        const sourceFile = 'src/app.ts';
        const testFile = 'quality/structural-fixture.ts';
        const changedFiles = [sourceFile, testFile];
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const pathsConfigPath = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config', 'paths.json');
        const frozenPathsConfig = JSON.parse(fs.readFileSync(pathsConfigPath, 'utf8')) as {
            triggers: Record<string, string[]>;
            test_refactor_changed_lines_threshold?: number;
        };
        frozenPathsConfig.triggers.test = ['(^|/)quality/'];
        frozenPathsConfig.triggers.test_refactor_structural = ['(^|/)quality/structural-fixture\\.ts$'];
        frozenPathsConfig.test_refactor_changed_lines_threshold = 100;
        fs.writeFileSync(pathsConfigPath, `${JSON.stringify(frozenPathsConfig, null, 2)}\n`, 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'frozen-recovery-trigger-policy');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Keep recovery trigger classification bound to the task snapshot',
            plannedChangedFiles: changedFiles
        });

        const livePathsConfig = JSON.parse(fs.readFileSync(pathsConfigPath, 'utf8')) as {
            triggers: Record<string, string[]>;
            test_refactor_changed_lines_threshold?: number;
        };
        livePathsConfig.triggers.test = ['(^|/)tests?/'];
        livePathsConfig.triggers.test_refactor_structural = ['(^|/)tests/helpers?/'];
        livePathsConfig.test_refactor_changed_lines_threshold = 1000;
        fs.writeFileSync(pathsConfigPath, `${JSON.stringify(livePathsConfig, null, 2)}\n`, 'utf8');
        runGit(repoRoot, ['add', 'garda-agent-orchestrator/live/config/paths.json']);
        runGit(repoRoot, ['commit', '-m', 'test: mutate live trigger policy after task entry']);

        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, sourceFile), 'export const value = 1;\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, testFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, testFile), 'export const fixture = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Keep recovery trigger classification bound to the task snapshot',
            changedFiles
        );
        const frozenPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.equal(
            (frozenPreflight.required_reviews as Record<string, boolean>).security,
            true
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        fs.writeFileSync(path.join(repoRoot, testFile), 'export const fixture = 2;\n', 'utf8');

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE, restartResult.outputLines.join('\n'));
        assert.match(
            restartResult.outputLines.join('\n'),
            /Task profile policy inputs changed after preflight \(paths\).*Re-enter task mode/isu
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle repeats every review in FULL for a test fix in a protected scope without a baseline', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-906-protected-scope-test-only-remediation';
        const sourceFile = 'src/cli/commands/workflow/workflow-command-set.ts';
        const testFile = 'tests/node/reports/ui-dashboard-assets.test.ts';
        const changedFiles = [sourceFile, testFile];
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        writeProfilesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'protected-scope-test-only-remediation'
        );

        fs.mkdirSync(path.dirname(path.join(repoRoot, sourceFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, sourceFile), 'export const previousRule = true;\n', 'utf8');
        fs.mkdirSync(path.dirname(path.join(repoRoot, testFile)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, testFile), 'it("renders previous UI state", () => {});\n', 'utf8');
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'TODO', 'strict');
        seedInitAnswers(repoRoot, 'Codex');

        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart failed test review after test-only remediation with protected historical scope',
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            plannedChangedFiles: changedFiles
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, sourceFile), 'export const previousRule = false;\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, testFile), 'it("renders the updated UI state", () => {});\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart failed test review after test-only remediation with protected historical scope',
            changedFiles
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const upstreamReviews: Array<[string, string]> = [
            ['code', 'REVIEW PASSED'],
            ['refactor', 'REFACTOR REVIEW PASSED'],
            ['security', 'SECURITY REVIEW PASSED']
        ];
        for (const [reviewType, verdict] of upstreamReviews) {
            seedReusableReviewEvidence(
                repoRoot,
                taskId,
                reviewType,
                verdict,
                preflightPath,
                path.join(getReviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`),
                `agent:${reviewType}-reviewer`,
                { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
            );
        }

        fs.writeFileSync(
            path.join(repoRoot, testFile),
            'it("renders the updated UI state", () => { assert.equal(1, 1); });\n',
            'utf8'
        );
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        const triggers = refreshedPreflight.triggers as Record<string, unknown>;
        assert.equal(triggers.protected_control_plane_changed, true);
        assert.deepEqual(triggers.changed_protected_files, [sourceFile]);

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const classification = remediationArtifact.remediation_fix_classification as Record<string, unknown>;
        const evidence = classification.evidence as Record<string, unknown>;
        const reviewReuse = remediationArtifact.review_reuse as Record<string, unknown>;
        assert.equal(classification.category, 'runtime_behavior');
        assert.equal(classification.scope_category, 'previous_scope_only');
        assert.deepEqual(evidence.semantic_changed_files, [...changedFiles].sort());
        assert.equal(evidence.semantic_scope_source, 'current_changed_files');
        assert.deepEqual(
            [...((reviewReuse.reused_review_types as string[]) || [])].sort(),
            [],
            restartResult.outputLines.join('\n')
        );
        assert.deepEqual(reviewReuse.launch_required_review_types, []);
        // Preparation and reuse probes wait for validation in the now-completed cycle.
        assert.deepEqual(
            [...((reviewReuse.pending_review_types as string[]) || [])].sort(),
            ['code', 'refactor', 'security', 'test']
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('classifies a fix by its changed files alone, without any words of the agent', () => {
        const allReviewTypes = ['code', 'refactor', 'security', 'test'];
        const cases: Array<{ files: string[]; expanded?: string[]; protectedFile?: string; category: string; invalidated: string[] }> = [
            { files: ['src/app.ts'], category: 'runtime_behavior', invalidated: allReviewTypes },
            { files: ['src/auth/token.ts', 'tests/app.test.ts'], category: 'runtime_behavior', invalidated: allReviewTypes },
            { files: ['garda-agent-orchestrator/src/cli/app.ts'], protectedFile: 'garda-agent-orchestrator/src/cli/app.ts',
                category: 'runtime_behavior', invalidated: allReviewTypes },
            { files: ['tests/app.test.ts'], category: 'test_coverage_only', invalidated: ['test'] },
            { files: ['src/app.ts', 'tests/new.test.ts'], expanded: ['tests/new.test.ts'],
                category: 'test_coverage_only', invalidated: ['test'] },
            { files: ['tests/app.test.ts', 'docs/guide.md'], category: 'unknown', invalidated: allReviewTypes }
        ];

        for (const scenario of cases) {
            const expanded = scenario.expanded ?? [];
            const classification = classifyReviewRemediationFix(
                {
                    status: 'OK',
                    previousChangedFiles: scenario.files.filter((file) => !expanded.includes(file)),
                    currentChangedFiles: scenario.files,
                    expandedFiles: expanded,
                    expandedNonTestFiles: [],
                    allowedTestOnlyExpansionFiles: expanded
                },
                allReviewTypes,
                ['(^|/)tests?/'],
                scenario.protectedFile
                    ? { triggers: { protected_control_plane_changed: true, changed_protected_files: [scenario.protectedFile] } }
                    : undefined
            );
            const label = scenario.files.join(', ');
            assert.equal(classification.category, scenario.category, label);
            assert.deepEqual(classification.invalidated_review_types, scenario.invalidated, label);
            assert.deepEqual(classification.preserved_review_types,
                allReviewTypes.filter((reviewType) => !scenario.invalidated.includes(reviewType)), label);
            assert.equal(classification.non_test_review_reuse_candidate, scenario.category === 'test_coverage_only', label);
            assert.deepEqual(classification.evidence.semantic_changed_files, expanded.length > 0 ? expanded : scenario.files, label);
            const sourceFiles = scenario.files.filter((file) => /(^|\/)src\//u.test(file));
            assert.deepEqual(classification.affected_file_groups.source, sourceFiles.length > 0 ? sourceFiles : undefined, label);
            assert.equal(classification.review_reuse_decision_order, 'classification_before_reuse', label);
        }
    });

});

describe('cli/commands/gates – review-cycle remediation scope expansion', {
    skip: process.env[REMEDIATION_PART_ENV] !== 'scope-expansion'
}, () => {
    it('restart-review-cycle preserves previous source scope when explicit refresh lists only test remediation', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-explicit-subset';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-explicit-subset');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle preserves prior source scope when explicit remediation scope is narrow',
            plannedChangedFiles: ['src/app.ts', 'tests/app.test.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle preserves prior source scope when explicit remediation scope is narrow',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['tests/app.test.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /DetectionSource: explicit_changed_files/);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.ts', 'tests/app.test.ts']);
        assert.equal((refreshedPreflight.required_reviews as Record<string, boolean>).code, true);
        assert.equal((refreshedPreflight.required_reviews as Record<string, boolean>).test, true);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle normalizes Windows separators in explicit remediation scope', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-windows-separators';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-windows-separators');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle normalizes explicit Windows separator paths',
            plannedChangedFiles: ['src/app.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle normalizes explicit Windows separator paths',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src\\app.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /DetectionSource: explicit_changed_files/);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.ts']);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).expanded_non_test_files,
            []
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle does not count planned but unmodified files as added remediation scope', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-planned-unmodified';
        const taskSummary = 'Restart review cycle keeps planned but unmodified files out of the remediation scope';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-planned-unmodified');
        writeRepoFile(repoRoot, 'src/planned.ts', 'export const planned = 0;\n');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({ repoRoot, taskId, taskSummary, plannedChangedFiles: ['src/app.ts', 'src/planned.ts'] });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(repoRoot, taskId, taskSummary, ['src/app.ts', 'src/planned.ts']);
        assert.deepEqual((JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>).changed_files, ['src/app.ts']);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        // next-step names every planned file; only files changed against HEAD may count as remediation scope.
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath,
            changedFiles: ['src/app.ts', 'src/planned.ts'], emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const remediationScope = remediationArtifact.remediation_scope as Record<string, unknown>;
        assert.notEqual(remediationScope.status, 'BLOCKED');
        assert.deepEqual(remediationScope.current_changed_files, ['src/app.ts']);
        assert.deepEqual(remediationScope.expanded_non_test_files, []);
        assert.notEqual((remediationArtifact.remediation_fix_classification as Record<string, unknown>).scope_category,
            'expanded_non_test_blocked');
        assert.deepEqual((JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>).changed_files, ['src/app.ts']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle ignores a planned file that was never created until it is written', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-446-restart-review-cycle-never-created';
        const taskSummary = 'Restart review cycle ignores a planned file that was never created';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-never-created');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({ repoRoot, taskId, taskSummary, plannedChangedFiles: ['src/app.ts', 'src/never.ts'] });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(repoRoot, taskId, taskSummary, ['src/app.ts', 'src/never.ts']);
        assert.deepEqual((JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>).changed_files, ['src/app.ts']);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);
        const readRemediationScope = () => (JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`), 'utf8'
        )) as Record<string, Record<string, unknown>>).remediation_scope;

        // The generated command still names every planned file; one that exists nowhere widens no review.
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath,
            changedFiles: ['src/app.ts', 'src/never.ts'], emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.notEqual(readRemediationScope().status, 'BLOCKED');
        assert.deepEqual(readRemediationScope().current_changed_files, ['src/app.ts']);
        assert.deepEqual(readRemediationScope().expanded_non_test_files, []);

        // Written later, the same file is a real change and enters the scope through the normal path.
        fs.writeFileSync(path.join(repoRoot, 'src', 'never.ts'), 'export const late = 1;\n', 'utf8');
        const lateResult = await runRestartReviewCycleCommand({
            repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath,
            changedFiles: ['src/app.ts', 'src/never.ts'], emitMetrics: false
        });
        assert.equal(lateResult.exitCode, 0, lateResult.outputLines.join('\n'));
        assert.deepEqual(readRemediationScope().current_changed_files, ['src/app.ts', 'src/never.ts']);
        assert.deepEqual(readRemediationScope().expanded_non_test_files, ['src/never.ts']);
        assert.deepEqual((JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>).changed_files,
            ['src/app.ts', 'src/never.ts']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    for (const scenario of [
        { suffix: 'dunder-tests', file: 'src/__tests__/app-helper.ts', roles: {} },
        { suffix: 'declared-case', file: 'specifications/purchase.case', roles: { 'specifications/purchase.case': 'test' } }
    ]) {
    it(`restart-review-cycle allows ${scenario.file} as test-only remediation expansion`, { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = `T-903b-restart-review-cycle-${scenario.suffix}`;
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const pathsConfig = path.join(repoRoot, 'garda-agent-orchestrator/live/config/paths.json');
        fs.mkdirSync(path.dirname(pathsConfig), { recursive: true });
        fs.writeFileSync(pathsConfig, JSON.stringify({
            ...(fs.existsSync(pathsConfig) ? JSON.parse(fs.readFileSync(pathsConfig, 'utf8')) : {}),
            file_roles: scenario.roles
        }));
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-dunder-tests');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle treats __tests__ as test remediation scope',
            plannedChangedFiles: ['src/app.ts', scenario.file]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle treats __tests__ as test remediation scope',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        fs.mkdirSync(path.dirname(path.join(repoRoot, scenario.file)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, scenario.file), 'export const ok = true;\n', 'utf8');

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, [scenario.file, 'src/app.ts'].sort());
        assert.equal((refreshedPreflight.required_reviews as Record<string, boolean>).test, true);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).allowed_test_only_expansion_files,
            [scenario.file]
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });
    }

    it('restart-review-cycle uses classifier test regexes for non-JavaScript test expansion', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-classifier-test-regex';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-classifier-test-regex');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle uses classifier test regexes for remediation scope',
            plannedChangedFiles: ['src/app.ts', 'src/app.test.py']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle uses classifier test regexes for remediation scope',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.test.py'), 'def test_app():\n    assert True\n', 'utf8');

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.test.py', 'src/app.ts']);
        assert.equal((refreshedPreflight.required_reviews as Record<string, boolean>).test, true);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).allowed_test_only_expansion_files,
            ['src/app.test.py']
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle excludes dirty workspace baseline tests from explicit refresh expansion', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-baseline-test-exclusion';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-baseline-test-exclusion');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'baseline.test.ts'), 'it("unrelated", () => {});\n', 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle does not absorb dirty baseline test files',
            plannedChangedFiles: ['src/app.ts']
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle does not absorb dirty baseline test files',
            ['src/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compileResult = await seedBaselineCompileGatePass({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0);

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts'],
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /DetectionSource: explicit_changed_files/);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.ts']);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).allowed_test_only_expansion_files,
            []
        );
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).expanded_files,
            []
        );
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).current_changed_files,
            ['src/app.ts']
        );
        assert.equal(
            fs.readFileSync(path.join(repoRoot, 'tests', 'baseline.test.ts'), 'utf8'),
            'it("unrelated", () => {});\n'
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

});

describe('cli/commands/gates – ignored changelog remediation binding', {
    concurrency: false,
    skip: process.env[REMEDIATION_PART_ENV] !== 'ignored-changelog-binding'
}, () => {
    it('restart-review-cycle accepts an explicit ignored changelog remediation target named by the blocker', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-accepted');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Added the failed-review release note.\n');
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedIgnoredChangelogReviewRequest(repoRoot, taskId);
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: [IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, [
            IGNORED_CHANGELOG_PATH,
            'src/app.ts'
        ]);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const ignoredTargets = remediationArtifact.ignored_remediation_targets as Record<string, unknown>;
        assert.equal(ignoredTargets.status, 'OK');
        assert.deepEqual(
            (ignoredTargets.targets as Array<Record<string, unknown>>).map((target) => target.path),
            [IGNORED_CHANGELOG_PATH]
        );
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).expanded_non_test_files,
            []
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    for (const foreignIdentity of [
        {
            label: 'task',
            mutate: (taskId: string) => ({ taskId: `${taskId}-foreign` })
        },
        {
            label: 'review type',
            mutate: () => ({ reviewType: 'test' })
        }
    ]) {
        it(`restart-review-cycle rejects ignored remediation approval from a foreign structured review ${foreignIdentity.label}`, { concurrency: false }, async () => {
            const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
            const {
                repoRoot,
                preflightPath,
                commandsPath,
                outputFiltersPath
            } = await prepareIgnoredChangelogFixture(taskId, `ignored-changelog-foreign-${foreignIdentity.label}`);

            writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
            writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Foreign review must not approve this note.\n');
            prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
            await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
            writeFailedIgnoredChangelogReviewRequest(repoRoot, taskId);
            replaceReceiptBoundReviewIdentity(repoRoot, taskId, foreignIdentity.mutate(taskId));

            const restartResult = await runRestartReviewCycleCommand({
                repoRoot,
                taskId,
                preflightPath,
                commandsPath,
                outputFiltersPath,
                changedFiles: [IGNORED_CHANGELOG_PATH],
                emitMetrics: false
            });

            assert.notEqual(restartResult.exitCode, 0);
            assert.match(
                restartResult.outputLines.join('\n'),
                /ignored remediation target .* is not approved/
            );

            fs.rmSync(repoRoot, { recursive: true, force: true });
        });
    }

    it('restart-review-cycle accepts a path-first ignored changelog blocker finding', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-path-first');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Added the path-first failed-review release note.\n');
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedIgnoredChangelogPathFirstReviewRequest(repoRoot, taskId);
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: [IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.deepEqual(
            (remediationArtifact.ignored_remediation_targets as Record<string, unknown>).violations,
            []
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle accepts a root ignored changelog target named by a path-first blocker', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(
            taskId,
            'root-ignored-changelog-path-first',
            ROOT_IGNORED_CHANGELOG_PATH
        );

        writeRepoFile(repoRoot, ROOT_IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Added the root ignored release note.\n');
        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedIgnoredChangelogPathFirstReviewRequest(repoRoot, taskId, ROOT_IGNORED_CHANGELOG_PATH);
        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 1;\n');
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: [ROOT_IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.ok((refreshedPreflight.changed_files as string[]).includes(ROOT_IGNORED_CHANGELOG_PATH));
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const targets = (remediationArtifact.ignored_remediation_targets as Record<string, unknown>)
            .targets as Array<Record<string, unknown>>;
        assert.deepEqual(targets.map((target) => target.path), [ROOT_IGNORED_CHANGELOG_PATH]);
        assert.equal(targets[0].sha256, fileSha256(path.join(repoRoot, ROOT_IGNORED_CHANGELOG_PATH)));
        assert.deepEqual(targets[0].approved_by, ['review_finding']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle accepts an ignored changelog remediation target approved by task plan', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(
            taskId,
            'ignored-changelog-task-plan',
            IGNORED_CHANGELOG_PATH,
            ['src/app.ts', IGNORED_CHANGELOG_PATH]
        );

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedSourceOnlyReviewRequest(repoRoot, taskId);
        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 1;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Added the task-plan approved release note.\n');
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: [IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.ok((refreshedPreflight.changed_files as string[]).includes(IGNORED_CHANGELOG_PATH));
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        const targets = (remediationArtifact.ignored_remediation_targets as Record<string, unknown>)
            .targets as Array<Record<string, unknown>>;
        assert.deepEqual(targets.map((target) => target.path), [IGNORED_CHANGELOG_PATH]);
        assert.deepEqual(targets[0].approved_by, ['task_plan']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle rejects an explicit ignored file that is not approved by blocker evidence', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-unapproved');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Unapproved ignored release note.\n');
        const restartResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE);
        const output = restartResult.outputLines.join('\n');
        assert.match(output, /ignored remediation target .* is not approved/);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.equal(remediationArtifact.status, 'BLOCKED');
        assert.equal(remediationArtifact.reason, 'ignored_remediation_target_invalid');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle rejects an ignored-only changed file that neither a review nor the task plan names', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-unrequested');

        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Unrequested ignored release note.\n');
        const restartResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: [IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(restartResult.outputLines.join('\n'), /ignored remediation target .* is not approved/);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle ignores generated review markdown when approving ignored remediation targets', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-generated-context-only');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Context-only ignored release note.\n');
        fs.writeFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.md`),
            [
                '# Generated Review Context',
                '',
                `This generated handoff mentions ${IGNORED_CHANGELOG_PATH}, but it is not the failed review output.`
            ].join('\n'),
            'utf8'
        );

        const restartResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(restartResult.outputLines.join('\n'), /ignored remediation target .* is not approved/);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

});

describe('cli/commands/gates – ignored changelog remediation guards', {
    concurrency: false,
    skip: process.env[REMEDIATION_PART_ENV] !== 'ignored-changelog-guards'
}, () => {
    it('restart-review-cycle rejects ignored paths mentioned only as failed-review diagnostics', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-diagnostic-only');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Diagnostic-only ignored release note.\n');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'CODE REVIEW FAILED', [
            '# Code Review',
            '',
            `Diagnostic reproduction: the resolver accepted ${IGNORED_CHANGELOG_PATH} when it appeared in unrelated context text.`,
            '',
            '## Findings by Severity',
            'High: restrict ignored remediation approval to actionable failed-review requests.',
            '',
            '## Residual Risks',
            'none',
            '',
            '## Verdict',
            'CODE REVIEW FAILED'
        ]);

        const restartResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(restartResult.outputLines.join('\n'), /ignored remediation target .* is not approved/);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle rejects ignored paths mentioned only in failed-review examples', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-example-only');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Example-only ignored release note.\n');
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedIgnoredChangelogExampleOnlyReviewRequest(repoRoot, taskId);
        const restartResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(restartResult.outputLines.join('\n'), /ignored remediation target .* is not approved/);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle rejects negated failed-review ignored path mentions', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-negated-review');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 2;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Negated ignored release note.\n');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'CODE REVIEW FAILED', [
            '# Code Review',
            '',
            `Do not update ${IGNORED_CHANGELOG_PATH}; remove this ignored release-note change from the remediation scope.`,
            '',
            '## Findings by Severity',
            'High: keep ignored release-note artifacts outside this failed-review remediation.',
            '',
            '## Residual Risks',
            'none',
            '',
            '## Verdict',
            'CODE REVIEW FAILED'
        ]);

        const restartResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(restartResult.outputLines.join('\n'), /ignored remediation target .* is not approved/);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle refreshes mixed tracked and explicit ignored remediation scope', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'ignored-changelog-mixed');

        writeRepoFile(repoRoot, 'src/app.ts', 'export const value = 3;\n');
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Documented the source remediation.\n');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedIgnoredChangelogReviewRequest(repoRoot, taskId);
        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            changedFiles: ['src/app.ts', IGNORED_CHANGELOG_PATH],
            emitMetrics: false
        });

        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, [
            IGNORED_CHANGELOG_PATH,
            'src/app.ts'
        ]);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.deepEqual(
            (remediationArtifact.ignored_remediation_targets as Record<string, unknown>).violations,
            []
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('next-step includes explicit ignored changelog remediation in failed-review restart command', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'next-step-ignored-changelog');
        void commandsPath;
        void outputFiltersPath;
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Added reviewer-requested note.\n');
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedIgnoredChangelogPathFirstReviewRequest(repoRoot, taskId);
        writeRepoFile(repoRoot, 'tests/remediation-only.test.ts', 'it("covers remediation", () => {});\n');

        const nextStep = resolveNextStepAfterEffects(taskId, repoRoot);
        const commandText = nextStep.commands.map((command) => command.command).join('\n');
        assert.match(commandText, /restart-review-cycle/, JSON.stringify(nextStep, null, 2));
        assert.match(commandText, new RegExp(`--changed-file "${IGNORED_CHANGELOG_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('next-step does not include example-only ignored changelog mentions in failed-review restart command', { concurrency: false }, async () => {
        const taskId = SHARED_IGNORED_CHANGELOG_TASK_ID;
        const {
            repoRoot,
            preflightPath,
            commandsPath,
            outputFiltersPath
        } = await prepareIgnoredChangelogFixture(taskId, 'next-step-example-only-ignored-changelog');
        void commandsPath;
        void outputFiltersPath;
        writeRepoFile(repoRoot, IGNORED_CHANGELOG_PATH, '# Changelog\n\n- Example-only reviewer note.\n');
        prepareScopedDiffFixture(repoRoot, preflightPath, 'code');
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeFailedIgnoredChangelogExampleOnlyReviewRequest(repoRoot, taskId);
        writeRepoFile(repoRoot, 'tests/remediation-only.test.ts', 'it("covers remediation", () => {});\n');

        const nextStep = resolveNextStepAfterEffects(taskId, repoRoot);
        const commandText = nextStep.commands.map((command) => command.command).join('\n');
        assert.match(commandText, /restart-review-cycle/, JSON.stringify(nextStep, null, 2));
        assert.doesNotMatch(
            commandText,
            new RegExp(`--changed-file "${IGNORED_CHANGELOG_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });
});
