import { countNextStepWork, countNextStepArrayCopy } from '../../core/next-step-measurement';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { localCommitReceiptPath, resolveLocalCommitAvailability } from '../../core/auth/local-commit-availability';
import { isPlainRecord } from '../../core/records';
import { assertValidTaskId, inspectTaskEventFile, readTaskTimelineJsonlEntries, type TaskTimelineJsonlEntry } from '../../gate-runtime/task-events';
import { readCurrentGitWorkspaceSnapshot, stringSha256 } from '../scope/docs-only-delta-readiness';
import { computeTaskCriteriaBinding } from '../review-context/review-context-task-criteria-binding';
import { readHeadSha } from '../workspace/workspace-git-head';
import {
    fileSha256,
    isPathRealpathInsideRoot,
    joinOrchestratorPath,
    resolvePathInsideRepo
} from '../shared/helpers';
import { getCurrentNoOpEventSha256, getNoOpEvidence, matchingNoOpEventSha256 } from '../task-mode/no-op';
import { getTaskModeEvidence } from '../task-mode/task-mode-evidence';
import { getAuditedWorkflowConfigChangeProvenance } from '../workflow-config/workflow-config-work-audit';
import { normalizeWorkflowConfigSha256 } from '../workflow-config/workflow-config-work-paths';
import {
    normalizeWorkspaceRelativePath,
    normalizeWorkspaceRelativePaths
} from '../workspace/dirty-worktree-protection';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import {
    filterSourceCheckoutGeneratedRuntimeArtifacts,
    getPreflightTriggers,
    getWorkflowConfigFileHashes
} from './next-step-preflight-file-evidence';

export function isCanonicalZeroDiffNoOpPreflight(preflight: Record<string, unknown>): boolean {
    const metrics = isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    const guard = isPlainRecord(preflight.zero_diff_guard) ? preflight.zero_diff_guard : {};
    return Array.isArray(preflight.changed_files) && preflight.changed_files.length === 0
        && metrics.changed_lines_total === 0
        && Array.isArray(metrics.actual_changed_files) && metrics.actual_changed_files.length === 0
        && guard.zero_diff_detected === true && guard.completion_requires_audited_no_op === true;
}

function hasCommandOnlyConfigAuditChain(options: {
    repoRoot: string;
    taskId: string;
    relativePath: string;
    baselineHash: string | null;
    preflightHash: string | null;
    taskCycleEntries: readonly TaskTimelineJsonlEntry[];
    taskEntryHash: string;
    commandField?: string;
    allowLocalCommitGrant?: boolean;
}): boolean {
    const currentHash = fileSha256(path.resolve(options.repoRoot, options.relativePath));
    if (!options.baselineHash || !currentHash || currentHash !== options.preflightHash) return false;
    const provenance = getAuditedWorkflowConfigChangeProvenance({
        repoRoot: options.repoRoot, taskId: options.taskId, changedFiles: [options.relativePath],
        currentFileHashes: { [options.relativePath]: currentHash },
        baselineFileHashes: { [options.relativePath]: options.baselineHash }
    });
    if (!provenance.accepted) return false;
    const auditPath = provenance.records[0].audit_path;
    const records = new Map(fs.readFileSync(auditPath, 'utf8').split(/\r?\n/u)
        .filter((line) => line.trim()).map((line) => [stringSha256(line), JSON.parse(line) as unknown]));
    let cursor: string | null = null;
    let baselineSeen = false;
    const preparedRecords = new Map<string, string>();
    const boundRecords = new Set<string>();
    let activeEntryHash = options.taskEntryHash;
    // Inspect the complete current cycle, including mutations that return to the baseline.
    for (const entry of options.taskCycleEntries) {
        countNextStepWork('visit:next-step-preflight-workspace-readiness:event:99');
        const event = entry.record;
        if (event?.event_type === 'TASK_MODE_ENTERED') {
            if (event.actor !== 'gate' || event.outcome !== 'PASS') return false;
            activeEntryHash = stringSha256(entry.rawLine.trim());
            continue;
        }
        const prepared = event?.event_type === 'WORKFLOW_CONFIG_MUTATION_PREPARED';
        if (!prepared && event?.event_type !== 'WORKFLOW_CONFIG_MUTATION_AUDITED') continue;
        const details = isPlainRecord(event.details) ? event.details : {};
        const boundConfigPath = resolvePathInsideRepo(String(details.config_path || ''), options.repoRoot, { enforceInside: true });
        if (!boundConfigPath || normalizeWorkspaceRelativePath(options.repoRoot,
            path.relative(options.repoRoot, boundConfigPath)) !== options.relativePath) continue;
        const recordHash = normalizeWorkflowConfigSha256(details.audit_record_sha256);
        const boundAuditPath = resolvePathInsideRepo(String(details.audit_path || ''), options.repoRoot, { enforceInside: true });
        if (event?.actor !== 'workflow-config-set' || event.outcome !== (prepared ? 'INFO' : 'PASS')
            || details.task_mode_entry_sha256 !== activeEntryHash
            || !boundAuditPath || path.resolve(boundAuditPath) !== path.resolve(auditPath)
            || !recordHash || (prepared ? preparedRecords.has(recordHash)
                : boundRecords.has(recordHash) || preparedRecords.get(recordHash) !== activeEntryHash)) return false;
        if (prepared) preparedRecords.set(recordHash, activeEntryHash);
        else boundRecords.add(recordHash);
        const record = records.get(recordHash);
        if (!isPlainRecord(record) || record.event_source !== 'workflow-config-set') return false;
        const auditConfigPath = resolvePathInsideRepo(String(record.config_path || ''), options.repoRoot, {
            enforceInside: true
        });
        if (!auditConfigPath || normalizeWorkspaceRelativePath(options.repoRoot,
            path.relative(options.repoRoot, auditConfigPath)) !== options.relativePath) return false;
        if (!Array.isArray(record.changed_fields) || record.changed_fields.length !== 1
            || !['cli', 'local-ui'].includes(String(record.mutation_source || 'cli'))
            || !Array.isArray(record.active_task_ids)
            || !record.active_task_ids.includes(options.taskId)
            || !Number.isFinite(Date.parse(String(record.timestamp_utc || '')))) return false;
        const field = record.changed_fields[0];
        if (field === (options.commandField ?? 'full_suite_validation.command') && record.command_only_change === true) {
            continue;
        }
        if (!options.allowLocalCommitGrant || field !== 'local_commit.enabled'
            || record.local_commit_enabled !== true || !resolveLocalCommitAvailability(options.repoRoot).enabled) return false;
        const receipt = JSON.parse(fs.readFileSync(localCommitReceiptPath(options.repoRoot), 'utf8')) as unknown;
        if (!isPlainRecord(receipt) || receipt.audit_record_sha256 !== recordHash) return false;
    }
    if (preparedRecords.size !== boundRecords.size) return false;
    // Audit publication holds the workflow lock; event publication may interleave after commit.
    for (const [recordHash, record] of records) {
        countNextStepWork('visit:next-step-preflight-workspace-readiness:event:133');
        if (!boundRecords.has(recordHash) || !isPlainRecord(record)) continue;
        const beforeHash = normalizeWorkflowConfigSha256(record.before_sha256);
        const afterHash = normalizeWorkflowConfigSha256(record.after_sha256);
        if (!beforeHash || !afterHash || (cursor !== null && beforeHash !== cursor)) return false;
        baselineSeen ||= beforeHash === options.baselineHash || afterHash === options.baselineHash;
        cursor = afterHash;
    }
    return baselineSeen && cursor === currentHash;
}

export function getCurrentAuditTaskMode(repoRoot: string, taskId: string) {
    let taskMode = getTaskModeEvidence(repoRoot, taskId);
    if (taskMode.evidence_status !== 'PASS' && taskMode.timeline_artifact_path) {
        taskMode = getTaskModeEvidence(repoRoot, taskId, taskMode.timeline_artifact_path);
    }
    return taskMode;
}

/**
 * A coherent restart can write a new task-mode entry while keeping the frozen
 * profile and protected dirty baseline. Only a completed, same-scope restart
 * may retain audit bindings from the immediately preceding entry.
 */
export function findCoherentConfigAuditStart(
    repoRoot: string,
    entries: readonly TaskTimelineJsonlEntry[],
    latestIndex: number
): number {
    let start = latestIndex;
    let end = entries.length;
    const stableFields = ['profile_policy_snapshot_hash', 'dirty_workspace_baseline_sha256',
        'planned_source_visibility_sha256'] as const;
    while (start > 0) {
        const current = entries[start].record;
        const details = current?.details;
        if (!isPlainRecord(details)) break;
        const restart = entries.slice(start + 1, end).find(entry => {
            const event = entry.record;
            return event?.event_type === 'COHERENT_CYCLE_RESTARTED'
                && event.actor === 'orchestrator' && event.outcome === 'PASS'
                && isPlainRecord(event.details)
                && normalizeWorkflowConfigSha256(event.details.task_mode_sha256)
                && normalizeWorkflowConfigSha256(event.details.restart_artifact_sha256);
        })?.record;
        if (!restart || !isPlainRecord(restart.details)) break;
        if (start === latestIndex) {
            const modePath = resolvePathInsideRepo(String(restart.details.task_mode_path || ''), repoRoot, { enforceInside: true });
            const restartPath = resolvePathInsideRepo(String(restart.details.restart_artifact_path || ''), repoRoot, { enforceInside: true });
            const reviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
            const entryModePath = resolvePathInsideRepo(String(details.artifact_path || ''), repoRoot, { enforceInside: true });
            if (!modePath || modePath !== entryModePath || !restartPath || !isPathRealpathInsideRoot(modePath, reviewsRoot)
                || !isPathRealpathInsideRoot(restartPath, reviewsRoot)
                || fileSha256(modePath) !== restart.details.task_mode_sha256
                || fileSha256(restartPath) !== restart.details.restart_artifact_sha256) break;
        }
        let previous = start - 1;
        while (previous >= 0 && entries[previous].record?.event_type !== 'TASK_MODE_ENTERED') previous -= 1;
        const prior = entries[previous]?.record;
        const priorDetails = prior?.details;
        if (!prior || prior.actor !== 'gate' || prior.outcome !== 'PASS' || !isPlainRecord(priorDetails)
            || !stableFields.every(field => normalizeWorkflowConfigSha256(details[field])
                && details[field] === priorDetails[field])) break;
        const leftTask = entries.slice(previous + 1, start).some(entry => {
            const event = entry.record;
            return event?.event_type === 'STATUS_CHANGED' && isPlainRecord(event.details)
                && ['TODO', 'DONE', 'SPLIT_REQUIRED'].includes(String(event.details.new_status));
        });
        if (leftTask) break;
        end = start;
        start = previous;
    }
    return start;
}

/** A policy refresh replaces the preflight, not the earlier decision. Never copy free text into a shell command. */
export function readRefreshableNoOp(repoRoot: string, taskId: string, preflight: Record<string, unknown>, hash: string) {
    if (preflight.task_id !== taskId || preflight.detection_source !== 'git_staged_only'
        || getPreflightTriggers(preflight).zero_diff_review_policy_refresh_allowed !== true
        || !isPlainRecord(preflight.profile_guardrails) || preflight.profile_guardrails.zero_diff_no_reviewable_scope !== true
        || !hasPreservedZeroDiffAuditWorkspace(repoRoot, preflight)) return null;
    const evidence = getNoOpEvidence(repoRoot, taskId);
    if (evidence.evidence_status !== 'PASS' || evidence.classification !== 'ALREADY_DONE'
        || !evidence.reason || !evidence.evidence_hash || !evidence.preflight_sha256) return null;
    const timeline = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    const entries = readTaskTimelineJsonlEntries(timeline);
    const types = entries.map(entry => entry.record?.event_type);
    const last = types.lastIndexOf('PREFLIGHT_CLASSIFIED');
    const current = entries[last]?.record?.details;
    if (!isPlainRecord(current) || current.output_sha256 !== hash
        || !current.task_criteria_sha256 || !current.scope_content_sha256) return null;
    const previousIndex = types.lastIndexOf('PREFLIGHT_CLASSIFIED', last - 1);
    const previous = entries[previousIndex]?.record?.details;
    if (!isPlainRecord(previous) || previous.output_sha256 !== evidence.preflight_sha256
        || previous.task_criteria_sha256 !== current.task_criteria_sha256
        || previous.scope_content_sha256 !== current.scope_content_sha256) return null;
    const decision = types.lastIndexOf('NO_OP_RECORDED');
    if (decision <= previousIndex || decision >= last || types.lastIndexOf('TASK_MODE_ENTERED') >= previousIndex) return null;
    const event = entries[decision]?.record;
    if (!event || !matchingNoOpEventSha256(event, taskId, evidence)
        || types.lastIndexOf('PREFLIGHT_STARTED') > last
        || ['PREFLIGHT_FAILED', 'COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED'].some(type => types.lastIndexOf(type) > decision)) return null;
    // A clean diff alone says nothing about a new commit or edits to an ignored task queue.
    try {
        if (!isPlainRecord(event.details) || !event.details.audited_head
            || readHeadSha(repoRoot) !== event.details.audited_head
            || computeTaskCriteriaBinding({ repoRoot, taskId, preflight }).sha256 !== current.task_criteria_sha256) return null;
    } catch {
        return null;
    }
    return { hash: evidence.evidence_hash, reason: evidence.reason };
}

export function hasAuditedCommandBesideProtectedBaseline(
    repoRoot: string,
    preflight: Record<string, unknown>,
    protectedBaselineFiles: readonly string[],
    changedWorkflowConfigFiles: readonly string[]
): boolean {
    const noOp = isCanonicalZeroDiffNoOpPreflight(preflight);
    if (!noOp && (changedWorkflowConfigFiles.length !== 1 || !Array.isArray(preflight.changed_files)
        || !preflight.changed_files.length)) return false;
    try {
        const taskId = assertValidTaskId(String(preflight.task_id || ''));
        const timelinePath = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
        const integrity = inspectTaskEventFile(timelinePath, taskId);
        if (!['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(integrity.status)) return false;
        if (noOp) {
            const evidence = getNoOpEvidence(repoRoot, taskId);
            const preflightPath = resolvePathInsideRepo(evidence.preflight_path || '', repoRoot);
            const reviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
            if (!preflightPath || !isPathRealpathInsideRoot(preflightPath, reviewsRoot)
                || JSON.stringify(JSON.parse(fs.readFileSync(preflightPath, 'utf8'))) !== JSON.stringify(preflight)) return false;
            const boundEvidence = getNoOpEvidence(repoRoot, taskId, '', preflightPath);
            if (!getCurrentNoOpEventSha256(repoRoot, taskId, boundEvidence)) return false;
        }
        const taskMode = getCurrentAuditTaskMode(repoRoot, taskId);
        if (taskMode.evidence_status !== 'PASS') return false;
        const entries = readTaskTimelineJsonlEntries(timelinePath);
        let taskEntryIndex = entries.length - 1;
        while (taskEntryIndex >= 0 && entries[taskEntryIndex].record?.event_type !== 'TASK_MODE_ENTERED') taskEntryIndex -= 1;
        if (taskEntryIndex < 0 || entries[taskEntryIndex].record?.outcome !== 'PASS') return false;
        const auditEntryIndex = noOp ? taskEntryIndex : findCoherentConfigAuditStart(repoRoot, entries, taskEntryIndex);
        const taskEntryHash = stringSha256(entries[auditEntryIndex].rawLine.trim());
        const baselineHashes = taskMode.dirty_workspace_baseline?.file_hashes || {};
        const triggers = getPreflightTriggers(preflight);
        const protectedHashes = isPlainRecord(triggers.dirty_workspace_protected_file_hashes)
            ? triggers.dirty_workspace_protected_file_hashes : {};
        if (!protectedBaselineFiles.every((file) => (
            baselineHashes[file] && baselineHashes[file] === protectedHashes[file]
        ))) return false;
        const configHashes = getWorkflowConfigFileHashes(repoRoot, preflight);
        const snapshot = taskMode.profile_policy_snapshot;
        const snapshotConfigPath = snapshot && resolvePathInsideRepo(snapshot.resolution_sources.workflow_config,
            repoRoot, { enforceInside: true });
        return changedWorkflowConfigFiles.every((relativePath) => hasCommandOnlyConfigAuditChain({
            repoRoot, taskId, relativePath,
            baselineHash: snapshotConfigPath && normalizeWorkspaceRelativePath(repoRoot,
                path.relative(repoRoot, snapshotConfigPath)) === relativePath
                ? snapshot?.config_hashes.workflow_config || null : null,
            preflightHash: configHashes[relativePath] || null,
            taskEntryHash,
            commandField: noOp ? 'full_suite_validation.command' : 'compile_gate.command',
            allowLocalCommitGrant: !noOp,
            taskCycleEntries: countNextStepArrayCopy('visit:next-step-preflight-workspace-readiness:copy:196', entries.slice(auditEntryIndex + 1))
        }));
    } catch {
        // Missing or malformed evidence cannot widen the existing protected-scope allowance.
        return false;
    }
}

export function hasPreservedZeroDiffAuditWorkspace(
    repoRoot: string,
    preflight: Record<string, unknown>,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): boolean {
    return readZeroDiffAuditConflicts(repoRoot, preflight, workspaceSnapshotRequest)?.length === 0;
}

/** Null denotes invalid evidence. Only a verified baseline may identify additional workspace paths. */
export function readZeroDiffAuditConflicts(
    repoRoot: string,
    preflight: Record<string, unknown>,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): string[] | null {
    if (!isCanonicalZeroDiffNoOpPreflight(preflight)
        || (preflight.zero_diff_guard as Record<string, unknown>).status !== 'BASELINE_ONLY') return null;
    try {
        const taskId = assertValidTaskId(String(preflight.task_id || ''));
        const taskMode = getCurrentAuditTaskMode(repoRoot, taskId);
        const snapshot = taskMode.profile_policy_snapshot;
        if (taskMode.evidence_status !== 'PASS' || taskMode.profile_policy_snapshot_status !== 'PASS'
            || !snapshot) return null;
        const baseline = taskMode.dirty_workspace_baseline;
        const baselineFiles = normalizeWorkspaceRelativePaths(repoRoot, baseline?.changed_files || []);
        const baselineHashes = baseline?.file_hashes || {};
        const triggers = getPreflightTriggers(preflight);
        const protectedHashes = isPlainRecord(triggers.dirty_workspace_protected_file_hashes)
            ? triggers.dirty_workspace_protected_file_hashes : {};
        if (baselineFiles.length !== (baseline?.changed_files.length || 0)
            || !baselineFiles.every((file) => baselineHashes[file]
                && baselineHashes[file] === protectedHashes[file]
                && isPathRealpathInsideRoot(path.resolve(repoRoot, file), repoRoot)
                && fileSha256(path.resolve(repoRoot, file)) === baselineHashes[file])) return null;

        const sourcePaths = snapshot.resolution_sources as unknown as Record<string, unknown>;
        for (const [name, expectedHash] of Object.entries(snapshot.config_hashes)) {
            countNextStepWork('visit:next-step-preflight-workspace-readiness:event:230');
            if (name === 'workflow_config') continue;
            const sourcePath = sourcePaths[name];
            if (!sourcePath) {
                if (expectedHash !== null) return null;
                continue;
            }
            const source = resolvePathInsideRepo(String(sourcePath), repoRoot, {
                enforceInside: true, allowMissing: expectedHash === null
            });
            if (!source || fileSha256(source) !== expectedHash) return null;
        }
        const configPath = resolvePathInsideRepo(snapshot.resolution_sources.workflow_config,
            repoRoot, { enforceInside: true });
        if (!configPath) return null;
        const configFile = normalizeWorkspaceRelativePath(repoRoot, path.relative(repoRoot, configPath));
        if (!configFile) return null;
        const configHash = fileSha256(configPath);
        if (!configHash || getWorkflowConfigFileHashes(repoRoot, preflight)[configFile] !== configHash) return null;
        const timelinePath = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
        if (!['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspectTaskEventFile(timelinePath, taskId).status)) return null;
        const entries = readTaskTimelineJsonlEntries(timelinePath);
        let entryIndex = entries.length - 1;
        while (entryIndex >= 0 && entries[entryIndex].record?.event_type !== 'TASK_MODE_ENTERED') entryIndex -= 1;
        if (entryIndex < 0 || entries[entryIndex].record?.outcome !== 'PASS') return null;
        const cycleEntries = countNextStepArrayCopy('visit:next-step-preflight-workspace-readiness:copy:255', entries.slice(entryIndex + 1));
        const mutations = cycleEntries.filter((entry) => (countNextStepWork('visit:next-step-preflight-workspace-readiness:event:256'), (
            entry.record?.event_type === 'WORKFLOW_CONFIG_MUTATION_PREPARED'
                || entry.record?.event_type === 'WORKFLOW_CONFIG_MUTATION_AUDITED'
        )));
        if (mutations.some((entry) => {
            const record = entry.record;
            const details = record && isPlainRecord(record.details) ? record.details : {};
            return resolvePathInsideRepo(String(details.config_path || ''), repoRoot, { enforceInside: true }) !== configPath;
        })) return null;
        if ((configHash !== snapshot.config_hashes.workflow_config || mutations.length > 0)
            && !hasCommandOnlyConfigAuditChain({
                repoRoot, taskId, relativePath: configFile,
                baselineHash: snapshot.config_hashes.workflow_config,
                preflightHash: configHash, taskCycleEntries: cycleEntries,
                taskEntryHash: stringSha256(entries[entryIndex].rawLine.trim())
            })) return null;
        const globalSnapshot = readCurrentGitWorkspaceSnapshot(repoRoot, true, workspaceSnapshotRequest);
        if (!globalSnapshot) return null;
        const baselineSet = new Set(baselineFiles);
        return filterSourceCheckoutGeneratedRuntimeArtifacts(repoRoot, globalSnapshot.changed_files)
            .filter(file => !baselineSet.has(file) && file !== configFile);
    } catch {
        return null;
    }
}
