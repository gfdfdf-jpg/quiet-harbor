import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readDeclaredTestRoleRefresh } from '../../../../core/declared-test-role-refresh';
import { isPlainRecord } from '../../../../core/records';
import type { RawOutputRetentionEvidence } from '../../../../gate-runtime/output-log-retention';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../../../gate-runtime/task-events';
import { gitBuildInputFingerprint } from '../../../../gates/workspace/workspace-snapshot-fingerprint';
import type { WorkspaceSnapshot } from '../../../../gates/workspace/workspace-snapshot-cache';
import type { CompileCommandSelection } from './compile-flow-command-selection';
import type { CompileOutputFacts } from './compile-flow-output';

/** The compile run a pass stands on when nothing was executed for it again. */
export interface CompileCarryOrigin {
    preflight_sha256: string;
    scope_content_sha256: string;
    compiled_at_utc: string;
    duration_ms: number;
    event_sha256: string;
}

export interface CarriedCompilePass {
    origin: CompileCarryOrigin;
    verifiedInputs?: string;
    /** What the original run recorded about its process and output. */
    execution: Record<string, unknown>;
    output: CompileOutputFacts;
}

const EXECUTION_FIELDS = ['compile_generated_protected_artifacts', 'command_kind', 'command_filter_strategy', 'command_profile_label',
    'selected_output_profile', 'selected_budget_tier', 'selected_command_index', 'selected_invocation_index',
    'selected_invocation_executable', 'invocation_executions', 'compile_output_lines', 'compile_output_warning_lines',
    'compile_output_error_lines', 'compile_output_path', 'compile_output_retention', 'command_policy_audits', 'command_policy_warning_count'] as const;

function readOrigin(event: Readonly<Record<string, unknown>>, details: Record<string, unknown>): CompileCarryOrigin | null {
    if (isPlainRecord(details.carried_from)) return details.carried_from as unknown as CompileCarryOrigin;
    const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
    return typeof details.timestamp_utc === 'string' && typeof details.duration_ms === 'number'
        && typeof integrity.event_sha256 === 'string'
        ? { preflight_sha256: String(details.preflight_hash_sha256), scope_content_sha256: String(details.scope_content_sha256),
            compiled_at_utc: details.timestamp_utc, duration_ms: details.duration_ms, event_sha256: integrity.event_sha256 }
        : null;
}

function readOutputFacts(details: Record<string, unknown>): CompileOutputFacts | null {
    const { compile_output_error_lines: errorCount, compile_output_warning_lines: warningCount,
        compile_output_path: outputPath, compile_output_retention: retention } = details;
    return typeof errorCount === 'number' && typeof warningCount === 'number' && isPlainRecord(retention)
        ? { errorCount, warningCount, outputPath: typeof outputPath === 'string' ? outputPath : null,
            retention: retention as unknown as RawOutputRetentionEvidence } : null;
}

/** Bind scope-only refreshes to the same HEAD, index and tracked/untracked source bytes. */
export function compileInputFingerprint(repoRoot: string, workspace: WorkspaceSnapshot): string | undefined {
    if (workspace.detection_source !== 'explicit_changed_files' || workspace.use_staged || !workspace.changed_files.length) return;
    try {
        return gitBuildInputFingerprint(repoRoot);
    } catch { return undefined; }
}

export function onlyAuthorizationChanged(details: Record<string, unknown>, workspace: WorkspaceSnapshot, fingerprint?: string, upgraded = false): boolean {
    return !!fingerprint && details.compile_inputs_sha256 === fingerprint && workspace.detection_source === 'explicit_changed_files'
        && !workspace.use_staged && details.scope_use_staged === false && details.scope_detection_source === workspace.detection_source
        && details.scope_include_untracked === !!workspace.include_untracked && !!workspace.changed_files_sha256
        && details.scope_changed_files_sha256 === workspace.changed_files_sha256 && !!workspace.authorized_files_sha256
        && typeof details.scope_authorized_files_sha256 === 'string' && (upgraded || details.scope_authorized_files_sha256 !== workspace.authorized_files_sha256)
        && !!workspace.scope_content_sha256 && details.scope_content_sha256 === workspace.scope_content_sha256;
}

/** Rebind only a role refresh or a change to the authorized list with unchanged build inputs. */
export function readCarriedCompilePass(orchestratorRoot: string, taskId: string, preflight: unknown,
    selection: CompileCommandSelection, workspace: WorkspaceSnapshot,
    fingerprint?: string, currentStart?: number | null): CarriedCompilePass | null {
    const refresh = readDeclaredTestRoleRefresh(preflight);
    if ((!refresh && !fingerprint) || selection.commands.length === 0) return null;
    let latest: Readonly<Record<string, unknown>> | null = null;
    let modeHash: unknown;
    let upgraded = false;
    let launch: unknown;
    const inspection = inspectTaskEventFile(path.join(orchestratorRoot, 'runtime', 'task-events', taskId + '.jsonl'), taskId, {
        onIntegrityEvent: event => {
            const data = isPlainRecord(event.details) ? event.details : {};
            if (event.event_type === 'TASK_MODE_ENTERED') {
                if (!modeHash || event.actor !== 'gate' || event.outcome !== 'PASS' || data.scope_upgrade_from_sha256 !== modeHash)
                    latest = null;
                upgraded = !!latest;
                modeHash = data.artifact_sha256;
                launch = undefined;
            } else if (event.event_type === 'TASK_RESET' || event.event_type === 'TASK_DISCARDED') {
                latest = modeHash = launch = null;
            } else if (event.event_type === 'IMPLEMENTATION_STARTED') {
                const sequence = isPlainRecord(event.integrity) ? event.integrity.task_sequence : null;
                if (currentStart && currentStart === sequence) return;
                latest = null;
                launch = sequence;
            } else if (event.event_type === 'COMPILE_GATE_FAILED' || event.event_type === 'COMPILE_GATE_PASSED') {
                upgraded = false;
                latest = launch && launch === data.compile_start_task_sequence ? event : null;
                launch = undefined;
            }
        }
    });
    const event = latest as Readonly<Record<string, unknown>> | null;
    const details = isPlainRecord(event?.details) ? event.details : null;
    if (!isAuthenticatedTaskHistoryStatus(inspection.status) || !event || !details
        || event.event_type !== 'COMPILE_GATE_PASSED' || event.actor !== 'gate' || event.outcome !== 'PASS'
        || !isDeepStrictEqual(details.compile_commands, selection.commands)
        || !workspace.scope_content_sha256 || details.scope_content_sha256 !== workspace.scope_content_sha256
    ) return null;
    const roleRefresh = refresh && details.preflight_hash_sha256 === refresh.source_preflight_sha256
        && details.scope_sha256 === workspace.scope_sha256 && details.scope_authorized_files_sha256 === workspace.authorized_files_sha256;
    if (!roleRefresh && !onlyAuthorizationChanged(details, workspace, fingerprint, upgraded)) return null;
    const origin = readOrigin(event, details);
    const output = readOutputFacts(details);
    return origin && output ? { origin, output, verifiedInputs: fingerprint === details.compile_inputs_sha256 ? fingerprint : undefined,
        execution: Object.fromEntries(EXECUTION_FIELDS.filter(field => field in details)
        .map(field => [field, details[field]])) } : null;
}
