import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import { buildReviewReceiptReviewerInvocationProvenance } from '../../../../src/gate-runtime/review/review-receipt-provenance';
import type { TaskEventIntegrity } from '../../../../src/gate-runtime/timeline/task-events-io-types';
import { seedAuthenticatedReviewerLaunchFixture } from '../next-step/next-step-reviewer-launch-fixtures';
import { resolveReviewContextExecutionEvidenceBindings } from '../../../../src/gates/review/review-evidence-contract';
import { buildReviewCoverageContract } from '../../../../src/gates/review/review-coverage-ledger';
import {
    buildReviewFindingsDispositionArtifact, getReviewFindingsDispositionArtifactSnapshotPath
} from '../../../../src/gates/review/review-findings-disposition-artifact';
import {
    getReviewFindingsValidationArtifactSnapshotPath, type ReviewFindingsValidationArtifact
} from '../../../../src/gates/review/review-findings-validation-artifact';
import {
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence
} from '../../../../src/gates/review/review-finding-disposition';
import { appendEvent, seedCompletedReviewerLaunchAndInvocation } from '../next-step/next-step-full-suite-fixtures';

export const TASK_ID = 'T-REVIEW-FOLLOWUP';
export const REVIEW_TYPE = 'code';

export const tempRoots: string[] = [];

export function normalizeForArtifact(filePath: string): string {
    return filePath.replace(/\\/g, '/');
}

export function sha256JsonPayload(value: unknown): string {
    return createHash('sha256')
        .update(`${JSON.stringify(value, null, 2)}\n`)
        .digest('hex');
}

export function fileSha256(filePath: string): string {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function textSha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function writeJson(filePath: string, value: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function readJson(filePath: string): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

export function seedTaskQueue(repoRoot: string, taskId = TASK_ID, profile = 'strict'): void {
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
        '# TASK.md',
        '',
        '## Active Queue',
        '',
        '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
        '|---|---|---|---|---|---|---|---|---|',
        `| ${taskId} | IN_PROGRESS | P1 | workflow/review-follow-up-tasks | Parent task | gpt-5.5 | 2026-07-13 | ${profile} | Parent notes. |`,
        ''
    ].join('\n'), 'utf8');
}

export function makeRepo(taskId = TASK_ID, profile = 'strict'): string {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-followups-'));
    tempRoots.push(repoRoot);
    seedTaskQueue(repoRoot, taskId, profile);
    return repoRoot;
}

export interface SeededReviewArtifacts {
    reviewArtifactPath: string;
    validationArtifactPath: string;
    dispositionArtifactPath: string;
    receiptPath: string;
    validationArtifactSha256: string;
    validationResultSha256: string;
    dispositionArtifactSha256: string;
    dispositionResultSha256: string;
    receiptSha256: string;
}

export function emptyFindingsBySeverity(): Record<'critical' | 'high' | 'medium' | 'low', Record<string, unknown>[]> {
    return {
        critical: [],
        high: [],
        medium: [],
        low: []
    };
}

export function seedReviewArtifacts(repoRoot: string, options: {
    title?: string;
    description?: string;
    dispositionSourceValidationSha256?: string;
    includeFixNowFinding?: boolean;
    includeGroupedAttestation?: boolean;
    validationStatus?: 'accepted' | 'rejected';
    reviewType?: string;
    followUpSeverity?: 'critical' | 'high' | 'medium' | 'low';
    minimumFixProfile?: 'free' | 'fast' | 'balanced';
    taskId?: string;
    artifactStem?: string;
    receiptPath?: string;
    includeFullSuiteValidation?: boolean;
    includeReuseScopeBindings?: boolean;
    emptyFindings?: boolean;
    evidenceLocations?: string[];
    secondDeferredFinding?: boolean;
    sameFindingTextAtDifferentLocation?: boolean;
    reviewMode?: 'FULL' | 'DELTA';
    nativeLaunch?: boolean;
    auditDeltaContext?: boolean;
    residualRisk?: boolean;
    includeBaselineScope?: boolean;
} = {}): SeededReviewArtifacts {
    const taskId = options.taskId || TASK_ID;
    const reviewType = options.reviewType || REVIEW_TYPE;
    const followUpSeverity = options.followUpSeverity || 'medium';
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const artifactStem = options.artifactStem || `${taskId}-${reviewType}`;
    const reviewArtifactPath = path.join(reviewsRoot, `${artifactStem}.md`);
    const validationArtifactPath = path.join(reviewsRoot, `${artifactStem}-findings-validation.json`);
    const dispositionArtifactPath = path.join(reviewsRoot, `${artifactStem}-findings-disposition.json`);
    const receiptPath = options.receiptPath
        ? path.resolve(options.receiptPath)
        : path.join(reviewsRoot, `${artifactStem}-receipt.json`);
    const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
    const compileGatePath = path.join(reviewsRoot, `${taskId}-compile-gate.json`);
    fs.mkdirSync(reviewsRoot, { recursive: true });
    fs.writeFileSync(reviewArtifactPath,
        options.includeReuseScopeBindings ? `${reviewType.toUpperCase()} REVIEW PASSED\n` : 'review output\n', 'utf8');
    const preflightSha256 = fs.existsSync(preflightPath) ? fileSha256(preflightPath) : null;
    const compileGate = fs.existsSync(compileGatePath) ? readJson(compileGatePath) : null;
    const taskEventsPath = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events', `${taskId}.jsonl`);
    const compileTimelineTimestamp = fs.existsSync(taskEventsPath)
        ? fs.readFileSync(taskEventsPath, 'utf8')
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .filter((event) => event.event_type === 'COMPILE_GATE_PASSED')
            .at(-1)?.timestamp_utc
        : null;
    const compileGateTimestamp = String(compileTimelineTimestamp || compileGate?.timestamp_utc || '').trim() || null;
    const reviewContextPath = path.join(reviewsRoot, `${artifactStem}-review-context.json`);
    const auditExecution = options.auditDeltaContext ? {
        mode: 'DELTA',
        source: 'remediation_delta',
        contract_sha256: '2'.repeat(64),
        full_review_scope_sha256: '3'.repeat(64),
        complete_scope_lineage_sha256: '4'.repeat(64),
        finding_reconciliation: {}
    } : null;
    const auditExecutionBindings = auditExecution ? resolveReviewContextExecutionEvidenceBindings({
        schema_version: 4, review_execution: auditExecution
    }).bindings : null;
    const reviewExecutionEvidence = auditExecutionBindings ?? {
        review_execution_mode: options.reviewMode ?? 'FULL',
        review_execution_contract_sha256: '2'.repeat(64),
        review_execution_full_scope_sha256: '3'.repeat(64),
        review_execution_complete_scope_lineage_sha256: '4'.repeat(64),
        review_execution_finding_reconciliation_sha256: '5'.repeat(64)
    };
    const reviewTreeStateSha256 = sha256JsonPayload({ task_id: taskId, review_type: reviewType });
    const coverageContract = options.includeReuseScopeBindings
        ? buildReviewCoverageContract({ reviewType, changedFiles: [] }) : null;
    let reviewContextSha256: string | null = null;
    if (preflightSha256 && compileGateTimestamp) {
        writeJson(reviewContextPath, {
            ...(options.includeReuseScopeBindings ? { schema_version: auditExecution ? 4 : 3 } : {}),
            ...(coverageContract ? { coverage_contract: coverageContract } : {}),
            task_id: taskId,
            review_type: reviewType,
            preflight_path: normalizeForArtifact(preflightPath),
            preflight_sha256: preflightSha256,
            tree_state: {
                tree_state_sha256: reviewTreeStateSha256
            },
            reviewer_routing: {
                actual_execution_mode: 'delegated_subagent',
                reviewer_session_id: `agent:${reviewType}-reviewer`
            },
            review_execution: auditExecution ?? reviewExecutionEvidence,
            full_suite_validation: options.includeFullSuiteValidation === false ? null : {
                ...(options.includeReuseScopeBindings ? {
                    enabled: false, command: '__FULL_SUITE_COMMAND_UNCONFIGURED__', placement: 'after_compile_before_reviews'
                } : {}),
                cycle_binding_valid: true,
                matches_current_preflight: true,
                matches_current_compile_gate: true,
                compile_gate_timestamp_utc: compileGateTimestamp,
                cycle_binding: {
                    preflight_sha256: preflightSha256,
                    compile_gate_timestamp: compileGateTimestamp
                }
            }
        });
        reviewContextSha256 = fileSha256(reviewContextPath);
    }

    const findingsBySeverity = emptyFindingsBySeverity();
    if (!options.emptyFindings) findingsBySeverity[followUpSeverity].push({
        id: 'F-001',
        severity: followUpSeverity,
        ...(options.minimumFixProfile ? { minimum_fix_profile: options.minimumFixProfile } : {}),
        title: options.title || 'Persist follow-up evidence',
        description: options.description || 'The review found a deferred workflow issue that needs a backlog task.',
        evidence_locations: options.evidenceLocations || ['src/gates/review/example.ts:10', 'tests/node/gates/review/example.test.ts:20'],
        coverage_obligation_ids: ['C-001']
    });
    if (options.secondDeferredFinding) findingsBySeverity[followUpSeverity].push({
        ...findingsBySeverity[followUpSeverity][0], id: 'F-002',
        ...(options.sameFindingTextAtDifferentLocation
            ? { evidence_locations: ['src/gates/review/example.ts:11', 'tests/node/gates/review/example.test.ts:21'] }
            : { title: 'Second deferred test finding' })
    });
    if (options.includeFixNowFinding) {
        findingsBySeverity.high.push({
            id: 'F-002',
            severity: 'high',
            title: 'Fix blocking evidence first',
            description: 'The review also found a blocking issue that must be fixed in the current task.',
            evidence_locations: ['src/gates/review/blocking-example.ts:30'],
            coverage_obligation_ids: ['C-002']
        });
    }
    const risks = options.residualRisk ? [{ id: 'R-001', description: 'Queue preview can change before publication.',
        evidence_locations: ['src/gates/review/example.ts:13'] }] : [];
    if (options.includeReuseScopeBindings) {
        writeJson(reviewArtifactPath, {
            schema_version: 2,
            task_id: taskId,
            review_type: reviewType,
            review_context_sha256: reviewContextSha256,
            tree_state_sha256: reviewTreeStateSha256,
            findings: findingsBySeverity,
            residual_risks: risks,
            validation_notes: [],
            coverage_ledger: { coverage_contract_sha256: coverageContract?.contract_sha256, entries: [] }
        });
    }
    const validationResult = {
        status: options.validationStatus || 'accepted',
        accepted: true,
        detected: true,
        violations: [],
        coverage_status: null,
        normalized_inventory: {
            finding_count: Object.values(findingsBySeverity).reduce((count, findings) => count + findings.length, 0),
            residual_risk_count: risks.length,
            findings_by_severity: findingsBySeverity,
            residual_risks: risks
        },
        evidence_diagnostics: {
            validation_note_evidence_locations: [],
            coverage_evidence_locations: [],
            finding_evidence_locations: options.emptyFindings ? []
                : options.evidenceLocations || ['src/gates/review/example.ts:10', 'tests/node/gates/review/example.test.ts:20'],
            residual_risk_evidence_locations: risks.flatMap(risk => risk.evidence_locations),
            total_evidence_locations: (options.emptyFindings ? 0 : options.evidenceLocations?.length ?? 2) + risks.length
        },
        bindings: {
            input: {
                review_output_sha256: '1'.repeat(64)
            },
            output: {
                review_artifact_path: normalizeForArtifact(reviewArtifactPath),
                review_artifact_sha256: fileSha256(reviewArtifactPath)
            },
            context: {
                review_context_path: reviewContextSha256 ? normalizeForArtifact(reviewContextPath) : null,
                review_context_sha256: reviewContextSha256
            },
            scope: {
                preflight_path: preflightSha256 ? normalizeForArtifact(preflightPath) : null,
                preflight_sha256: preflightSha256,
                scope_sha256: options.includeBaselineScope ? '6'.repeat(64) : null,
                review_scope_sha256: options.includeReuseScopeBindings ? textSha256('') : null,
                code_scope_sha256: options.includeReuseScopeBindings ? textSha256('') : null
            },
            tree: {
                review_tree_state_sha256: reviewContextSha256 ? reviewTreeStateSha256 : null
            },
            coverage_contract_sha256: coverageContract?.contract_sha256 || null,
            execution: reviewExecutionEvidence
        }
    };
    const validationArtifact = {
        schema_version: 1,
        artifact_type: 'review_findings_validation',
        task_id: taskId,
        review_type: reviewType,
        validation_result: validationResult,
        validation_result_sha256: sha256JsonPayload(validationResult)
    };
    writeJson(validationArtifactPath, validationArtifact);
    const validationArtifactSha256 = fileSha256(validationArtifactPath);
    const validationSnapshotPath = getReviewFindingsValidationArtifactSnapshotPath(
        validationArtifactPath,
        validationArtifactSha256
    );
    fs.copyFileSync(validationArtifactPath, validationSnapshotPath);

    const dispositionResult = {
        schema_version: 1,
        policy_id: 'custom',
        policy_source: 'preflight_profile_policy_snapshot',
        policy_diagnostics: [],
        findings: {
            critical: { action: followUpSeverity === 'critical' ? 'create_follow_up' : 'fix_now', ids: followUpSeverity === 'critical' ? ['F-001'] : [], count: followUpSeverity === 'critical' ? 1 : 0 },
            high: { action: followUpSeverity === 'high' ? 'create_follow_up' : 'fix_now', ids: [...(followUpSeverity === 'high' ? ['F-001'] : []), ...(options.includeFixNowFinding ? ['F-002'] : [])], count: (followUpSeverity === 'high' ? 1 : 0) + (options.includeFixNowFinding ? 1 : 0) },
            medium: { action: 'create_follow_up', ids: followUpSeverity === 'medium' ? ['F-001'] : [], count: followUpSeverity === 'medium' ? 1 : 0 },
            low: { action: followUpSeverity === 'low' ? 'create_follow_up' : 'ignore', ids: followUpSeverity === 'low' ? ['F-001'] : [], count: followUpSeverity === 'low' ? 1 : 0 }
        },
        residual_risks: { action: options.residualRisk ? 'create_follow_up' : 'ignore', ids: [], count: 0 },
        counts_by_action: {
            fix_now: options.includeFixNowFinding ? 1 : 0,
            create_follow_up: 1,
            ignore: 0
        },
        blocking_count: options.includeFixNowFinding ? 1 : 0,
        blocking_ids: options.includeFixNowFinding ? ['F-002'] : [],
        non_blocking_count: 1,
        total_count: options.includeFixNowFinding ? 2 : 1,
        verdict: options.includeFixNowFinding
            ? 'fail_for_fix_now'
            : 'pass_with_follow_up_or_ignored_findings'
    };
    const reviewFindingPolicy = {
        schema_version: 1,
        policy_id: 'custom',
        findings: {
            critical: followUpSeverity === 'critical' ? 'create_follow_up' : 'fix_now',
            high: followUpSeverity === 'high' ? 'create_follow_up' : 'fix_now',
            medium: 'create_follow_up',
            low: followUpSeverity === 'low' ? 'create_follow_up' : 'ignore'
        },
        residual_risk: options.residualRisk ? 'create_follow_up' : 'ignore'
    };
    const preflight = fs.existsSync(preflightPath) ? readJson(preflightPath) : null;
    const profilePolicySnapshot = preflight?.profile_policy_snapshot as Record<string, unknown> | undefined;
    const closurePolicy = profilePolicySnapshot?.review_follow_up_task_closure_policy as
        | Record<string, unknown>
        | undefined;
    if (closurePolicy) {
        Object.assign(dispositionResult, {
            base_review_finding_policy: reviewFindingPolicy,
            review_follow_up_task_closure_policy: closurePolicy,
            review_follow_up_task_closure_policy_source: 'preflight_profile_policy_snapshot'
        });
    }
    const dispositionArtifact = options.emptyFindings || options.secondDeferredFinding || options.residualRisk ? buildReviewFindingsDispositionArtifact({
        taskId, reviewType, validationArtifact: validationArtifact as unknown as ReviewFindingsValidationArtifact,
        validationArtifactPath, validationArtifactSha256,
        policyResolution: profilePolicySnapshot?.review_finding_policy
            ? resolveLockedReviewFindingPolicyFromPreflight(preflight)
            : resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence({
                review_findings_disposition: dispositionResult
            })
    }) : {
        schema_version: 1,
        artifact_type: 'review_findings_disposition',
        task_id: taskId,
        review_type: reviewType,
        derivation_source: 'garda_locked_policy_evaluation',
        source_validation: {
            artifact_path: normalizeForArtifact(validationArtifactPath),
            artifact_sha256: options.dispositionSourceValidationSha256 || validationArtifactSha256,
            validation_result_sha256: validationArtifact.validation_result_sha256,
            status: 'accepted',
            accepted: true
        },
        policy: {
            policy_id: 'custom',
            policy_source: 'preflight_profile_policy_snapshot',
            policy_diagnostics: [],
            review_finding_policy: reviewFindingPolicy,
            ...(closurePolicy
                ? {
                    base_review_finding_policy: reviewFindingPolicy,
                    review_follow_up_task_closure_policy: closurePolicy,
                    review_follow_up_task_closure_policy_source: 'preflight_profile_policy_snapshot'
                }
                : {})
        },
        disposition_result: dispositionResult,
        disposition_result_sha256: sha256JsonPayload(dispositionResult),
        items: [
            {
                id: 'F-001',
                kind: 'finding',
                severity: followUpSeverity,
                action: 'create_follow_up',
                source_rule: `review_finding_policy.findings.${followUpSeverity}`,
                policy_source: 'preflight_profile_policy_snapshot',
                blocking: false,
                materialization_status: 'pending_follow_up_materialization',
                audit_status: 'retained_in_disposition_artifact'
            },
            ...(options.includeFixNowFinding
                ? [{
                    id: 'F-002',
                    kind: 'finding',
                    severity: 'high',
                    action: 'fix_now',
                    source_rule: 'review_finding_policy.findings.high',
                    policy_source: 'preflight_profile_policy_snapshot',
                    blocking: true,
                    materialization_status: 'requires_fix_now',
                    audit_status: 'retained_in_disposition_artifact'
                }]
                : [])
        ],
        summary: {
            item_count: options.includeFixNowFinding ? 2 : 1,
            fix_now_count: options.includeFixNowFinding ? 1 : 0,
            follow_up_pending_count: 1,
            ignored_count: 0,
            blocking_count: options.includeFixNowFinding ? 1 : 0,
            non_blocking_count: 1
        }
    };
    writeJson(dispositionArtifactPath, dispositionArtifact);
    const dispositionArtifactSha256 = fileSha256(dispositionArtifactPath);
    const dispositionSnapshotPath = getReviewFindingsDispositionArtifactSnapshotPath(
        dispositionArtifactPath,
        dispositionArtifactSha256
    );
    fs.copyFileSync(dispositionArtifactPath, dispositionSnapshotPath);

    const receipt = {
        schema_version: 2,
        task_id: taskId,
        review_type: reviewType,
        preflight_sha256: preflightSha256,
        review_context_sha256: reviewContextSha256,
        ...(options.includeBaselineScope ? { review_findings_report_sha256: fileSha256(reviewArtifactPath) } : {}),
        ...(options.nativeLaunch ? { review_output_format: 'findings_json' } : {}),
        ...(options.includeReuseScopeBindings ? {
            review_scope_sha256: textSha256(''),
            code_scope_sha256: textSha256(''),
            review_context_reuse_sha256: textSha256(`${taskId}:${reviewType}:unchanged-contract`)
        } : {}),
        ...reviewExecutionEvidence,
        review_findings_validation: {
            artifact_path: normalizeForArtifact(validationArtifactPath),
            artifact_sha256: validationArtifactSha256,
            snapshot_path: normalizeForArtifact(validationSnapshotPath),
            snapshot_sha256: validationArtifactSha256,
            status: 'accepted',
            accepted: true,
            validation_result_sha256: validationArtifact.validation_result_sha256,
            violation_count: 0
        },
        review_findings_disposition_artifact: {
            artifact_path: normalizeForArtifact(dispositionArtifactPath),
            artifact_sha256: dispositionArtifactSha256,
            snapshot_path: normalizeForArtifact(dispositionSnapshotPath),
            snapshot_sha256: dispositionArtifactSha256,
            disposition_result_sha256: dispositionArtifact.disposition_result_sha256,
            policy_id: 'custom',
            policy_source: 'preflight_profile_policy_snapshot',
            item_count: dispositionArtifact.summary.item_count,
            fix_now_count: dispositionArtifact.summary.fix_now_count,
            follow_up_pending_count: dispositionArtifact.summary.follow_up_pending_count,
            ignored_count: dispositionArtifact.summary.ignored_count,
            blocking_count: dispositionArtifact.summary.blocking_count
        },
        review_findings_disposition: dispositionArtifact.disposition_result,
        review_output_contract: {
            schema_version: 1,
            format: 'findings_json',
            validation_artifact_sha256: validationArtifactSha256,
            validation_result_sha256: validationArtifact.validation_result_sha256,
            disposition_artifact_sha256: dispositionArtifactSha256,
            disposition_result_sha256: dispositionArtifact.disposition_result_sha256,
            review_artifact_sha256: fileSha256(reviewArtifactPath),
            ...reviewExecutionEvidence
        }
    };
    writeJson(receiptPath, receipt);

    const groupedPolicy = isGroupedFollowUpPolicy(preflightPath);
    const includeAuthenticatedSnapshot = Boolean(
        reviewContextSha256
        && (groupedPolicy ? options.includeGroupedAttestation !== false : options.includeGroupedAttestation === true)
    );
    if (includeAuthenticatedSnapshot) {
        const reviewerIdentity = `agent:${reviewType}-reviewer`;
        if (options.nativeLaunch) {
            seedAuthenticatedReviewerLaunchFixture({
                repoRoot, taskId, reviewType, reviewerIdentity, reviewContextPath, reviewTreeStateSha256,
                uniqueAttempt: true, provider: 'Codex', reviewExecutionBindings: reviewExecutionEvidence,
                reviewOutputPath: reviewArtifactPath,
                appendEvent: (_root, id, type, outcome, details) => {
                    const event = appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), id,
                        type, outcome || 'INFO', type, details, { passThru: true, actor: 'orchestrator' });
                    assert.ok(event?.integrity?.event_sha256);
                    return { task_sequence: event.integrity.task_sequence,
                        prev_event_sha256: event.integrity.prev_event_sha256 ?? null, event_sha256: event.integrity.event_sha256 };
                }
            });
        } else {
            seedCompletedReviewerLaunchAndInvocation(repoRoot, taskId, reviewType, reviewerIdentity, { reviewContextPath });
        }
        const taskEventsPath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${taskId}.jsonl`
        );
        const invocationEvent = fs.readFileSync(taskEventsPath, 'utf8')
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .reverse()
            .find((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED');
        assert.ok(invocationEvent);
        const invocationIntegrity = invocationEvent.integrity as Record<string, unknown>;
        const invocationDetails = invocationEvent.details as Record<string, unknown>;
        const reviewContext = readJson(reviewContextPath);
        const treeState = reviewContext.tree_state as Record<string, unknown>;
        Object.assign(receipt, {
            review_artifact_sha256: fileSha256(reviewArtifactPath),
            reviewer_execution_mode: 'delegated_subagent',
            reviewer_identity: reviewerIdentity,
            review_tree_state_sha256: treeState.tree_state_sha256,
            trust_level: 'INDEPENDENT_AUDITED',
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
                reviewer_identity: reviewerIdentity,
                review_context_sha256: fileSha256(reviewContextPath),
                review_tree_state_sha256: treeState.tree_state_sha256,
                routing_event_sha256: invocationDetails.routing_event_sha256
            }
        });
        if (options.nativeLaunch) {
            const provenance = buildReviewReceiptReviewerInvocationProvenance('REVIEWER_INVOCATION_ATTESTED',
                invocationIntegrity as unknown as TaskEventIntegrity, invocationDetails);
            assert.ok(provenance);
            Object.assign(receipt, { reviewer_provenance: provenance, review_result_recorded_at_utc: new Date().toISOString() });
        }
        writeJson(receiptPath, receipt);
    }

    const receiptSha256 = fileSha256(receiptPath);
    if (includeAuthenticatedSnapshot) {
        const receiptRecord = receipt as Record<string, unknown>;
        const receiptSnapshotPath = receiptPath.replace(/\.json$/u, `-${receiptSha256}.json`);
        fs.copyFileSync(receiptPath, receiptSnapshotPath);
        const reviewArtifactSha256 = fileSha256(reviewArtifactPath);
        const reviewArtifactSnapshotPath = reviewArtifactPath.replace(
            /\.md$/u,
            `-artifact-${reviewArtifactSha256}.md`
        );
        fs.copyFileSync(reviewArtifactPath, reviewArtifactSnapshotPath);
        appendEvent(repoRoot, taskId, 'REVIEW_RECORDED', 'PASS', {
            task_id: taskId,
            review_type: reviewType,
            review_context_sha256: receiptRecord.review_context_sha256,
            preflight_sha256: preflightSha256,
            review_execution_mode: reviewExecutionEvidence.review_execution_mode,
            review_findings_disposition_artifact: receipt.review_findings_disposition_artifact,
            review_tree_state_sha256: receiptRecord.review_tree_state_sha256,
            review_artifact_sha256: reviewArtifactSha256,
            reviewer_execution_mode: receiptRecord.reviewer_execution_mode,
            reviewer_identity: receiptRecord.reviewer_identity,
            reviewer_provenance: receiptRecord.reviewer_provenance,
            receipt_path: normalizeForArtifact(receiptPath),
            receipt_sha256: receiptSha256,
            receipt_snapshot_path: normalizeForArtifact(receiptSnapshotPath),
            receipt_snapshot_sha256: receiptSha256,
            review_artifact_path: normalizeForArtifact(reviewArtifactPath),
            review_artifact_snapshot_path: normalizeForArtifact(reviewArtifactSnapshotPath),
            review_artifact_snapshot_sha256: reviewArtifactSha256,
            review_context_path: normalizeForArtifact(reviewContextPath)
        });
    }

    if (includeAuthenticatedSnapshot) appendEvent(repoRoot, taskId, 'COMPLETION_GATE_PASSED');
    return {
        reviewArtifactPath,
        validationArtifactPath,
        dispositionArtifactPath,
        receiptPath,
        validationArtifactSha256,
        validationResultSha256: validationArtifact.validation_result_sha256,
        dispositionArtifactSha256,
        dispositionResultSha256: dispositionArtifact.disposition_result_sha256,
        receiptSha256
    };
}

function isGroupedFollowUpPolicy(preflightPath: string): boolean {
    if (!fs.existsSync(preflightPath)) {
        return false;
    }
    const preflight = readJson(preflightPath);
    const snapshot = preflight.profile_policy_snapshot as Record<string, unknown> | undefined;
    const policy = snapshot?.review_follow_up_policy as Record<string, unknown> | undefined;
    return policy?.materialization_mode === 'grouped_by_parent';
}
