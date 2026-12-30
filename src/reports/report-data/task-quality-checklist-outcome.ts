import type { ReportQualityGateEffect } from './types';

export function qualityChecklistEffect(
    status: string | null,
    actionTakenCount: number,
    evidenceStatus: 'current' | 'stale' | 'invalid'
): ReportQualityGateEffect {
    if (evidenceStatus === 'invalid') {
        return 'invalid';
    }
    if (evidenceStatus === 'stale') {
        return 'stale';
    }
    if (status === 'ACTION_REQUIRED') {
        return 'required_rework';
    }
    if (status === 'WARN') {
        return 'warned';
    }
    if (status === 'SKIPPED_DISABLED') {
        return 'disabled';
    }
    if (status === 'SKIPPED_CADENCE') {
        return 'skipped_cadence';
    }
    if (status === 'CONFIG_ERROR') {
        return 'invalid';
    }
    return actionTakenCount > 0 ? 'helped' : 'passed';
}

export function qualityChecklistSummary(
    status: string | null,
    effect: ReportQualityGateEffect,
    staleReasons: string[],
    actionRequiredCount: number,
    actionTakenCount: number
): string {
    if (effect === 'invalid') {
        return 'Quality checklist artifact is invalid.';
    }
    if (effect === 'stale') {
        return `Quality checklist artifact is stale: ${staleReasons[0] || 'cycle binding changed'}`;
    }
    if (effect === 'required_rework') {
        return `Quality checklist required rework (${actionRequiredCount} action item(s)).`;
    }
    if (effect === 'warned') {
        return 'Quality checklist passed with warnings.';
    }
    if (effect === 'helped') {
        return `Quality checklist passed after recorded implementation action(s) (${actionTakenCount}).`;
    }
    if (effect === 'disabled') {
        return 'Optional quality checks were disabled for this task.';
    }
    if (effect === 'skipped_cadence') {
        return 'Quality checklist was skipped by the review-failure cadence.';
    }
    return `Quality checklist is current with status ${status || 'PASS'}.`;
}

export function qualityChecklistSummaryKey(effect: ReportQualityGateEffect): string {
    if (effect === 'invalid') {
        return 'invalid';
    }
    if (effect === 'stale') {
        return 'stale';
    }
    if (effect === 'required_rework') {
        return 'required_rework';
    }
    if (effect === 'warned') {
        return 'warned';
    }
    if (effect === 'helped') {
        return 'helped';
    }
    if (effect === 'disabled') {
        return 'disabled';
    }
    if (effect === 'skipped_cadence') {
        return 'skipped_cadence';
    }
    return 'passed';
}

function qualityChecklistStaleReasonCode(reason: string): string {
    if (/not a valid JSON object/iu.test(reason)) {
        return 'artifact_json_invalid';
    }
    if (/unsupported quality checklist status/iu.test(reason)) {
        return 'status_unsupported';
    }
    if (/quality checklist id must/iu.test(reason)) {
        return 'checklist_id_mismatch';
    }
    if (/quality checklist task_id must/iu.test(reason)) {
        return 'task_id_mismatch';
    }
    if (/preflight_path is missing/iu.test(reason)) {
        return 'preflight_path_missing';
    }
    if (/preflight_sha256 is missing or invalid/iu.test(reason)) {
        return 'preflight_sha256_invalid';
    }
    if (/workflow_config_sha256 is missing or invalid/iu.test(reason)) {
        return 'workflow_config_sha256_invalid';
    }
    if (/changed_file_evidence is missing/iu.test(reason)) {
        return 'changed_file_evidence_missing';
    }
    if (/changed_file_evidence\.changed_files is missing/iu.test(reason)) {
        return 'changed_files_missing';
    }
    if (/changed_file_evidence\.changed_files_count is missing/iu.test(reason)) {
        return 'changed_files_count_missing';
    }
    if (/changed_file_evidence\.changed_files_sha256 is missing or invalid/iu.test(reason)) {
        return 'changed_files_sha256_invalid';
    }
    if (/changed_file_evidence\.scope_sha256 is missing or invalid/iu.test(reason)) {
        return 'scope_sha256_invalid';
    }
    if (/changed_file_evidence\.scope_content_sha256 is missing or invalid/iu.test(reason)) {
        return 'scope_content_sha256_invalid';
    }
    if (/points outside the repository/iu.test(reason)) {
        return 'path_outside_repository';
    }
    if (/ is missing:/iu.test(reason)) {
        return 'referenced_artifact_missing';
    }
    if (/hash changed after the quality checklist was recorded/iu.test(reason)) {
        return /workflow config/iu.test(reason) ? 'workflow_config_hash_changed' : 'referenced_artifact_hash_changed';
    }
    if (/effective quality policy/iu.test(reason)) {
        return 'effective_policy_changed';
    }
    if (/changed-file list no longer matches/iu.test(reason)) {
        return 'changed_files_mismatch';
    }
    if (/scope binding no longer matches/iu.test(reason)) {
        return 'scope_binding_mismatch';
    }
    if (/scope content no longer matches/iu.test(reason)) {
        return 'scope_content_mismatch';
    }
    if (/newer task preflight artifact exists/iu.test(reason)) {
        return 'newer_preflight_exists';
    }
    return 'unknown';
}

export function qualityChecklistStaleReasonCodes(reasons: string[]): string[] {
    return [...new Set(reasons.map(qualityChecklistStaleReasonCode))];
}
