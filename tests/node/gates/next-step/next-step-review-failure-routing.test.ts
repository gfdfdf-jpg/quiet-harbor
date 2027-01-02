import { captureGroupedCompletionEvidence, groupedCompletionPaths, GROUPED_PUBLICATION_AUTHORIZED_EVENT } from '../../../../src/gates/completion/grouped-completion-evidence';
import { resolveGroupedFollowUpMaterializationRoute } from '../../../../src/gates/next-step/next-step-post-review-routes';
import { describe, it, before, after } from 'node:test';
import { withNextStepMeasurement, type NextStepMeasurement } from '../../../../src/core/next-step-measurement';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveNextStep } from './next-step-test-support';
import { createNextStepResolutionContext } from '../../../../src/gates/next-step/next-step-resolution-context';
import { hasCurrentValidationRepair } from '../../../../src/gates/next-step/next-step-validation-repair';
import {
    TASK_ID,
    appendEvent,
    cleanupReviewFailureWorkspaces,
    eventsRoot,
    fileSha256,
    getSharedRepoTemplateRoot,
    makeTempRepo,
    markTaskInProgress,
    normalizeForTimeline,
    reviewsRoot,
    seedCompilePass,
    seedRulePack,
    seedRunnableFocusedIntermediateCommand,
    seedStartedTask,
    writeJson,
    writePreflight
} from './next-step-review-failure-workspace-fixtures';
import {
    currentReviewCoverageContractSha256,
    recordCodeCorrectionPackage,
    writeAcceptedFindingsDispositionReviewEvidence,
    writeFocusedIntermediateEvidence,
    writeJsonFocusedValidationReviewEvidence,
    writeRejectedFindingsValidationReviewEvidence,
    writeReviewEvidence
} from './next-step-review-failure-evidence-fixtures';
import { runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { syncTaskQueueStatusDetailed } from '../../../../src/cli/commands/gate-flows/task/task-queue-sync';
import { runMaterializeReviewFollowUpTasksCommand } from '../../../../src/cli/commands/gate-flows/review/review-follow-up-task-flow';
import { getReviewFindingsValidationArtifactPath } from '../../../../src/gates/review/review-findings-validation-artifact';
import { readReviewArtifactState } from '../../../../src/gates/next-step/next-step-review-artifact-readers';
import { readPostReviewFocusedIntermediateEvidence } from '../../../../src/gates/next-step/next-step-focused-intermediate-evidence';
import { getCurrentReviewerLaunchArtifactEvidenceForInvocation } from '../../../../src/gates/next-step/next-step-reviewer-launch-evidence';
import { inspectTaskEventFile } from '../../../../src/gate-runtime/task-events-integrity';
import { materializeReviewFindingsFollowUpTasks } from '../../../../src/gates/review/review-findings-follow-up-tasks';
import { initGitRepo } from '../git-fixtures';
import { runHandshakeForTask, runShellSmokeForTask } from '../../cli/commands/gates/preflight/gates-preflight-fixtures';

const FOCUSED_COMMAND_TIMEOUT_MS = process.platform === 'win32' ? 120_000 : 60_000;

const ALL_REVIEW_FLAGS = Object.freeze({
    code: false,
    db: false,
    security: false,
    refactor: false,
    api: false,
    test: false,
    performance: false,
    infra: false,
    dependency: false
});

after(cleanupReviewFailureWorkspaces);

describe('gates/next-step', { concurrency: 1 }, () => {
    before(() => {
        getSharedRepoTemplateRoot();
    });

    it('routes back to failed code remediation instead of independent review lanes after a current failed code review', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true, refactor: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- High: `src/first.ts:10` forged evidence is accepted; impact: trust bypass; remediation: bind the receipt hash.',
                '- Medium: `src/later.ts:42` later category is skipped; impact: incomplete review; remediation: finish the complete sweep.',
                '',
                '## Deferred Findings',
                'none',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Fix failed 'code' review findings/);
        assert.match(result.reason, /Do not launch downstream reviewers/);
        assert.match(result.reason, /CODE REVIEW FAILED/u);
        assert.ok(!result.commands[0].command.includes('--review-type "security"'));
        assert.ok(!result.commands[0].command.includes('--review-type "test"'));
        assert.ok(!result.commands[0].command.includes('record-review-result'));
    });

    it('routes rejected findings validation back to review result correction instead of implementation remediation', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'record-review-result', result.reason);
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Execute the bound 'code' correction handoff/);
        assert.match(result.reason, /provider tools before running the command/);
        assert.ok(result.commands[0].command.includes('gate record-review-result'));
        assert.ok(result.commands[0].command.includes('--reviewer-identity "agent:code-reviewer"'));
        assert.ok(result.commands[0].command.includes('--correction-provider-invocation-id'));
        assert.ok(result.commands[0].command.includes('--correction-provider-invocation-event-sha256'));
        assert.ok(result.commands[0].command.includes('--correction-attestation-source'));
        assert.equal(result.commands[0].command.includes('agent:pending'), false);
        assert.ok(!result.commands[0].command.includes('compile-gate'));
        assert.ok(!result.commands[0].command.includes('--review-type "security"'));
    });

    it('routes current rejected validation to correction when an older receipt still exists', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true,
            preserveStaleReceipt: true
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'record-review-result');
        assert.match(result.title, /Execute the bound 'code' correction handoff/);
        assert.ok(result.commands[0].command.includes('--reviewer-identity "agent:code-reviewer"'));
        assert.equal(result.commands[0].command.includes('restart-review-cycle'), false);
    });

    it('routes an authentic malformed report to the same reviewer instead of a fresh review', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true, malformed: true });
        recordCodeCorrectionPackage(repoRoot);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'record-review-result', result.reason);
        assert.match(result.title, /Execute the bound 'code' correction handoff/);
        assert.doesNotMatch(result.commands[0].command, /restart-review-cycle/u);
        assert.match(result.commands[0].command, /--review-output-path/u);
        assert.doesNotMatch(result.commands[0].command, /<paste exact delegated reviewer output here>|--review-output-stdin/u);
        const responseCommand = /First record the corrected response using: (.*?)\. If your reviewer cannot be reached/su.exec(result.reason)?.[1] || '';
        assert.match(responseCommand, /^node .* gate record-review-output-correction-response /u);
        assert.doesNotMatch(responseCommand, /<paste exact delegated reviewer output here>|\|/u);
        assert.match(result.reason, /If your reviewer cannot be reached.*restart-review-cycle.*--review-type "code".*--review-evidence-only/u);
        assert.doesNotMatch(result.commands[1].command, /<analysis>/u);
    });

    it('offers the original reviewer and a full rerun even without a provider continuation capability', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code',
            { currentSkillBinding: true, malformed: true, noContinuation: true });
        recordCodeCorrectionPackage(repoRoot);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'record-review-result');
        assert.match(result.commands[1].command, /--review-evidence-only/u);
        assert.match(result.commands[1].command, /--review-type\s+["']?code/u);
        assert.match(result.reason, /new FULL reviewer/iu);
    });

    it('rejects a correction transport provider invocation that is not bound to the authenticated reviewer event', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true,
            apiCorrectionProviderInvocationId: 'forged-provider-invocation'
        });
        recordCodeCorrectionPackage(repoRoot);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle');
        assert.match(result.reason, /cannot safely continue|provenance or semantic binding is unavailable/u);
        assert.ok(result.commands[0].command.includes('--review-type "code"'));
        assert.ok(result.commands[0].command.includes(
            '--task-intent "Exercise failed review routing"'
        ));
        assert.ok(!result.commands[0].command.includes('--task-intent "Seeded next-step task"'));
        assert.ok(result.commands[0].command.includes('--review-evidence-only'));
        assert.equal(result.commands[0].command.includes('--changed-file'), false);
        assert.equal(result.commands[0].command.includes('forged-provider-invocation'), false);
        assert.equal(result.commands[0].command.includes('record-review-output-correction-transport'), false);
    });

    it('routes an authenticated correction transport through the bound reviewer invocation', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true,
            apiCorrectionProviderInvocationId: 'test-code-invocation'
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'record-review-result');
        assert.match(result.commands[0].command, /record-review-result/u);
        assert.ok(result.commands[0].command.includes('--reviewer-identity "agent:code-reviewer"'));
        assert.ok(result.commands[0].command.includes('--correction-provider-invocation-id "test-code-invocation"'));
        assert.equal(result.commands[0].command.includes('restart-review-cycle'), false);
    });

    it('restarts only affected review evidence when identity is lost before correction transport selection', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code', {
            currentSkillBinding: true,
            apiCorrectionProviderInvocationId: 'test-code-invocation'
        });
        recordCodeCorrectionPackage(repoRoot);
        fs.unlinkSync(path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'tmp', 'reviews',
            TASK_ID, 'code', 'reviewer-launch.json'));

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.match(result.title, /fresh full 'code' reviewer|reviewer identity/iu);
        assert.match(result.reason, /cannot safely continue|unambiguous resolved reviewer identity/iu);
        assert.match(result.reason, /rejected raw output.*audit evidence/iu);
        assert.match(result.reason, /restart repeats only 'code'/u);
        assert.match(result.reason, /preserving passed receipts for other reviews through reuse/u);
        assert.match(result.reason, /current preflight and compile evidence are retained/u);
        assert.match(result.commands[0].command, /--review-type "code".*--review-evidence-only/u);
        assert.doesNotMatch(result.commands[0].command, /--changed-file|record-review-output-correction-transport/u);
    });

    it('preserves passed upstream reviews while correcting a rejected downstream report', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true, currentSkillIds: ['code-review', 'security-review', 'refactor-review'] });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, {
            ...ALL_REVIEW_FLAGS,
            code: true,
            security: true,
            refactor: true
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true,
            followUpFindingCount: 0
        });
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'security', { currentSkillBinding: true,
            followUpFindingCount: 0
        });
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'refactor', { currentSkillBinding: true });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'record-review-result', result.reason);
        assert.equal(result.review.next_review_type, 'refactor');
        assert.match(result.title, /Execute the bound 'refactor' correction handoff/);
        assert.ok(result.commands[0].command.includes('--review-type "refactor"'));
        assert.equal(result.commands[0].command.includes('restart-review-cycle'), false);
        assert.equal(result.commands[0].command.includes('build-review-context'), false);
    });

    it('restarts the affected review when a terminalized failure replaced the bound launch record', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeRejectedFindingsValidationReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });
        const correctionPackagePath = recordCodeCorrectionPackage(repoRoot);
        const launchArtifactPath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'tmp',
            'reviews',
            TASK_ID,
            'code',
            'reviewer-launch.json'
        );
        const launchArtifact = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as Record<string, unknown>;
        const rejectedLaunchArtifactSha256 = fileSha256(launchArtifactPath);
        const validationArtifactPath = getReviewFindingsValidationArtifactPath(
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-code.md`)
        );
        const validationArtifactSha256 = fileSha256(validationArtifactPath);
        const launchFailedAtUtc = '2026-04-28T00:00:14.000Z';
        const failedLaunchArtifact = {
            ...launchArtifact,
            attestation_state: 'launch_failed',
            launch_failure_stage: 'review_findings_validation',
            launch_failure_reason: 'Review findings validation rejected the delegated reviewer output.',
            launch_failed_at_utc: launchFailedAtUtc,
            rejected_reviewer_launch_artifact_sha256: rejectedLaunchArtifactSha256,
            review_findings_validation_artifact_path: validationArtifactPath.replace(/\\/g, '/'),
            review_findings_validation_artifact_sha256: validationArtifactSha256
        };
        writeJson(launchArtifactPath, failedLaunchArtifact);
        const failedLaunchArtifactSha256 = fileSha256(launchArtifactPath);
        const unauthenticatedResult = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(unauthenticatedResult.status, 'READY');
        assert.equal(unauthenticatedResult.next_gate, 'restart-review-cycle');
        assert.doesNotMatch(unauthenticatedResult.title, /Recover failed 'code' delegated reviewer launch/);
        assert.match(unauthenticatedResult.reason, /current_attempt_not_launched|current_attempt_not_resolved|cannot safely continue/);

        const failureIntegrity = appendEvent(repoRoot, TASK_ID, 'REVIEWER_LAUNCH_FAILED', 'FAIL', {
            task_id: TASK_ID,
            review_type: 'code',
            reviewer_execution_mode: 'delegated_subagent',
            reviewer_session_id: 'agent:code-reviewer',
            reviewer_identity: 'agent:code-reviewer',
            review_context_sha256: String(launchArtifact.review_context_sha256 || ''),
            routing_event_sha256: String(launchArtifact.routing_event_sha256 || ''),
            reviewer_launch_attempt_id: String(launchArtifact.reviewer_launch_attempt_id || ''),
            reviewer_launch_artifact_path: launchArtifactPath.replace(/\\/g, '/'),
            reviewer_launch_artifact_sha256: failedLaunchArtifactSha256,
            rejected_reviewer_launch_artifact_sha256: rejectedLaunchArtifactSha256,
            provider_invocation_id: String(launchArtifact.provider_invocation_id || ''),
            delegation_started_at_utc: String(launchArtifact.delegation_started_at_utc || ''),
            launch_failed_at_utc: launchFailedAtUtc,
            launch_failure_stage: 'review_findings_validation',
            launch_failure_reason: 'Review findings validation rejected the delegated reviewer output.',
            review_findings_validation_artifact_path: validationArtifactPath.replace(/\\/g, '/'),
            review_findings_validation_artifact_sha256: validationArtifactSha256
        });

        const timelinePath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${TASK_ID}.jsonl`
        );
        assert.match(inspectTaskEventFile(timelinePath, TASK_ID).status, /^PASS/u);
        const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
        const failedReviewState = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            preflightPath,
            fileSha256(preflightPath),
            JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        const failedLaunchEvidence = getCurrentReviewerLaunchArtifactEvidenceForInvocation(
            repoRoot,
            path.dirname(timelinePath),
            TASK_ID,
            failedReviewState
        );
        assert.equal(
            failedLaunchEvidence.state,
            'provider_failed',
            JSON.stringify({ failedLaunchEvidence, failedReviewState })
        );

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle');
        assert.match(result.title, /fresh full 'code' reviewer/iu);
        assert.ok(result.commands[0].command.includes('restart-review-cycle'));
        assert.equal(result.commands[0].command.includes('record-review-result'), false);
        assert.equal(result.commands[0].command.includes('agent:pending'), false);
        assert.match(failureIntegrity.event_sha256, /^[0-9a-f]{64}$/);

        const validationArtifactContent = fs.readFileSync(validationArtifactPath);
        fs.appendFileSync(validationArtifactPath, '\n', 'utf8');
        const tamperedValidationResult = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(tamperedValidationResult.status, 'READY');
        // Lost review evidence behind a recorded correction package is recovered by fresh reviews, never by a reset.
        assert.equal(tamperedValidationResult.next_gate, 'restart-review-cycle', tamperedValidationResult.reason);
        assert.doesNotMatch(tamperedValidationResult.title, /Recover failed 'code' delegated reviewer launch/);
        assert.ok(tamperedValidationResult.commands.every((entry) => !entry.command.includes('record-review-result')));

        fs.writeFileSync(validationArtifactPath, validationArtifactContent);
        const restoredValidationResult = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.match(restoredValidationResult.title, /fresh full 'code' reviewer/iu);

        // A package whose bytes no correction event records cannot be superseded by a restart, so only it needs a reset.
        const correctionPackageContent = fs.readFileSync(correctionPackagePath);
        fs.writeFileSync(correctionPackagePath, '{corrupt', 'utf8');
        const corruptPackageResult = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(corruptPackageResult.next_gate, 'task-reset', corruptPackageResult.reason);
        assert.match(corruptPackageResult.reason, /corrupt or unauthenticated.*preserve.*task-reset/isu);
        fs.writeFileSync(correctionPackagePath, correctionPackageContent);
        assert.match(resolveNextStep({ taskId: TASK_ID, repoRoot }).title, /fresh full 'code' reviewer/iu);

        const timelineLines = fs.readFileSync(timelinePath, 'utf8').trim().split(/\r?\n/);
        const lastEvent = JSON.parse(timelineLines[timelineLines.length - 1]) as Record<string, unknown>;
        (lastEvent.integrity as Record<string, unknown>).event_sha256 = '0'.repeat(64);
        timelineLines[timelineLines.length - 1] = JSON.stringify(lastEvent);
        fs.writeFileSync(timelinePath, `${timelineLines.join('\n')}\n`, 'utf8');
        const corruptedTimelineResult = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(corruptedTimelineResult.status, 'WAITING_FOR_OPERATOR');
        // A tampered authenticated event blocks every append, so no restart can run; the operator restores history.
        assert.equal(corruptedTimelineResult.next_gate, 'task-reset');
        assert.match(corruptedTimelineResult.reason, /fails integrity.*restore the authentic timeline/su);
        assert.doesNotMatch(corruptedTimelineResult.title, /Recover failed 'code' delegated reviewer launch/);
        assert.ok(corruptedTimelineResult.commands.every((entry) => !entry.command.includes('record-review-result')));
    });

    it('authenticates ordinary provider failures for both launch-input modes and rejects tampered input evidence', () => {
        for (const launchInputMode of ['copy_paste_prompt', 'launch_artifact_path'] as const) {
            const repoRoot = makeTempRepo();
            seedStartedTask(repoRoot, TASK_ID);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
            seedCompilePass(repoRoot, TASK_ID);
            writeReviewEvidence(repoRoot, TASK_ID, 'code');
            const launchArtifactPath = path.join(
                repoRoot,
                'garda-agent-orchestrator',
                'runtime',
                'tmp',
                'reviews',
                TASK_ID,
                'code',
                'reviewer-launch.json'
            );
            const launchArtifact = JSON.parse(
                fs.readFileSync(launchArtifactPath, 'utf8')
            ) as Record<string, unknown>;
            launchArtifact.evidence_type = 'delegated_reviewer_launch_preparation';
            launchArtifact.attestation_state = 'launch_failed';
            launchArtifact.launch_failure_stage = 'provider_invocation';
            launchArtifact.launch_failure_reason = 'Provider rejected delegated reviewer invocation.';
            if (launchInputMode === 'launch_artifact_path') {
                const launchInputArtifactPath = String(
                    launchArtifact.reviewer_launch_input_artifact_path || ''
                );
                const launchInputArtifactSha256 = String(
                    launchArtifact.reviewer_launch_input_artifact_sha256 || ''
                );
                launchArtifact.launch_input_mode = launchInputMode;
                launchArtifact.launch_input_sha256 = launchInputArtifactSha256;
                launchArtifact.launch_input_artifact_path = normalizeForTimeline(launchInputArtifactPath);
                launchArtifact.launch_input_artifact_sha256 = launchInputArtifactSha256;
                launchArtifact.reviewer_launch_input_artifact_path = normalizeForTimeline(launchInputArtifactPath);
                launchArtifact.reviewer_launch_input_artifact_sha256 = launchInputArtifactSha256;
                launchArtifact.prepared_reviewer_launch_artifact_sha256 = 'a'.repeat(64);
            }
            writeJson(launchArtifactPath, launchArtifact);
            appendEvent(repoRoot, TASK_ID, 'REVIEWER_LAUNCH_FAILED', 'FAIL', {
                task_id: TASK_ID,
                review_type: 'code',
                reviewer_execution_mode: 'delegated_subagent',
                reviewer_session_id: 'agent:code-reviewer',
                reviewer_identity: 'agent:code-reviewer',
                review_context_sha256: String(launchArtifact.review_context_sha256 || ''),
                routing_event_sha256: String(launchArtifact.routing_event_sha256 || ''),
                reviewer_launch_attempt_id: String(launchArtifact.reviewer_launch_attempt_id || ''),
                provider_invocation_id: String(launchArtifact.provider_invocation_id || ''),
                delegation_started_at_utc: String(launchArtifact.delegation_started_at_utc || ''),
                launch_failure_stage: 'provider_invocation',
                provider_failure_reason: 'Provider rejected delegated reviewer invocation.'
            });
            const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
            const state = readReviewArtifactState(
                reviewsRoot(repoRoot),
                TASK_ID,
                'code',
                preflightPath,
                fileSha256(preflightPath),
                JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>,
                repoRoot
            );
            const evidence = getCurrentReviewerLaunchArtifactEvidenceForInvocation(
                repoRoot,
                eventsRoot(repoRoot),
                TASK_ID,
                state
            );
            assert.equal(evidence.state, 'provider_failed', launchInputMode);

            if (launchInputMode === 'launch_artifact_path') {
                fs.appendFileSync(String(launchArtifact.reviewer_launch_input_artifact_path), '\n', 'utf8');
            } else {
                launchArtifact.launch_input_sha256 = '0'.repeat(64);
                writeJson(launchArtifactPath, launchArtifact);
            }
            const tamperedEvidence = getCurrentReviewerLaunchArtifactEvidenceForInvocation(
                repoRoot,
                eventsRoot(repoRoot),
                TASK_ID,
                state
            );
            assert.equal(tamperedEvidence.state, 'missing_or_invalid', launchInputMode);
        }
    });

    it('routes fix_now findings-only review evidence to implementation remediation', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'strict',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'fix_now',
                    low: 'fix_now'
                },
                residual_risk: 'fix_now'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });

        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.failed, true);
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.fix_now, 1);
        assert.ok(state.violations.some((violation) => violation.includes('fix_now findings or residual risks')));

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Fix failed 'code' review findings/);
        assert.ok(!result.commands[0].command.includes('record-review-result'));
        assert.ok(!result.commands[0].command.includes('--review-type "security"'));
    });

    it('routes forbid-child closure findings to current-task remediation instead of descendant materialization', () => {
        const taskId = `${TASK_ID}-F1`;
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        seedStartedTask(repoRoot, taskId);
        writePreflight(repoRoot, taskId, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            },
            reviewFollowUpTaskClosurePolicy: {
                schema_version: 1,
                eligible: true,
                configured: true,
                valid: true,
                provenance: 'per_finding',
                source_notes_sha256: 'a'.repeat(64),
                skip_low_findings: false,
                forbid_child_tasks: true,
                diagnostics: ['Frozen from explicit per_finding task metadata.']
            }
        });
        seedCompilePass(repoRoot, taskId);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, taskId, 'code', { currentSkillBinding: true });

        const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            taskId,
            'code',
            preflightPath,
            fileSha256(preflightPath),
            JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.fix_now, 1);
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.create_follow_up, 0);

        const result = resolveNextStep({ taskId, repoRoot });

        assert.equal(result.next_gate, 'implementation');
        assert.match(result.title, /Fix failed 'code' review findings/u);
        assert.doesNotMatch(result.title, /follow-up tasks/iu);
    });

    it('routes skip-low closure findings as explicitly ignored without blockers or follow-ups', () => {
        const taskId = `${TASK_ID}-F1`;
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        seedStartedTask(repoRoot, taskId);
        writePreflight(repoRoot, taskId, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            },
            reviewFollowUpTaskClosurePolicy: {
                schema_version: 1,
                eligible: true,
                configured: true,
                valid: true,
                provenance: 'per_finding',
                source_notes_sha256: 'b'.repeat(64),
                skip_low_findings: true,
                forbid_child_tasks: true,
                diagnostics: ['Frozen from explicit per_finding task metadata.']
            }
        });
        seedCompilePass(repoRoot, taskId);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, taskId, 'code', { currentSkillBinding: true,
            findingSeverity: 'low'
        });

        const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            taskId,
            'code',
            preflightPath,
            fileSha256(preflightPath),
            JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.ignore, 1);
        assert.equal(state.reviewFindingsDisposition?.blocking_count, 0);
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.create_follow_up, 0);

        const result = resolveNextStep({ taskId, repoRoot });

        assert.notEqual(result.next_gate, 'implementation');
        assert.notEqual(result.next_gate, 'materialize-review-follow-up-tasks');
        assert.equal(result.next_gate, 'build-review-context');
        assert.equal(result.review.next_review_type, 'security');
    });

    it('routes accepted create_follow_up dispositions to follow-up task materialization before downstream reviews', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });

        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.contextCurrent, true, state.violations.join('\n'));
        assert.equal(
            state.reviewFindingsDisposition?.counts_by_action.create_follow_up,
            1,
            JSON.stringify(state.reviewFindingsDisposition)
        );
        assert.equal(state.ready, true, state.violations.join('\n'));
        assert.equal(state.reviewFindingsFollowUpSatisfied, false);
        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'materialize-review-follow-up-tasks', `${result.next_gate}: ${result.title} :: ${result.reason}`);
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Materialize 'code' review follow-up tasks/);
        assert.match(result.reason, /Accepted 'code' findings disposition requires 1 follow-up item/);
        assert.match(result.reason, /before downstream review, reuse, required-review, or completion decisions/);
        assert.ok(result.commands[0].command.includes('gate materialize-review-follow-up-tasks'));
        assert.ok(result.commands[0].command.includes('--disposition-artifact-path'));
        assert.ok(result.commands[0].command.includes('--receipt-path'));
        assert.ok(result.commands[0].command.includes('--artifact-path'));
        assert.ok(!result.commands[0].command.includes('--review-type "security"'));
    });

    it('blocks accepted deferred receipt source drift before ordinary classify-change recovery', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            },
            includeDomainScopeFingerprints: true
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code');
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'WAITING_FOR_OPERATOR');
        assert.equal(result.next_gate, 'post-review-source-mutation-guard', result.reason);
        assert.match(result.title, /Stop unauthorized post-review source mutation/);
        assert.match(result.reason, /domain\(s\) implementation/);
        assert.match(result.reason, /Do not normalize these changes through classify-change/);
        // Never a dead end: the operator-confirmed intent change (every review repeats in FULL) or the restore route.
        assert.equal(result.commands.length, 2);
        assert.match(result.commands[0].command, /gate restart-coherent-cycle /u);
        assert.match(result.commands[0].command, /--task-intent ["']<operator-stated task intent>["']/u);
        assert.match(result.commands[0].command, /--operator-confirmed yes --operator-confirmed-at-utc ["']<ISO-8601 timestamp>["']/u);
        assert.match(result.commands[0].command, /--changed-file ["']src\/app\.ts["']/u);
        assert.match(result.commands[0].label, /Only after the operator approves/u);
        assert.ok(result.commands.every((entry) => !entry.command.includes(' gate classify-change ')));
        assert.match(result.commands[1].command, /next-step/u);
    });

    it('allows a source repair after a failed mandatory test even with an accepted deferred review', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: { schema_version: 1, policy_id: 'balanced',
                findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'create_follow_up' },
                residual_risk: 'create_follow_up' },
            includeDomainScopeFingerprints: true
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code');
        const preflight = fileSha256(path.join(reviewsRoot(repoRoot), TASK_ID + '-preflight.json'));
        appendEvent(repoRoot, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', {
            status: 'FAILED', exit_code: 1, cycle_binding: { preflight_sha256: preflight },
            in_scope_failure_detected: true, out_of_scope_failure_detected: true
        });
        appendEvent(repoRoot, TASK_ID, 'INTERMEDIATE_COMMAND_RUN', 'PASSED', { command: 'node diagnostic.cjs', exit_code: 0 });
        appendEvent(repoRoot, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', { command_executed: false });
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
        const repair = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(repair.status, 'READY', repair.reason);
        assert.match(repair.next_gate ?? '', /restart|classify/u, repair.reason);
        appendEvent(repoRoot, TASK_ID, 'FULL_SUITE_VALIDATION_WARNED', 'WARN', { exit_code: 1 });
        assert.equal(resolveNextStep({ taskId: TASK_ID, repoRoot }).next_gate, 'post-review-source-mutation-guard');
        const canRepair = () => hasCurrentValidationRepair(createNextStepResolutionContext({ taskId: TASK_ID, repoRoot }));
        const start = () => appendEvent(repoRoot, TASK_ID, 'IMPLEMENTATION_STARTED', 'INFO').task_sequence;
        const older = start(), newer = start();
        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_FAILED', 'FAIL', { compile_start_task_sequence: newer,
            exit_code: 1, preflight_hash_sha256: preflight, invocation_executions: [{ exit_code: 1 }] });
        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', { compile_start_task_sequence: older });
        assert.ok(canRepair(), 'the older success must not supersede a later failed launch');
        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', { compile_start_task_sequence: start() });
        assert.equal(canRepair(), false, 'a successful new launch clears the failure');
        assert.equal(resolveNextStep({ taskId: TASK_ID, repoRoot }).next_gate, 'load-rule-pack');
    });

    it('defers grouped follow-up materialization until every required review lane is satisfied', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true, currentSkillIds: ['code-review', 'security-review'] });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            },
            reviewFollowUpPolicy: {
                schema_version: 1,
                materialization_mode: 'grouped_by_parent'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });

        const beforeFinalLane = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.notEqual(beforeFinalLane.next_gate, 'materialize-review-follow-up-tasks');
        assert.equal(
            beforeFinalLane.next_gate,
            'build-review-context',
            `${beforeFinalLane.next_gate}: ${beforeFinalLane.title} :: ${beforeFinalLane.reason}`
        );
        assert.equal(beforeFinalLane.review.next_review_type, 'security');

        writeReviewEvidence(repoRoot, TASK_ID, 'security', { currentSkillBinding: true });
        const afterFinalLane = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(afterFinalLane.status, 'READY');
        assert.equal(
            afterFinalLane.next_gate,
            'required-reviews-check',
            `${afterFinalLane.next_gate}: ${afterFinalLane.title} :: ${afterFinalLane.reason}`
        );
        assert.match(afterFinalLane.reason, /review gate has not validated/);
    });

    it('prescribes one grouped follow-up materialization for every lane with deferred items', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true, currentSkillIds: ['code-review', 'security-review'] });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            },
            reviewFollowUpPolicy: {
                schema_version: 1,
                materialization_mode: 'grouped_by_parent'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'security', {
            currentSkillBinding: true, followUpFindingCount: 2
        });

        assert.equal(resolveNextStep({ taskId: TASK_ID, repoRoot }).next_gate, 'required-reviews-check');
        assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), /review_follow_up_group_fingerprint=/u);
        appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_FAILED', 'FAIL');
        const refused = runMaterializeReviewFollowUpTasksCommand({ taskId: TASK_ID, reviewTypes: 'code,security', repoRoot });
        assert.notEqual(refused.exitCode, 0);
        assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), /review_follow_up_group_fingerprint=/u);

        appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_PASSED', 'PASS');
        const unbound = runMaterializeReviewFollowUpTasksCommand({ taskId: TASK_ID, reviewTypes: 'code,security', repoRoot });
        assert.notEqual(unbound.exitCode, 0);
        assert.match(unbound.outputLines.join('\n'), /requires a current passing completion/u);
        // Authenticate the two fixture receipts for the post-completion routing test.
        for (const lane of ['code', 'security']) {
            const receiptPath = path.join(reviewsRoot(repoRoot), TASK_ID + '-' + lane + '-receipt.json');
            const artifactPath = path.join(reviewsRoot(repoRoot), TASK_ID + '-' + lane + '.md');
            const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
            const receiptHash = fileSha256(receiptPath);
            const artifactHash = fileSha256(artifactPath);
            const receiptSnapshot = receiptPath.replace(/\.json$/u, '-' + receiptHash + '.json');
            const artifactSnapshot = artifactPath.replace(/\.md$/u, '-artifact-' + artifactHash + '.md');
            fs.copyFileSync(receiptPath, receiptSnapshot);
            fs.copyFileSync(artifactPath, artifactSnapshot);
            appendEvent(repoRoot, TASK_ID, 'REVIEW_RECORDED', 'PASS', {
                ...receipt, receipt_path: receiptPath, receipt_sha256: receiptHash,
                receipt_snapshot_path: receiptSnapshot, receipt_snapshot_sha256: receiptHash,
                review_artifact_path: artifactPath, review_artifact_sha256: artifactHash,
                review_artifact_snapshot_path: artifactSnapshot, review_artifact_snapshot_sha256: artifactHash
            });
        }
        // Model the queue state normally written by required-reviews-check before completion.
        assert.equal(syncTaskQueueStatusDetailed(repoRoot, TASK_ID, 'IN_REVIEW').outcome, 'updated');
        const { preflightPath, timelinePath } = groupedCompletionPaths(repoRoot, TASK_ID);
        const groupedEvidence = captureGroupedCompletionEvidence(repoRoot, TASK_ID);
        assert.ok(groupedEvidence);
        const completion = appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_PASSED', 'PASS', {
            preflight_path: preflightPath, timeline_path: timelinePath,
            grouped_follow_up_closeout: true, grouped_completion_evidence: groupedEvidence
        });
        // A completion-gate stopped after its grouped PASS and before the prepublication audit authorized publication:
        // the navigator resumes that same completion instead of offering the materialization.
        const interrupted = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(interrupted.next_gate, 'completion-gate', interrupted.reason);
        assert.equal(interrupted.title, 'Resume grouped completion validation.');
        assert.equal(interrupted.commands.length, 1, interrupted.reason);
        assert.match(interrupted.commands[0].command, /gate completion-gate .*--preflight-path "[^"]*-preflight\.json"/u);
        appendEvent(repoRoot, TASK_ID, GROUPED_PUBLICATION_AUTHORIZED_EVENT, 'PASS', {
            task_id: TASK_ID, completion_event_sha256: completion.event_sha256, queue_status_before: 'IN_REVIEW'
        });
        const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        const beforeMaterialization = resolveGroupedFollowUpMaterializationRoute({
            repoRoot, reviewsRoot: reviewsRoot(repoRoot), taskId: TASK_ID, cliPrefix: 'garda',
            reviewStates: ['code', 'security'].map(lane => readReviewArtifactState(reviewsRoot(repoRoot), TASK_ID,
                lane, preflightPath, fileSha256(preflightPath), preflight, repoRoot))
        }, true)!;
        assert.equal(beforeMaterialization.nextGate, 'materialize-review-follow-up-tasks', beforeMaterialization.reason);
        assert.equal(beforeMaterialization.commands.length, 1);
        const command = beforeMaterialization.commands[0].command;
        assert.match(command, /--review-types "code,security"/u);
        assert.doesNotMatch(command, /--review-type "/u);
        assert.match(beforeMaterialization.reason, /Add 3 deferred item\(s\) from 'code', 'security'/u);

        const materialized = runMaterializeReviewFollowUpTasksCommand({
            taskId: TASK_ID, reviewTypes: 'code,security', repoRoot
        });
        assert.equal(materialized.exitCode, 0, materialized.outputLines.join('\n'));
        const taskQueue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        assert.equal((taskQueue.match(new RegExp(`\\| ${TASK_ID}-F[0-9]+ \\|`, 'gu')) || []).length, 1, taskQueue);
        assert.match(taskQueue, /review_follow_up_lane_binding=code:1:/u);
        assert.match(taskQueue, /review_follow_up_lane_binding=security:2:/u);

        const afterMaterialization = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.notEqual(
            afterMaterialization.next_gate,
            'materialize-review-follow-up-tasks',
            `${afterMaterialization.next_gate}: ${afterMaterialization.title} :: ${afterMaterialization.reason}`
        );
        assert.notEqual(afterMaterialization.status, 'FAILED', afterMaterialization.reason);
    });

    it('records a hand-written grouped follow-up row refusal only when removing the row changes the attempt fingerprint', () => {
        const groupedRoute = (repoRoot: string) => {
            const { preflightPath } = groupedCompletionPaths(repoRoot, TASK_ID);
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
            return resolveGroupedFollowUpMaterializationRoute({
                repoRoot, reviewsRoot: reviewsRoot(repoRoot), taskId: TASK_ID, cliPrefix: 'garda',
                reviewStates: ['code', 'security'].map(lane => readReviewArtifactState(reviewsRoot(repoRoot), TASK_ID,
                    lane, preflightPath, fileSha256(preflightPath), preflight, repoRoot))
            }, true)!;
        };
        const seedGroupedCompletion = (): string => {
            const repoRoot = makeTempRepo({ currentSkillBinding: true, currentSkillIds: ['code-review', 'security-review'] });
            seedStartedTask(repoRoot, TASK_ID);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
                reviewFindingPolicy: {
                    schema_version: 1, policy_id: 'balanced',
                    findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'create_follow_up' },
                    residual_risk: 'create_follow_up'
                },
                reviewFollowUpPolicy: { schema_version: 1, materialization_mode: 'grouped_by_parent' }
            });
            seedCompilePass(repoRoot, TASK_ID);
            writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });
            writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'security', {
                currentSkillBinding: true, followUpFindingCount: 2
            });
            for (const lane of ['code', 'security']) {
                const receiptPath = path.join(reviewsRoot(repoRoot), TASK_ID + '-' + lane + '-receipt.json');
                const artifactPath = path.join(reviewsRoot(repoRoot), TASK_ID + '-' + lane + '.md');
                const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
                const receiptHash = fileSha256(receiptPath);
                const artifactHash = fileSha256(artifactPath);
                const receiptSnapshot = receiptPath.replace(/\.json$/u, '-' + receiptHash + '.json');
                const artifactSnapshot = artifactPath.replace(/\.md$/u, '-artifact-' + artifactHash + '.md');
                fs.copyFileSync(receiptPath, receiptSnapshot);
                fs.copyFileSync(artifactPath, artifactSnapshot);
                appendEvent(repoRoot, TASK_ID, 'REVIEW_RECORDED', 'PASS', {
                    ...receipt, receipt_path: receiptPath, receipt_sha256: receiptHash,
                    receipt_snapshot_path: receiptSnapshot, receipt_snapshot_sha256: receiptHash,
                    review_artifact_path: artifactPath, review_artifact_sha256: artifactHash,
                    review_artifact_snapshot_path: artifactSnapshot, review_artifact_snapshot_sha256: artifactHash
                });
            }
            assert.equal(syncTaskQueueStatusDetailed(repoRoot, TASK_ID, 'IN_REVIEW').outcome, 'updated');
            const { preflightPath, timelinePath } = groupedCompletionPaths(repoRoot, TASK_ID);
            const groupedEvidence = captureGroupedCompletionEvidence(repoRoot, TASK_ID);
            assert.ok(groupedEvidence);
            const completion = appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_PASSED', 'PASS', {
                preflight_path: preflightPath, timeline_path: timelinePath,
                grouped_follow_up_closeout: true, grouped_completion_evidence: groupedEvidence
            });
            appendEvent(repoRoot, TASK_ID, GROUPED_PUBLICATION_AUTHORIZED_EVENT, 'PASS', {
                task_id: TASK_ID, completion_event_sha256: completion.event_sha256, queue_status_before: 'IN_REVIEW'
            });
            return repoRoot;
        };
        const fields = '| TODO | P2 | workflow/review | Hand-written follow-up | operator | 2026-07-14 | balanced |';
        // Every such row is refused with a recorded reason: malformed and case-mismatched rows are part of the attempt
        // fingerprint too, so removing any of them prescribes the materialization again.
        const cases: Array<[string, string, RegExp, RegExp]> = [
            ['exact-case id', `| ${TASK_ID}-F1 ${fields} Written by hand. |`,
                new RegExp(`row\\(s\\) ${TASK_ID}-F1 use this parent's follow-up id`, 'u'), /Only the operator may remove or rename them/u],
            ['case-mismatched id', `| ${TASK_ID}-f1 ${fields} Written by hand. |`,
                new RegExp(`row\\(s\\) ${TASK_ID}-f1 use this parent's follow-up id`, 'u'), /Only the operator may remove or rename them/u],
            ['malformed row', `| ${TASK_ID}-F1 ${fields} Written | by hand. |`,
                /TASK\.md line \d+ has 10 cells instead of 9\./u, /Only the operator may correct or remove those rows/u]
        ];
        for (const [label, row, rowReason, operatorReason] of cases) {
            const repoRoot = seedGroupedCompletion();
            const blockedAttemptPath = path.join(reviewsRoot(repoRoot),
                `${TASK_ID}-review-follow-up-materialization-blocked-attempt.json`);
            const command = groupedRoute(repoRoot).commands[0]?.command || '';
            assert.match(command, /materialize-review-follow-up-tasks --task-id/u, label);
            const taskPath = path.join(repoRoot, 'TASK.md');
            const queue = fs.readFileSync(taskPath, 'utf8');
            const lines = queue.split('\n');
            lines.splice(lines.findIndex(line => line.startsWith(`| ${TASK_ID} |`)) + 1, 0, row);
            fs.writeFileSync(taskPath, lines.join('\n'));

            const refused = runMaterializeReviewFollowUpTasksCommand({ taskId: TASK_ID, reviewTypes: 'code,security', repoRoot });
            const output = refused.outputLines.join('\n');
            assert.notEqual(refused.exitCode, 0, label);
            assert.match(output, /Existing follow-up child does not match the current grouped publication cycle/u, label);
            assert.equal(fs.existsSync(blockedAttemptPath), true, `${label}: ${output}`);
            const route = groupedRoute(repoRoot);
            assert.equal(route.nextGate, 'operator-maintenance', label);
            assert.match(route.reason, rowReason, label);
            assert.match(route.reason, operatorReason, label);
            assert.doesNotMatch(route.reason, /earlier review cycle/u, label);

            // Once the operator removes the row, the materialization is prescribed again and publishes.
            fs.writeFileSync(taskPath, queue);
            const retryRoute = groupedRoute(repoRoot);
            assert.equal(retryRoute.nextGate, 'materialize-review-follow-up-tasks', `${label}: ${retryRoute.reason}`);
            const published = runMaterializeReviewFollowUpTasksCommand({ taskId: TASK_ID, reviewTypes: 'code,security', repoRoot });
            assert.equal(published.exitCode, 0, `${label}: ${published.outputLines.join('\n')}`);
        }
    });

    it('continues to downstream reviews after valid materialized follow-up tasks satisfy accepted dispositions', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });
        const receipt = JSON.parse(
            fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`), 'utf8')
        ) as Record<string, unknown>;
        const dispositionArtifact = receipt.review_findings_disposition_artifact as Record<string, unknown>;

        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: 'code',
            dispositionArtifactPath: String(dispositionArtifact.artifact_path),
            receiptPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`)
        });

        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        assert.deepEqual(materialized.created_task_ids, [`${TASK_ID}-F1`]);
        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.contextCurrent, true, state.violations.join('\n'));
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.create_follow_up, 1);
        assert.equal(state.reviewFindingsFollowUpSatisfied, true, state.violations.join('\n'));
        assert.equal(state.ready, true, state.violations.join('\n'));

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.notEqual(result.next_gate, 'materialize-review-follow-up-tasks');
        assert.equal(result.next_gate, 'build-review-context', `${result.next_gate}: ${result.title} :: ${result.reason}`);
        assert.equal(result.review.next_review_type, 'security');
        assert.match(result.title, /Prepare 'security' review context/);

        // Later tasks can change the source but never the recorded report.
        const root = reviewsRoot(repoRoot), preflight = path.join(root, `${TASK_ID}-preflight.json`);
        const inspect = (mode: 'active' | 'retained_completed') => readReviewArtifactState(
            root, TASK_ID, 'code', preflight, fileSha256(preflight), JSON.parse(fs.readFileSync(preflight, 'utf8')), repoRoot, undefined, mode);
        fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), '\n// Later work\n');
        assert.equal(inspect('active').ready, false);
        assert.equal(inspect('retained_completed').ready, true);
        fs.appendFileSync(state.artifactPath, '\n');
        assert.equal(inspect('retained_completed').recordedResultUnauthenticated, true);
    });

    it('shares one TASK.md observation across review lanes and native parent audit input', () => {
        const repoRoot = fs.realpathSync.native(makeTempRepo({ currentSkillBinding: true, currentSkillIds: ['code-review', 'security-review'] }));
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true, followUpFindingCount: 3 });
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'security', { currentSkillBinding: true, followUpFindingCount: 2 });
        const materializedByLane = (['code', 'security'] as const).map((reviewType) => {
            const receiptPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-${reviewType}-receipt.json`);
            const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
            const dispositionArtifact = receipt.review_findings_disposition_artifact as Record<string, unknown>;
            return materializeReviewFindingsFollowUpTasks({
                repoRoot,
                taskId: TASK_ID,
                reviewType,
                dispositionArtifactPath: String(dispositionArtifact.artifact_path),
                receiptPath
            });
        });

        assert.equal(materializedByLane[0].status, 'MATERIALIZED', materializedByLane[0].output_lines.join('\n'));
        assert.deepEqual(materializedByLane[0].created_task_ids, [`${TASK_ID}-F1`, `${TASK_ID}-F2`, `${TASK_ID}-F3`]);
        assert.equal(materializedByLane[1].status, 'MATERIALIZED', materializedByLane[1].output_lines.join('\n'));
        assert.deepEqual(materializedByLane[1].created_task_ids, [`${TASK_ID}-F4`, `${TASK_ID}-F5`]);
        const taskPath = path.join(repoRoot, 'TASK.md');
        for (let evaluation = 1; evaluation <= 2; evaluation++) {
            let measurement: NextStepMeasurement | undefined;
            const result = withNextStepMeasurement(
                () => resolveNextStep({ taskId: TASK_ID, repoRoot }),
                value => { measurement = value; }
            );
            assert.notEqual(result.next_gate, 'materialize-review-follow-up-tasks');
            assert.notEqual(result.status, 'FAILED', `${result.next_gate}: ${result.title} :: ${result.reason}`);
            assert.ok(measurement);
            // The invocation observation hashes one shared queue observation regardless of lanes/fingerprints.
            // Native parent-obligation input and lifecycle facts reuse those
            // descriptor-verified bytes after a live transaction-path authority check;
            // the invocation revalidates them at exit. Only a qualifying parent adds
            // live transaction checkpoints (task-audit-parent-read-cost.test.ts).
            assert.equal(measurement.work['payload_read:' + taskPath], 1);
            assert.equal(measurement.work['file_hash:' + taskPath], 1);
        }
    });

    it('rejects stale materialized follow-up artifacts without current TASK.md fingerprint rows', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });
        const receipt = JSON.parse(
            fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`), 'utf8')
        ) as Record<string, unknown>;
        const dispositionArtifact = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        const dispositionPath = String(dispositionArtifact.artifact_path);
        const dispositionSha256 = String(dispositionArtifact.artifact_sha256);
        writeJson(dispositionPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json'), {
            schema_version: 1,
            artifact_type: 'review_findings_follow_up_tasks',
            task_id: TASK_ID,
            review_type: 'code',
            status: 'MATERIALIZED',
            created_at_utc: '2026-07-15T00:00:00.000Z',
            source_disposition: {
                artifact_path: dispositionPath,
                artifact_sha256: dispositionSha256,
                disposition_result_sha256: null
            },
            source_validation: {
                artifact_path: null,
                artifact_sha256: null,
                validation_result_sha256: null,
                status: 'accepted',
                accepted: true
            },
            source_receipt: {
                receipt_path: path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`),
                receipt_sha256: null
            },
            items: [{
                source_item_id: 'F-001',
                source_item_kind: 'finding',
                severity: 'medium',
                action: 'create_follow_up',
                source_rule: 'review_finding_policy.findings.medium',
                source_policy: 'balanced',
                blocking: false,
                fingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                materialization_status: 'created',
                task_id: `${TASK_ID}-F1`,
                title: 'Stale follow-up row',
                description: 'The artifact claims a row exists but TASK.md does not contain its fingerprint.',
                evidence_locations: ['src/app.ts:1'],
                remediation: 'Keep TASK.md follow-up rows current.'
            }],
            summary: {
                item_count: 1,
                follow_up_obligation_count: 1,
                created_task_count: 1,
                reused_task_count: 0,
                blocked_task_count: 0,
                not_required_count: 0
            },
            violations: []
        });

        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.reviewFindingsFollowUpSatisfied, false);
        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'materialize-review-follow-up-tasks', `${result.next_gate}: ${result.title} :: ${result.reason}`);
        assert.equal(result.review.next_review_type, 'code');
    });

    it('rejects materialized follow-up artifacts that point to unrelated task rows', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });
        const receipt = JSON.parse(
            fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`), 'utf8')
        ) as Record<string, unknown>;
        const dispositionArtifact = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        const dispositionPath = String(dispositionArtifact.artifact_path);
        const dispositionSha256 = String(dispositionArtifact.artifact_sha256);
        const fingerprint = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace(
                /\n$/u,
                `| T-OTHER-F1 | TODO | P2 | workflow | Unrelated follow-up | gpt-5.5 | 2026-07-15 | balanced | review_follow_up_fingerprint=${fingerprint}. |\n`
            ),
            'utf8'
        );
        writeJson(dispositionPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json'), {
            schema_version: 1,
            artifact_type: 'review_findings_follow_up_tasks',
            task_id: TASK_ID,
            review_type: 'code',
            status: 'MATERIALIZED',
            created_at_utc: '2026-07-15T00:00:00.000Z',
            source_disposition: {
                artifact_path: dispositionPath,
                artifact_sha256: dispositionSha256,
                disposition_result_sha256: null
            },
            source_validation: {
                artifact_path: null,
                artifact_sha256: null,
                validation_result_sha256: null,
                status: 'accepted',
                accepted: true
            },
            source_receipt: {
                receipt_path: path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`),
                receipt_sha256: null
            },
            items: [{
                source_item_id: 'F-001',
                source_item_kind: 'finding',
                severity: 'medium',
                action: 'create_follow_up',
                source_rule: 'review_finding_policy.findings.medium',
                source_policy: 'balanced',
                blocking: false,
                fingerprint,
                materialization_status: 'already_materialized',
                task_id: 'T-OTHER-F1',
                title: 'Unrelated follow-up row',
                description: 'The artifact points at another task family.',
                evidence_locations: ['src/app.ts:1'],
                remediation: 'Require parent-derived follow-up task ids.'
            }],
            summary: {
                item_count: 1,
                follow_up_obligation_count: 1,
                created_task_count: 0,
                reused_task_count: 1,
                blocked_task_count: 0,
                not_required_count: 0
            },
            violations: []
        });

        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.reviewFindingsFollowUpSatisfied, false);
        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'materialize-review-follow-up-tasks', `${result.next_gate}: ${result.title} :: ${result.reason}`);
        assert.equal(result.review.next_review_type, 'code');
    });

    it('rejects materialized follow-up artifacts whose fingerprint is not derived from the current disposition item', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true });
        const receipt = JSON.parse(
            fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`), 'utf8')
        ) as Record<string, unknown>;
        const dispositionArtifact = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        const dispositionPath = String(dispositionArtifact.artifact_path);
        const dispositionSha256 = String(dispositionArtifact.artifact_sha256);
        const forgedFingerprint = 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace(
                /\n$/u,
                `| ${TASK_ID}-F1 | TODO | P2 | workflow | Forged follow-up fingerprint | gpt-5.5 | 2026-07-15 | balanced | review_follow_up_fingerprint=${forgedFingerprint}. |\n`
            ),
            'utf8'
        );
        writeJson(dispositionPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json'), {
            schema_version: 1,
            artifact_type: 'review_findings_follow_up_tasks',
            task_id: TASK_ID,
            review_type: 'code',
            status: 'MATERIALIZED',
            created_at_utc: '2026-07-15T00:00:00.000Z',
            source_disposition: {
                artifact_path: dispositionPath,
                artifact_sha256: dispositionSha256,
                disposition_result_sha256: null
            },
            source_validation: {
                artifact_path: null,
                artifact_sha256: null,
                validation_result_sha256: null,
                status: 'accepted',
                accepted: true
            },
            source_receipt: {
                receipt_path: path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`),
                receipt_sha256: null
            },
            items: [{
                source_item_id: 'F-001',
                source_item_kind: 'finding',
                severity: 'medium',
                action: 'create_follow_up',
                source_rule: 'review_finding_policy.findings.medium',
                source_policy: 'balanced',
                blocking: false,
                fingerprint: forgedFingerprint,
                materialization_status: 'created',
                task_id: `${TASK_ID}-F1`,
                title: 'Forged follow-up fingerprint',
                description: 'The TASK row and artifact agree with each other but not with the disposition-derived fingerprint.',
                evidence_locations: ['src/app.ts:1'],
                remediation: 'Bind follow-up satisfaction to the current disposition item fingerprint.'
            }],
            summary: {
                item_count: 1,
                follow_up_obligation_count: 1,
                created_task_count: 1,
                reused_task_count: 0,
                blocked_task_count: 0,
                not_required_count: 0
            },
            violations: []
        });

        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.create_follow_up, 1);
        assert.equal(state.reviewFindingsFollowUpSatisfied, false);
        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'materialize-review-follow-up-tasks', `${result.next_gate}: ${result.title} :: ${result.reason}`);
        assert.equal(result.review.next_review_type, 'code');
    });

    it('rejects incomplete materialized follow-up artifacts that omit accepted follow-up obligations', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true, followUpFindingCount: 2 });
        const receipt = JSON.parse(
            fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`), 'utf8')
        ) as Record<string, unknown>;
        const dispositionArtifact = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        const dispositionPath = String(dispositionArtifact.artifact_path);
        const dispositionSha256 = String(dispositionArtifact.artifact_sha256);
        const fingerprint = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace(
                /\n$/u,
                `| ${TASK_ID}-F1 | TODO | P2 | workflow | Materialized one follow-up | gpt-5.5 | 2026-07-15 | balanced | review_follow_up_fingerprint=${fingerprint}. |\n`
            ),
            'utf8'
        );
        writeJson(dispositionPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json'), {
            schema_version: 1,
            artifact_type: 'review_findings_follow_up_tasks',
            task_id: TASK_ID,
            review_type: 'code',
            status: 'MATERIALIZED',
            created_at_utc: '2026-07-15T00:00:00.000Z',
            source_disposition: {
                artifact_path: dispositionPath,
                artifact_sha256: dispositionSha256,
                disposition_result_sha256: null
            },
            source_validation: {
                artifact_path: null,
                artifact_sha256: null,
                validation_result_sha256: null,
                status: 'accepted',
                accepted: true
            },
            source_receipt: {
                receipt_path: path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`),
                receipt_sha256: null
            },
            items: [{
                source_item_id: 'F-001',
                source_item_kind: 'finding',
                severity: 'medium',
                action: 'create_follow_up',
                source_rule: 'review_finding_policy.findings.medium',
                source_policy: 'balanced',
                blocking: false,
                fingerprint,
                materialization_status: 'created',
                task_id: `${TASK_ID}-F1`,
                title: 'Materialized one follow-up row',
                description: 'The artifact omits the second accepted follow-up obligation.',
                evidence_locations: ['src/app.ts:1'],
                remediation: 'Keep TASK.md follow-up rows current.'
            }],
            summary: {
                item_count: 1,
                follow_up_obligation_count: 1,
                created_task_count: 1,
                reused_task_count: 0,
                blocked_task_count: 0,
                not_required_count: 0
            },
            violations: []
        });

        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.create_follow_up, 2);
        assert.equal(state.reviewFindingsFollowUpSatisfied, false);
        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'materialize-review-follow-up-tasks', `${result.next_gate}: ${result.title} :: ${result.reason}`);
        assert.equal(result.review.next_review_type, 'code');
    });

    it('rejects duplicated materialized follow-up items that reuse one task row for multiple obligations', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true }, {
            reviewFindingPolicy: {
                schema_version: 1,
                policy_id: 'balanced',
                findings: {
                    critical: 'fix_now',
                    high: 'fix_now',
                    medium: 'create_follow_up',
                    low: 'create_follow_up'
                },
                residual_risk: 'create_follow_up'
            }
        });
        seedCompilePass(repoRoot, TASK_ID);
        writeAcceptedFindingsDispositionReviewEvidence(repoRoot, TASK_ID, 'code', { currentSkillBinding: true, followUpFindingCount: 2 });
        const receipt = JSON.parse(
            fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`), 'utf8')
        ) as Record<string, unknown>;
        const dispositionArtifact = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        const dispositionPath = String(dispositionArtifact.artifact_path);
        const dispositionSha256 = String(dispositionArtifact.artifact_sha256);
        const fingerprint = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace(
                /\n$/u,
                `| ${TASK_ID}-F1 | TODO | P2 | workflow | Materialized duplicated follow-up | gpt-5.5 | 2026-07-15 | balanced | review_follow_up_fingerprint=${fingerprint}. |\n`
            ),
            'utf8'
        );
        const duplicatedFollowUp = {
            source_item_id: 'F-001',
            source_item_kind: 'finding',
            severity: 'medium',
            action: 'create_follow_up',
            source_rule: 'review_finding_policy.findings.medium',
            source_policy: 'balanced',
            blocking: false,
            fingerprint,
            materialization_status: 'created',
            task_id: `${TASK_ID}-F1`,
            title: 'Duplicated follow-up row',
            description: 'The artifact duplicates one follow-up row for multiple obligations.',
            evidence_locations: ['src/app.ts:1'],
            remediation: 'Keep TASK.md follow-up rows current.'
        };
        writeJson(dispositionPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json'), {
            schema_version: 1,
            artifact_type: 'review_findings_follow_up_tasks',
            task_id: TASK_ID,
            review_type: 'code',
            status: 'MATERIALIZED',
            created_at_utc: '2026-07-15T00:00:00.000Z',
            source_disposition: {
                artifact_path: dispositionPath,
                artifact_sha256: dispositionSha256,
                disposition_result_sha256: null
            },
            source_validation: {
                artifact_path: null,
                artifact_sha256: null,
                validation_result_sha256: null,
                status: 'accepted',
                accepted: true
            },
            source_receipt: {
                receipt_path: path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`),
                receipt_sha256: null
            },
            items: [
                duplicatedFollowUp,
                duplicatedFollowUp
            ],
            summary: {
                item_count: 2,
                follow_up_obligation_count: 2,
                created_task_count: 2,
                reused_task_count: 0,
                blocked_task_count: 0,
                not_required_count: 0
            },
            violations: []
        });

        const state = readReviewArtifactState(
            reviewsRoot(repoRoot),
            TASK_ID,
            'code',
            path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            fileSha256(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`)),
            JSON.parse(fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`), 'utf8')) as Record<string, unknown>,
            repoRoot
        );
        assert.equal(state.reviewFindingsDisposition?.counts_by_action.create_follow_up, 2);
        assert.equal(state.reviewFindingsFollowUpSatisfied, false);
        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'materialize-review-follow-up-tasks', `${result.next_gate}: ${result.title} :: ${result.reason}`);
        assert.equal(result.review.next_review_type, 'code');
    });

    it('routes launch-package review failures to review-cycle retry without implementation changes', () => {
        const launchFailureBodies = [
            'Reviewer failed before code review because reviewer_prompt_sha256 did not match the prepared launch package.\n\n',
            'Reviewer failed before code review because review_context_sha256 must match the current launch package.\n\n',
            'Reviewer failed before code review because review_tree_state_sha256 mismatch invalidates launch binding.\n\n',
            'Reviewer launch artifact is not eligible for invocation attestation: launch_binding_sha256 does not match.\n\n'
        ];
        for (const body of launchFailureBodies) {
            const repoRoot = makeTempRepo();
            seedStartedTask(repoRoot, TASK_ID);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
            seedCompilePass(repoRoot, TASK_ID);
            writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail', body });

            const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

            assert.equal(result.status, 'READY');
            assert.equal(result.next_gate, 'reviewer-launch-retry');
            assert.equal(result.review.next_review_type, 'code');
            assert.match(result.title, /Retry 'code' reviewer launch package/);
            assert.match(result.reason, /Preserve the failed review artifact and receipt/);
            assert.match(result.reason, /do not make fake implementation changes/);
            assert.ok(result.commands[0].command.includes('gate restart-review-cycle'));
            assert.doesNotMatch(result.commands[0].command, /--impact-analysis|<[^>]+>/u);
            assert.ok(!result.commands[0].command.includes('record-review-result'));
            assert.ok(!result.commands[0].command.includes('compile-gate'));
        }
    });

    it('routes evidence-only missing manual-validation failures to evidence refresh without implementation changes', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test', {
            verdict: 'fail',
            body:
                'Reviewer could not validate the task because existing runtime/manual-validation/T-089 Gradle test and check logs were omitted from the handoff evidence. ' +
                'The implementation diff itself was not reviewed as defective; refresh attached validation evidence and relaunch review.\n\n'
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'review-evidence-refresh');
        assert.equal(result.review.next_review_type, 'test');
        assert.match(result.title, /Refresh 'test' review evidence attachments/);
        assert.match(result.reason, /missing attached validation evidence/);
        assert.match(result.reason, /do not make fake implementation changes/);
        assert.match(result.reason, /manual-validation evidence selector/);
        assert.match(result.reason, /garda-agent-orchestrator\/runtime\/manual-validation\/T-NEXT-1\/review-evidence\.json/);
        assert.match(result.reason, /selected_logs entries/);
        assert.match(result.reason, /path, command, and exit_code or status/);
        assert.match(result.reason, /review_types to \['test'\]/);
        assert.match(result.reason, /Do not add task-scoped runtime\/manual-validation files to preflight --changed-file scope/);
        assert.equal(result.commands[0].label, 'Restart review cycle after manual-validation evidence refresh');
        assert.ok(result.commands[0].command.includes('gate restart-review-cycle'));
        assert.ok(result.commands[0].command.includes('--review-type "test"'));
        assert.ok(!result.commands[0].command.includes('runtime/manual-validation'));
        assert.ok(!result.commands[0].command.includes('--changed-file'));
        assert.ok(!result.commands[0].command.includes('record-review-result'));
    });

    it('restarts a failed code review after a bound focused intermediate test passes for supported severity forms', async () => {
        const focusedFinding = '[garda:evidence-only:missing-focused-validation] test=tests/node/gates/focused-evidence.test.ts; action=run-and-record-focused-test';
        for (const finding of [
            `- Medium: ${focusedFinding}`,
            `Medium:\n- ${focusedFinding}`,
            `### Medium\n- ${focusedFinding}`
        ]) {
            const repoRoot = makeTempRepo();
            seedStartedTask(repoRoot, TASK_ID);
            seedRunnableFocusedIntermediateCommand(repoRoot);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
                changedFiles: ['tests/node/gates/focused-evidence.test.ts']
            });
            seedCompilePass(repoRoot, TASK_ID, undefined, ['tests/node/gates/focused-evidence.test.ts']);
            writeReviewEvidence(repoRoot, TASK_ID, 'code', {
                verdict: 'fail',
                body: [
                    '## Findings by Severity',
                    finding,
                    '',
                    '## Deferred Findings',
                    'None',
                    ''
                ].join('\n')
            });
            const commandResult = await runIntermediateCommandCommand({
                repoRoot,
                taskId: TASK_ID,
                commandSource: 'targeted-test',
                command: 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/gates/focused-evidence.test.ts',
                preflightPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
                coverageContractSha256: currentReviewCoverageContractSha256(repoRoot),
                timeoutMs: FOCUSED_COMMAND_TIMEOUT_MS
            });
            assert.equal(commandResult.exitCode, 0);

            const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

            assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
            assert.match(result.title, /focused validation evidence/);
            assert.match(result.reason, /intermediate-command-targeted-test-[a-f0-9]{12}\.json/);
            assert.match(result.reason, /do not make fake implementation changes/);
            assert.ok(result.commands[0].command.includes('gate restart-review-cycle'));
            assert.ok(!result.commands[0].command.includes('--changed-file'));
        }
    });

    it('restarts a failed code review when the required focused test is not in changed files', async () => {
        const repoRoot = makeTempRepo();
        const requiredTestPath = 'tests/node/gates/focused-evidence.test.ts';
        const focusedFinding = `[garda:evidence-only:missing-focused-validation] test=${requiredTestPath}; action=run-and-record-focused-test`;
        seedStartedTask(repoRoot, TASK_ID);
        seedRunnableFocusedIntermediateCommand(repoRoot, { markTestChanged: false });
        fs.writeFileSync(path.join(repoRoot, 'src', 'focused-remediation.ts'), 'export const focusedRemediation = true;\n', 'utf8');
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['src/focused-remediation.ts']
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['src/focused-remediation.ts']);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                `- Medium: ${focusedFinding}`,
                '',
                '## Deferred Findings',
                'None',
                ''
            ].join('\n')
        });
        const commandResult = await runIntermediateCommandCommand({
            repoRoot,
            taskId: TASK_ID,
            commandSource: 'targeted-test',
            command: `node scripts/node-foundation/build-scripts.cjs test.js ${requiredTestPath}`,
            preflightPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            coverageContractSha256: currentReviewCoverageContractSha256(repoRoot),
            timeoutMs: FOCUSED_COMMAND_TIMEOUT_MS
        });
        assert.equal(commandResult.exitCode, 0);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.match(result.reason, /focused validation evidence/);
        assert.match(result.reason, new RegExp(requiredTestPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    });

    it('proceeds to required reviews when findings-only JSON contains only evidence-only F-000', async () => {
        for (const markerField of ['title', 'description'] as const) {
            const repoRoot = makeTempRepo({ currentSkillBinding: true });
            const requiredTestPath = 'tests/node/gates/focused-evidence.test.ts';
            seedStartedTask(repoRoot, TASK_ID);
            seedRunnableFocusedIntermediateCommand(repoRoot);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
                changedFiles: [requiredTestPath]
            });
            seedCompilePass(repoRoot, TASK_ID, '2026-04-28T00:00:20.000Z', [requiredTestPath]);
            writeJsonFocusedValidationReviewEvidence(repoRoot, TASK_ID, 'code', requiredTestPath, { markerField, currentSkillBinding: true });

            const commandResult = await runIntermediateCommandCommand({
                repoRoot,
                taskId: TASK_ID,
                commandSource: 'targeted-test',
                command: `node scripts/node-foundation/build-scripts.cjs test.js ${requiredTestPath}`,
                preflightPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
                coverageContractSha256: currentReviewCoverageContractSha256(repoRoot),
                timeoutMs: FOCUSED_COMMAND_TIMEOUT_MS
            });
            assert.equal(commandResult.exitCode, 0, markerField);

            const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

            assert.equal(result.next_gate, 'required-reviews-check', markerField + ': ' + result.reason);
            assert.match(result.reason, /review gate has not validated them/);
            assert.ok(result.commands[0].command.includes('gate required-reviews-check'));
            assert.ok(!result.commands[0].command.includes('restart-review-cycle'));
        }
    });

    it('fails closed when a severity heading does not contain a bullet finding', async () => {
        const focusedFinding = '[garda:evidence-only:missing-focused-validation] test=tests/node/gates/focused-evidence.test.ts; action=run-and-record-focused-test';
        for (const finding of [
            `### Medium\n${focusedFinding}`,
            `### Medium: ${focusedFinding}`,
            `### Medium\n- ${focusedFinding}\nAuthorization bypass remains in the implementation.`
        ]) {
            const repoRoot = makeTempRepo();
            seedStartedTask(repoRoot, TASK_ID);
            seedRunnableFocusedIntermediateCommand(repoRoot);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
                changedFiles: ['tests/node/gates/focused-evidence.test.ts']
            });
            seedCompilePass(repoRoot, TASK_ID, undefined, ['tests/node/gates/focused-evidence.test.ts']);
            writeReviewEvidence(repoRoot, TASK_ID, 'code', {
                verdict: 'fail',
                body: [
                    '## Findings by Severity',
                    finding,
                    '',
                    '## Deferred Findings',
                    'None',
                    ''
                ].join('\n')
            });
            const commandResult = await runIntermediateCommandCommand({
                repoRoot,
                taskId: TASK_ID,
                commandSource: 'targeted-test',
                command: 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/gates/focused-evidence.test.ts',
                preflightPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
                coverageContractSha256: currentReviewCoverageContractSha256(repoRoot),
                timeoutMs: FOCUSED_COMMAND_TIMEOUT_MS
            });
            assert.equal(commandResult.exitCode, 0);

            const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

            assert.equal(result.next_gate, 'implementation', result.reason);
        }
    });

    it('restarts a failed code review after a producer-recorded npm focused test passes', async () => {
        const repoRoot = makeTempRepo();
        const focusedFinding = '[garda:evidence-only:missing-focused-validation] test=tests/node/gates/focused-evidence.test.ts; action=run-and-record-focused-test';
        seedStartedTask(repoRoot, TASK_ID);
        seedRunnableFocusedIntermediateCommand(repoRoot);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['tests/node/gates/focused-evidence.test.ts']
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['tests/node/gates/focused-evidence.test.ts']);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                `- Medium: ${focusedFinding}`,
                '',
                '## Deferred Findings',
                'None',
                ''
            ].join('\n')
        });

        const commandResult = await runIntermediateCommandCommand({
            repoRoot,
            taskId: TASK_ID,
            commandSource: 'targeted-test',
            command: 'npm test -- tests/node/gates/focused-evidence.test.ts',
            preflightPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            coverageContractSha256: currentReviewCoverageContractSha256(repoRoot),
            timeoutMs: FOCUSED_COMMAND_TIMEOUT_MS
        });
        assert.equal(commandResult.exitCode, 0);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.match(result.reason, /intermediate-command-targeted-test-[a-f0-9]{12}\.json/);
    });

    it('restarts after producer-recorded focused evidence uses caller-designated in-root paths', async () => {
        const repoRoot = makeTempRepo();
        const focusedFinding = '[garda:evidence-only:missing-focused-validation] test=tests/node/gates/focused-evidence.test.ts; action=run-and-record-focused-test';
        const customEvidenceRoot = path.join(reviewsRoot(repoRoot), 'custom-focused-evidence');
        seedStartedTask(repoRoot, TASK_ID);
        seedRunnableFocusedIntermediateCommand(repoRoot);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['tests/node/gates/focused-evidence.test.ts']
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['tests/node/gates/focused-evidence.test.ts']);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                `- Medium: ${focusedFinding}`,
                '',
                '## Deferred Findings',
                'None',
                ''
            ].join('\n')
        });

        const commandResult = await runIntermediateCommandCommand({
            repoRoot,
            taskId: TASK_ID,
            commandSource: 'targeted-test',
            command: 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/gates/focused-evidence.test.ts',
            artifactPath: path.join(customEvidenceRoot, 'focused-command.json'),
            outputPath: path.join(customEvidenceRoot, 'focused-command.log'),
            preflightPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`),
            coverageContractSha256: currentReviewCoverageContractSha256(repoRoot),
            timeoutMs: FOCUSED_COMMAND_TIMEOUT_MS
        });
        assert.equal(commandResult.exitCode, 0);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.match(result.reason, /custom-focused-evidence\/focused-command\.json/);
    });

    it('fails closed for stale, forged, foreign, failed, external, and scope-mismatched focused intermediate evidence', () => {
        const scenarios: Array<{
            name: string;
            configureEvidence?: (repoRoot: string) => void;
            mutateScope?: (repoRoot: string) => void;
        }> = [
            {
                name: 'forged hash',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    artifactHash: '0'.repeat(64)
                })
            },
            {
                name: 'foreign task record',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    recordTaskId: 'T-FOREIGN'
                })
            },
            {
                name: 'mutated output artifact',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    mutateOutputArtifactAfterRecord: true
                })
            },
            {
                name: 'event output hash mismatch',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    eventOutputArtifactHash: '0'.repeat(64)
                })
            },
            {
                name: 'failed record',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    eventOutcome: 'FAILED',
                    exitCode: 1,
                    recordStatus: 'FAILED'
                })
            },
            {
                name: 'typecheck command that only names the focused test',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    commandSource: 'typecheck',
                    command: 'npm run typecheck -- tests/node/gates/focused-evidence.test.ts'
                })
            },
            {
                name: 'validation command that only names the focused test',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    commandSource: 'validation',
                    command: 'npm run validate -- tests/node/gates/focused-evidence.test.ts'
                })
            },
            {
                name: 'external artifact path',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    eventArtifactPath: path.join(repoRoot, '..', 'focused-evidence.json')
                })
            },
            {
                name: 'stale event',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    timestampUtc: '2026-04-28T00:00:20.000Z'
                })
            },
            {
                name: 'unbound preflight and coverage binding',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    includeCurrentBindings: false
                })
            },
            {
                name: 'required focused test mismatch',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    command: 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/gates/other-scope.test.ts'
                })
            },
            {
                name: 'test path prefix collision',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    command: 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/gates/focused-evidence.test.tsx'
                })
            },
            {
                name: 'targeted-test direct node test command',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    command: 'node --test tests/node/gates/focused-evidence.test.ts'
                })
            },
            {
                name: 'node-test node-foundation wrapper command',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    commandSource: 'node-test',
                    command: 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/gates/focused-evidence.test.ts'
                })
            },
            {
                name: 'whitespace-padded npm focused test path',
                configureEvidence: (repoRoot) => writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
                    command: 'npm test -- " tests/node/gates/focused-evidence.test.ts "'
                })
            }
        ];

        for (const scenario of scenarios) {
            const repoRoot = makeTempRepo();
            seedStartedTask(repoRoot, TASK_ID);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
                changedFiles: ['tests/node/gates/focused-evidence.test.ts']
            });
            seedCompilePass(repoRoot, TASK_ID, undefined, ['tests/node/gates/focused-evidence.test.ts']);
            writeReviewEvidence(repoRoot, TASK_ID, 'code', {
                verdict: 'fail',
                body: [
                    '## Findings by Severity',
                    '- Medium: [garda:evidence-only:missing-focused-validation] test=tests/node/gates/focused-evidence.test.ts; action=run-and-record-focused-test',
                    '',
                    '## Deferred Findings',
                    'None',
                    ''
                ].join('\n')
            });
            scenario.configureEvidence?.(repoRoot);
            scenario.mutateScope?.(repoRoot);

            const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
            const receipt = JSON.parse(
                fs.readFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-code-receipt.json`), 'utf8')
            ) as {
                review_result_recorded_at_utc?: string;
                reviewer_provenance?: { task_sequence?: number };
            };
            const evidence = readPostReviewFocusedIntermediateEvidence({
                repoRoot,
                reviewsRoot: reviewsRoot(repoRoot),
                eventsRoot: eventsRoot(repoRoot),
                taskId: TASK_ID,
                reviewType: 'code',
                reviewArtifactPath: path.join(reviewsRoot(repoRoot), `${TASK_ID}-code.md`),
                reviewResultRecordedAtUtc: receipt.review_result_recorded_at_utc ?? null,
                reviewerProvenanceTaskSequence: receipt.reviewer_provenance?.task_sequence ?? null,
                changedFiles: ['tests/node/gates/focused-evidence.test.ts'],
                expectedPreflightPath: preflightPath,
                expectedPreflightSha256: fileSha256(preflightPath),
                expectedCoverageContractSha256: currentReviewCoverageContractSha256(repoRoot)
            });

            assert.equal(evidence.available, false, scenario.name + ': invalid evidence was accepted');
            if (scenario.name === 'forged hash') {
                const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
                assert.notEqual(result.next_gate, 'restart-review-cycle', scenario.name + ': ' + result.reason);
            }
        }
    });

    it('fails closed when a focused-evidence marker contains an additional implementation defect', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        const focusedTestPath = path.join(repoRoot, 'tests', 'node', 'gates', 'focused-evidence.test.ts');
        fs.mkdirSync(path.dirname(focusedTestPath), { recursive: true });
        fs.writeFileSync(focusedTestPath, 'export {};\n// Focused evidence fixture change.\n', 'utf8');
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['tests/node/gates/focused-evidence.test.ts']
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['tests/node/gates/focused-evidence.test.ts']);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- Medium: [garda:evidence-only:missing-focused-validation] test=tests/node/gates/focused-evidence.test.ts; action=run-and-record-focused-test; implementation is flaky and times out under load.',
                '',
                '## Deferred Findings',
                'None',
                ''
            ].join('\n')
        });
        writeFocusedIntermediateEvidence(repoRoot, TASK_ID);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'implementation', result.reason);
    });

    it('does not let a different changed test mentioned outside the failed finding restart review', () => {
        const repoRoot = makeTempRepo();
        const requiredTestPath = 'tests/node/gates/focused-evidence.test.ts';
        const unrelatedTestPath = 'tests/node/gates/other-focused-evidence.test.ts';
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: [requiredTestPath, unrelatedTestPath]
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, [requiredTestPath, unrelatedTestPath]);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                `- Medium: [garda:evidence-only:missing-focused-validation] test=${requiredTestPath}; action=run-and-record-focused-test`,
                '',
                '## Validation Notes',
                `${unrelatedTestPath} was mentioned only as unrelated validation context.`,
                '',
                '## Deferred Findings',
                'None',
                ''
            ].join('\n')
        });
        writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
            command: `node scripts/node-foundation/build-scripts.cjs test.js ${unrelatedTestPath}`
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.notEqual(result.next_gate, 'restart-review-cycle', result.reason);
    });

    it('does not substitute an incidental changed-test reference for the test named by the focused marker', () => {
        const repoRoot = makeTempRepo();
        const changedTestPath = 'tests/node/gates/focused-evidence.test.ts';
        const foreignTestPath = 'tests/node/gates/foreign-focused-evidence.test.ts';
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: [changedTestPath]
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, [changedTestPath]);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                `- Medium: [garda:evidence-only:missing-focused-validation] test=${foreignTestPath}; action=run-and-record-focused-test`,
                `<!-- unrelated changed test: ${changedTestPath} -->`,
                '',
                '## Deferred Findings',
                'None',
                ''
            ].join('\n')
        });
        writeFocusedIntermediateEvidence(repoRoot, TASK_ID, {
            command: `node scripts/node-foundation/build-scripts.cjs test.js ${changedTestPath}`
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.notEqual(result.next_gate, 'restart-review-cycle', result.reason);
    });

    it('routes evidence-only stale validation failures to compile refresh instead of implementation self-loop', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- High: The only blocker is stale full-suite validation evidence that no longer matches the current preflight.',
                '',
                '## Validation Notes',
                'No implementation defects were found; compile-gate and full-suite validation evidence must be fresh before meaningful code review can pass.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'compile-gate');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Refresh validation evidence for 'code' review/);
        assert.match(result.reason, /stale compile\/task test validation evidence/);
        assert.match(result.reason, /do not make fake implementation changes/);
        assert.match(result.reason, /configured task test validation/);
        assert.equal(result.commands[0].label, 'Run compile gate to refresh validation evidence');
        assert.ok(result.commands[0].command.includes('gate compile-gate'));
        assert.ok(!result.commands[0].command.includes('record-review-result'));
        assert.ok(!result.commands[0].command.includes('gate next-step'));
    });

    it('recovers missing startup evidence before the failed-review compile refresh', () => {
        for (const lost of ['handshake', 'shell-smoke']) {
            const repoRoot = makeTempRepo();
            // The provider entrypoint belongs to the fixture baseline, not the remediation scope.
            fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# Fixture provider entrypoint\n');
            fs.appendFileSync(path.join(repoRoot, '.git', 'info', 'exclude'), '\n/AGENTS.md\n');
            seedStartedTask(repoRoot, TASK_ID);
            runHandshakeForTask(repoRoot, TASK_ID);
            runShellSmokeForTask(repoRoot, TASK_ID);
            writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
            seedCompilePass(repoRoot, TASK_ID);
            writeReviewEvidence(repoRoot, TASK_ID, 'code', {
                verdict: 'fail', body: [
                    '## Findings by Severity',
                    '- High: The only blocker is stale full-suite validation evidence that no longer matches the current preflight.',
                    '', '## Validation Notes',
                    'No implementation defects were found; compile-gate and full-suite validation evidence must be fresh before meaningful code review can pass.', ''
                ].join('\n')
            });
            const beforeLoss = resolveNextStep({ taskId: TASK_ID, repoRoot });
            assert.equal(beforeLoss.next_gate, 'compile-gate', beforeLoss.reason);
            fs.unlinkSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-${lost}.json`));
            const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
            assert.equal(result.next_gate, 'restart-coherent-cycle', `${lost}: ${result.reason}`);
            assert.match(result.reason, /compile-gate.*would refuse/u);
            assert.match(result.commands[0].command, /gate restart-coherent-cycle/u);
            assert.doesNotMatch(result.commands[0].command, /--review-restart-approved/u);
        }
    });

    it('routes reverse-order stale validation failures to compile refresh', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- High: The only blocker is that compile-gate evidence is stale and validation logs do not match the current preflight.',
                '',
                '## Validation Notes',
                'No implementation defects were found; refresh validation evidence before relaunching code review.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'compile-gate');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.reason, /stale compile\/task test validation evidence/);
        assert.ok(result.commands[0].command.includes('gate compile-gate'));
        assert.ok(!result.commands[0].command.includes('record-review-result'));
    });

    it('routes template-shaped evidence-only validation failures to evidence refresh', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test', {
            verdict: 'fail',
            body: [
                '## Validation Notes',
                'Reviewer could not find attached runtime/manual-validation logs for this task.',
                '',
                '## Findings by Severity',
                'None.',
                '',
                '## Deferred Findings',
                'None.',
                '',
                '## Residual Risks',
                'Manual validation evidence must be attached before a meaningful test review.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'review-evidence-refresh');
        assert.equal(result.review.next_review_type, 'test');
        assert.match(result.reason, /missing attached validation evidence/);
    });

    it('routes evidence-only validation failures that use generic defect wording with empty findings', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test', {
            verdict: 'fail',
            body: [
                '## Validation Notes',
                'The only defect is missing runtime/manual-validation logs in the reviewer handoff.',
                '',
                '## Findings by Severity',
                'None.',
                '',
                '## Deferred Findings',
                'None.',
                '',
                '## Residual Risks',
                'Manual validation evidence must be attached before a meaningful test review.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'review-evidence-refresh');
        assert.equal(result.review.next_review_type, 'test');
        assert.match(result.reason, /missing attached validation evidence/);
    });

    it('routes findings-section-only missing manual-validation failures to evidence refresh', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test', {
            verdict: 'fail',
            body: [
                '## Validation Notes',
                'Review cannot be completed until manual validation logs are available.',
                '',
                '## Findings by Severity',
                'Medium: missing runtime/manual-validation logs in the reviewer handoff.',
                '',
                '## Deferred Findings',
                'None.',
                '',
                '## Residual Risks',
                'None.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'review-evidence-refresh');
        assert.equal(result.review.next_review_type, 'test');
        assert.match(result.reason, /missing attached validation evidence/);
    });

    it('routes missing manual-validation finding lines with benign no-other-findings wording to evidence refresh', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'test', {
            verdict: 'fail',
            body: [
                '## Validation Notes',
                'Review cannot be completed until manual validation logs are available.',
                '',
                '## Findings by Severity',
                'Medium: missing runtime/manual-validation logs in the reviewer handoff; no other findings.',
                '',
                '## Deferred Findings',
                'None.',
                '',
                '## Residual Risks',
                'None.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'review-evidence-refresh');
        assert.equal(result.review.next_review_type, 'test');
        assert.match(result.reason, /missing attached validation evidence/);
    });

    it('keeps real review findings that mention missing manual-validation evidence on implementation remediation', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- High: The failed-review classifier misroutes real implementation defects into review-evidence-refresh when missing manual-validation evidence is mentioned.',
                '',
                '## Evidence',
                'The handoff also omitted runtime/manual-validation logs, but the implementation finding above is blocking.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Fix failed 'code' review findings/);
        assert.match(result.reason, /Fix the findings/);
        assert.match(result.reason, /change the implementation method without approval.*Preserve explicit requirements/u);
        assert.ok(!result.commands[0].command.includes('review-evidence-refresh'));
    });

    it('keeps real implementation defects that mention stale validation evidence on implementation remediation', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- High: The retry route can accept stale full-suite validation evidence after a current preflight, which is a real implementation defect.',
                '',
                '## Evidence',
                'The validation evidence is stale, but the blocking issue is the incorrect route implementation.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Fix failed 'code' review findings/);
        assert.ok(!result.commands[0].command.includes('compile-gate'));
    });

    it('keeps mixed stale-validation and authorization findings on implementation remediation', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        // Security waits for a passed code review under code_first_optional.
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'security', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- High: Stale full-suite validation evidence was present, and the route can expose unauthorized token handling by skipping implementation remediation.',
                '',
                '## Evidence',
                'Access control, credential, and token handling must stay on the implementation path when mentioned as a blocking security finding.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'security');
        assert.match(result.title, /Fix failed 'security' review findings/);
        assert.ok(!result.commands[0].command.includes('compile-gate'));
    });

    it('keeps mixed stale-validation and exploit-class findings on implementation remediation', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        // Security waits for a passed code review under code_first_optional.
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'security', {
            verdict: 'fail',
            body: [
                '## Findings by Severity',
                '- High: Stale full-suite validation evidence was present, and this route can hide SQL injection remediation behind compile-gate refresh.',
                '',
                '## Evidence',
                'Exploit-class vulnerabilities such as injection, XSS, SSRF, path traversal, and RCE must stay on implementation remediation.',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'security');
        assert.match(result.title, /Fix failed 'security' review findings/);
        assert.ok(!result.commands[0].command.includes('compile-gate'));
    });

    it('keeps prose-only real defects that mention missing manual-validation evidence on implementation remediation', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, security: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code');
        writeReviewEvidence(repoRoot, TASK_ID, 'security', {
            verdict: 'fail',
            body:
                'The report also notes missing runtime/manual-validation logs. ' +
                'The actual defect is that selected logs are read without bounded memory controls, so a task log can exhaust process memory before review context is built.\n\n'
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'security');
        assert.match(result.title, /Fix failed 'security' review findings/);
        assert.ok(!result.commands[0].command.includes('review-evidence-refresh'));
    });

    it('keeps real code-review failures on implementation remediation', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            verdict: 'fail',
            body:
                'P1: The implementation skips input validation, binding validation accepts invalid state, ' +
                'and a receipt where review_context_sha256 does not match the current context can bypass checks.\n\n'
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'implementation');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Fix failed 'code' review findings/);
        assert.match(result.reason, /Fix the findings/);
        assert.ok(!result.commands[0].command.includes('restart-review-cycle'));
    });

    it('routes failed-review rework to restart-review-cycle before a stale preflight refresh', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedCompilePass(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'code'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle');
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Restart failed 'code' review remediation cycle/);
        assert.match(result.reason, /scope_sha256=/);
        assert.match(result.reason, /Stale failed review detected: 'code'/);
        assert.match(result.reason, /cheapest valid recovery path/);
        assert.match(result.reason, /before refreshing preflight/);
        assert.ok(result.commands[0].command.includes('gate restart-review-cycle'));
        assert.ok(result.commands[0].command.includes('--review-type "code"'));
        assert.ok(result.commands[0].command.includes(
            '--task-intent "Exercise failed review routing"'
        ));
        assert.ok(!result.commands[0].command.includes('--task-intent "Seeded next-step task"'));
        assert.ok(result.commands[0].command.includes(`--preflight-path "garda-agent-orchestrator/runtime/reviews/${TASK_ID}-preflight.json"`));
        assert.doesNotMatch(result.commands[0].command, /--impact-analysis|<[^>]+>/u);
        assert.ok(!result.commands[0].command.includes('gate classify-change'));
        assert.ok(!result.commands[0].command.includes('gate restart-coherent-cycle'));
        assert.ok(!result.commands[0].command.includes('compile-gate'));
    });

    it('keeps the task-entry review boundary after failed completion, reclassification and compile', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_GATE_PASSED', 'PASS');
        appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_FAILED', 'FAIL');
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedCompilePass(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', { review_type: 'code' });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(result.next_gate, 'restart-coherent-cycle', result.reason);
        assert.match(result.reason, /already crossed REVIEW_GATE_PASSED/u);
        assert.doesNotMatch(result.reason, /only after the user approves/u);
        assert.doesNotMatch(result.commands[0].command, /--review-restart-approved/u);
        assert.match(result.commands[0].command, /gate restart-coherent-cycle/u);
        assert.match(result.commands[0].command, /src\/app\.ts/u);
    });

    it('keeps the approved restart command when shell smoke is lost after a post-review edit', () => {
        const repoRoot = makeTempRepo();
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# Fixture entrypoint\n');
        fs.appendFileSync(path.join(repoRoot, '.git', 'info', 'exclude'), '\n/AGENTS.md\n');
        seedStartedTask(repoRoot, TASK_ID);
        runHandshakeForTask(repoRoot, TASK_ID);
        runShellSmokeForTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedCompilePass(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', { review_type: 'code' });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });
        appendEvent(repoRoot, TASK_ID, 'REVIEW_GATE_PASSED', 'PASS');
        fs.writeFileSync(path.join(repoRoot, 'src/app.ts'), 'export const value = 2;\n');
        const before = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(before.next_gate, 'restart-coherent-cycle', before.reason);
        assert.match(before.commands[0].command, /--review-restart-approved yes/u);
        fs.writeFileSync(path.join(reviewsRoot(repoRoot), `${TASK_ID}-shell-smoke.json`), '{broken');
        const after = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(after.status, 'WAITING_FOR_OPERATOR', after.reason);
        assert.deepEqual(after.commands, before.commands);
    });

    it('preserves current task intent when closed-review remediation requires a coherent restart', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedCompilePass(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'code'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });
        appendEvent(repoRoot, TASK_ID, 'REVIEW_GATE_PASSED', 'PASS');

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        const command = result.commands[0]?.command || '';

        // Every review was already accepted, so a new review cycle needs the operator's approval.
        assert.equal(result.status, 'WAITING_FOR_OPERATOR');
        assert.equal(result.next_gate, 'restart-coherent-cycle', result.reason);
        assert.ok(command.includes('gate restart-coherent-cycle'), command);
        assert.ok(command.includes('--review-restart-approved yes'), command);
        assert.ok(command.includes("--task-intent 'Exercise failed review routing'"), command);
        assert.ok(!command.includes("--task-intent 'Seeded next-step task'"), command);
    });

    it('routes expanded non-test remediation through the all-FULL review restart', () => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['src/app.ts'],
            includeDomainScopeFingerprints: true
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['src/app.ts']);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'code'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });

        fs.writeFileSync(path.join(repoRoot, 'src', 'extra.ts'), 'export const extra = true;\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        const command = result.commands[0]?.command || '';

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Restart failed 'code' review remediation cycle/);
        assert.match(result.reason, /requires every review in FULL/);
        assert.ok(command.includes('gate restart-review-cycle'), command);
        assert.match(command, /--changed-file ['"]src\/app\.ts['"]/u);
        assert.match(command, /--changed-file ['"]src\/extra\.ts['"]/u);
        assert.ok(!command.includes('gate restart-coherent-cycle'));
        assert.ok(!command.includes('gate build-review-context'));
        assert.ok(!command.includes('gate prepare-reviewer-launch'));
        assert.ok(!command.includes('gate record-review-routing'));
        assert.ok(!command.includes('gate required-reviews-check'));
    });

    it('includes reviewer-required docs outside planned scope in failed-review remediation refresh', () => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        const taskModePath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-task-mode.json`);
        const taskMode = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as Record<string, unknown>;
        taskMode.planned_changed_files = ['src/app.ts'];
        writeJson(taskModePath, taskMode);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['src/app.ts'],
            includeDomainScopeFingerprints: true
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['src/app.ts']);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'code'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });

        const docsPath = path.join(repoRoot, 'docs', 'cli-reference.md');
        fs.mkdirSync(path.dirname(docsPath), { recursive: true });
        fs.writeFileSync(docsPath, 'Use an npm wrapper for compound full-suite commands.\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        const command = result.commands[0]?.command || '';

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.match(result.title, /Restart failed 'code' review remediation cycle/);
        assert.match(command, /--changed-file ['"]src\/app\.ts['"]/u);
        assert.match(command, /--changed-file ['"]docs\/cli-reference\.md['"]/u);
    });

    it('keeps task-owned manual-validation attachments on restart-review-cycle route', () => {
        const repoRoot = makeTempRepo();
        markTaskInProgress(repoRoot, TASK_ID);
        initGitRepo(repoRoot, {
            gitignoreContent: [
                'garda-agent-orchestrator/runtime/reviews/',
                'garda-agent-orchestrator/runtime/task-events/',
                'garda-agent-orchestrator/runtime/tmp/',
                ''
            ].join('\n')
        });
        seedStartedTask(repoRoot, TASK_ID);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['src/app.ts'],
            includeDomainScopeFingerprints: true
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['src/app.ts']);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'code'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });

        const manualValidationRoot = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'manual-validation',
            TASK_ID
        );
        fs.mkdirSync(manualValidationRoot, { recursive: true });
        fs.writeFileSync(path.join(manualValidationRoot, 'gradle-test.log'), 'BUILD SUCCESSFUL\n', 'utf8');
        fs.writeFileSync(
            path.join(manualValidationRoot, 'review-evidence.json'),
            JSON.stringify({
                task_id: TASK_ID,
                selected_logs: [{
                    path: 'gradle-test.log',
                    command: './gradlew test',
                    status: 'PASSED',
                    review_types: ['code']
                }]
            }, null, 2) + '\n',
            'utf8'
        );

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        const command = result.commands[0]?.command || '';

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.title, /Restart failed 'code' review remediation cycle/);
        assert.ok(command.includes('gate restart-review-cycle'), command);
        assert.ok(command.includes(`--preflight-path "garda-agent-orchestrator/runtime/reviews/${TASK_ID}-preflight.json"`), command);
        assert.ok(!command.includes('gate classify-change'), command);
        assert.ok(!command.includes('runtime/manual-validation'), command);
        assert.ok(!command.includes('gate prepare-reviewer-launch'), command);
        assert.ok(!command.includes('gate record-review-routing'), command);
        assert.ok(!command.includes('gate required-reviews-check'), command);
    });

    it('routes frontend code-review remediation to restart-review-cycle', () => {
        const repoRoot = makeTempRepo();
        const frontendPath = path.join(repoRoot, 'frontend', 'src', 'App.tsx');
        fs.mkdirSync(path.dirname(frontendPath), { recursive: true });
        fs.writeFileSync(frontendPath, 'export function App() { return <main>before</main>; }\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true }, {
            changedFiles: ['frontend/src/App.tsx'],
            includeDomainScopeFingerprints: true
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['frontend/src/App.tsx']);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'code'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });

        fs.writeFileSync(frontendPath, 'export function App() { return <main>after</main>; }\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.equal(result.review.next_review_type, 'code');
        assert.match(result.reason, /Stale failed review detected: 'code'/);
        assert.match(result.reason, /avoids a standalone classify-change/);
        assert.ok(result.commands[0].command.includes('gate restart-review-cycle'));
        assert.ok(!result.commands[0].command.includes('gate classify-change'));
    });

    it('routes database migration remediation to restart-review-cycle', () => {
        const repoRoot = makeTempRepo();
        const migrationPath = path.join(repoRoot, 'db', 'migrations', '001-init.sql');
        fs.mkdirSync(path.dirname(migrationPath), { recursive: true });
        fs.writeFileSync(migrationPath, 'create table audit_log(id integer primary key);\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        markTaskInProgress(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, db: true }, {
            changedFiles: ['db/migrations/001-init.sql'],
            includeDomainScopeFingerprints: true
        });
        seedCompilePass(repoRoot, TASK_ID, undefined, ['db/migrations/001-init.sql']);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'db'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'db', { verdict: 'fail' });

        fs.writeFileSync(migrationPath, 'create table audit_log(id integer primary key, actor text not null);\n', 'utf8');

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.status, 'READY');
        assert.equal(result.next_gate, 'restart-review-cycle', result.reason);
        assert.equal(result.review.next_review_type, 'db');
        assert.match(result.reason, /Stale failed review detected: 'db'/);
        assert.match(result.reason, /coherent-cycle ordering/);
        assert.ok(result.commands[0].command.includes('gate restart-review-cycle'));
        assert.ok(!result.commands[0].command.includes('gate restart-coherent-cycle'));
    });

    it('routes failed-review remediation through current startup evidence before stale preflight refresh', () => {
        const repoRoot = makeTempRepo();
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        seedCompilePass(repoRoot, TASK_ID);
        appendEvent(repoRoot, TASK_ID, 'REVIEW_PHASE_STARTED', 'INFO', {
            review_type: 'code'
        });
        writeReviewEvidence(repoRoot, TASK_ID, 'code', { verdict: 'fail' });

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
        seedRulePack(repoRoot, TASK_ID, 'TASK_ENTRY');

        const missingHandshake = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(missingHandshake.next_gate, 'handshake-diagnostics', missingHandshake.reason);
        assert.match(missingHandshake.reason, /latest startup rule-pack event/);
        assert.match(missingHandshake.reason, /no HANDSHAKE_DIAGNOSTICS_RECORDED event exists after them/);
        assert.equal(missingHandshake.commands[0].command.includes('gate classify-change'), false);

        writeJson(path.join(reviewsRoot(repoRoot), `${TASK_ID}-handshake.json`), { task_id: TASK_ID, status: 'PASS' });
        appendEvent(repoRoot, TASK_ID, 'HANDSHAKE_DIAGNOSTICS_RECORDED');
        const missingShellSmoke = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(missingShellSmoke.next_gate, 'shell-smoke-preflight', missingShellSmoke.reason);
        assert.match(missingShellSmoke.reason, /latest HANDSHAKE_DIAGNOSTICS_RECORDED event/);
        assert.equal(missingShellSmoke.commands[0].command.includes('gate classify-change'), false);
    });

    it('does not treat non-verdict fail-token mentions as failed review verdicts', () => {
        const repoRoot = makeTempRepo({ currentSkillBinding: true });
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true });
        seedCompilePass(repoRoot, TASK_ID);
        writeReviewEvidence(repoRoot, TASK_ID, 'code', {
            currentSkillBinding: true,
            body: [
                '## Reviewer Notes',
                'Historical note:',
                '```text',
                'REVIEW FAILED',
                '```',
                ''
            ].join('\n')
        });

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });

        assert.equal(result.next_gate, 'build-review-context', result.reason);
        assert.equal(result.review.next_review_type, 'test', result.reason);
        assert.ok(result.commands[0].command.includes('--review-type "test"'));
    });
});
