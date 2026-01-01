import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    TASK_ID,
    appendEvent,
    fileSha256,
    normalizeForTimeline,
    reviewsRoot,
    sha256Json,
    sha256Text,
    writeJson
} from './next-step-review-failure-workspace-fixtures';
import {
    seedAuthenticatedReviewerLaunchFixture
} from './next-step-reviewer-launch-fixtures';
import { bindFixtureEffectiveReviewSnapshot } from '../../cli/commands/gate-test-helpers';
import { resolveReviewContextLaneBinding } from '../../../../src/gates/review-context/review-context-lane';
import { resolveCatalogReviewSkillBinding } from '../../../../src/gates/review-context/review-context-skill-binding';
import {
    buildReviewCoverageContract,
    type ReviewCoverageContract
} from '../../../../src/gates/review/review-coverage-ledger';
import { validateReviewFindingsContract } from '../../../../src/gates/review/review-findings-artifact-verdict';
import {
    buildReviewFindingsValidationArtifact,
    getReviewFindingsValidationArtifactPath,
    getReviewFindingsValidationArtifactSnapshotPath
} from '../../../../src/gates/review/review-findings-validation-artifact';
import {
    buildReviewFindingsDispositionArtifact,
    getReviewFindingsDispositionArtifactPath,
    getReviewFindingsDispositionArtifactSnapshotPath
} from '../../../../src/gates/review/review-findings-disposition-artifact';
import {
    resolveLockedReviewFindingPolicyFromPreflight
} from '../../../../src/gates/review/review-finding-disposition';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint
} from '../../../../src/gates/review-reuse/review-reuse';
import { resolveReviewCoverageChangedFiles } from '../../../../src/gates/review-context/review-coverage-scope';
import { buildReviewRemediationReviewContract } from '../../../../src/gates/review-remediation/review-remediation-review-contract';
import { resolveReviewContextExecutionEvidenceBindings } from '../../../../src/gates/review/review-evidence-contract';
import {
    buildReviewOutputCorrectionArtifact,
    getReviewOutputCorrectionArtifactPath,
    persistReviewOutputCorrection
} from '../../../../src/gates/review/review-output-correction';

function currentReviewCoverageContractSha256(repoRoot: string, reviewType = 'code'): string {
    const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    return buildReviewCoverageContract({
        reviewType,
        changedFiles: resolveReviewCoverageChangedFiles({ reviewType, preflight, repoRoot })
    }).contract_sha256;
}

function buildReviewContextScopeFixture(repoRoot: string, taskId: string, reviewType: string): Record<string, unknown> {
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const preflight = fs.existsSync(preflightPath)
        ? JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>
        : {};
    const changedFiles = Array.isArray(preflight.changed_files)
        ? preflight.changed_files.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
    return {
        tree_state: {
            schema_version: 1,
            detection_source: String(preflight.detection_source || 'explicit_changed_files'),
            changed_files: changedFiles,
            domain_scope_fingerprints: (preflight.metrics as Record<string, unknown> | undefined)?.domain_scope_fingerprints,
            tree_state_sha256: sha256Text(JSON.stringify({
                task_id: taskId,
                review_type: reviewType,
                changed_files: changedFiles
            }))
        },
        task_scope: {
            changed_files: changedFiles,
            diff: {
                available: changedFiles.length > 0,
                source: 'test_fixture',
                char_count: changedFiles.length > 0 ? 120 : 0,
                truncated: false,
                error: null
            }
        },
        coverage_scope: {
            changed_files: resolveReviewCoverageChangedFiles({ reviewType, preflight, repoRoot })
        },
        scoped_diff: {
            expected: false,
            metadata_path: path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-scoped.json`),
            metadata: null
        }
    };
}

function buildCurrentReviewSkillContext(repoRoot: string, taskId: string, reviewType: string) {
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    bindFixtureEffectiveReviewSnapshot(repoRoot, taskId, reviewType, preflightPath, '');
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    const lane = resolveReviewContextLaneBinding(preflight, reviewType);
    const selectedSkill = resolveCatalogReviewSkillBinding(lane.skill_ids, repoRoot);
    return {
        rule_context: { selected_skill: selectedSkill },
        reviewer_handoff: { role_prompt: { selected_skill: selectedSkill } }
    };
}

function writeReviewEvidence(
    repoRoot: string,
    taskId: string,
    reviewType: string,
    options: {
        verdict?: 'pass' | 'fail';
        body?: string;
        contextSchemaVersion?: number;
        includeLaunchArtifact?: boolean;
        currentSkillBinding?: boolean;
    } = {}
): void {
    const reviewContextPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`);
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const artifactPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}.md`);
    const receiptPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-receipt.json`);
    const passToken = reviewType === 'code' ? 'REVIEW PASSED' : `${reviewType.toUpperCase()} REVIEW PASSED`;
    const failToken = passToken.replace(/\bPASSED\b/g, 'FAILED');
    const verdictToken = options.verdict === 'fail' ? failToken : passToken;
    const reviewContextScope = buildReviewContextScopeFixture(repoRoot, taskId, reviewType);
    const reviewTreeState = reviewContextScope.tree_state as Record<string, unknown> | undefined;
    const reviewTreeStateSha256 = String(reviewTreeState?.tree_state_sha256 || '').trim();
    const domainScopeFingerprints = reviewTreeState?.domain_scope_fingerprints;
    const preflight = fs.existsSync(preflightPath)
        ? JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>
        : {};
    const coverageContract = buildReviewCoverageContract({
        reviewType,
        changedFiles: resolveReviewCoverageChangedFiles({ reviewType, preflight, repoRoot })
    });
    const reviewExecution = buildReviewRemediationReviewContract({
        taskId,
        reviewType,
        preflightSha256: fileSha256(preflightPath),
        fullReviewScope: resolveReviewCoverageChangedFiles({ reviewType, preflight, repoRoot })
    });
    const reviewContext = {
        ...(options.contextSchemaVersion
            ? { schema_version: options.contextSchemaVersion }
            : {}),
        task_id: taskId,
        review_type: reviewType,
        preflight_path: preflightPath,
        preflight_sha256: fileSha256(preflightPath),
        ...reviewContextScope,
        coverage_contract: coverageContract,
        ...(options.currentSkillBinding ? buildCurrentReviewSkillContext(repoRoot, taskId, reviewType) : {}),
        ...(Number(options.contextSchemaVersion || 0) >= 4
            ? { review_execution: reviewExecution }
            : {}),
        reviewer_routing: {
            actual_execution_mode: 'delegated_subagent',
            reviewer_session_id: `agent:${reviewType}-reviewer`
        }
    };
    const reviewContextText = `${JSON.stringify(reviewContext, null, 2)}\n`;
    fs.writeFileSync(reviewContextPath, reviewContextText, 'utf8');
    const artifactText = `# ${reviewType} review\n\n${options.body || ''}## Verdict\n${verdictToken}\n`;
    fs.writeFileSync(artifactPath, artifactText, 'utf8');
    const authenticatedLaunch = options.includeLaunchArtifact !== false
        ? seedAuthenticatedReviewerLaunchFixture({
            repoRoot,
            taskId,
            reviewType,
            reviewerIdentity: `agent:${reviewType}-reviewer`,
            reviewContextPath,
            reviewTreeStateSha256,
            reviewOutputPath: path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'tmp', 'reviews', taskId, reviewType, 'review-output.md'),
            appendEvent,
            includeInvocation: false
        })
        : null;
    const routeIntegrity = authenticatedLaunch?.routeIntegrity
        ?? appendEvent(repoRoot, taskId, 'REVIEWER_DELEGATION_ROUTED', 'INFO', {
        review_type: reviewType,
        reviewer_execution_mode: 'delegated_subagent',
        reviewer_session_id: `agent:${reviewType}-reviewer`
    });
    const launchPreparedAtUtc = '2026-04-28T00:00:00.000Z';
    const delegationStartedAtUtc = '2026-04-28T00:00:01.000Z';
    const launchedAtUtc = delegationStartedAtUtc;
    const launchCompletedAtUtc = '2026-04-28T00:00:12.000Z';
    const invocationAttestedAtUtc = '2026-04-28T00:00:13.000Z';
    const reviewResultRecordedAtUtc = '2026-04-28T00:00:30.000Z';
    let reviewerLaunchArtifactSha256 = authenticatedLaunch?.launchArtifactSha256 || '';
    if (options.includeLaunchArtifact !== false && !authenticatedLaunch) {
        const launchBindingSha256 = 'c'.repeat(64);
        const reviewerLaunchArtifactPath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'tmp',
            'reviews',
            taskId,
            reviewType,
            'reviewer-launch.json'
        );
        const preparedIntegrity = appendEvent(repoRoot, taskId, 'REVIEWER_LAUNCH_PREPARED', 'INFO', {
            task_id: taskId,
            review_type: reviewType,
            reviewer_execution_mode: 'delegated_subagent',
            reviewer_session_id: `agent:${reviewType}-reviewer`,
            reviewer_identity: `agent:${reviewType}-reviewer`,
            review_context_sha256: sha256Text(reviewContextText),
            routing_event_sha256: routeIntegrity.event_sha256,
            launch_binding_sha256: launchBindingSha256,
            reviewer_launch_artifact_path: reviewerLaunchArtifactPath
        });
        writeJson(reviewerLaunchArtifactPath, {
            schema_version: 1,
            evidence_type: 'delegated_reviewer_launch',
            attestation_state: 'launched',
            task_id: taskId,
            review_type: reviewType,
            reviewer_execution_mode: 'delegated_subagent',
            reviewer_identity: `agent:${reviewType}-reviewer`,
            review_context_sha256: sha256Text(reviewContextText),
            routing_event_sha256: routeIntegrity.event_sha256,
            launch_binding_sha256: launchBindingSha256,
            prepared_launch_event_sha256: preparedIntegrity.event_sha256,
            launch_tool: 'test-subagent-spawn',
            provider_invocation_id: `test-${reviewType}-invocation`,
            launch_prepared_at_utc: launchPreparedAtUtc,
            delegation_started_at_utc: delegationStartedAtUtc,
            launched_at_utc: launchedAtUtc,
            launch_completed_at_utc: launchCompletedAtUtc,
            ...launchInputEvidenceFixture(taskId, reviewType),
            fork_context: false
        });
        appendEvent(repoRoot, taskId, 'REVIEWER_DELEGATION_STARTED', 'INFO', {
            task_id: taskId,
            review_type: reviewType,
            reviewer_execution_mode: 'delegated_subagent',
            reviewer_session_id: `agent:${reviewType}-reviewer`,
            reviewer_identity: `agent:${reviewType}-reviewer`,
            review_context_sha256: sha256Text(reviewContextText),
            routing_event_sha256: routeIntegrity.event_sha256,
            provider_invocation_id: `test-${reviewType}-invocation`,
            delegation_started_at_utc: delegationStartedAtUtc
        });
        reviewerLaunchArtifactSha256 = fileSha256(reviewerLaunchArtifactPath);
        appendEvent(repoRoot, taskId, 'REVIEWER_LAUNCH_COMPLETED', 'INFO', {
            task_id: taskId,
            review_type: reviewType,
            reviewer_execution_mode: 'delegated_subagent',
            reviewer_session_id: `agent:${reviewType}-reviewer`,
            reviewer_identity: `agent:${reviewType}-reviewer`,
            review_context_sha256: sha256Text(reviewContextText),
            routing_event_sha256: routeIntegrity.event_sha256,
            reviewer_launch_artifact_path: reviewerLaunchArtifactPath,
            reviewer_launch_artifact_sha256: reviewerLaunchArtifactSha256,
            provider_invocation_id: `test-${reviewType}-invocation`,
            launch_prepared_at_utc: launchPreparedAtUtc,
            delegation_started_at_utc: delegationStartedAtUtc,
            launched_at_utc: launchedAtUtc,
            launch_completed_at_utc: launchCompletedAtUtc
        });
    }
    const invocationIntegrity = appendEvent(repoRoot, taskId, 'REVIEWER_INVOCATION_ATTESTED', 'INFO', {
        task_id: taskId,
        review_type: reviewType,
        reviewer_execution_mode: 'delegated_subagent',
        reviewer_session_id: `agent:${reviewType}-reviewer`,
        reviewer_identity: `agent:${reviewType}-reviewer`,
        review_context_sha256: sha256Text(reviewContextText),
        review_tree_state_sha256: reviewTreeStateSha256,
        routing_event_sha256: routeIntegrity.event_sha256,
        ...(reviewerLaunchArtifactSha256
            ? {
                reviewer_launch_artifact_path: path.join(
                    repoRoot,
                    'garda-agent-orchestrator',
                    'runtime',
                    'tmp',
                    'reviews',
                    taskId,
                    reviewType,
                    'reviewer-launch.json'
                ),
                reviewer_launch_artifact_sha256: reviewerLaunchArtifactSha256,
                reviewer_launch_attestation_source: 'test-subagent-spawn',
                reviewer_launch_tool: 'test-subagent-spawn',
                provider_invocation_id: `test-${reviewType}-invocation`,
                launch_prepared_at_utc: launchPreparedAtUtc,
                delegation_started_at_utc: delegationStartedAtUtc,
                launched_at_utc: launchedAtUtc,
                launch_completed_at_utc: launchCompletedAtUtc,
                launch_input_mode: launchInputEvidenceFixture(taskId, reviewType).launch_input_mode,
                launch_input_sha256: launchInputEvidenceFixture(taskId, reviewType).launch_input_sha256,
                copy_paste_reviewer_launch_prompt_sha256: launchInputEvidenceFixture(taskId, reviewType).copy_paste_reviewer_launch_prompt_sha256,
                invocation_attested_at_utc: invocationAttestedAtUtc
            }
            : {})
    });
    writeJson(receiptPath, {
        task_id: taskId,
        review_type: reviewType,
        preflight_sha256: fileSha256(preflightPath),
        trust_level: 'INDEPENDENT_AUDITED',
        reviewer_execution_mode: 'delegated_subagent',
        reviewer_identity: `agent:${reviewType}-reviewer`,
        review_artifact_sha256: sha256Text(artifactText),
        review_context_sha256: sha256Text(reviewContextText),
        review_tree_state_sha256: reviewTreeStateSha256,
        domain_scope_fingerprints: domainScopeFingerprints,
        reviewer_provenance: {
            schema_version: 1,
            attestation_type: 'reviewer_invocation_attestation',
            controller_event_type: 'REVIEWER_INVOCATION_ATTESTED',
            task_sequence: invocationIntegrity.task_sequence,
            prev_event_sha256: invocationIntegrity.prev_event_sha256,
            event_sha256: invocationIntegrity.event_sha256,
            task_id: taskId,
            review_type: reviewType,
            reviewer_execution_mode: 'delegated_subagent',
            reviewer_identity: `agent:${reviewType}-reviewer`,
            review_context_sha256: sha256Text(reviewContextText),
            review_tree_state_sha256: reviewTreeStateSha256,
            routing_event_sha256: routeIntegrity.event_sha256,
            launch_prepared_at_utc: launchPreparedAtUtc,
            delegation_started_at_utc: delegationStartedAtUtc,
            launched_at_utc: launchedAtUtc,
            launch_completed_at_utc: launchCompletedAtUtc,
            invocation_attested_at_utc: invocationAttestedAtUtc
        },
        recorded_at_utc: reviewResultRecordedAtUtc,
        review_result_recorded_at_utc: reviewResultRecordedAtUtc,
        review_output_source_mtime_utc: reviewResultRecordedAtUtc
    });
}

function resolveReviewExecutionFixture(reviewContext: Record<string, unknown>) {
    const contract = reviewContext.review_execution as ReturnType<typeof buildReviewRemediationReviewContract>;
    assert.ok(contract, 'Fixture review context must include review_execution.');
    const evidence = resolveReviewContextExecutionEvidenceBindings(reviewContext);
    assert.ok(evidence.bindings, evidence.violations.join('\n'));
    return {
        contract,
        bindings: evidence.bindings,
        declaration: {
            mode: contract.mode,
            contract_sha256: contract.contract_sha256,
            covered_delta_targets: contract.delta?.required_delta_targets || [],
            inspected_prior_finding_ids: contract.finding_reconciliation.resolvable_finding_ids
        }
    };
}

function writeJsonFocusedValidationReviewEvidence(
    repoRoot: string,
    taskId: string,
    reviewType: string,
    requiredTestPath: string,
    options: {
        markerField?: 'title' | 'description';
        currentSkillBinding?: boolean;
    } = {}
): void {
    writeReviewEvidence(repoRoot, taskId, reviewType, {
        verdict: 'fail',
        contextSchemaVersion: 4,
        currentSkillBinding: options.currentSkillBinding
    });
    const reviewContextPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`);
    const artifactPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}.md`);
    const receiptPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-receipt.json`);
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const reviewContext = JSON.parse(fs.readFileSync(reviewContextPath, 'utf8')) as Record<string, unknown>;
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    const coverageContract = reviewContext.coverage_contract as ReviewCoverageContract;
    const reviewExecution = resolveReviewExecutionFixture(reviewContext);
    assert.ok(coverageContract?.obligations?.length, 'fixture coverage contract must have obligations');
    const primaryObligation = coverageContract.obligations[0];
    const evidence = {
        location: `${requiredTestPath}:1`,
        observation: `The changed focused test ${requiredTestPath} requires a current task-owned focused validation run.`
    };
    const marker = `[garda:evidence-only:missing-focused-validation] test=${requiredTestPath}; action=run-and-record-focused-test`;
    const markerField = options.markerField ?? 'title';
    const report = {
        schema_version: 2,
        task_id: taskId,
        review_type: reviewType,
        review_context_sha256: fileSha256(reviewContextPath),
        tree_state_sha256: String((reviewContext.tree_state as Record<string, unknown> | undefined)?.tree_state_sha256 || ''),
        validation_notes: [{
            id: 'N-001',
            topic: 'focused-self-validation',
            note: 'The reviewer attempted the smallest relevant focused test after prior execution evidence was unavailable.',
            command: `node scripts/node-foundation/build-scripts.cjs test.js ${requiredTestPath}`,
            command_outcome: 'unavailable',
            diagnostics: 'The isolated reviewer environment could not execute the repository test wrapper.',
            evidence: [evidence]
        }],
        coverage_ledger: {
            coverage_contract_sha256: coverageContract.contract_sha256,
            entries: coverageContract.obligations.map((obligation, index) => ({
                obligation_id: obligation.id,
                evidence: [{
                    location: `${requiredTestPath}:1`,
                    observation: `Reviewed coverage obligation ${obligation.id} for ${obligation.target}.`
                }],
                finding_ids: index === 0 ? ['F-000'] : []
            }))
        },
        review_execution: reviewExecution.declaration,
        findings: {
            critical: [],
            high: [],
            medium: [{
                id: 'F-000',
                title: markerField === 'title' ? marker : 'Missing focused validation evidence for the named changed test.',
                description: markerField === 'description'
                    ? marker
                    : 'The review handoff does not include current focused validation evidence for the named changed test.',
                evidence: [evidence],
                coverage_obligation_ids: [primaryObligation.id]
            }],
            low: []
        },
        residual_risks: [],
        reviewer_notes: ['Findings-only JSON artifact used for focused-validation recovery routing.']
    };
    const artifactText = `${JSON.stringify(report, null, 2)}\n`;
    fs.writeFileSync(artifactPath, artifactText, 'utf8');
    const artifactSha256 = fileSha256(artifactPath);
    const reviewContextSha256 = fileSha256(reviewContextPath);
    const reviewTreeStateSha256 = String((reviewContext.tree_state as Record<string, unknown> | undefined)?.tree_state_sha256 || '');
    const metrics = preflight.metrics as Record<string, unknown> | undefined;
    const scopeSha256 = String(metrics?.scope_sha256 || metrics?.changed_files_sha256 || '').trim().toLowerCase() || null;
    const reviewScopeSha256 = computeReviewRelevantScopeFingerprint(preflight, repoRoot).review_scope_sha256;
    const codeScopeSha256 = computeReviewReuseCodeScopeFingerprint(reviewType, preflight, repoRoot).code_scope_sha256;
    const findingsValidation = validateReviewFindingsContract({
        content: artifactText,
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        expectedReviewContextSha256: reviewContextSha256,
        expectedTreeStateSha256: reviewTreeStateSha256,
        coverageContract,
        expectedReviewExecutionContract: reviewExecution.contract,
        repoRoot
    });
    assert.equal(findingsValidation.valid, true, findingsValidation.violations.join('\n'));
    const validationArtifactPath = getReviewFindingsValidationArtifactPath(artifactPath);
    const validationArtifact = buildReviewFindingsValidationArtifact({
        taskId,
        reviewType,
        validation: findingsValidation,
        reviewOutputSha256: artifactSha256,
        reviewArtifactPath: artifactPath,
        reviewArtifactSha256: artifactSha256,
        reviewContextPath,
        reviewContextSha256,
        preflightPath,
        preflightSha256: fileSha256(preflightPath),
        scopeSha256,
        reviewScopeSha256,
        codeScopeSha256,
        reviewTreeStateSha256,
        coverageContract
    });
    const validationArtifactSha256 = sha256Json(validationArtifact);
    const validationArtifactSnapshotPath = getReviewFindingsValidationArtifactSnapshotPath(
        validationArtifactPath,
        validationArtifactSha256
    );
    writeJson(validationArtifactPath, validationArtifact);
    writeJson(validationArtifactSnapshotPath, validationArtifact);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    receipt.review_artifact_sha256 = artifactSha256;
    receipt.review_output_sha256 = artifactSha256;
    receipt.review_coverage = findingsValidation.coverage_validation;
    receipt.review_output_format = 'findings_json';
    receipt.review_output_schema_version = findingsValidation.report?.schema_version ?? null;
    receipt.review_findings_report_sha256 = findingsValidation.report ? sha256Json(findingsValidation.report) : null;
    receipt.review_findings_report = findingsValidation.report;
    Object.assign(receipt, reviewExecution.bindings);
    receipt.scope_sha256 = scopeSha256;
    receipt.review_scope_sha256 = reviewScopeSha256;
    receipt.code_scope_sha256 = codeScopeSha256;
    receipt.review_findings_validation = {
        artifact_path: path.normalize(validationArtifactPath).replace(/\\/g, '/'),
        artifact_sha256: validationArtifactSha256,
        snapshot_path: path.normalize(validationArtifactSnapshotPath).replace(/\\/g, '/'),
        snapshot_sha256: validationArtifactSha256,
        status: validationArtifact.validation_result.status,
        accepted: validationArtifact.validation_result.accepted,
        validation_result_sha256: validationArtifact.validation_result_sha256,
        violation_count: validationArtifact.validation_result.violations.length
    };
    receipt.review_output_contract = {
        schema_version: 1,
        format: 'findings_json',
        report_sha256: findingsValidation.report ? sha256Json(findingsValidation.report) : null,
        validation_artifact_sha256: validationArtifactSha256,
        validation_result_sha256: validationArtifact.validation_result_sha256,
        raw_output_sha256: artifactSha256,
        review_artifact_sha256: artifactSha256,
        review_context_sha256: reviewContextSha256,
        review_tree_state_sha256: reviewTreeStateSha256,
        ...reviewExecution.bindings,
        coverage_contract_sha256: coverageContract.contract_sha256,
        reviewer_identity: `agent:${reviewType}-reviewer`,
        reviewer_provenance_event_sha256: (receipt.reviewer_provenance as Record<string, unknown> | undefined)?.event_sha256 ?? null
    };
    writeJson(receiptPath, receipt);
}

function writeRejectedFindingsValidationReviewEvidence(
    repoRoot: string,
    taskId: string,
    reviewType: string,
    options: {
        preserveStaleReceipt?: boolean;
        apiCorrectionProviderInvocationId?: string;
        currentSkillBinding?: boolean;
        malformed?: boolean;
        noContinuation?: boolean;
    } = {}
): void {
    writeReviewEvidence(repoRoot, taskId, reviewType, {
        verdict: 'pass',
        contextSchemaVersion: 4,
        currentSkillBinding: options.currentSkillBinding
    });
    const reviewContextPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`);
    const artifactPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}.md`);
    const receiptPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-receipt.json`);
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const reviewContext = JSON.parse(fs.readFileSync(reviewContextPath, 'utf8')) as Record<string, unknown>;
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    const coverageContract = reviewContext.coverage_contract as ReviewCoverageContract;
    const reviewExecution = resolveReviewExecutionFixture(reviewContext);
    const reviewContextSha256 = fileSha256(reviewContextPath);
    const reviewTreeStateSha256 = String((reviewContext.tree_state as Record<string, unknown> | undefined)?.tree_state_sha256 || '');
    const metrics = preflight.metrics as Record<string, unknown> | undefined;
    const scopeSha256 = String(metrics?.scope_sha256 || metrics?.changed_files_sha256 || '').trim().toLowerCase() || null;
    const artifactText = options.malformed ? '{ malformed reviewer output\n' : `${JSON.stringify({
        schema_version: 2,
        task_id: taskId,
        review_type: reviewType,
        review_context_sha256: reviewContextSha256,
        tree_state_sha256: reviewTreeStateSha256,
        validation_notes: [],
        coverage_ledger: {
            coverage_contract_sha256: coverageContract.contract_sha256,
            entries: [{
                obligation_id: coverageContract.obligations[0]?.id || 'FILE-001',
                evidence: [{
                    location: 'src/app.ts:1',
                    observation: 'Intentionally incomplete report used to trigger system validation rejection.'
                }],
                finding_ids: []
            }]
        },
        review_execution: reviewExecution.declaration,
        findings: { critical: [], high: [], medium: [], low: [] },
        residual_risks: [],
        reviewer_notes: []
    }, null, 2)}\n`;
    fs.writeFileSync(artifactPath, artifactText, 'utf8');
    const validation = validateReviewFindingsContract({
        content: artifactText,
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        expectedReviewContextSha256: reviewContextSha256,
        expectedTreeStateSha256: reviewTreeStateSha256,
        coverageContract,
        expectedReviewExecutionContract: reviewExecution.contract,
        repoRoot
    });
    assert.equal(validation.valid, false);
    const validationArtifactPath = getReviewFindingsValidationArtifactPath(artifactPath);
    const validationArtifact = buildReviewFindingsValidationArtifact({
        taskId,
        reviewType,
        validation,
        reviewOutputSha256: fileSha256(artifactPath),
        reviewArtifactPath: artifactPath,
        reviewArtifactSha256: null,
        reviewContextPath,
        reviewContextSha256,
        preflightPath,
        preflightSha256: fileSha256(preflightPath),
        scopeSha256,
        reviewScopeSha256: null,
        codeScopeSha256: null,
        reviewTreeStateSha256,
        coverageContract
    });
    writeJson(validationArtifactPath, validationArtifact);
    const launchArtifactPath = path.join(
        repoRoot,
        'garda-agent-orchestrator',
        'runtime',
        'tmp',
        'reviews',
        taskId,
        reviewType,
        'reviewer-launch.json'
    );
    const launchArtifact = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
    // A completed, correctable attempt retains its original reviewer output at the bound path.
    fs.writeFileSync(String(launchArtifact.review_output_path), artifactText, 'utf8');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    const reviewerInvocationEventSha256 = String(
        (receipt.reviewer_provenance as Record<string, unknown> | undefined)?.event_sha256 || ''
    ).trim().toLowerCase();
    assert.match(reviewerInvocationEventSha256, /^[0-9a-f]{64}$/u);
    const correctionArtifact = buildReviewOutputCorrectionArtifact({
        taskId,
        reviewType,
        rejectedOutputPath: artifactPath,
        rejectedOutputSha256: fileSha256(artifactPath),
        reviewContextPath,
        reviewContextSha256,
        reviewTreeStateSha256,
        reviewerIdentity: String(launchArtifact.reviewer_identity || 'agent:code-reviewer'),
        reviewerAttemptId: String(
            launchArtifact.reviewer_launch_attempt_id
            || launchArtifact.provider_invocation_id
            || 'fixture-correction-attempt'
        ),
        reviewerInvocationEventSha256,
        validationArtifactPath,
        validationArtifactSha256: fileSha256(validationArtifactPath),
        violations: validation.violations,
        capabilities: {
            live_reviewer_continuation: !options.apiCorrectionProviderInvocationId && !options.noContinuation,
            api_conversation_continuation: Boolean(options.apiCorrectionProviderInvocationId),
            correction_only_invocation: true
        },
        providerId: options.apiCorrectionProviderInvocationId ? 'Codex' : null,
        providerInvocationId: options.apiCorrectionProviderInvocationId || String(launchArtifact.provider_invocation_id || 'test-code-invocation'),
        sessionAvailability: options.apiCorrectionProviderInvocationId ? 'pending' : undefined
    });
    persistReviewOutputCorrection({
        repoRoot,
        reviewArtifactPath: artifactPath,
        rawOutput: artifactText,
        artifact: correctionArtifact
    });
    if (!options.preserveStaleReceipt) {
        fs.rmSync(receiptPath, { force: true });
    }
}

function writeAcceptedFindingsDispositionReviewEvidence(
    repoRoot: string,
    taskId: string,
    reviewType: string,
    options: {
        findingSeverity?: 'medium' | 'low';
        followUpFindingCount?: number;
        currentSkillBinding?: boolean;
    } = {}
): void {
    writeReviewEvidence(repoRoot, taskId, reviewType, {
        verdict: 'pass',
        contextSchemaVersion: 4,
        currentSkillBinding: options.currentSkillBinding
    });
    const reviewContextPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-review-context.json`);
    const artifactPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}.md`);
    const receiptPath = path.join(reviewsRoot(repoRoot), `${taskId}-${reviewType}-receipt.json`);
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const reviewContext = JSON.parse(fs.readFileSync(reviewContextPath, 'utf8')) as Record<string, unknown>;
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    const coverageContract = reviewContext.coverage_contract as ReviewCoverageContract;
    const reviewExecution = resolveReviewExecutionFixture(reviewContext);
    const findingSeverity = options.findingSeverity ?? 'medium';
    const followUpFindingCount = options.followUpFindingCount ?? 1;
    const followUpFindingIds = Array.from({ length: followUpFindingCount }, (_, index) => `F-${String(index + 1).padStart(3, '0')}`);
    const followUpFindings = followUpFindingIds.map((findingId, index) => {
        const obligation = coverageContract.obligations[index] || coverageContract.obligations[0];
        return {
            id: findingId,
            title: `Accepted follow-up finding ${index + 1}`,
            description: 'Balanced policy should materialize this accepted finding as a follow-up task.',
            evidence: [{
                location: 'src/app.ts:1',
                observation: 'The accepted finding remains non-blocking only after follow-up materialization.'
            }],
            coverage_obligation_ids: [obligation.id]
        };
    });
    const reviewContextSha256 = fileSha256(reviewContextPath);
    const reviewTreeStateSha256 = String((reviewContext.tree_state as Record<string, unknown> | undefined)?.tree_state_sha256 || '');
    const artifactText = `${JSON.stringify({
        schema_version: 2,
        task_id: taskId,
        review_type: reviewType,
        review_context_sha256: reviewContextSha256,
        tree_state_sha256: reviewTreeStateSha256,
        validation_notes: [{
            id: 'N-001',
            topic: 'follow-up disposition',
            note: 'Reviewed accepted follow-up disposition routing.',
            evidence: [{
                location: 'src/app.ts:1',
                observation: 'Accepted finding should be materialized as a follow-up task.'
            }]
        }],
        coverage_ledger: {
            coverage_contract_sha256: coverageContract.contract_sha256,
            entries: coverageContract.obligations.map((obligation, index) => ({
                obligation_id: obligation.id,
                evidence: [{
                    location: 'src/app.ts:1',
                    observation: `Covered obligation ${obligation.id} for accepted follow-up disposition routing.`
                }],
                finding_ids: followUpFindingIds[index] ? [followUpFindingIds[index]] : []
            }))
        },
        review_execution: reviewExecution.declaration,
        findings: {
            critical: [],
            high: [],
            medium: findingSeverity === 'medium' ? followUpFindings : [],
            low: findingSeverity === 'low' ? followUpFindings : []
        },
        residual_risks: [],
        reviewer_notes: []
    }, null, 2)}\n`;
    fs.writeFileSync(artifactPath, artifactText, 'utf8');
    const artifactSha256 = fileSha256(artifactPath);
    const metrics = preflight.metrics as Record<string, unknown> | undefined;
    const scopeSha256 = String(metrics?.scope_sha256 || metrics?.changed_files_sha256 || '').trim().toLowerCase() || null;
    const reviewScopeSha256 = computeReviewRelevantScopeFingerprint(preflight, repoRoot).review_scope_sha256;
    const codeScopeSha256 = computeReviewReuseCodeScopeFingerprint(reviewType, preflight, repoRoot).code_scope_sha256;
    const validation = validateReviewFindingsContract({
        content: artifactText,
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        expectedReviewContextSha256: reviewContextSha256,
        expectedTreeStateSha256: reviewTreeStateSha256,
        coverageContract,
        expectedReviewExecutionContract: reviewExecution.contract,
        repoRoot
    });
    assert.equal(validation.valid, true, validation.violations.join('\n'));
    const validationArtifactPath = getReviewFindingsValidationArtifactPath(artifactPath);
    const validationArtifact = buildReviewFindingsValidationArtifact({
        taskId,
        reviewType,
        validation,
        reviewOutputSha256: artifactSha256,
        reviewArtifactPath: artifactPath,
        reviewArtifactSha256: artifactSha256,
        reviewContextPath,
        reviewContextSha256,
        preflightPath,
        preflightSha256: fileSha256(preflightPath),
        scopeSha256,
        reviewScopeSha256,
        codeScopeSha256,
        reviewTreeStateSha256,
        coverageContract
    });
    const validationArtifactSha256 = sha256Json(validationArtifact);
    const validationArtifactSnapshotPath = getReviewFindingsValidationArtifactSnapshotPath(
        validationArtifactPath,
        validationArtifactSha256
    );
    writeJson(validationArtifactPath, validationArtifact);
    writeJson(validationArtifactSnapshotPath, validationArtifact);
    const policyResolution = resolveLockedReviewFindingPolicyFromPreflight(preflight);
    const dispositionArtifactPath = getReviewFindingsDispositionArtifactPath(artifactPath);
    const dispositionArtifact = buildReviewFindingsDispositionArtifact({
        taskId,
        reviewType,
        validationArtifact,
        validationArtifactPath,
        validationArtifactSha256,
        policyResolution
    });
    const dispositionArtifactSha256 = sha256Json(dispositionArtifact);
    const dispositionArtifactSnapshotPath = getReviewFindingsDispositionArtifactSnapshotPath(
        dispositionArtifactPath,
        dispositionArtifactSha256
    );
    writeJson(dispositionArtifactPath, dispositionArtifact);
    writeJson(dispositionArtifactSnapshotPath, dispositionArtifact);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    receipt.review_artifact_sha256 = artifactSha256;
    receipt.review_output_sha256 = artifactSha256;
    receipt.review_coverage = validation.coverage_validation;
    receipt.review_output_format = 'findings_json';
    receipt.review_output_schema_version = validation.report?.schema_version ?? null;
    receipt.review_findings_report_sha256 = validation.report ? sha256Json(validation.report) : null;
    receipt.review_findings_report = validation.report;
    Object.assign(receipt, reviewExecution.bindings);
    receipt.scope_sha256 = scopeSha256;
    receipt.review_scope_sha256 = reviewScopeSha256;
    receipt.code_scope_sha256 = codeScopeSha256;
    receipt.review_findings_validation = {
        artifact_path: path.normalize(validationArtifactPath).replace(/\\/g, '/'),
        artifact_sha256: validationArtifactSha256,
        snapshot_path: path.normalize(validationArtifactSnapshotPath).replace(/\\/g, '/'),
        snapshot_sha256: validationArtifactSha256,
        status: validationArtifact.validation_result.status,
        accepted: validationArtifact.validation_result.accepted,
        validation_result_sha256: validationArtifact.validation_result_sha256,
        violation_count: validationArtifact.validation_result.violations.length
    };
    receipt.review_findings_disposition = dispositionArtifact.disposition_result;
    receipt.review_findings_disposition_artifact = {
        artifact_path: path.normalize(dispositionArtifactPath).replace(/\\/g, '/'),
        artifact_sha256: dispositionArtifactSha256,
        snapshot_path: path.normalize(dispositionArtifactSnapshotPath).replace(/\\/g, '/'),
        snapshot_sha256: dispositionArtifactSha256,
        disposition_result_sha256: dispositionArtifact.disposition_result_sha256,
        policy_id: dispositionArtifact.disposition_result.policy_id,
        policy_source: dispositionArtifact.disposition_result.policy_source,
        item_count: dispositionArtifact.summary.item_count,
        fix_now_count: dispositionArtifact.summary.fix_now_count,
        follow_up_pending_count: dispositionArtifact.summary.follow_up_pending_count,
        ignored_count: dispositionArtifact.summary.ignored_count,
        blocking_count: dispositionArtifact.summary.blocking_count
    };
    receipt.review_output_contract = {
        schema_version: 1,
        format: 'findings_json',
        report_sha256: validation.report ? sha256Json(validation.report) : null,
        validation_artifact_sha256: validationArtifactSha256,
        validation_result_sha256: validationArtifact.validation_result_sha256,
        disposition_artifact_sha256: dispositionArtifactSha256,
        disposition_result_sha256: dispositionArtifact.disposition_result_sha256,
        raw_output_sha256: artifactSha256,
        review_artifact_sha256: artifactSha256,
        review_context_sha256: reviewContextSha256,
        review_tree_state_sha256: reviewTreeStateSha256,
        ...reviewExecution.bindings,
        coverage_contract_sha256: coverageContract.contract_sha256,
        reviewer_identity: `agent:${reviewType}-reviewer`,
        reviewer_provenance_event_sha256: (receipt.reviewer_provenance as Record<string, unknown> | undefined)?.event_sha256 ?? null
    };
    writeJson(receiptPath, receipt);
}

function writeFocusedIntermediateEvidence(
    repoRoot: string,
    taskId: string,
    options: {
        artifactHash?: string;
        commandSource?: 'node-test' | 'targeted-test' | 'typecheck' | 'validation';
        eventArtifactPath?: string;
        eventOutcome?: 'PASSED' | 'FAILED';
        exitCode?: number;
        recordStatus?: 'PASSED' | 'FAILED';
        recordTaskId?: string;
        timestampUtc?: string;
        command?: string;
        mutateOutputArtifactAfterRecord?: boolean;
        eventOutputArtifactHash?: string;
        includeCurrentBindings?: boolean;
    } = {}
): void {
    const commandSource = options.commandSource ?? 'targeted-test';
    const command = options.command ?? 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/gates/focused-evidence.test.ts';
    const commandHash = sha256Text(command).slice(0, 12);
    const artifactPath = path.join(
        reviewsRoot(repoRoot),
        `${taskId}-intermediate-command-${commandSource}-${commandHash}.json`
    );
    const outputPath = path.join(
        reviewsRoot(repoRoot),
        `${taskId}-intermediate-command-${commandSource}-${commandHash}.log`
    );
    const exitCode = options.exitCode ?? 0;
    const recordStatus = options.recordStatus ?? 'PASSED';
    fs.writeFileSync(outputPath, 'focused validation passed\n', 'utf8');
    const outputArtifactSha256 = fileSha256(outputPath);
    const outputArtifactSizeBytes = fs.statSync(outputPath).size;
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const currentBindings = options.includeCurrentBindings === false
        ? {}
        : {
            preflight_path: normalizeForTimeline(preflightPath),
            preflight_sha256: fileSha256(preflightPath),
            coverage_contract_sha256: currentReviewCoverageContractSha256(repoRoot)
        };
    writeJson(artifactPath, {
        schema_version: 1,
        task_id: options.recordTaskId ?? taskId,
        command_source: commandSource,
        command,
        status: recordStatus,
        exit_code: exitCode,
        duration_ms: 1,
        output_artifact: outputPath,
        output_artifact_sha256: options.eventOutputArtifactHash ?? outputArtifactSha256,
        output_artifact_size_bytes: outputArtifactSizeBytes,
        ...currentBindings,
        output_telemetry: {}
    });
    appendEvent(repoRoot, taskId, 'INTERMEDIATE_COMMAND_RUN', options.eventOutcome ?? recordStatus, {
        command_source: commandSource,
        command,
        artifact_path: normalizeForTimeline(options.eventArtifactPath ?? artifactPath),
        artifact_sha256: options.artifactHash ?? fileSha256(artifactPath),
        output_artifact_path: normalizeForTimeline(outputPath),
        output_artifact_sha256: outputArtifactSha256,
        output_artifact_size_bytes: outputArtifactSizeBytes,
        ...currentBindings,
        exit_code: exitCode
    }, options.timestampUtc);
    if (options.mutateOutputArtifactAfterRecord) {
        fs.writeFileSync(outputPath, 'tampered focused validation output\n', 'utf8');
    }
}

function launchInputEvidenceFixture(taskId: string, reviewType: string): Record<string, unknown> {
    const copyPastePrompt = `Delegated ${reviewType} reviewer launch prompt for ${taskId}.`;
    const copyPastePromptSha256 = sha256Text(copyPastePrompt);
    return {
        copy_paste_reviewer_launch_prompt: copyPastePrompt,
        copy_paste_reviewer_launch_prompt_sha256: copyPastePromptSha256,
        launch_input_mode: 'copy_paste_prompt',
        launch_input_sha256: copyPastePromptSha256,
        launch_input_copy_paste_reviewer_launch_prompt_sha256: copyPastePromptSha256
    };
}

/** record-review-result records the correction package it persists; a restart can supersede only that package. */
function recordCodeCorrectionPackage(repoRoot: string): string {
    const correctionPackagePath = getReviewOutputCorrectionArtifactPath(
        path.join(reviewsRoot(repoRoot), `${TASK_ID}-code.md`)
    );
    appendEvent(repoRoot, TASK_ID, 'REVIEW_OUTPUT_CORRECTION_REQUIRED', 'INFO', {
        task_id: TASK_ID,
        review_type: 'code',
        correction_artifact_path: correctionPackagePath.replace(/\\/g, '/'),
        correction_package_sha256: fileSha256(correctionPackagePath)
    }, undefined, 'orchestrator');
    return correctionPackagePath;
}

export {
    currentReviewCoverageContractSha256,
    recordCodeCorrectionPackage,
    writeAcceptedFindingsDispositionReviewEvidence,
    writeFocusedIntermediateEvidence,
    writeJsonFocusedValidationReviewEvidence,
    writeRejectedFindingsValidationReviewEvidence,
    writeReviewEvidence
};
