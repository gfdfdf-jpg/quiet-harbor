import * as fs from 'node:fs';
import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { appendMandatoryTaskEvent } from '../../gate-runtime/task-events';
import { readTaskTimelineCadenceWindow } from '../../gate-runtime/timeline/task-events-integrity';
import { verifiedIndexForEvents, selectVerifiedEvents, verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { buildQualityChecklistCadenceSkipArtifact, resolveDefaultQualityChecklistAnswersTemplatePath } from '../quality-checklist';
import { resolveWorkflowConfigPath } from '../full-suite/full-suite-validation';
import { selectReviewCadence } from '../review-attempts/review-cadence-window';
import { fileSha256, joinOrchestratorPath } from '../shared/helpers';
import { normalizePath } from '../shared/path-utils';
import { materializePendingQualityChecklistAnswers, type QualityChecklistTarget } from './next-step-quality-checklist-answers';
import { normalizeChecklistStatus, readExpectedPreflightSha256, recordedWorkflowConfigSha256 } from './next-step-quality-checklist-artifact';
import { formatQualityChecklistActions, type QualityChecklistDecision } from './next-step-quality-checklist-result';
import { fileExists } from './next-step-review-artifact-files';
import { readImmutableTaskTimelineEventLikes } from './next-step-review-timeline-evidence';

const REVIEW_FAILURE_VERDICT_PATTERN = /^(?:(?:CODE|DB|SECURITY|REFACTOR|API|TEST|PERFORMANCE|INFRA|DEPENDENCY) REVIEW|REVIEW) FAILED$/u;

function reviewRecordedFailed(details: Record<string, unknown>): boolean {
    const verdict = String(details.verdict_token || details.status || '').trim().toUpperCase();
    if (REVIEW_FAILURE_VERDICT_PATTERN.test(verdict)) {
        return true;
    }
    for (const candidate of [details.review_artifact_snapshot_path]) {
        countNextStepWork('visit:next-step-quality-checklist-readiness:337');
        const artifactPath = String(candidate || '').trim();
        if (!artifactPath || !fileExists(artifactPath)) continue;
        const verdictMatch = fs.readFileSync(artifactPath, 'utf8')
            .match(/(?:^|\n)## Verdict\s*\r?\n\s*([^\r\n]+)/iu);
        const snapshotVerdict = String(verdictMatch?.[1] || '').trim().toUpperCase();
        if (REVIEW_FAILURE_VERDICT_PATTERN.test(snapshotVerdict)) {
            return true;
        }
    }
    return false;
}

export function readReviewFailureCadence(repoRoot: string, taskId: string, reviewFailureCadenceInterval: number, declaredRequired: boolean): {
    due: boolean;
    skip: boolean;
    failureCount: number;
    testResetPending: boolean;
} {
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const captured = readTaskTimelineCadenceWindow(path.join(eventsRoot, `${taskId}.jsonl`), taskId);
    if (captured) {
        countNextStepWork('cadence_fast_path');
        return selectReviewCadence(declaredRequired ? captured.declaredRequired : captured.ordinary, reviewFailureCadenceInterval);
    }
    countNextStepWork('cadence_legacy_fallback');
    const events = readImmutableTaskTimelineEventLikes(eventsRoot, taskId);
    const indexed = verifiedIndexForEvents(events);
    const candidates = indexed ? selectVerifiedEvents(indexed, ['QUALITY_CHECKLIST_RECORDED', 'REVIEW_RECORDED']) : events;
    const checklistPasses: number[] = [];
    const reviewFailures: Array<{ index: number; reviewType: string }> = [];
    candidates.forEach((event, candidateIndex) => {
        countNextStepWork('visit:next-step-quality-checklist-readiness:467');
        const index = indexed ? verifiedEventPosition(event)! : candidateIndex;
        const details = isPlainRecord(event.details) ? event.details : {};
        if (String(event.event_type || '') === 'QUALITY_CHECKLIST_RECORDED') {
            const status = String(details.status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
            if (status === 'PASS' || status === 'WARN' || (declaredRequired && status === 'PENDING_VALIDATION')) checklistPasses.push(index);
            return;
        }
        if (String(event.event_type || '') !== 'REVIEW_RECORDED') return;
        if (!reviewRecordedFailed(details)) return;
        reviewFailures.push({ index, reviewType: String(details.review_type || '').trim().toLowerCase() });
    });
    const firstTestFailure = reviewFailures.find((failure) => (countNextStepWork('visit:next-step-quality-checklist-readiness:478'), failure.reviewType === 'test'));
    const testResetConsumed = !!firstTestFailure
        && checklistPasses.some((index) => (countNextStepWork('visit:next-step-quality-checklist-readiness:480'), index > firstTestFailure.index));
    const testResetPending = !!firstTestFailure && !testResetConsumed;
    const latestChecklistPass = checklistPasses.at(-1) ?? -1;
    const failureCount = reviewFailures.filter((failure) => (countNextStepWork('visit:next-step-quality-checklist-readiness:483'), failure.index > latestChecklistPass)).length;
    const hasBaseline = latestChecklistPass >= 0;
    return {
        due: !hasBaseline || testResetPending || failureCount >= reviewFailureCadenceInterval,
        skip: hasBaseline && !testResetPending && failureCount > 0 && failureCount < reviewFailureCadenceInterval,
        failureCount,
        testResetPending
    };
}

function writeCadenceSkipEvidence(options: QualityChecklistTarget & {
    artifactPath: string;
    failureCount: number;
}): Record<string, unknown> {
    const artifact: Record<string, unknown> = {
        ...(buildQualityChecklistCadenceSkipArtifact(options) as unknown as Record<string, unknown>),
        review_failure_count: options.failureCount
    };
    return options.effects.run({
        kind: 'record-quality-checklist-cadence-skip',
        summary: `Record the quality-checklist cadence decision for ${options.taskId}`,
        input: {
            task_id: options.taskId,
            artifact_path: normalizePath(options.artifactPath),
            preflight_path: normalizePath(options.preflightPath),
            preflight_sha256: artifact.preflight_sha256,
            workflow_config_path: artifact.workflow_config_path,
            workflow_config_sha256: artifact.workflow_config_sha256,
            effective_policy_sha256: artifact.effective_policy_sha256,
            review_failure_count: options.failureCount,
            status: artifact.status,
            outcome: artifact.outcome,
            violations: artifact.violations
        },
        preview: () => artifact,
        execute: () => {
            const status = normalizeChecklistStatus(artifact.status);
            fs.mkdirSync(path.dirname(options.artifactPath), { recursive: true });
            fs.writeFileSync(options.artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
            appendMandatoryTaskEvent(joinOrchestratorPath(options.repoRoot, ''), options.taskId, 'QUALITY_CHECKLIST_RECORDED', status === 'SKIPPED_CADENCE' ? 'INFO' : 'FAIL',
                status === 'SKIPPED_CADENCE'
                    ? `Quality checklist skipped by review-failure cadence after failure ${options.failureCount}.`
                    : `Quality checklist cadence skip blocked by current configuration errors after failure ${options.failureCount}.`, {
                    artifact_path: options.artifactPath.replace(/\\/g, '/'),
                    artifact_hash: fileSha256(options.artifactPath),
                    status,
                    outcome: artifact.outcome,
                    preflight_path: artifact.preflight_path,
                    preflight_sha256: artifact.preflight_sha256,
                    review_failure_count: options.failureCount,
                    violations: Array.isArray(artifact.violations) ? artifact.violations : []
                });
            return artifact;
        }
    });
}

/** Skips the checklist after a review failure below the cadence interval, reusing the recorded skip while it is current. */
export function skipChecklistByCadence(target: QualityChecklistTarget, existingArtifact: Record<string, unknown> | null, cadence: {
    artifactPath: string;
    preflightSha256: string | null;
    failureCount: number;
    interval: number;
}): QualityChecklistDecision {
    const { artifactPath, failureCount, interval } = cadence;
    const templateMaterialization = fileExists(resolveDefaultQualityChecklistAnswersTemplatePath(target.repoRoot, target.taskId))
        ? materializePendingQualityChecklistAnswers(target)
        : { error: null, answersPath: null };
    const expectedPreflightSha256 = readExpectedPreflightSha256(target.preflightPath, cadence.preflightSha256);
    const existingPreflightSha256 = String(existingArtifact?.preflight_sha256 || '').trim().toLowerCase();
    const existingFailureCount = Number(existingArtifact?.review_failure_count);
    const workflowConfigPath = resolveWorkflowConfigPath(target.repoRoot);
    const expectedWorkflowConfigSha256 = fileExists(workflowConfigPath)
        ? fileSha256(workflowConfigPath)
        : null;
    const canReuseExistingCadenceSkip = normalizeChecklistStatus(existingArtifact?.status) === 'SKIPPED_CADENCE'
        && existingPreflightSha256 === expectedPreflightSha256
        && existingFailureCount === failureCount
        && recordedWorkflowConfigSha256(existingArtifact) === expectedWorkflowConfigSha256;
    const artifact = canReuseExistingCadenceSkip
        ? existingArtifact!
        : writeCadenceSkipEvidence({ ...target, artifactPath, failureCount });
    const status = normalizeChecklistStatus(artifact.status);
    const skipped = status === 'SKIPPED_CADENCE';
    return {
        required: !skipped,
        ready: true,
        status: status || 'CONFIG_ERROR',
        evidenceStatus: 'current',
        effect: skipped ? 'skipped_cadence' : 'invalid',
        reason: skipped
            ? `Quality checklist skipped after review failure ${failureCount}; ` +
                `review_failure_cadence_interval=${interval} requires fresh answers on failure ${interval}.`
            : `Quality checklist cadence skip is blocked by current checklist configuration or preflight errors after review failure ${failureCount}. ` +
                `Violations: ${formatQualityChecklistActions(artifact.violations)}.`,
        artifactPath,
        artifact,
        templateMaterializationError: templateMaterialization.error,
        answersTemplatePath: templateMaterialization.answersPath
    };
}
