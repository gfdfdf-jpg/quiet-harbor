import * as fs from 'node:fs';
import * as path from 'node:path';
import { readProtectedCoherentScope } from '../../../../core/auth/protected-coherent-scope';
import { isPlainRecord } from '../../../../core/records';
import { getIntermediatePreflightSemanticSha256 } from '../../../../core/intermediate-execution-preflight-identity';
import { assertContainedDestination, bindContainedDestination, writeContainedFile } from '../../../../core/contained-filesystem';
import { readValidationFile, validationDigest } from '../../../../core/project-validation-identity';
import { readInvocationVerifiedEventIndex, readInvocationVerifiedTaskEventTimeline } from '../../../../gate-runtime/timeline/task-events-integrity';
import { readTaskTimelineValidationJsonLinesCompatible } from '../../../../gate-runtime/timeline/task-events-helpers';
import { appendMandatoryTaskEvent, assertValidTaskId, inspectTaskEventFile } from '../../../../gate-runtime/task-events';
import { classifiedContentFingerprint, readImmutableValidationEventSnapshot, readValidationEventSnapshot } from '../../../../gates/project-validation/attempt-evidence';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { PreflightSupersededError, resolveCurrentNoOpPreflightPath } from '../../../../gates/task-mode/no-op';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';
import type { RestartCoherentCycleCommandOptions, RestartReviewCycleCommandOptions } from './recovery-flow-types';
import { resolveOutputFiltersPath } from '../compile/output-budget-filter';
import { resolveTaskModeEntryScope } from '../task-mode/task-mode-entry-scope';
import { expandValueList } from '../../../gate-cli/gates-parser';
import { normalizeChangedFiles } from './recovery-flow-shared';

const MAXIMUM_CHECKPOINT_BYTES = 256 * 1024;
export const MAXIMUM_BINDING_BYTES = 8 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/u;
const REQUEST_FIELDS = ['allowPlanDrift', 'allowPlanDriftReason', 'taskModePath', 'preflightPath',
    'preflightOutputPath', 'changedFiles', 'includeUntracked', 'useStaged', 'taskIntent',
    'reviewType', 'reviewEvidenceOnly', 'commandsPath', 'outputFiltersPath', 'failTailLines'] as const;
const PATH_FIELDS = new Set(['taskModePath', 'preflightPath', 'preflightOutputPath', 'commandsPath',
    'outputFiltersPath']);
const COHERENT_APPROVAL_FIELDS = ['plannedChangedFiles', 'operatorConfirmed', 'operatorConfirmedAtUtc',
    'reviewRestartApproved', 'reviewRestartApprovedAtUtc'] as const;

export function relativePath(repoRoot: string, target: string): string {
    return path.relative(path.resolve(repoRoot), path.resolve(repoRoot, target)).replace(/\\/gu, '/');
}

function artifactHash(repoRoot: string, target: string): string {
    return readValidationFile(repoRoot, relativePath(repoRoot, target), MAXIMUM_BINDING_BYTES).identity.sha256;
}

function normalizedRequest(repoRoot: string, options: RestartReviewCycleCommandOptions): Record<string, unknown> {
    const entries = REQUEST_FIELDS.flatMap(key => {
        const value = options[key];
        return value === undefined ? [] : [[key, PATH_FIELDS.has(key) && typeof value === 'string'
            ? path.resolve(repoRoot, value) : value]];
    });
    return JSON.parse(JSON.stringify(Object.fromEntries(entries))) as Record<string, unknown>;
}

export function normalizedCoherentRequest(repoRoot: string, options: RestartCoherentCycleCommandOptions,
    bindScopeApproval = !!options.plannedChangedFiles?.length): Record<string, unknown> {
    const request = normalizedRequest(repoRoot, options);
    if (options.changedFiles !== undefined) {
        request.changedFiles = normalizeChangedFiles(expandValueList(options.changedFiles || []));
    }
    if (options.plannedChangedFiles?.length) {
        request.plannedChangedFiles = resolveTaskModeEntryScope(repoRoot, options.plannedChangedFiles).plannedChangedFiles;
    }
    if (bindScopeApproval) {
        for (const key of COHERENT_APPROVAL_FIELDS.slice(1)) {
            if (options[key] !== undefined) request[key] = String(options[key]).trim();
        }
    }
    return request;
}

type CheckpointHint = Record<string, unknown> & { event_type: string; details?: Record<string, unknown> };

function readCheckpointTimeline(repoRoot: string, taskId: string, timelinePath: string) {
    const timeline = readValidationFile(repoRoot, relativePath(repoRoot, timelinePath), MAXIMUM_BINDING_BYTES);
    try {
        const verified = readInvocationVerifiedTaskEventTimeline(timelinePath, taskId);
        const index = verified?.result.status === 'PASS' ? readInvocationVerifiedEventIndex(timelinePath, taskId) : null;
        if (verified?.result.status === 'PASS' && index && verified.sha256 === timeline.identity.sha256
            && readTaskTimelineValidationJsonLinesCompatible(timelinePath))
            return { identity: timeline.identity, index, events: index.events as readonly CheckpointHint[] };
    } catch { /* Optional borrowing must retain the original reader's errors and legacy behavior. */ }
    return { identity: timeline.identity, index: null, events: timeline.bytes.toString('utf8').split(/\r?\n/u).filter(Boolean)
        .map(line => JSON.parse(line) as CheckpointHint) };
}

export const COHERENT_RED_PENDING_EVENT = 'COHERENT_CYCLE_RED_PENDING';

interface CoherentRedCheckpointRecord {
    schema_version: 1;
    task_id: string;
    workspace_root: string;
    task_mode_path: string;
    task_mode_sha256: string;
    original_preflight_path: string;
    original_preflight_sha256: string;
    planned_changed_files: string[];
    request: Record<string, unknown>;
    origin_artifacts: Array<{ kind: 'commands' | 'output-filters'; path: string; sha256: string | null }>;
    optional_skill_rebind_details: Record<string, unknown>;
}

export interface CoherentRedCheckpoint {
    record: CoherentRedCheckpointRecord;
    artifactPath: string;
    artifactSha256: string;
    completedArtifactPath: string | null;
}

function parseCoherentRedCheckpoint(bytes: Buffer, taskId: string): CoherentRedCheckpointRecord {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const keys = ['schema_version', 'task_id', 'workspace_root', 'task_mode_path', 'task_mode_sha256',
        'original_preflight_path', 'original_preflight_sha256', 'planned_changed_files', 'request',
        'origin_artifacts', 'optional_skill_rebind_details'];
    if (!isPlainRecord(value) || Object.keys(value).sort().join(',') !== keys.sort().join(',')
        || value.schema_version !== 1 || value.task_id !== taskId
        || !['workspace_root', 'task_mode_path', 'original_preflight_path'].every(key => typeof value[key] === 'string')
        || !['task_mode_sha256', 'original_preflight_sha256'].every(key => typeof value[key] === 'string' && HASH.test(value[key]))
        || !Array.isArray(value.planned_changed_files) || value.planned_changed_files.some(file => typeof file !== 'string')
        || !isPlainRecord(value.request) || Object.keys(value.request).some(key => ![...REQUEST_FIELDS, ...COHERENT_APPROVAL_FIELDS].some(field => field === key))
        || !isPlainRecord(value.optional_skill_rebind_details)
        || !Array.isArray(value.origin_artifacts) || value.origin_artifacts.some(entry => !isPlainRecord(entry)
            || Object.keys(entry).sort().join(',') !== 'kind,path,sha256'
            || !['commands', 'output-filters'].includes(String(entry.kind)) || typeof entry.path !== 'string'
            || !(typeof entry.sha256 === 'string' && HASH.test(entry.sha256)
                || entry.kind === 'output-filters' && entry.sha256 === null))
        || value.origin_artifacts.filter(entry => entry.kind === 'output-filters').length !== 1
        || value.origin_artifacts.filter(entry => entry.kind === 'commands').length > 1)
        throw new Error('Invalid coherent RED checkpoint schema or task binding.');
    return value as unknown as CoherentRedCheckpointRecord;
}

function outputFiltersHash(repoRoot: string, target: string): string | null {
    const binding = bindContainedDestination(repoRoot, path.resolve(repoRoot, target));
    if (!binding.missingAt) return artifactHash(repoRoot, target);
    // Missing filter configuration is a supported passthrough source, not unbound authority.
    assertContainedDestination(binding);
    return null;
}

function coherentOriginMatches(repoRoot: string, artifact: CoherentRedCheckpointRecord['origin_artifacts'][number]): boolean {
    return (artifact.kind === 'output-filters' ? outputFiltersHash(repoRoot, artifact.path)
        : artifactHash(repoRoot, artifact.path)) === artifact.sha256;
}

/** Only an unchanged source of output filters may still be offered to, or accepted from, a compile. */
export function readRetainedOutputFiltersPath(repoRoot: string, checkpoint: CoherentRedCheckpoint): string {
    const filters = checkpoint.record.origin_artifacts.find(artifact => artifact.kind === 'output-filters');
    if (!filters || !coherentOriginMatches(repoRoot, filters))
        throw new Error('Coherent RED recovery has no intact retained output-filter source.');
    return filters.path;
}

interface RetainedCoherentRed extends Omit<CoherentRedCheckpoint, 'completedArtifactPath'> {
    timelinePath: string;
    timelineSha256: string;
    /** Events of the current task mode. */
    current: readonly CheckpointHint[];
    /** The restart event that already completed this checkpoint. */
    completed: CheckpointHint | undefined;
}

/** Authenticate the pending transition of the current task mode and everything its record binds outside the preflight. */
function readRetainedCoherentRed(repoRoot: string, taskId: string): RetainedCoherentRed | null {
    assertValidTaskId(taskId);
    const timelinePath = path.join(resolveOrchestratorRoot(repoRoot), 'runtime/task-events', `${taskId}.jsonl`);
    if (!fs.existsSync(timelinePath)) return null; // Absence grants no checkpoint authority; normal startup gates still apply.
    const timeline = readCheckpointTimeline(repoRoot, taskId, timelinePath);
    const hints = timeline.events;
    const modeIndex = timeline.index ? timeline.index.lastIndexByType.TASK_MODE_ENTERED ?? -1
        : hints.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
    const candidate = timeline.index?.lastIndexByType[COHERENT_RED_PENDING_EVENT] ?? -1;
    const pending = timeline.index ? (candidate > modeIndex ? hints[candidate] : undefined)
        : hints.slice(modeIndex + 1).filter(event => event.event_type === COHERENT_RED_PENDING_EVENT).at(-1);
    if (!pending) return null;
    if (!['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspectTaskEventFile(timelinePath, taskId).status))
        throw new Error('Coherent RED checkpoint timeline integrity failed.');
    const sha256 = pending.details?.artifact_sha256;
    if (typeof sha256 !== 'string' || !HASH.test(sha256)) throw new Error('Missing coherent RED checkpoint native binding.');
    const artifactPath = resolveDefaultReviewsPath(repoRoot, `${taskId}-coherent-red-checkpoint-${sha256}.json`);
    if (typeof pending.details?.artifact_path !== 'string' || path.resolve(pending.details.artifact_path) !== path.resolve(artifactPath))
        throw new Error('Coherent RED checkpoint path differs from its native binding.');
    const retained = readValidationFile(repoRoot, relativePath(repoRoot, artifactPath), MAXIMUM_CHECKPOINT_BYTES);
    if (retained.identity.sha256 !== sha256) throw new Error('Coherent RED checkpoint bytes changed.');
    const record = parseCoherentRedCheckpoint(retained.bytes, taskId);
    if (record.request.plannedChangedFiles || hints[modeIndex]?.details?.pending_coherent_scope) {
        const scope = readProtectedCoherentScope(repoRoot, taskId);
        if (scope?.revoked_by_reset || scope?.red?.artifact_sha256 !== sha256 || scope.red.artifact_path !== artifactPath
            || scope.admission.request_sha256 !== validationDigest(record.request))
            throw new Error('Coherent RED checkpoint requires its protected pending scope receipt.');
    }
    if (record.workspace_root !== fs.realpathSync(repoRoot)
        || artifactHash(repoRoot, record.task_mode_path) !== record.task_mode_sha256)
        throw new Error('Coherent RED checkpoint workspace or task mode changed.');
    for (const artifact of record.origin_artifacts) {
        if (!coherentOriginMatches(repoRoot, artifact))
            throw new Error('Coherent RED checkpoint command or output-filter binding changed.');
    }
    const completed = hints.slice(hints.indexOf(pending) + 1).filter(event =>
        event.event_type === 'COHERENT_CYCLE_RESTARTED' && event.details?.coherent_red_checkpoint_sha256 === sha256).at(-1);
    return { record, artifactPath, artifactSha256: sha256, timelinePath, timelineSha256: timeline.identity.sha256,
        current: hints.slice(modeIndex + 1), completed };
}

/**
 * Operator routing can use the signed classification even when its working-tree fingerprint is stale.
 * Gate execution and checkpoint completion still require the strict snapshot of readCoherentRedCheckpoint.
 */
export function readCoherentRedAuthorityContext(repoRoot: string, taskId: string):
    { preflight: Record<string, unknown>; implementationRecorded: boolean } | null {
    const retained = readRetainedCoherentRed(repoRoot, taskId);
    if (!retained || retained.completed) return null;
    const { record, current } = retained;
    let preflightPath: string;
    try { preflightPath = resolveCurrentNoOpPreflightPath(repoRoot, taskId); }
    catch (error) {
        if (error instanceof PreflightSupersededError) return null;
        throw error;
    }
    if (path.resolve(preflightPath) !== path.resolve(record.original_preflight_path)) return null;
    const classification = current.filter(event => event.event_type === 'PREFLIGHT_CLASSIFIED').at(-1);
    const file = readValidationFile(repoRoot, relativePath(repoRoot, preflightPath), MAXIMUM_BINDING_BYTES);
    if (file.identity.sha256 !== classification?.details?.output_sha256
        || artifactHash(repoRoot, retained.timelinePath) !== retained.timelineSha256) return null;
    const preflight = JSON.parse(file.bytes.toString('utf8')) as Record<string, unknown>;
    if (preflight.task_id !== taskId || !Array.isArray(preflight.changed_files) || preflight.changed_files.some(
        file => typeof file !== 'string' || !record.planned_changed_files.includes(file))) return null;
    return { preflight, implementationRecorded: current.some(event => event.event_type === 'IMPLEMENTATION_STARTED') };
}

/** The intact restart artifact of a completed checkpoint, or null once later work retired that completed state. */
function readCompletedRestartPath(repoRoot: string, taskId: string, retained: RetainedCoherentRed,
    completed: CheckpointHint): string | null {
    const { record } = retained;
    const completedArtifactPath = resolveDefaultReviewsPath(repoRoot, `${taskId}-coherent-cycle-restart.json`);
    if (path.resolve(String(completed.details?.restart_artifact_path)) !== path.resolve(completedArtifactPath)
        || artifactHash(repoRoot, completedArtifactPath) !== completed.details?.restart_artifact_sha256)
        throw new Error('Coherent RED recovery completion has no intact native artifact.');
    // Retiring completed state grants no execution readiness. Authenticate its artifacts and
    // the current classification before inspecting source drift; a new entry owns new validation.
    const preflightPath = resolveCurrentNoOpPreflightPath(repoRoot, taskId);
    const preflight = getPreflightContext(preflightPath, taskId);
    const preflightSha256 = artifactHash(repoRoot, preflightPath);
    const classification = retained.current.filter(event => event.event_type === 'PREFLIGHT_CLASSIFIED').at(-1);
    const binding = classification?.details?.intermediate_execution_preflight;
    if (!isPlainRecord(binding) || binding.schema_version !== 1
        || Object.keys(binding).sort().join(',') !== 'preflight_sha256,schema_version,semantic_sha256'
        || binding.preflight_sha256 !== preflightSha256
        || binding.semantic_sha256 !== getIntermediatePreflightSemanticSha256(preflight.preflight)
        || path.resolve(preflightPath) !== path.resolve(record.original_preflight_path))
        throw new Error('Completed coherent RED checkpoint requires an intact current native preflight binding.');
    const metrics = preflight.preflight.metrics as Record<string, unknown>;
    if (completed.details?.preflight_sha256 !== preflightSha256
        || classifiedContentFingerprint(repoRoot, String(preflight.detection_source), preflight.changed_files as string[])
            !== metrics.scope_content_sha256) {
        if (artifactHash(repoRoot, retained.timelinePath) !== retained.timelineSha256
            || artifactHash(repoRoot, preflightPath) !== preflightSha256
            || artifactHash(repoRoot, retained.artifactPath) !== retained.artifactSha256
            || artifactHash(repoRoot, completedArtifactPath) !== completed.details?.restart_artifact_sha256
            || artifactHash(repoRoot, record.task_mode_path) !== record.task_mode_sha256
            || record.origin_artifacts.some(artifact => !coherentOriginMatches(repoRoot, artifact)))
            throw new Error('Coherent RED recovery changed during completed checkpoint retirement.');
        return null;
    }
    return completedArtifactPath;
}

/** A pending transition grants neither RED, implementation, compile nor review acceptance. */
export function readCoherentRedCheckpoint(repoRoot: string, taskId: string): CoherentRedCheckpoint | null {
    const retained = readRetainedCoherentRed(repoRoot, taskId);
    if (!retained) return null;
    const { record, artifactPath, artifactSha256, completed } = retained;
    const completedArtifactPath = completed ? readCompletedRestartPath(repoRoot, taskId, retained, completed) : null;
    if (completed && !completedArtifactPath) return null;
    const snapshot = readImmutableValidationEventSnapshot(repoRoot, taskId);
    if (path.resolve(snapshot.preflight_path) !== path.resolve(record.original_preflight_path)
        || snapshot.changed_files.some(file => !record.planned_changed_files.includes(file)))
        throw new Error('Coherent RED checkpoint preflight or authorized scope changed.');
    if (snapshot.timeline_sha256 !== retained.timelineSha256
        || readImmutableValidationEventSnapshot(repoRoot, taskId).timeline_sha256 !== snapshot.timeline_sha256)
        throw new Error('Coherent RED recovery changed during checkpoint inspection.');
    return { record, artifactPath, artifactSha256, completedArtifactPath };
}

export function publishCoherentRedCheckpoint(input: {
    repoRoot: string; taskId: string; taskModePath: string; plannedChangedFiles: string[];
    options: RestartCoherentCycleCommandOptions; optionalSkillRebindDetails: Record<string, unknown>;
    validateCoherentScopeCheckpoint?: import('../../../../gate-runtime/timeline/task-events-io-types').AppendTaskEventOptions['validateBeforeCanonicalAppend'];
}): CoherentRedCheckpoint {
    const { repoRoot, taskId } = input;
    const snapshot = readValidationEventSnapshot(repoRoot, taskId);
    const request = normalizedCoherentRequest(repoRoot, input.options);
    const originArtifacts: CoherentRedCheckpointRecord['origin_artifacts'] = [];
    if (typeof request.commandsPath === 'string') originArtifacts.push({ kind: 'commands', path: request.commandsPath,
        sha256: artifactHash(repoRoot, request.commandsPath) });
    const outputFiltersPath = resolveOutputFiltersPath(repoRoot,
        typeof request.outputFiltersPath === 'string' ? request.outputFiltersPath : '');
    originArtifacts.push({ kind: 'output-filters', path: outputFiltersPath, sha256: outputFiltersHash(repoRoot, outputFiltersPath) });
    const record: CoherentRedCheckpointRecord = {
        schema_version: 1, task_id: taskId, workspace_root: fs.realpathSync(repoRoot),
        task_mode_path: path.resolve(input.taskModePath), task_mode_sha256: artifactHash(repoRoot, input.taskModePath),
        original_preflight_path: snapshot.preflight_path, original_preflight_sha256: snapshot.preflight_sha256,
        planned_changed_files: [...new Set(input.plannedChangedFiles)].sort(), request,
        origin_artifacts: originArtifacts, optional_skill_rebind_details: input.optionalSkillRebindDetails
    };
    const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
    if (bytes.length > MAXIMUM_CHECKPOINT_BYTES) throw new Error('Coherent RED checkpoint exceeds its byte bound.');
    const sha256 = validationDigest(bytes);
    const artifactPath = resolveDefaultReviewsPath(repoRoot, `${taskId}-coherent-red-checkpoint-${sha256}.json`);
    if (fs.existsSync(artifactPath)) {
        if (artifactHash(repoRoot, artifactPath) !== sha256) throw new Error('Immutable coherent RED checkpoint changed.');
    } else writeContainedFile(repoRoot, artifactPath, bytes);
    if (readValidationEventSnapshot(repoRoot, taskId).timeline_sha256 !== snapshot.timeline_sha256)
        throw new Error('Coherent recovery changed before pending publication.');
    appendMandatoryTaskEvent(resolveOrchestratorRoot(repoRoot), taskId, COHERENT_RED_PENDING_EVENT, 'INFO',
        'Coherent recovery awaits genuine current RED before implementation or compile.',
        { artifact_path: artifactPath, artifact_sha256: sha256 }, { actor: 'orchestrator',
            validateBeforeCanonicalAppend: input.validateCoherentScopeCheckpoint });
    return readCoherentRedCheckpoint(repoRoot, taskId)!;
}

export function assertCoherentRecoveryRequest(repoRoot: string, options: RestartCoherentCycleCommandOptions,
    checkpoint: CoherentRedCheckpoint): void {
    const request = normalizedCoherentRequest(repoRoot, options, !!checkpoint.record.request.plannedChangedFiles);
    if (validationDigest({ ...checkpoint.record.request, ...request })
        !== validationDigest(checkpoint.record.request))
        throw new Error('Coherent RED checkpoint cannot resume a changed recovery request.');
}
