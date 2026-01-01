import { isPlainRecord } from '../../core/records';
import type { TaskValidationPlan, TaskValidationProcessEvidence } from '../../core/task-validation-plan';
import type { ValidationReportCapture } from '../../core/validation-report-contract';
import type { FullSuiteValidationPlacement } from '../../core/workflow-config';
import type { FullSuiteReportAttempt } from '../full-suite/full-suite-report-evidence';
import type { FullSuiteValidationResult } from '../full-suite/full-suite-validation';
import { normalizePath } from '../shared/helpers';

export interface ReviewContextFullSuiteValidationEvidence {
    review_type: string;
    required_for_review: boolean;
    placement: FullSuiteValidationPlacement | null;
    artifact_path: string | null;
    artifact_sha256: string | null;
    artifact_freshness: string;
    available: boolean;
    status: FullSuiteValidationResult['status'] | null;
    enabled: boolean | null;
    command: string | null;
    exit_code: number | null;
    timed_out: boolean | null;
    duration_ms: number | null;
    duration_human: string | null;
    output_artifact_path: string | null;
    output_retention: Record<string, unknown> | null;
    report_attempts?: FullSuiteReportAttempt[];
    validation_plan?: TaskValidationPlan;
    validation_plan_origin?: 'task_selection';
    task_test_process_evidence?: TaskValidationProcessEvidence;
    task_test_adapter_reports?: ValidationReportCapture[];
    compact_summary: string[];
    violations: string[];
    warnings: string[];
    cycle_binding: FullSuiteValidationResult['cycle_binding'] | null;
    matches_current_preflight: boolean | null;
    compile_gate_artifact_path: string | null;
    compile_gate_timestamp_utc: string | null;
    compile_gate_status: string | null;
    matches_current_compile_gate: boolean | null;
    cycle_binding_valid: boolean | null;
    mismatch_reason: string | null;
    parse_error?: string;
}

export function asPlainRecord(value: unknown): Record<string, unknown> | null {
    return isPlainRecord(value) ? value : null;
}

export function normalizeFullSuiteValidationStatus(value: unknown): FullSuiteValidationResult['status'] | null {
    const text = String(value || '').trim().toUpperCase();
    if (text === 'PASSED' || text === 'FAILED' || text === 'WARNED' || text === 'SKIPPED') {
        return text;
    }
    return null;
}

export function normalizeNullableNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function normalizeNullableBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

// Path spelling is retained in serialized evidence.
export function normalizeNullablePath(value: unknown): string | null {
    const text = String(value || '').trim();
    return text ? normalizePath(text) : null;
}

export function normalizeNullableString(value: unknown): string | null {
    const text = String(value || '').trim();
    return text || null;
}

export function normalizeEvidenceSha256(value: unknown): string | null {
    const text = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(text) ? text : null;
}

export function normalizeFullSuiteValidationPlacementEvidence(value: unknown): FullSuiteValidationPlacement | null {
    const text = String(value || '').trim();
    if (
        text === 'before_completion'
        || text === 'before_test_review'
        || text === 'after_compile_before_reviews'
    ) {
        return text;
    }
    return null;
}

export function isReviewReadyFullSuiteStatus(status: FullSuiteValidationResult['status'] | null): boolean {
    return status === 'PASSED' || status === 'WARNED';
}
