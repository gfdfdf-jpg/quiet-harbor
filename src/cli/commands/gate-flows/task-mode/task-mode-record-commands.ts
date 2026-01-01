import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import { writeFileAtomically } from '../../../../core/filesystem';
import { readHeadSha } from '../../../../gates/workspace/workspace-git-head';
import {
    appendMandatoryTaskEvent,
    assertValidTaskId
} from '../../../../gate-runtime/task-events';
import {
    getPostPreflightSequenceEvidence,
    getRulePackEvidence,
    getRulePackEvidenceViolations
} from '../../../../gates/rule-pack/rule-pack';
import {
    buildNoOpArtifact,
    resolveCurrentNoOpPreflightPath,
    resolveNoOpArtifactPath
} from '../../../../gates/task-mode/no-op';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { readRefreshableNoOp } from '../../../../gates/next-step/next-step-config-audit-scope';
import { getWorkspaceSnapshotCached } from '../../../../gates/workspace/workspace-snapshot-cache';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    resolveDefaultMetricsPath,
    resolvePathForWrite,
    writeJsonArtifact
} from '../../../gate-cli/gates-artifacts';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import {
    appendMetricsIfEnabled,
    getErrorMessage,
    resolveOrchestratorRoot
} from '../compile/gate-flow-helpers';

export {
    runBindRulePackToPreflightCommand,
    runLoadRulePackCommand,
    type BindRulePackToPreflightCommandOptions,
    type LoadRulePackCommandOptions
} from './task-mode-rule-pack-commands';
export {
    runRecordStrictDecompositionDecisionCommand,
    type RecordStrictDecompositionDecisionCommandOptions
} from './task-mode-strict-decomposition-command';

export interface RecordNoOpCommandOptions {
    rebindNoOp?: string;
    repoRoot?: string;
    taskId?: unknown;
    classification?: unknown;
    reason?: unknown;
    actor?: unknown;
    preflightPath?: unknown;
    rulePackPath?: string;
    taskModePath?: string;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

function readNoOpPreflightBinding(repoRoot: string, taskId: string, options: RecordNoOpCommandOptions) {
    try {
        const preflightPath = resolveCurrentNoOpPreflightPath(repoRoot, taskId, options.preflightPath);
        const context = getPreflightContext(preflightPath, taskId);
        if (context.preflight.task_id !== taskId) {
            throw new Error('Preflight must declare the exact current task identity.');
        }
        if (!Array.isArray(context.preflight.changed_files)
            || !Number.isFinite(context.changed_lines_total)
            || context.changed_lines_total !== 0 || context.changed_files_count !== 0) {
            throw new Error('No-op artifact requires a valid zero-diff preflight.');
        }
        const paths = { artifactPath: options.rulePackPath, taskModePath: options.taskModePath };
        const rulePack = getRulePackEvidence(repoRoot, taskId, 'POST_PREFLIGHT', { ...paths, preflightPath });
        const sequence = getPostPreflightSequenceEvidence(repoRoot, taskId, preflightPath, paths);
        const violations = [...getRulePackEvidenceViolations(rulePack), ...sequence.violations];
        if (violations.length > 0 || !sequence.binding_equivalent_to_current_preflight) {
            throw new Error(`Current preflight binding is invalid. ${violations.join(' ')}`);
        }
        const currentScope = getWorkspaceSnapshotCached(
            repoRoot, context.detection_source, context.include_untracked, context.authorized_files,
            { noCache: true, readOnly: true }
        );
        if (currentScope.changed_files_count !== 0 || currentScope.changed_lines_total !== 0
            || context.scope_sha256 && context.scope_sha256 !== currentScope.scope_sha256
            || context.scope_content_sha256 && context.scope_content_sha256 !== currentScope.scope_content_sha256) {
            throw new Error('Preflight workspace scope is stale or no longer zero-diff.');
        }
        const preflightSha256 = gateHelpers.fileSha256(preflightPath);
        if (!preflightSha256) {
            throw new Error('Current preflight cannot be hashed.');
        }
        return { preflightPath, preflightSha256, preflight: context.preflight };
    } catch (error) {
        const message = getErrorMessage(error);
        const hint = message.includes(` next-step "${taskId}"`)
            ? '' : ` Run next-step "${taskId}" to refresh native preflight and rule binding.`;
        throw new Error(`Cannot record no-op: ${message}${hint}`);
    }
}

function assertDistinctNoOpPublicationPaths(filePaths: string[]): void {
    const identities = filePaths.map((filePath) => {
        let ancestor = filePath;
        while (!fs.existsSync(ancestor)) {
            ancestor = path.dirname(ancestor);
        }
        const physicalPath = path.join(fs.realpathSync.native(ancestor), path.relative(ancestor, filePath));
        return {
            path: process.platform === 'win32' ? physicalPath.toLowerCase() : physicalPath,
            file: fs.existsSync(filePath) ? fs.statSync(filePath, { bigint: true }) : null
        };
    });
    for (let index = 0; index < identities.length; index += 1) {
        const current = identities[index];
        if (identities.slice(0, index).some((previous) => current.path === previous.path
            || current.file && previous.file && current.file.ino > 0n
            && current.file.dev === previous.file.dev && current.file.ino === previous.file.ino)) {
            throw new Error('Cannot record no-op: publication paths must be distinct from each other and the preflight input.');
        }
    }
}

function prepareNoOpDecision(repoRoot: string, taskId: string, options: RecordNoOpCommandOptions) {
    let reason = String(options.reason || '').trim();
    if (!reason && !options.rebindNoOp) {
        throw new Error('Reason is required.');
    }
    const artifactPath = options.artifactPath
        ? requireResolvedPath(resolvePathForWrite(options.artifactPath, repoRoot), 'ArtifactPath')
        : resolveNoOpArtifactPath(repoRoot, taskId, '');
    const { preflightPath, preflightSha256, preflight } = readNoOpPreflightBinding(repoRoot, taskId, options);
    if (options.rebindNoOp) {
        const prior = readRefreshableNoOp(repoRoot, taskId, preflight, preflightSha256);
        if (!prior || prior.hash !== options.rebindNoOp || reason || options.artifactPath || options.classification !== 'AUDIT_ONLY') {
            throw new Error('Cannot rebind the prior no-op to this audit. Rerun next-step for the current task.');
        }
        reason = prior.reason;
    }
    const artifact = buildNoOpArtifact({
        taskId, classification: options.classification, reason, actor: options.actor, preflightPath, preflightSha256
    });
    let auditedHead: string | null = null;
    if (artifact.classification === 'ALREADY_DONE') {
        // A repository without a known HEAD can still record a decision, but cannot reuse it automatically.
        try { auditedHead = readHeadSha(repoRoot); } catch { auditedHead = null; }
    }
    return { artifactPath, preflightPath, artifact, auditedHead };
}

export function runRecordNoOpCommand(options: RecordNoOpCommandOptions): { outputLines: string[]; exitCode: number } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const { artifactPath, preflightPath, artifact, auditedHead } = prepareNoOpDecision(repoRoot, taskId, options);
    const metricsPath = options.metricsPath
        ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    const emitMetrics = parseBooleanOption(options.emitMetrics, true);
    assertDistinctNoOpPublicationPaths(emitMetrics
        ? [preflightPath, artifactPath, metricsPath]
        : [preflightPath, artifactPath]);

    const original = options.rebindNoOp ? fs.readFileSync(artifactPath) : null;
    writeJsonArtifact(artifactPath, artifact);
    const publishedHash = gateHelpers.fileSha256(artifactPath);

    appendMetricsIfEnabled(repoRoot, metricsPath, {
        timestamp_utc: artifact.timestamp_utc,
        event_type: 'no_op_recorded',
        task_id: taskId,
        artifact_path: gateHelpers.normalizePath(artifactPath),
        classification: artifact.classification,
        preflight_path: artifact.preflight_path,
        preflight_sha256: artifact.preflight_sha256
    }, emitMetrics);

    try {
        appendMandatoryTaskEvent(
            orchestratorRoot,
            taskId,
            'NO_OP_RECORDED',
            'INFO',
            'Audited no-op recorded.',
            {
                artifact_path: gateHelpers.normalizePath(artifactPath),
                artifact_sha256: publishedHash,
                ...(auditedHead ? { audited_head: auditedHead } : {}),
                classification: artifact.classification,
                reason: artifact.reason,
                preflight_path: artifact.preflight_path,
                preflight_sha256: artifact.preflight_sha256
            }
        );
    } catch (error) {
        const restore = original && publishedHash && gateHelpers.fileSha256(artifactPath) === publishedHash;
        if (restore) writeFileAtomically(artifactPath, original);
        return {
            exitCode: EXIT_GATE_FAILURE,
            outputLines: [
                'NO_OP_RECORDING_BLOCKED',
                `TaskId: ${taskId}`,
                `The ${restore ? 'original ' : ''}no-op artifact is retained at ${gateHelpers.normalizePath(artifactPath)}, but NO_OP_RECORDED could not be authenticated: ${getErrorMessage(error)}`,
                'Repair the task-events permissions or release its obstructing lock, then rerun record-no-op with the same task and current preflight. Do not treat the unbound artifact as accepted no-op evidence.'
            ]
        };
    }

    return {
        outputLines: [
            'NO_OP_RECORDED',
            `TaskId: ${taskId}`,
            `Classification: ${artifact.classification}`,
            `ArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`
        ],
        exitCode: 0
    };
}
