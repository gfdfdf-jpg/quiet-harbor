import * as path from 'node:path';

import { declaredFileRole, normalizeFileRoleBindings } from '../../core/file-role-bindings';
import { intermediateInvocationIdentity, intermediateSourcePathKey, type IntermediateSelectionBinding } from '../../core/intermediate-selected-cases';
import { validationDigest } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { genericBoundCommandTargets, type TaskValidationPlan } from '../../core/task-validation-plan';
import type { TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import type { CommandArtifact, RecordedCommandRun } from './bound-intermediate-record';
import type { ValidationEventSnapshot } from './focused-intermediate-window';
import type { PolicyValidationCarry } from './policy-validation-carry';

type SnapshotEvent = ValidationEventSnapshot['events'][number];
type FileRoles = ReturnType<typeof normalizeFileRoleBindings>;

export interface OriginalRedExecution {
    /** Production sources RED captured; the implementation is expected to change them. */
    productionInputs: ReadonlySet<string>;
    /** Test targets of the original task selection, when that selection declared this command. */
    testPaths: string[] | undefined;
}

/**
 * The native task selection distinguishes tests/support from other command inputs.
 * Its original declaration remains authoritative for RED even after a new selection
 * binds GREEN to the implementation bytes. No extension registration is needed.
 */
function readOriginalTaskPlan(options: {
    repoRoot: string; taskId: string; command: string; testScopeSha256: unknown;
    cycle: readonly SnapshotEvent[]; start: SnapshotEvent;
}): TaskValidationPlan | undefined {
    const declared = options.cycle.filter(event => event.event_type === 'TASK_TEST_SELECTION_RECORDED'
        && Number(event.integrity?.task_sequence) < Number(options.start.integrity?.task_sequence)).at(-1);
    const authority = declared?.details?.task_test_selection_authority;
    if ((declared as Record<string, unknown> | undefined)?.outcome !== 'PASS'
        || (declared as Record<string, unknown>).actor !== 'task-selection-command'
        || !isPlainRecord(authority) || authority.origin !== 'task_scoped_test_selection'
        || authority.task_id !== options.taskId
        || path.resolve(String(authority.workspace_root)) !== path.resolve(options.repoRoot)
        || !isPlainRecord(authority.preflight_scope)
        || authority.preflight_scope.scope_content_sha256 !== options.testScopeSha256
        || !isPlainRecord(authority.validation_plan)) return undefined;
    const retained = authority.validation_plan as unknown as TaskValidationPlan;
    const invocation = intermediateInvocationIdentity(options.command);
    return retained.schema_version === 1 && Array.isArray(retained.targets) && Array.isArray(retained.support)
        && Array.isArray(retained.inputs) && retained.descriptor?.invocations.some(item => validationDigest([item]) === invocation)
        ? retained : undefined;
}

function readOriginalFileRoles(classified: SnapshotEvent | undefined): FileRoles {
    const originalProfile = classified?.details?.profile_policy_snapshot;
    const profile = isPlainRecord(originalProfile) ? originalProfile : {};
    const policy = isPlainRecord(profile.review_trigger_policy) ? profile.review_trigger_policy : {};
    return normalizeFileRoleBindings(policy.file_roles);
}

function selectProductionInputs(selection: IntermediateSelectionBinding, roles: FileRoles,
    plan: TaskValidationPlan | undefined, changedFiles: readonly string[]): Set<string> {
    const immutableInputs = new Set([...selection.before.cases.map(claim => claim.source),
        ...plan?.targets.map(target => target.path) ?? [], ...plan?.support.map(input => input.path) ?? []]
        .map(intermediateSourcePathKey));
    const taskInputs = new Map(plan?.inputs.map(input => [intermediateSourcePathKey(input.path), input.sha256]));
    const productionInputs = new Set<string>();
    for (const source of selection.before.sources) {
        const key = intermediateSourcePathKey(source.path);
        if (changedFiles.some(file => intermediateSourcePathKey(file) === key)
            && !immutableInputs.has(key) && declaredFileRole(source.path, roles) !== 'test'
            && (declaredFileRole(source.path, roles) === 'source' || taskInputs.get(key) === source.sha256))
            productionInputs.add(key);
    }
    return productionInputs;
}

/**
 * RED predates the implementation preflight. Authenticate its original native facts,
 * while the caller checks that each selected test source is still unchanged.
 */
export function authenticateOriginalRedExecution(options: {
    repoRoot: string; taskId: string; event: TaskAuditEvent; expectedScope: string | undefined; carry: PolicyValidationCarry | undefined;
}, run: RecordedCommandRun, { record, binding }: CommandArtifact, selection: IntermediateSelectionBinding,
current: ValidationEventSnapshot): OriginalRedExecution {
    const { carry, repoRoot } = options;
    const cycle = carry ? current.events.filter(event => Number(event.integrity?.task_sequence) > carry.source_mode_sequence)
        : current.events.slice(current.events.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED') + 1);
    const native = cycle.find(event => validationDigest(event) === validationDigest(options.event));
    const starts = cycle.filter(event => event.event_type === 'INTERMEDIATE_COMMAND_STARTED'
        && event.details?.execution_id === record.execution_id);
    const start = starts[0];
    const classified = cycle.filter(event => event.event_type === 'PREFLIGHT_CLASSIFIED'
        && Number(event.integrity?.task_sequence) < Number(start?.integrity?.task_sequence)).at(-1);
    if (!native || starts.length !== 1 || Number(start.integrity?.task_sequence) >= run.taskSequence
        || start.details?.preflight_sha256 !== binding.preflightSha256
        || classified?.details?.output_sha256 !== binding.preflightSha256
        || path.resolve(repoRoot, String(classified.details.output_path ?? '')) !== path.resolve(repoRoot, binding.preflightPath)
        || start.details?.command !== run.command || start.details?.artifact_path !== run.artifactPathText
        || validationDigest(start.details?.selected_case_selection) !== validationDigest(selection.before)
        || record.test_scope_sha256 !== run.details.test_scope_sha256
        || record.test_scope_sha256 !== classified?.details?.scope_content_sha256
        || options.expectedScope !== record.test_scope_sha256)
        throw new Error('Expected-red execution lacks its authenticated original classification and start.');
    const roles = readOriginalFileRoles(classified);
    const plan = readOriginalTaskPlan({ repoRoot, taskId: options.taskId, command: run.command,
        testScopeSha256: record.test_scope_sha256, cycle, start });
    return {
        productionInputs: selectProductionInputs(selection, roles, plan, current.changed_files),
        testPaths: plan && genericBoundCommandTargets(run.command, selection, plan.targets.map(target => target.path))
    };
}
