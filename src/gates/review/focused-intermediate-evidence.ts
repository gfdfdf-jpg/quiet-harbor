import * as path from 'node:path';

import type { IntermediateSelectionBinding } from '../../core/intermediate-selected-cases';
import { readValidationFile } from '../../core/project-validation-identity';
import type { ValidationReportEvidenceBinding } from '../../core/validation-report-contract';
import { readImmutableValidationEventSnapshot } from '../project-validation/attempt-evidence';
import { validationPaths } from '../project-validation/authority';
import { normalizePath } from '../shared/helpers';
import { isSha256Hex, MAX_NATIVE_PREFLIGHT_BYTES } from './bound-intermediate-record';
import { readIntermediateEvidence, type IntermediateEvidenceOptions } from './focused-intermediate-scan';
import { readPolicyValidationCarry } from './policy-validation-carry';

export { readBoundIntermediateCommandEvidence } from './bound-intermediate-command';
export { readCurrentNativeFocusedCommand, readCurrentNativeFocusedObservation } from './current-native-focused-command';
export { isFocusedReviewTestPath, isPassedIntermediateCommandEvent } from './focused-intermediate-events';

export interface FocusedIntermediateEvidenceEntry {
    command_source: string;
    command: string;
    recipe_context?: { cwd: string; environment: Record<string, string> };
    status: 'PASSED';
    exit_code: 0;
    preflight_path: string | null;
    preflight_sha256: string | null;
    coverage_contract_sha256: string | null;
    event_timestamp_utc: string;
    event_task_sequence: number;
    artifact_path: string;
    artifact_sha256: string;
    output_artifact_path: string;
    output_artifact_sha256: string;
    output_artifact_size_bytes: number;
    output_encoding?: 'base64-streams';
    report_evidence?: ValidationReportEvidenceBinding;
    focused_test_paths: string[];
    scope_content_sha256?: string;
    execution_id?: string;
    selected_case_binding?: IntermediateSelectionBinding;
    semantic_status?: 'PENDING_INDEPENDENT_REVIEW';
}

export interface FocusedIntermediateEvidenceSelection {
    entries: FocusedIntermediateEvidenceEntry[];
    warnings: string[];
    latest_task_mode_sequence: number | null;
    carried_task_mode_sequence?: number;
    carried_preflight_sha256?: string;
    candidate_count: number;
    rejected_candidate_count: number;
    truncated: boolean;
}

export type ExpectedFailureIntermediateEvidenceEntry = Omit<FocusedIntermediateEvidenceEntry, 'status' | 'exit_code'> & {
    status: 'PENDING_REVIEW' | 'EXPECTED_FAILURE'; exit_code: number; expected_failure: true;
};

export function readTaskOwnedFocusedIntermediateEvidence(options: IntermediateEvidenceOptions): FocusedIntermediateEvidenceSelection {
    return readIntermediateEvidence(options, false);
}

export type NativeIntermediateExecutionEntry = Omit<FocusedIntermediateEvidenceEntry, 'status' | 'focused_test_paths'> & {
    process_status: 'PASSED'; execution: 'OBSERVED'; semantic_status: 'PENDING_INDEPENDENT_REVIEW';
};
export function readTaskOwnedIntermediateExecutionEvidence(options: Omit<IntermediateEvidenceOptions, 'changedFiles'> & {
    expectedPreflightPath: string; expectedPreflightSha256: string; expectedScopeContentSha256: string;
}): Omit<FocusedIntermediateEvidenceSelection, 'entries'> & { entries: NativeIntermediateExecutionEntry[] } {
    const rejected = (warning: string) => ({ entries: [], warnings: [warning],
        latest_task_mode_sequence: null, candidate_count: 0, rejected_candidate_count: 0, truncated: false });
    if (!options.expectedPreflightPath || !isSha256Hex(options.expectedPreflightSha256)
        || !isSha256Hex(options.expectedScopeContentSha256)) {
        return rejected('Native execution requires current preflight and source-content bindings.');
    }
    try {
        const snapshot = readImmutableValidationEventSnapshot(options.repoRoot, options.taskId, options.inspection);
        const timeline = validationPaths(options.repoRoot, options.taskId).timeline;
        if (path.resolve(options.repoRoot, options.expectedPreflightPath) !== path.resolve(snapshot.preflight_path)
            || options.expectedPreflightSha256 !== snapshot.preflight_sha256
            || options.expectedScopeContentSha256 !== snapshot.scope_content_sha256
            || path.resolve(options.eventsRoot, `${options.taskId}.jsonl`) !== path.resolve(options.repoRoot, timeline)) {
            return rejected('Native execution requires the current canonical preflight and source-content binding.');
        }
        const relative = normalizePath(path.relative(path.resolve(options.repoRoot),
            snapshot.preflight_path));
        const carry = snapshot.events.some(event => event.details?.review_policy_adoption)
            ? readPolicyValidationCarry(options.repoRoot, options.taskId, snapshot) : null;
        // A carried adoption keeps its source-preflight window; otherwise native lineage binds the current span.
        const result = carry ? readIntermediateEvidence({ ...options, changedFiles: [], minimumTaskSequenceExclusive:
            Math.max(options.minimumTaskSequenceExclusive ?? 0, carry.source_preflight_sequence) }, true)
            : readIntermediateEvidence({ ...options, changedFiles: [] }, true, snapshot);
        if (readValidationFile(options.repoRoot, relative, MAX_NATIVE_PREFLIGHT_BYTES).identity.sha256
            !== snapshot.preflight_sha256 || readValidationFile(options.repoRoot, timeline, MAX_NATIVE_PREFLIGHT_BYTES).identity.sha256
            !== snapshot.timeline_sha256) return rejected('Native execution canonical binding changed during evidence inspection.');
        return { ...result, entries: result.entries.map(({ status, focused_test_paths: _paths, ...entry }) => ({
            ...entry, process_status: status, execution: 'OBSERVED', semantic_status: 'PENDING_INDEPENDENT_REVIEW'
        })) };
    } catch (error) {
        return rejected(`Native execution preflight/source-content binding rejected: ${String(error).split(/\r?\n/u)[0].slice(0, 512)}`);
    }
}
