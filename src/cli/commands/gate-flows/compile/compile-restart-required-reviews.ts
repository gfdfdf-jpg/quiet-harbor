import * as path from 'node:path';
import { isPlainRecord } from '../../../../core/records';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events';
import { readRestartReviewClassification } from '../../../../gates/review-remediation/review-remediation-classification-evidence';
import { getReviewRemediationDeltaClassificationViolations } from '../../../../gates/review-remediation/review-remediation-delta-classification-validation';
import type { ReviewRemediationDeltaClassification } from '../../../../gates/review-remediation/review-remediation-delta';
import { getAuthoritativeReviewRemediationDecisionViolations } from '../../../../gates/review-remediation/review-remediation-recovery-routing';

/**
 * Owner reviews that earlier fixes of this task entry made required. A restart without authenticated
 * owners adds none: a task from an older version or a moved repository must not stop preflight.
 */
export function collectRestartRequiredReviewTypes(orchestratorRoot: string, taskId: string): string[] {
    const restarts: Record<string, unknown>[] = [];
    const integrity = inspectTaskEventFile(path.join(orchestratorRoot, 'runtime/task-events', taskId + '.jsonl'), taskId, {
        onIntegrityEvent: (event) => {
            if (['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type))) restarts.length = 0;
            if (event.event_type === 'REVIEW_CYCLE_RESTARTED' && event.outcome === 'PASS' && isPlainRecord(event.details)) {
                restarts.push(event.details);
            }
        }
    });
    if (!integrity.status.startsWith('PASS')) return [];
    const owners = new Set<string>();
    for (const details of restarts) {
        try {
            const classification = readRestartReviewClassification({
                reviewsRoot: path.join(orchestratorRoot, 'runtime/reviews'), taskId, details
            });
            if (!isPlainRecord(classification) || classification.source !== 'delta') continue;
            const delta = classification.delta;
            const decision = details.authoritative_review_decision;
            if (details.task_id !== taskId || details.status !== 'PASSED'
                || details.event_type !== 'REVIEW_CYCLE_RESTARTED'
                || !isPlainRecord(delta) || delta.task_id !== taskId
                || getReviewRemediationDeltaClassificationViolations(delta as unknown as ReviewRemediationDeltaClassification).length
                || getAuthoritativeReviewRemediationDecisionViolations(decision, { expectedTaskId: taskId }).length
                || !isPlainRecord(decision) || decision.status !== 'READY'
                || decision.preflight_sha256 !== details.preflight_sha256
                || decision.classification_sha256 !== delta.classification_sha256) continue;
            if (isPlainRecord(delta.mode_policy_assessment) && Array.isArray(delta.mode_policy_assessment.full_review_types)) {
                for (const owner of delta.mode_policy_assessment.full_review_types) owners.add(String(owner));
            }
        } catch { /* An unreadable older restart has no authenticated owners. */ }
    }
    return [...owners];
}
