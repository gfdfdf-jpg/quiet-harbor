import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    materializeReviewFindingsFollowUpTaskBatch, materializeReviewFindingsFollowUpTasks
} from '../../../../src/gates/review/review-findings-follow-up-tasks';
import { resolveCompletedCloseoutRouteFromState } from '../../../../src/gates/next-step/next-step-closeout-routing';
import {
    captureGroupedCompletionEvidence, groupedCompletionPaths, GROUPED_PUBLICATION_AUTHORIZED_EVENT
} from '../../../../src/gates/completion/grouped-completion-evidence';
import { resolveGroupedFollowUpMaterializationRoute } from '../../../../src/gates/next-step/next-step-post-review-routes';
import { runMaterializeReviewFollowUpTasksCommand } from '../../../../src/cli/commands/gate-flows/review/review-follow-up-task-flow';
import {
    readReviewArtifactState, resolveAuthenticatedGroupedReviewFollowUpScope
} from '../../../../src/gates/next-step/next-step-review-artifact-readers';
import { readTaskTimelineEventWindow } from '../../../../src/gates/next-step/next-step-review-timeline-evidence';
import { validateStrictReusedReviewEvidence } from '../../../../src/gates/review-reuse/review-reuse-telemetry';
import { parseCanonicalActiveTaskQueue } from '../../../../src/core/task-md-table';
import { appendEvent } from '../next-step/next-step-full-suite-fixtures';
import {
    TASK_ID, REVIEW_TYPE, normalizeForArtifact, fileSha256, textSha256, writeJson, readJson,
    type SeededReviewArtifacts, seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';

export function taskRows(repoRoot: string) {
    return parseCanonicalActiveTaskQueue(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8')).rows;
}

export function rowFor(repoRoot: string, taskId: string) {
    return taskRows(repoRoot).find((row) => row.taskId === taskId) || null;
}

export function seedGroupedPreflight(
    repoRoot: string,
    compileTimestamp = '2026-07-17T12:30:00.000Z',
    artifactTimestamp = compileTimestamp
): void {
    seedGroupedPreflightForTask(repoRoot, TASK_ID, {
        parent_profile: 'strict',
        profile: 'balanced',
        source: 'one_level_lighter',
        configured_mode: 'one_level_lighter',
        diagnostics: ["Follow-up task profile lowered from 'strict' to 'balanced'."]
    }, compileTimestamp, artifactTimestamp);
}

export function seedAuthenticatedPerFindingPreflight(repoRoot: string): void {
    seedGroupedPreflight(repoRoot);
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
    const preflight = readJson(preflightPath);
    const snapshot = preflight.profile_policy_snapshot as Record<string, unknown>;
    const policy = snapshot.review_follow_up_policy as Record<string, unknown>;
    policy.materialization_mode = 'per_finding';
    writeJson(preflightPath, preflight);
    const compileGatePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
    const compileGate = readJson(compileGatePath);
    compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
    writeJson(compileGatePath, compileGate);
}

export function persistFollowUpReceiptEvent(
    repoRoot: string, artifacts: SeededReviewArtifacts, receipt: Record<string, unknown>
): void {
    writeJson(artifacts.receiptPath, receipt);
    const receiptSha256 = fileSha256(artifacts.receiptPath);
    const receiptSnapshotPath = artifacts.receiptPath.replace(/\.json$/u, `-${receiptSha256}.json`);
    fs.copyFileSync(artifacts.receiptPath, receiptSnapshotPath);
    const reviewArtifactSha256 = fileSha256(artifacts.reviewArtifactPath);
    const reviewArtifactSnapshotPath = artifacts.reviewArtifactPath.replace(/\.md$/u, `-artifact-${reviewArtifactSha256}.md`);
    fs.copyFileSync(artifacts.reviewArtifactPath, reviewArtifactSnapshotPath);
    appendEvent(repoRoot, TASK_ID, 'REVIEW_RECORDED', 'PASS', {
        ...receipt,
        receipt_path: artifacts.receiptPath,
        receipt_sha256: receiptSha256,
        receipt_snapshot_path: receiptSnapshotPath,
        receipt_snapshot_sha256: receiptSha256,
        review_artifact_path: artifacts.reviewArtifactPath,
        review_artifact_sha256: reviewArtifactSha256,
        review_artifact_snapshot_path: reviewArtifactSnapshotPath,
        review_artifact_snapshot_sha256: reviewArtifactSha256,
        review_context_path: path.join(path.dirname(artifacts.receiptPath), `${TASK_ID}-${receipt.review_type}-review-context.json`)
    });
    appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_PASSED');
}

export function restartGroupedCycleWithAcceptedReuse(
    repoRoot: string, artifactsInput: SeededReviewArtifacts | SeededReviewArtifacts[],
    currentTreeStateSha256?: string,
    currentTimestamp = '2026-07-17T14:30:00.000Z'
): number {
    const sourceArtifacts = Array.isArray(artifactsInput) ? artifactsInput : [artifactsInput];
    const reviewsRoot = path.dirname(sourceArtifacts[0].receiptPath);
    const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
    const compilePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
    const preflight = readJson(preflightPath);
    preflight.timestamp_utc = currentTimestamp;
    writeJson(preflightPath, preflight);
    const preflightSha256 = fileSha256(preflightPath);
    const compileGate = readJson(compilePath);
    compileGate.timestamp_utc = currentTimestamp;
    compileGate.preflight_hash_sha256 = preflightSha256;
    writeJson(compilePath, compileGate);
    const compileIntegrity = appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', {
        preflight_hash_sha256: preflightSha256,
        task_mode: { profile_policy_snapshot_hash: (preflight.profile_policy_snapshot as Record<string, unknown>).snapshot_hash }
    }, currentTimestamp);
    for (const artifacts of sourceArtifacts) {
        acceptGroupedReuseInCurrentCycle(repoRoot, artifacts, compileIntegrity.task_sequence, currentTreeStateSha256);
    }
    appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_PASSED');
    return compileIntegrity.task_sequence;
}

export function acceptGroupedReuseInCurrentCycle(
    repoRoot: string, artifacts: SeededReviewArtifacts, compileTaskSequence: number,
    currentTreeStateSha256?: string
): void {
    const reviewsRoot = path.dirname(artifacts.receiptPath);
    const preflightSha256 = fileSha256(path.join(reviewsRoot, `${TASK_ID}-preflight.json`));
    const currentTimestamp = readJson(path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`)).timestamp_utc;
    const historicalReceipt = readJson(artifacts.receiptPath);
    const historicalReceiptSha256 = fileSha256(artifacts.receiptPath);
    const reviewType = String(historicalReceipt.review_type);
    const contextPath = path.join(reviewsRoot, `${TASK_ID}-${reviewType}-review-context.json`);
    const reviewContext = readJson(contextPath);
    reviewContext.preflight_sha256 = preflightSha256;
    if (currentTreeStateSha256) {
        (reviewContext.tree_state as Record<string, unknown>).tree_state_sha256 = currentTreeStateSha256;
    }
    reviewContext.full_suite_validation = {
        ...(reviewContext.full_suite_validation as Record<string, unknown>),
        cycle_binding_valid: true,
        matches_current_preflight: true,
        matches_current_compile_gate: true,
        compile_gate_timestamp_utc: currentTimestamp,
        cycle_binding: { preflight_sha256: preflightSha256, compile_gate_timestamp: currentTimestamp }
    };
    writeJson(contextPath, reviewContext);
    const receipt: Record<string, unknown> = {
        ...historicalReceipt,
        review_tree_state_sha256: currentTreeStateSha256 || historicalReceipt.review_tree_state_sha256,
        preflight_sha256: preflightSha256,
        review_context_sha256: fileSha256(contextPath),
        reused_existing_review: true,
        reused_from_receipt_path: artifacts.receiptPath,
        reused_from_receipt_sha256: historicalReceiptSha256,
        reused_from_review_context_sha256: historicalReceipt.review_context_sha256,
        reused_from_review_context_reuse_sha256: historicalReceipt.review_context_reuse_sha256,
        reused_from_review_tree_state_sha256: historicalReceipt.review_tree_state_sha256,
        reused_from_review_scope_sha256: historicalReceipt.review_scope_sha256,
        reused_from_code_scope_sha256: historicalReceipt.code_scope_sha256,
        reused_from_review_execution_mode: historicalReceipt.review_execution_mode,
        reused_from_review_execution_contract_sha256: historicalReceipt.review_execution_contract_sha256,
        reused_from_review_execution_full_scope_sha256: historicalReceipt.review_execution_full_scope_sha256,
        reused_from_review_execution_complete_scope_lineage_sha256:
            historicalReceipt.review_execution_complete_scope_lineage_sha256,
        reused_from_review_execution_finding_reconciliation_sha256:
            historicalReceipt.review_execution_finding_reconciliation_sha256
    };
    persistFollowUpReceiptEvent(repoRoot, artifacts, receipt);
    const receiptSha256 = fileSha256(artifacts.receiptPath);
    const reviewArtifactSha256 = fileSha256(artifacts.reviewArtifactPath);
    const eventsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events');
    const provenance = receipt.reviewer_provenance as Record<string, unknown>;
    const strictReuse = validateStrictReusedReviewEvidence({
        repoRoot, taskId: TASK_ID, reviewType,
        events: readTaskTimelineEventWindow(eventsRoot, TASK_ID).events,
        receiptPath: artifacts.receiptPath, receiptSha256,
        reviewContextSha256: String(receipt.review_context_sha256),
        reviewContextReuseSha256: String(receipt.review_context_reuse_sha256),
        reviewTreeStateSha256: String(receipt.review_tree_state_sha256),
        reviewScopeSha256: String(receipt.review_scope_sha256),
        codeScopeSha256: String(receipt.code_scope_sha256), reviewArtifactSha256,
        reusedFromReceiptPath: artifacts.receiptPath,
        reusedFromReceiptSha256: historicalReceiptSha256,
        reusedFromReviewContextSha256: String(receipt.reused_from_review_context_sha256),
        reusedFromReviewContextReuseSha256: String(receipt.reused_from_review_context_reuse_sha256),
        reusedFromReviewTreeStateSha256: String(receipt.reused_from_review_tree_state_sha256),
        reusedFromReviewScopeSha256: String(receipt.reused_from_review_scope_sha256),
        reusedFromCodeScopeSha256: String(receipt.reused_from_code_scope_sha256),
        reviewerExecutionMode: String(receipt.reviewer_execution_mode),
        reviewerIdentity: String(receipt.reviewer_identity), reviewerProvenance: provenance,
        latestCompileTaskSequence: compileTaskSequence
    });
    assert.equal(strictReuse.valid, true, strictReuse.reason || undefined);
}

export function seedPendingGroupedFollowUpForReuse(
    repoRoot: string, reviewType = REVIEW_TYPE, additionalFreshLanes: string[] = []
): SeededReviewArtifacts {
    seedGroupedPreflight(repoRoot);
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
    const preflight = readJson(preflightPath);
    const emptyScopeSha256 = textSha256('');
    preflight.metrics = { domain_scope_fingerprints: { legacy: {
        review_scope_sha256: emptyScopeSha256, code_scope_sha256: emptyScopeSha256
    } } };
    (preflight.profile_policy_snapshot as Record<string, unknown>).review_finding_policy = {
        schema_version: 1, policy_id: 'custom',
        findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'ignore' },
        residual_risk: 'ignore'
    };
    writeJson(preflightPath, preflight);
    const compilePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
    const compileGate = readJson(compilePath);
    compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
    writeJson(compilePath, compileGate);
    const artifacts = seedReviewArtifacts(repoRoot, { reviewType, includeReuseScopeBindings: true });
    const receipt = readJson(artifacts.receiptPath);
    persistFollowUpReceiptEvent(repoRoot, artifacts, receipt);
    for (const lane of additionalFreshLanes) {
        const pending = seedReviewArtifacts(repoRoot, { reviewType: lane, includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, pending, readJson(pending.receiptPath));
    }
    const materialized = materializeReviewFindingsFollowUpTasks({
        repoRoot, taskId: TASK_ID, reviewType,
        dispositionArtifactPath: artifacts.dispositionArtifactPath
    });
    assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
    const child = rowFor(repoRoot, `${TASK_ID}-F1`);
    assert.ok(child);
    const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
    assert.equal(scope.status, additionalFreshLanes.length > 0 ? 'invalid' : 'valid', scope.diagnostics.join('\n'));
    return artifacts;
}

export function publishNavigationFixture(repoRoot: string, retryFinalization = false): SeededReviewArtifacts {
    seedGroupedPreflight(repoRoot);
    const paths = groupedCompletionPaths(repoRoot, TASK_ID);
    const preflight = readJson(paths.preflightPath);
    preflight.required_reviews = { code: true };
    (preflight.profile_policy_snapshot as Record<string, unknown>).review_finding_policy = {
        schema_version: 1, policy_id: 'custom',
        findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'ignore' }, residual_risk: 'ignore'
    };
    writeJson(paths.preflightPath, preflight);
    const preflightHash = fileSha256(paths.preflightPath);
    writeJson(paths.compileEvidencePath, { ...readJson(paths.compileEvidencePath), preflight_hash_sha256: preflightHash });
    appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', {
        preflight_hash_sha256: preflightHash, task_mode: { profile_policy_snapshot_hash: 'a'.repeat(64) }
    }, String(readJson(paths.compileEvidencePath).timestamp_utc));
    const artifacts = seedReviewArtifacts(repoRoot, { nativeLaunch: true, includeReuseScopeBindings: true });
    persistFollowUpReceiptEvent(repoRoot, artifacts, readJson(artifacts.receiptPath));
    const queue = path.join(repoRoot, 'TASK.md');
    fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace('| IN_PROGRESS |', '| IN_REVIEW |'));
    if (retryFinalization) {
        appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_FAILED', 'FAIL', {
            outcome: 'FINALIZATION_FAILED', status: 'PASSED', finalization_retryable: true, violations: []
        });
    }
    const evidence = captureGroupedCompletionEvidence(repoRoot, TASK_ID);
    assert.ok(evidence);
    const completion = appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_PASSED', 'PASS', {
        grouped_follow_up_closeout: true, grouped_completion_evidence: evidence,
        preflight_path: paths.preflightPath, timeline_path: paths.timelinePath
    });
    appendEvent(repoRoot, TASK_ID, GROUPED_PUBLICATION_AUTHORIZED_EVENT, 'PASS', {
        task_id: TASK_ID, completion_event_sha256: completion.event_sha256, queue_status_before: 'IN_REVIEW'
    });
    const result = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, reviewTypes: [REVIEW_TYPE] });
    assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
    assert.ok(readTaskEventTypes(repoRoot).includes('REVIEW_FOLLOW_UP_CHILD_PUBLISHED'));
    return artifacts;
}

export function readGroupedFollowUpState(repoRoot: string, reviewType = REVIEW_TYPE) {
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
    return readReviewArtifactState(
        reviewsRoot, TASK_ID, reviewType, preflightPath, fileSha256(preflightPath), readJson(preflightPath), repoRoot
    );
}

export function seedGroupedPreflightForTask(
    repoRoot: string,
    taskId: string,
    assignment: {
        parent_profile: string;
        profile: string;
        source: 'by_severity' | 'one_level_lighter' | 'inherit_parent' | 'fixed_profile' | 'safe_inherit_parent';
        configured_mode: 'by_severity' | 'one_level_lighter' | 'inherit_parent' | 'fixed_profile';
        diagnostics: string[];
    },
    compileTimestamp = '2026-07-17T12:30:00.000Z',
    artifactTimestamp = compileTimestamp
): void {
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
    writeJson(
        preflightPath,
        {
            task_id: taskId,
            profile_policy_snapshot: {
                schema_version: 1,
                lock_timestamp_utc: '2026-07-17T12:00:00.000Z',
                snapshot_hash: 'a'.repeat(64),
                review_follow_up_policy: {
                    schema_version: 1,
                    materialization_mode: 'grouped_by_parent',
                    task_profile: {
                        mode: assignment.configured_mode,
                        fixed_profile: assignment.configured_mode === 'fixed_profile' ? assignment.profile : null
                    }
                },
                review_follow_up_task_profile_assignment: {
                    ...assignment
                }
            }
        }
    );
    writeJson(path.join(reviewsRoot, `${taskId}-compile-gate.json`), {
        task_id: taskId,
        status: 'PASSED',
        timestamp_utc: artifactTimestamp,
        preflight_path: normalizeForArtifact(preflightPath),
        preflight_hash_sha256: fileSha256(preflightPath)
    });
    fs.mkdirSync(
        path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events'),
        { recursive: true }
    );
    appendEvent(repoRoot, taskId, 'COMPILE_GATE_PASSED', 'PASS', {}, compileTimestamp);
}

export function seedMixedReuseGroupedCycleWithoutChild(repoRoot: string, refactorEvidence?: string[]): {
    lanes: string[];
    artifacts: Record<string, SeededReviewArtifacts>;
} {
    // Field case OP-043: cycle 1 completes every lane, a fix restarts the cycle,
    // cycle 2 reuses some lanes and reviews the rest freshly, and the first cycle
    // never reached grouped follow-up materialization.
    const reusedLanes: Array<[string, boolean]> = [['code', true], ['api', true], ['db', false], ['security', false]];
    const freshLanes: Array<[string, boolean]> = [['refactor', true], ['test', false]];
    const lanes = [...reusedLanes, ...freshLanes].map(([lane]) => lane);
    seedGroupedPreflight(repoRoot);
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
    const preflight = readJson(preflightPath);
    const emptyScopeSha256 = textSha256('');
    preflight.metrics = { domain_scope_fingerprints: { legacy: {
        review_scope_sha256: emptyScopeSha256, code_scope_sha256: emptyScopeSha256
    } } };
    (preflight.profile_policy_snapshot as Record<string, unknown>).review_finding_policy = {
        schema_version: 1, policy_id: 'custom',
        findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'ignore' },
        residual_risk: 'ignore'
    };
    writeJson(preflightPath, preflight);
    const compilePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
    const compileGate = readJson(compilePath);
    compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
    writeJson(compilePath, compileGate);
    const artifacts: Record<string, SeededReviewArtifacts> = {};
    for (const [lane, deferred] of reusedLanes) {
        artifacts[lane] = seedReviewArtifacts(repoRoot, {
            reviewType: lane, includeReuseScopeBindings: true, emptyFindings: !deferred
        });
        persistFollowUpReceiptEvent(repoRoot, artifacts[lane], readJson(artifacts[lane].receiptPath));
    }
    restartGroupedCycleWithAcceptedReuse(repoRoot, reusedLanes.map(([lane]) => artifacts[lane]));
    for (const [lane, deferred] of freshLanes) {
        artifacts[lane] = seedReviewArtifacts(repoRoot, {
            reviewType: lane, includeReuseScopeBindings: true, emptyFindings: !deferred,
            evidenceLocations: lane === 'refactor' ? refactorEvidence : undefined
        });
        persistFollowUpReceiptEvent(repoRoot, artifacts[lane], readJson(artifacts[lane].receiptPath));
    }
    for (const [lane] of reusedLanes) {
        assert.equal(readJson(artifacts[lane].receiptPath).reused_existing_review, true);
    }
    for (const [lane] of freshLanes) {
        assert.notEqual(readJson(artifacts[lane].receiptPath).reused_existing_review, true);
    }
    return { lanes, artifacts };
}

export function resolveGroupedFollowUpNavigatorRoute(repoRoot: string, lanes: readonly string[]) {
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const reviewStates = lanes.map(lane => readGroupedFollowUpState(repoRoot, lane));
    return resolveGroupedFollowUpMaterializationRoute({ repoRoot, reviewsRoot, taskId: TASK_ID,
        cliPrefix: 'node bin/garda.js', reviewStates }, true)
        ?? resolveCompletedCloseoutRouteFromState({
            finalReportContractReady: true,
            finalReportContractBlocker: '', finalReport: null,
            taskAuditCommand: 'node bin/garda.js gate task-audit-summary --task-id ' + TASK_ID
        });
}

export function runPrescribedMaterializationCommand(repoRoot: string, command: string) {
    const options: Record<string, string> = {};
    for (const match of command.matchAll(/--([a-z-]+) "([^"]*)"/gu)) {
        options[match[1].replace(/-([a-z])/gu, (_match, letter: string) => letter.toUpperCase())] = match[2];
    }
    return runMaterializeReviewFollowUpTasksCommand({ ...options, repoRoot });
}

export function blockedAttemptRecordPath(repoRoot: string): string {
    return path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews',
        `${TASK_ID}-review-follow-up-materialization-blocked-attempt.json`);
}

export function followUpArtifactPathFor(artifacts: SeededReviewArtifacts): string {
    return artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
}

export function readTaskEvents(repoRoot: string): Array<Record<string, unknown>> {
    const eventsPath = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events', `${TASK_ID}.jsonl`);
    return fs.readFileSync(eventsPath, 'utf8').split(/\r?\n/u).filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function readTaskEventTypes(repoRoot: string): string[] {
    return readTaskEvents(repoRoot).map((event) => String(event.event_type));
}

export function confirmedCommand(command: string, confirmedAtUtc: string): string {
    return command
        .replace('--operator-confirmed "<yes, only after genuine operator approval>"', '--operator-confirmed "yes"')
        .replace('--operator-confirmed-at-utc "<ISO-8601 timestamp of the operator approval>"',
            `--operator-confirmed-at-utc "${confirmedAtUtc}"`);
}

export function seedStuckGroupedChild(repoRoot: string): {
    lanes: string[];
    artifacts: Record<string, SeededReviewArtifacts>;
    taskPath: string;
    queue: string;
} {
    const { lanes, artifacts } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
    // The old single-lane flow created the grouped child with only the code lane.
    const first = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'code' });
    assert.equal(first.status, 'MATERIALIZED', first.output_lines.join('\n'));
    const prescribedRoute = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
    assert.equal(prescribedRoute.nextGate, 'materialize-review-follow-up-tasks');
    const command = prescribedRoute.commands[0]?.command || '';
    assert.match(command, /--review-types "api,refactor"/u);
    const taskPath = path.join(repoRoot, 'TASK.md');
    const queue = fs.readFileSync(taskPath, 'utf8');
    const blocked = runPrescribedMaterializationCommand(repoRoot, command);
    assert.notEqual(blocked.exitCode, 0);
    assert.match(blocked.outputLines.join('\n'), /incomplete or inconsistent authenticated lane registry/u);
    assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
    return { lanes, artifacts, taskPath, queue };
}
