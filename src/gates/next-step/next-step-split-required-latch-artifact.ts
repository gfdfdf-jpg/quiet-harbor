import { createHash } from 'node:crypto';
import * as fs from 'node:fs';

import type { ParentCompletionPolicy } from '../../core/parent-completion-policy';
import { redactSecretText } from '../../core/redaction';
import { writeReviewArtifactText } from '../../gate-runtime/review-artifacts';
import { normalizePath } from '../shared/helpers';
import type { SplitRequiredWipCaptureResult } from '../split-required/split-required-wip';
import { SPLIT_REQUIRED_STATUS } from './next-step-task-queue';

export type SplitRequiredGuardKind = 'scope_budget' | 'review_cycle' | 'full_suite_repair';

/** What stays the same in every phase of one latch artifact. */
export interface SplitRequiredArtifactIdentity {
    taskId: string;
    guardKind: SplitRequiredGuardKind;
    guardReason: string;
    rawGuardSummary: string;
    preflightPath: string;
    preflightSha256: string;
    guardDetails: Record<string, unknown>;
    timestampUtc: string;
    parentCompletionPolicy?: ParentCompletionPolicy;
}

export type SplitRequiredMaterializationPhase = 'pending_status_sync' | 'status_synced' | 'complete' | 'status_sync_failed';

export interface SplitRequiredArtifactStatusSync {
    outcome: string;
    previous_status: string | null;
    next_status: string;
    error_message: string | null;
}

/** Writes one phase of the latch artifact when its content changed and returns the content hash. */
export type SplitRequiredArtifactWriter = (
    phase: SplitRequiredMaterializationPhase,
    statusSync: SplitRequiredArtifactStatusSync,
    wipCapture: SplitRequiredWipCaptureResult | null
) => string;

export function createSplitRequiredArtifactWriter(
    artifactPath: string, identity: SplitRequiredArtifactIdentity
): SplitRequiredArtifactWriter {
    return (phase, statusSync, wipCapture) => writeStableJsonIfChanged(artifactPath,
        buildSplitRequiredArtifact(identity, phase, statusSync, wipCapture));
}

function writeStableJsonIfChanged(filePath: string, payload: Record<string, unknown>): string {
    const content = redactSecretText(`${JSON.stringify(payload, null, 2)}\n`);
    if (!fs.existsSync(filePath) || fs.readFileSync(filePath, 'utf8') !== content) {
        writeReviewArtifactText(filePath, content);
    }
    return createHash('sha256').update(content).digest('hex');
}

function buildSplitRequiredArtifact(
    identity: SplitRequiredArtifactIdentity,
    phase: SplitRequiredMaterializationPhase,
    statusSync: SplitRequiredArtifactStatusSync,
    wipCapture: SplitRequiredWipCaptureResult | null
): Record<string, unknown> {
    const wipNextActions = identity.guardKind === 'full_suite_repair'
        ? []
        : [
            'list_split_required_wip',
            'preview_or_restore_selected_wip_in_child_task',
            'retire_split_required_wip_when_no_longer_needed'
        ];
    return {
        schema_version: 1,
        timestamp_utc: identity.timestampUtc,
        task_id: identity.taskId,
        ...(identity.parentCompletionPolicy ? { parent_completion_policy: identity.parentCompletionPolicy } : {}),
        status: SPLIT_REQUIRED_STATUS,
        guard_kind: identity.guardKind,
        guard_reason: identity.guardReason,
        raw_guard_summary: identity.rawGuardSummary,
        preflight_path: normalizePath(identity.preflightPath),
        preflight_sha256: identity.preflightSha256,
        materialization_phase: phase,
        status_sync: {
            outcome: statusSync.outcome,
            previous_status: statusSync.previous_status,
            next_status: statusSync.next_status,
            error_message: statusSync.error_message
        },
        next_actions: [
            'create_and_link_child_tasks',
            'rerun_next_step_on_parent_to_transition_to_decomposed',
            ...wipNextActions,
            'or_use_explicit_operator_task_reset_or_discard'
        ],
        wip_capture: wipCapture
            ? {
                status: wipCapture.status,
                checkout_state: readWipCaptureCheckoutState(wipCapture),
                manifest_path: wipCapture.manifest_path,
                manifest_sha256: wipCapture.manifest_sha256,
                tracked_files: wipCapture.tracked_files,
                untracked_files: wipCapture.untracked_files,
                violations: wipCapture.violations
            }
            : null,
        guard_details: identity.guardDetails
    };
}

type SplitRequiredWipCheckoutState = 'suspended' | 'restored' | 'indeterminate';

export function readWipCaptureCheckoutState(
    capture: SplitRequiredWipCaptureResult | null
): SplitRequiredWipCheckoutState | null {
    if (!capture) return null;
    const value = (capture as SplitRequiredWipCaptureResult & {
        checkout_state?: SplitRequiredWipCheckoutState;
    }).checkout_state;
    if (value === 'suspended' || value === 'restored' || value === 'indeterminate') {
        return value;
    }
    return capture.status === 'CAPTURED' || capture.status === 'ALREADY_CAPTURED'
        ? 'suspended'
        : null;
}
