import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import {
    parseOperatorConfirmationYes,
    validateFreshOperatorConfirmation
} from '../../../core/operator-confirmation';
import { resolveActiveTaskIds } from '../../../core/task-queue/active-task-state';
import { normalizePathValue } from '../cli-helpers';
import {
    assertProfileBundleRootOwnership,
    assertProfileBundleRootOwnershipCurrent,
    getCompletedProfilesOperationResult,
    readProfilesData,
    resolveProfilesPath,
    type ProfileBundleRootOwnership,
    withProfilesDataLock,
    writeProfilesDataUnlocked
} from './profile-data';
import {
    buildProfileFindingPolicyPlan,
    hashProfilesData,
    type ProfileFindingPolicyMutationRequest,
    type ProfileFindingPolicyPlan
} from './profile-finding-policy';
import {
    appendAuditRecordDurably,
    assertAuditRecordFits,
    recoverPendingProfileFindingPolicyAudits,
    resolveMutationAuditPath
} from './profile-finding-policy-audit-journal';
import {
    buildProfileFindingPolicyPayload,
    type ProfileFindingPolicyCommandPayload
} from './profile-finding-policy-output';
import type { ParsedOptionsRecord, ProfilesData } from './profile-types';

export { recoverPendingProfileFindingPolicyAudits } from './profile-finding-policy-audit-journal';
export {
    formatProfileFindingPolicyCommandOutput,
    type ProfileFindingPolicyCommandPayload
} from './profile-finding-policy-output';

const MAX_AUDIT_ERROR_CHARS = 256;

interface ExpectedMutationHashes {
    policy: string;
    plan: string;
    config: string;
}

interface LockedPolicyMutationOptions {
    ownership: ProfileBundleRootOwnership;
    bundleRoot: string;
    configPath: string;
    request: ProfileFindingPolicyMutationRequest;
    shippedData: ProfilesData | null;
    expectedHashes: ExpectedMutationHashes;
    activeTaskAudit: ReturnType<typeof resolveActiveTaskAudit>;
}

function sha256Text(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeSha256(value: unknown, flagName: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/u.test(normalized)) {
        throw new Error(`${flagName} must be a SHA-256 hex string from profile policy preview.`);
    }
    return normalized;
}

function readShippedProfiles(bundleRoot: string, ownership: ProfileBundleRootOwnership): ProfilesData | null {
    const shippedPath = path.join(bundleRoot, 'template', 'config', 'profiles.json');
    return fs.existsSync(shippedPath) ? readProfilesData(shippedPath, ownership) : null;
}

function requireMutationConfirmation(options: ParsedOptionsRecord): void {
    const confirmed = options.operatorConfirmed === undefined
        ? false
        : parseOperatorConfirmationYes(options.operatorConfirmed);
    validateFreshOperatorConfirmation({
        actionLabel: 'profile policy apply',
        confirmed,
        confirmedAtUtc: String(options.operatorConfirmedAtUtc || '').trim(),
        requireConfirmedAtUtc: true,
        instruction:
            'Obtain explicit operator approval, then rerun with --operator-confirmed yes and ' +
            '--operator-confirmed-at-utc "<ISO-8601 timestamp>".'
    });
}

function resolveActiveTaskAudit(ownership: ProfileBundleRootOwnership): {
    active_task_discovery_status: 'resolved' | 'failed';
    active_task_discovery_error: string | null;
    active_task_count: number;
    active_task_ids_sha256: string;
} {
    assertProfileBundleRootOwnershipCurrent(ownership);
    try {
        const taskIds = [...resolveActiveTaskIds(ownership.repoRoot, ownership.bundleRoot, [], {
            includeAmbiguousRuntimeTasks: false,
            includeStaleRuntimeActiveTasks: false
        })].sort((left, right) => left.localeCompare(right));
        assertProfileBundleRootOwnershipCurrent(ownership);
        return {
            active_task_discovery_status: 'resolved',
            active_task_discovery_error: null,
            active_task_count: taskIds.length,
            active_task_ids_sha256: sha256Text(JSON.stringify(taskIds))
        };
    } catch (error: unknown) {
        assertProfileBundleRootOwnershipCurrent(ownership);
        return {
            active_task_discovery_status: 'failed',
            active_task_discovery_error: error instanceof Error ? error.name : 'UnknownError',
            active_task_count: 0,
            active_task_ids_sha256: sha256Text(JSON.stringify([]))
        };
    }
}

function buildMutationAuditRecord(
    configPath: string,
    plan: ProfileFindingPolicyPlan,
    status: 'APPLIED' | 'NO_CHANGE',
    activeTaskAudit: ReturnType<typeof resolveActiveTaskAudit>
): Record<string, unknown> {
    return {
        schema_version: 1,
        event_source: 'profile-finding-policy-mutation',
        timestamp_utc: new Date().toISOString(),
        transaction_id: randomUUID(),
        transaction_state: status === 'NO_CHANGE' ? 'COMMITTED' : 'PREPARED',
        intended_status: status,
        actor: 'operator_command',
        command: 'profile policy apply',
        status: status === 'NO_CHANGE' ? status : 'PREPARED',
        operation: plan.operation,
        target_profile: plan.target_profile,
        source_profile: plan.source_profile,
        config_path: normalizePathValue(configPath).replace(/\\/gu, '/'),
        policy_sha256: plan.policy_sha256,
        plan_sha256: plan.plan_sha256,
        before_policy_sha256: plan.before_policy_sha256,
        before_config_sha256: plan.before_config_sha256,
        after_config_sha256: plan.after_config_sha256,
        changed: plan.changed,
        affects_active_task_snapshots: false,
        affects_future_tasks_only: true,
        ...activeTaskAudit
    };
}

function requestFromOptions(targetProfile: string, options: ParsedOptionsRecord): ProfileFindingPolicyMutationRequest {
    const together = options.fixAllOnBlocking;
    if (together !== undefined && together !== 'true' && together !== 'false') {
        throw new Error('--fix-all-on-blocking must be true or false.');
    }
    const tryDelta = options.tryFollowUpDelta;
    if (tryDelta !== undefined && tryDelta !== 'true' && tryDelta !== 'false') {
        throw new Error('--try-follow-up-delta must be true or false.');
    }
    return {
        fixAllOnBlocking: together === undefined ? undefined : together === 'true',
        tryFollowUpDelta: tryDelta === undefined ? undefined : tryDelta === 'true',
        targetProfile,
        preset: typeof options.preset === 'string' ? options.preset : undefined,
        copyFrom: typeof options.copyFrom === 'string' ? options.copyFrom : undefined,
        reset: options.reset === true,
        critical: typeof options.critical === 'string' ? options.critical : undefined,
        high: typeof options.high === 'string' ? options.high : undefined,
        medium: typeof options.medium === 'string' ? options.medium : undefined,
        low: typeof options.low === 'string' ? options.low : undefined,
        residualRisk: typeof options.residualRisk === 'string' ? options.residualRisk : undefined
    };
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function getBoundedAuditErrorMessage(error: unknown): string {
    const message = getErrorMessage(error);
    return message.length <= MAX_AUDIT_ERROR_CHARS
        ? message
        : `${message.slice(0, MAX_AUDIT_ERROR_CHARS - 1)}…`;
}

type ApplyPlanWithAuditOptions = {
    ownership: ProfileBundleRootOwnership;
    bundleRoot: string;
    configPath: string;
    plan: ProfileFindingPolicyPlan;
    activeTaskAudit: ReturnType<typeof resolveActiveTaskAudit>;
};

type ApplyPlanStatus = 'APPLIED' | 'NO_CHANGE';

function prepareMutationAudit(
    auditPath: string,
    record: Record<string, unknown>,
    status: ApplyPlanStatus,
    ownership: ProfileBundleRootOwnership
): void {
    try {
        if (record.transaction_state === 'PREPARED') assertTerminalAuditRecordsFit(record, status);
        appendAuditRecordDurably(auditPath, record, ownership);
    } catch (error: unknown) {
        throw new Error(`Profile policy audit preparation failed: ${getErrorMessage(error)}`);
    }
}

function assertTerminalAuditRecordsFit(record: Record<string, unknown>, status: ApplyPlanStatus): void {
    const timestamp_utc = new Date().toISOString();
    const candidates: Array<Record<string, unknown>> = [
        { ...record, timestamp_utc, transaction_state: 'COMMITTED', status },
        { ...record, timestamp_utc, transaction_state: 'COMMITTED', status, recovered: true },
        { ...record, timestamp_utc, transaction_state: 'ABORTED', status: 'ABORTED', recovered: true },
        {
            ...record,
            timestamp_utc,
            transaction_state: 'COMMITTED',
            status,
            committed_after_write_error: true,
            write_error: '界'.repeat(MAX_AUDIT_ERROR_CHARS)
        }
    ];
    for (const candidate of candidates) assertAuditRecordFits(`${JSON.stringify(candidate)}\n`);
}

function inspectConfigAfterWriteFailure(
    configPath: string,
    configError: unknown,
    ownership: ProfileBundleRootOwnership
): string {
    try {
        return hashProfilesData(readProfilesData(configPath, ownership));
    } catch (inspectionError: unknown) {
        throw new Error(
            `Profile policy config write failed and the resulting config could not be inspected; ` +
            `audit remains PREPARED for recovery: ${getErrorMessage(configError)}; ` +
            `inspection failed: ${getErrorMessage(inspectionError)}`
        );
    }
}

function handleConfigWriteFailure(options: {
    apply: ApplyPlanWithAuditOptions;
    auditPath: string;
    record: Record<string, unknown>;
    status: ApplyPlanStatus;
    configError: unknown;
}): never {
    const observedConfigSha256 = inspectConfigAfterWriteFailure(
        options.apply.configPath,
        options.configError,
        options.apply.ownership
    );
    if (observedConfigSha256 === options.apply.plan.after_config_sha256) {
        appendAuditRecordDurably(options.auditPath, {
            ...options.record,
            timestamp_utc: new Date().toISOString(),
            transaction_state: 'COMMITTED',
            status: options.status,
            committed_after_write_error: true,
            write_error: getBoundedAuditErrorMessage(options.configError)
        }, options.apply.ownership);
        throw new Error(
            `Profile policy config committed but write finalization reported an error: ${getErrorMessage(options.configError)}`
        );
    }
    if (observedConfigSha256 === options.apply.plan.before_config_sha256) {
        appendAuditRecordDurably(options.auditPath, {
            ...options.record,
            timestamp_utc: new Date().toISOString(),
            transaction_state: 'ABORTED',
            status: 'ABORTED'
        }, options.apply.ownership);
        throw options.configError;
    }
    throw new Error(
        `Profile policy config write failed with a divergent config; audit remains PREPARED for recovery: ` +
        getErrorMessage(options.configError)
    );
}

function finalizeCommittedAudit(
    auditPath: string,
    record: Record<string, unknown>,
    status: ApplyPlanStatus,
    ownership: ProfileBundleRootOwnership
): void {
    try {
        appendAuditRecordDurably(auditPath, {
            ...record,
            timestamp_utc: new Date().toISOString(),
            transaction_state: 'COMMITTED',
            status
        }, ownership);
    } catch (auditError: unknown) {
        throw new Error(
            `Profile policy config committed but audit finalization failed; rerun apply to recover: ` +
            getErrorMessage(auditError)
        );
    }
}

function applyPlanWithAudit(options: ApplyPlanWithAuditOptions): { status: ApplyPlanStatus; auditPath: string } {
    const status = options.plan.changed ? 'APPLIED' : 'NO_CHANGE';
    const auditPath = resolveMutationAuditPath(options.bundleRoot);
    const record = buildMutationAuditRecord(
        options.configPath,
        options.plan,
        status,
        options.activeTaskAudit
    );
    prepareMutationAudit(auditPath, record, status, options.ownership);
    if (!options.plan.changed) {
        return { status, auditPath: normalizePathValue(auditPath).replace(/\\/gu, '/') };
    }
    try {
        writeProfilesDataUnlocked(
            options.configPath,
            options.plan.proposed_data,
            options.ownership,
            options.plan.before_config_sha256
        );
    } catch (configError: unknown) {
        handleConfigWriteFailure({ apply: options, auditPath, record, status, configError });
    }
    finalizeCommittedAudit(auditPath, record, status, options.ownership);
    return { status, auditPath: normalizePathValue(auditPath).replace(/\\/gu, '/') };
}

function readExpectedMutationHashes(options: ParsedOptionsRecord): ExpectedMutationHashes {
    return {
        policy: normalizeSha256(options.expectedPolicySha256, '--expected-policy-sha256'),
        plan: normalizeSha256(options.expectedPlanSha256, '--expected-plan-sha256'),
        config: normalizeSha256(options.expectedConfigSha256, '--expected-config-sha256')
    };
}

function assertCurrentPlanMatchesPreview(
    plan: ProfileFindingPolicyPlan,
    expected: ExpectedMutationHashes
): void {
    if (expected.config !== plan.before_config_sha256) {
        throw new Error('Profiles config changed after preview; stale preview cannot be applied.');
    }
    if (expected.policy !== plan.policy_sha256) {
        throw new Error('Policy input changed after preview; rerun profile policy preview and use its policy SHA-256.');
    }
    if (expected.plan !== plan.plan_sha256) {
        throw new Error('Policy plan changed after preview; rerun profile policy preview and use its plan SHA-256.');
    }
}

function runLockedPolicyMutation(options: LockedPolicyMutationOptions): ProfileFindingPolicyCommandPayload {
    try {
        return withProfilesDataLock(options.configPath, () => {
            const currentData = readProfilesData(options.configPath, options.ownership);
            try {
                recoverPendingProfileFindingPolicyAudits(options.bundleRoot, currentData, options.ownership);
            } catch (error: unknown) {
                throw new Error(`Profile policy audit recovery failed: ${getErrorMessage(error)}`);
            }
            const plan = buildProfileFindingPolicyPlan(currentData, options.request, options.shippedData);
            assertCurrentPlanMatchesPreview(plan, options.expectedHashes);
            const result = applyPlanWithAudit({
                ownership: options.ownership,
                bundleRoot: options.bundleRoot,
                configPath: options.configPath,
                plan,
                activeTaskAudit: options.activeTaskAudit
            });
            return buildProfileFindingPolicyPayload(plan, 'apply', result.status, options.configPath, result.auditPath);
        }, options.ownership);
    } catch (error: unknown) {
        const completed = getCompletedProfilesOperationResult<ProfileFindingPolicyCommandPayload>(error);
        if (!completed) throw error;
        const completionDescription = completed.result.status === 'NO_CHANGE'
            ? 'Profile policy no-change audit committed'
            : 'Profiles config committed';
        return {
            ...completed.result,
            diagnostics: [
                ...completed.result.diagnostics,
                `${completionDescription}, but lock release failed: ${getErrorMessage(error)}`
            ]
        };
    }
}

export function runProfileFindingPolicyCommand(options: {
    mode: 'preview' | 'apply';
    targetProfile: string;
    parsedOptions: ParsedOptionsRecord;
    repoRoot: string;
    bundleRoot: string;
}): ProfileFindingPolicyCommandPayload {
    const ownedRoots = assertProfileBundleRootOwnership(options.repoRoot, options.bundleRoot);
    const configPath = resolveProfilesPath(ownedRoots.bundleRoot);
    const request = requestFromOptions(options.targetProfile, options.parsedOptions);
    const shippedData = request.reset ? readShippedProfiles(ownedRoots.bundleRoot, ownedRoots) : null;
    const plan = buildProfileFindingPolicyPlan(readProfilesData(configPath, ownedRoots), request, shippedData);
    if (options.mode === 'preview') {
        return buildProfileFindingPolicyPayload(plan, 'preview', 'PREVIEW', configPath, null);
    }
    if (plan.operation === 'inspect') {
        throw new Error('profile policy apply requires --preset, --copy-from, --reset, or a legacy profile migration.');
    }
    requireMutationConfirmation(options.parsedOptions);
    return runLockedPolicyMutation({
        ownership: ownedRoots,
        bundleRoot: ownedRoots.bundleRoot,
        configPath,
        request,
        shippedData,
        expectedHashes: readExpectedMutationHashes(options.parsedOptions),
        activeTaskAudit: resolveActiveTaskAudit(ownedRoots)
    });
}
