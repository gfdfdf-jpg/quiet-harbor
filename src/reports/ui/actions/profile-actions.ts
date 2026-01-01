import type * as http from 'node:http';
import {
    getCompletedProfilesOperationResult,
    readProfilesData,
    resolveProfilesPath,
    withProfilesDataLock,
    writeProfilesDataUnlocked
} from '../../../cli/commands/profile/profile-data';
import { recoverPendingProfileFindingPolicyAudits } from '../../../cli/commands/profile/profile-finding-policy-audit-journal';
import { REVIEW_FINDING_POLICY_PRESETS } from '../../../policy/profile-resolver';
import { buildProfilesTab } from '../../report-data-contract';
import { appendUiActionAudit, resolveBundleRoot } from './action-common';
import {
    isValidActionRequestBoundary,
    readJsonBody,
    sendApiError,
    sendJson,
    type LocalUiServerRuntimeOptions
} from './http/action-http-common';
import { buildProfileActionPlan, buildProfilePreviewSha256, type ProfileActionPlan } from './profile-action-plan';
import { normalizeProfileRequest, type UiProfileRequest } from './profile-action-request';
import type { UiActionMode } from './types';

const PROFILE_CONFIRMATION_PHRASE = 'APPLY PROFILE CHANGE';

class ProfileStateConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ProfileStateConflictError';
    }
}

function requirePreviewSha256(value: unknown): string {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/u.test(normalized)) {
        throw new Error('preview_sha256 must be a 64-character SHA-256 hex string from profile preview.');
    }
    return normalized;
}

function buildProfileResponsePayload(
    plan: ProfileActionPlan,
    mode: UiActionMode,
    status: string,
    extras: Record<string, unknown> = {}
): Record<string, unknown> {
    return {
        operation: plan.operation,
        profile_name: plan.profileName,
        mode,
        status,
        current_active_profile: plan.beforeActiveProfile,
        proposed_active_profile: plan.proposedActiveProfile,
        proposed_value: plan.proposedValue,
        changed_keys: plan.changedKeys,
        command: plan.command,
        ...extras
    };
}

export function buildUiProfilesPayload(repoRoot: string, actionsEnabled: boolean): Record<string, unknown> {
    return {
        enabled: actionsEnabled,
        finding_policy_presets: REVIEW_FINDING_POLICY_PRESETS,
        finding_policy_actions: ['fix_now', 'create_follow_up', 'ignore'],
        ...buildProfilesTab(repoRoot)
    };
}

function describeInvalidProfileRequest(error: unknown): string {
    const reason = error instanceof Error ? error.message : '';
    return reason.startsWith('Invalid profile name ')
        ? 'Profile names must start with a lowercase or uncased letter and contain only lowercase or uncased letters, digits and hyphens (1–64 characters).'
        : reason.endsWith('critical is immutable and must be fix_now.')
            ? 'Finding severity critical is immutable and must be fix_now.'
            : 'Could not prepare the profile change. Check the profile and requested values.';
}

function auditProfileAction(
    repoRoot: string,
    plan: ProfileActionPlan,
    timestampUtc: string,
    mode: UiActionMode,
    status: string,
    details: { warning?: string; error?: string } = {}
): string {
    return appendUiActionAudit(repoRoot, {
        timestamp_utc: timestampUtc,
        action_id: `profile:${plan.operation}:${plan.profileName}`,
        mode,
        status,
        command: plan.command,
        ...details
    });
}

function applyPreviewedProfilePlan(
    repoRoot: string,
    payload: UiProfileRequest,
    expectedPreviewSha256: string
): { plan: ProfileActionPlan; lockReleaseWarning: string | null } {
    const bundleRoot = resolveBundleRoot(repoRoot);
    const targetProfilesPath = resolveProfilesPath(bundleRoot);
    try {
        const plan = withProfilesDataLock(targetProfilesPath, () => {
            recoverPendingProfileFindingPolicyAudits(bundleRoot, readProfilesData(targetProfilesPath));
            let lockedPlan: ProfileActionPlan;
            try {
                lockedPlan = buildProfileActionPlan(repoRoot, payload);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                throw new ProfileStateConflictError(
                    `Profile state changed after preview; refresh the preview before executing. ${reason}`
                );
            }
            if (buildProfilePreviewSha256(lockedPlan) !== expectedPreviewSha256) {
                throw new ProfileStateConflictError('Profile state changed after preview; refresh the preview before executing.');
            }
            writeProfilesDataUnlocked(targetProfilesPath, lockedPlan.apply());
            return lockedPlan;
        });
        return { plan, lockReleaseWarning: null };
    } catch (error: unknown) {
        const completed = getCompletedProfilesOperationResult<ProfileActionPlan>(error);
        if (!completed) throw error;
        return {
            plan: completed.result,
            lockReleaseWarning: error instanceof Error ? error.message : String(error)
        };
    }
}

function executeProfileChange(
    response: http.ServerResponse,
    repoRoot: string,
    payload: UiProfileRequest,
    previewedPlan: ProfileActionPlan,
    expectedPreviewSha256: string,
    timestampUtc: string
): void {
    const mode = 'execute';
    let plan = previewedPlan;
    try {
        const applied = applyPreviewedProfilePlan(repoRoot, payload, expectedPreviewSha256);
        plan = applied.plan;
        const { lockReleaseWarning } = applied;
        const auditPath = auditProfileAction(repoRoot, plan, timestampUtc, mode, 'executed',
            lockReleaseWarning ? { warning: lockReleaseWarning } : {});
        sendJson(response, 200, buildProfileResponsePayload(plan, mode, 'executed', {
            audit_path: auditPath,
            ...(lockReleaseWarning ? { warning: 'Profile applied. Check the local audit log for a lock release warning.' } : {})
        }));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const stateConflict = error instanceof ProfileStateConflictError;
        const status = stateConflict ? 'state_conflict' : 'failed_to_apply';
        const auditPath = auditProfileAction(repoRoot, plan, timestampUtc, mode, status, { error: message });
        sendJson(response, stateConflict ? 409 : 500, buildProfileResponsePayload(plan, mode, status, {
            ...(stateConflict ? { code: 'state_conflict' } : {}),
            error: stateConflict ? 'Profile state changed. Refresh the preview before executing.'
                : 'Could not apply the profile change. See the local audit log.',
            audit_path: auditPath
        }));
    }
}

export async function handleUiProfileRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    repoRoot: string,
    options: LocalUiServerRuntimeOptions
): Promise<void> {
    if (!options.actionsEnabled) {
        sendApiError(response, 403, 'Profile edits are disabled. Restart with --actions to enable guarded profile changes.', 'profiles_disabled');
        return;
    }
    if (!isValidActionRequestBoundary(request, options)) {
        sendApiError(response, 403, 'Profile request failed origin, token, or content-type validation.', 'action_boundary_rejected');
        return;
    }
    const payload = normalizeProfileRequest(await readJsonBody(request));
    let plan: ProfileActionPlan;
    try {
        plan = buildProfileActionPlan(repoRoot, payload);
    } catch (error) {
        sendApiError(response, 400, describeInvalidProfileRequest(error), 'invalid_profile_request');
        return;
    }
    const mode = payload.mode === 'execute' ? 'execute' : 'preview';
    const timestampUtc = new Date().toISOString();
    if (mode === 'preview') {
        const previewSha256 = buildProfilePreviewSha256(plan);
        const auditPath = auditProfileAction(repoRoot, plan, timestampUtc, mode, 'previewed');
        sendJson(response, 200, buildProfileResponsePayload(plan, mode, 'previewed', {
            preview_sha256: previewSha256,
            requires_confirmation: true,
            confirmation_phrase: PROFILE_CONFIRMATION_PHRASE,
            audit_path: auditPath
        }));
        return;
    }
    let expectedPreviewSha256: string;
    try {
        expectedPreviewSha256 = requirePreviewSha256(payload.preview_sha256);
    } catch {
        sendApiError(response, 400, 'preview_sha256 must be a 64-character SHA-256 hex string from profile preview.', 'invalid_profile_request');
        return;
    }
    if (payload.confirmation !== PROFILE_CONFIRMATION_PHRASE) {
        const auditPath = auditProfileAction(repoRoot, plan, timestampUtc, mode, 'confirmation_required');
        sendJson(response, 409, buildProfileResponsePayload(plan, mode, 'confirmation_required', {
            requires_confirmation: true,
            confirmation_phrase: PROFILE_CONFIRMATION_PHRASE,
            audit_path: auditPath
        }));
        return;
    }
    executeProfileChange(response, repoRoot, payload, plan, expectedPreviewSha256, timestampUtc);
}
