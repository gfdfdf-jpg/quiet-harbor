import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { approveProjectValidationContract, readValidationFile, validationDigest } from '../../../core/project-validation-identity';
import { applyCompactSettingOptions } from '../../../core/compact/setting-definitions';
import { WORKFLOW_SETTING_DEFINITIONS } from '../../../reports/workflow-setting-metadata';
import { withWorkflowConfigTransaction } from './workflow-command-transaction';
import type { RecoverableFileTransaction } from '../../../core/recoverable-file-transaction';

import { isRecognizedBundleName } from '../../../core/constants';
import { resolveGardaCliPrefix } from '../../../core/garda-cli-prefix';
import { resolveNextStep } from '../../../gates/next-step/next-step';
import { buildNavigatorCommand } from '../../../gates/next-step/next-step-command-formatters';
import { selectNextStepRecommendedAction } from '../../../gates/next-step/next-step-recommended-action';
import {
    buildDefaultWorkflowConfig,
    hasMaterializedWorkflowConfigBaseline,
    normalizeOrchestratorWorkPolicyConfig
} from '../../../core/workflow-config';
import { validateWorkflowConfig } from '../../../schemas/config-artifacts';
import {
    cloneOrchestratorWorkPolicyConfig,
    normalizeWorkflowFileConfig,
    readWorkflowConfigState,
    resolveWorkflowRoots
} from './workflow-command-state';
import {
    buildWorkflowShowResult,
    formatTaskTestSelectionOutput,
    formatWorkflowSetSummaryOutput,
    formatWorkflowShowOutput
} from './workflow-command-rendering';
import {
    parseBooleanText,
    parseGardaSelfGuardMode,
    parseIntegerText,
    requireWorkflowSetOperatorConfirmation
} from './workflow-command-parsing';
import {
    bindCommittedWorkflowConfigAudit,
    normalizeOutputPath,
    normalizeWorkflowConfigMutationSource,
    refreshWorkflowProtectedManifest,
    resolveActualChangedFields,
    writeWorkflowConfig,
    writeWorkflowConfigAuditRecord,
    type WorkflowConfigAuditBinding
} from './workflow-command-mutation';
import {
    WORKFLOW_SET_DEFINITIONS,
    type ParsedOptionsRecord,
    type WorkflowCommandRoots,
    type WorkflowConfigState,
    type WorkflowFileConfigData,
    type WorkflowSetResult
} from './workflow-command-types';
import {
    applyReviewPolicySettings,
    applyTaskPermissionSettings,
    applyValidationCommandSettings,
    buildNextAutoBackup,
    buildNextProjectMemoryMaintenance,
    buildNextReviewCycleGuard,
    buildNextScopeBudgetGuard,
    resolveSectionSwitches
} from './workflow-command-set-sections';
import { buildNextOptionalQualityChecks, resolveOptionalQualityChecksChangedFields } from './workflow-command-optional-checks';
import { resolveOptionalSkillPolicyUpdate, type OptionalSkillPolicyUpdate } from './workflow-command-skill-policy';
import { publishTaskTestSelection, resolveTaskTestSelectionAuthority } from './workflow-command-task-test-selection';
import { readOutOfOrderTaskTestRefusal } from '../gate-flows/support/out-of-order-gate-guard';
import { assertValidTaskId } from '../../../gate-runtime/task-events';

function resolveProtectedManifestRefreshRoot(roots: ReturnType<typeof resolveWorkflowRoots>): string {
    return isRecognizedBundleName(path.basename(roots.bundleRoot))
        ? roots.targetRoot
        : roots.bundleRoot;
}

/** Integer values outside the range the UI settings offer are refused; the config validator keeps its own rules. */
function assertWorkflowSetIntegerRanges(options: ParsedOptionsRecord): void {
    const definitions: Record<string, { key: string }> = WORKFLOW_SET_DEFINITIONS;
    for (const setting of WORKFLOW_SETTING_DEFINITIONS) {
        const optionKey = definitions[setting.flag]?.key;
        const value = optionKey ? options[optionKey] : undefined;
        if (setting.value_type === 'integer' && typeof value === 'string') {
            parseIntegerText(value, setting.flag, setting.min ?? 0, setting.max);
        }
    }
}

/**
 * The command that goes on after the selection: `advance` before the reviews, `finish` once they passed. The navigator
 * decides it; for any other step, or when it cannot be read, its own command is the one to run.
 */
function readCommandAfterTestSelection(repoRoot: string, taskId: string): string {
    try {
        const next = resolveNextStep({ repoRoot, taskId });
        const recommended = selectNextStepRecommendedAction(next);
        return recommended?.kind === 'mechanical' || recommended?.kind === 'closeout' ? recommended.command : next.navigator_command;
    } catch {
        return buildNavigatorCommand(resolveGardaCliPrefix(repoRoot), taskId);
    }
}

export function handleSet(options: ParsedOptionsRecord): WorkflowSetResult {
    assertWorkflowSetIntegerRanges(options);
    const roots = resolveWorkflowRoots(options);
    const auditBindings: WorkflowConfigAuditBinding[] = [];
    // A task selection publishes only to its own timeline. It must not lock project settings for other tasks.
    const result = options.taskId !== undefined
        ? applyWorkflowSet(options, roots, null, auditBindings)
        : withWorkflowConfigTransaction(roots, resolveProtectedManifestRefreshRoot(roots), transaction =>
            applyWorkflowSet(options, roots, transaction, auditBindings));
    for (const binding of auditBindings) bindCommittedWorkflowConfigAudit(roots.bundleRoot, binding);
    if (options.json !== true && result.task_test_selection_command) {
        const taskId = String(options.taskId);
        console.log(formatTaskTestSelectionOutput(taskId, result, readCommandAfterTestSelection(roots.targetRoot, taskId)));
        return result;
    }
    console.log(formatWorkflowShowOutput(result, options.json === true));
    if (options.json !== true) console.log(formatWorkflowSetSummaryOutput(result));
    return result;
}

interface RequestedWorkflowSettings {
    config: WorkflowFileConfigData;
    fields: string[];
    skillPolicyUpdate: OptionalSkillPolicyUpdate | null;
}

interface WorkflowSetPlan {
    current: WorkflowFileConfigData;
    next: WorkflowFileConfigData;
    nextSerialized: string;
    /** The fields the operator's flags set, whether or not their value changes. */
    requestedFields: string[];
    /** The fields only the baseline migration changes. */
    automaticFields: string[];
    configChanged: boolean;
    configChangedFields: string[];
    /** Null unless the policy file is written. */
    skillPolicyUpdate: OptionalSkillPolicyUpdate | null;
}

const SKILL_POLICY_FIELDS = ['optional_skill_selection_policy.mode'];

function buildEditableWorkflowConfig(
    options: ParsedOptionsRecord,
    bundleRoot: string,
    state: WorkflowConfigState
): WorkflowFileConfigData {
    const preserveLegacyMissingReviewExecutionPolicy = !state.exists
        && hasMaterializedWorkflowConfigBaseline(bundleRoot)
        && typeof options.reviewExecutionPolicy !== 'string';
    const mutableBaseConfig = state.rawConfig
        ?? (preserveLegacyMissingReviewExecutionPolicy
            ? { full_suite_validation: state.config.full_suite_validation }
            : buildDefaultWorkflowConfig());
    return normalizeWorkflowFileConfig(JSON.parse(JSON.stringify(
        mutableBaseConfig
    )) as WorkflowFileConfigData);
}

/** Applies the flags in a fixed order: it decides which invalid value is reported and the order of the recorded fields. */
function applyRequestedWorkflowSettings(
    options: ParsedOptionsRecord,
    roots: WorkflowCommandRoots,
    state: WorkflowConfigState
): RequestedWorkflowSettings {
    const nextConfig = buildEditableWorkflowConfig(options, roots.bundleRoot, state);
    const changedFields: string[] = [];
    if (typeof options.projectValidationContract === 'string') {
        const declarationPath = path.resolve(roots.targetRoot, options.projectValidationContract);
        const relativePath = path.relative(roots.targetRoot, declarationPath).replace(/\\/gu, '/');
        const declaration = readValidationFile(roots.targetRoot, relativePath, 8 * 1024 * 1024);
        nextConfig.project_validation = approveProjectValidationContract(roots.targetRoot, JSON.parse(declaration.bytes.toString('utf8')));
        changedFields.push('project_validation');
    }
    const compactUpdate = applyCompactSettingOptions(nextConfig.compact, options, parseBooleanText);
    if (compactUpdate.changed.length) {
        nextConfig.compact = compactUpdate.config;
        changedFields.push(...compactUpdate.changed);
    }
    const switches = resolveSectionSwitches(options);
    if (typeof options.parentAuditEnabled === 'string') {
        nextConfig.parent_audit = { enabled: parseBooleanText(options.parentAuditEnabled, '--parent-audit-enabled') };
        changedFields.push('parent_audit.enabled');
    }
    applyValidationCommandSettings(nextConfig, options, switches.fullSuite, changedFields);
    applyReviewPolicySettings(nextConfig, options, switches.noDelegate, changedFields);
    nextConfig.scope_budget_guard = buildNextScopeBudgetGuard(
        nextConfig.scope_budget_guard, options, switches.scopeBudget, changedFields
    );
    nextConfig.review_cycle_guard = buildNextReviewCycleGuard(
        nextConfig.review_cycle_guard, options, switches.reviewCycle, switches.reviewCycleAutoSplit, changedFields
    );
    nextConfig.project_memory_maintenance = buildNextProjectMemoryMaintenance(
        nextConfig.project_memory_maintenance, options, switches.projectMemory, changedFields
    );
    applyTaskPermissionSettings(nextConfig, options, switches.taskReset, changedFields);
    nextConfig.auto_backup = buildNextAutoBackup(nextConfig.auto_backup, options, switches.autoBackup, changedFields);
    nextConfig.optional_quality_checks = buildNextOptionalQualityChecks({
        configured: nextConfig.optional_quality_checks,
        parsedConfig: state.parsedConfig,
        targetRoot: roots.targetRoot
    }, options, switches.optionalChecks, changedFields);
    const skillPolicyUpdate = resolveOptionalSkillPolicyUpdate(
        options.optionalSkillSelectionMode, roots.optionalSkillSelectionPolicyPath
    );
    const orchestratorWorkPolicy = cloneOrchestratorWorkPolicyConfig(
        normalizeOrchestratorWorkPolicyConfig(
            nextConfig.orchestrator_work_policy ?? buildDefaultWorkflowConfig().orchestrator_work_policy
        )
    );
    if (typeof options.gardaSelfGuard === 'string') {
        orchestratorWorkPolicy.mode = parseGardaSelfGuardMode(options.gardaSelfGuard);
        changedFields.push('orchestrator_work_policy.mode');
    }
    nextConfig.orchestrator_work_policy = orchestratorWorkPolicy;
    return { config: nextConfig, fields: changedFields, skillPolicyUpdate };
}

function planWorkflowSet(state: WorkflowConfigState, requested: RequestedWorkflowSettings): WorkflowSetPlan {
    const { fields, skillPolicyUpdate } = requested;
    const current = normalizeWorkflowFileConfig(validateWorkflowConfig(state.rawConfig ?? {
        compile_gate: state.config.compile_gate,
        full_suite_validation: state.config.full_suite_validation,
        review_delegation: state.config.review_delegation,
        scope_budget_guard: state.config.scope_budget_guard,
        review_cycle_guard: state.config.review_cycle_guard,
        project_memory_maintenance: state.config.project_memory_maintenance,
        task_reset: state.config.task_reset,
        auto_backup: state.config.auto_backup,
        optional_quality_checks: state.config.optional_quality_checks,
        orchestrator_work_policy: state.config.orchestrator_work_policy
    }) as WorkflowFileConfigData);
    const currentSerialized = JSON.stringify(current, null, 2) + '\n';
    const next = normalizeWorkflowFileConfig(validateWorkflowConfig(requested.config) as WorkflowFileConfigData);
    const nextSerialized = JSON.stringify(next, null, 2) + '\n';
    // The baseline migration is written and audited like any change but is never an operator-requested setting; a key
    // the operator also set stays theirs.
    const qualityChangedFields = resolveOptionalQualityChecksChangedFields(state.parsedConfig, next.optional_quality_checks);
    const automaticFields = qualityChangedFields.filter((field) => !fields.includes(field));
    if (fields.length === 0 && !skillPolicyUpdate && automaticFields.length === 0) {
        throw new Error(
            "Workflow setting flags are required for 'workflow set'. "
            + 'Use --compile-gate-command, --task-tests on|off, --task-test-command, --task-test-timeout-ms, '
            + '--task-test-timeout-blocker, --task-test-timeout-retry-count, '
            + '--task-test-green-summary-max-lines, --task-test-red-failure-chunk-lines, '
            + '--task-test-out-of-scope-failure-policy, --task-test-placement, --review-execution-policy, '
            + '--no-delegate or --review-delegation-no-delegate, '
            + '--scope-budget-* flags, --review-cycle-* flags, --project-memory-* flags, '
            + '--task-reset-enabled, --auto-backup-* flags, --optional-checks-enabled, '
            + '--optional-checks-review-failure-cadence-interval, '
            + '--optional-check-rule-* flags, --optional-skill-selection-mode, '
            + 'their short on/off aliases, or --garda-self-guard.'
        );
    }
    const configChanged = (fields.length > 0 && (!state.exists || nextSerialized !== currentSerialized))
        || qualityChangedFields.length > 0;
    return {
        current,
        next,
        nextSerialized,
        requestedFields: [...fields, ...(skillPolicyUpdate ? SKILL_POLICY_FIELDS : [])],
        automaticFields,
        configChanged,
        configChangedFields: configChanged
            ? [...new Set([...resolveActualChangedFields(state.parsedConfig ? fields.filter((field) =>
                !field.startsWith('optional_quality_checks.')) : fields, current, next, state.exists),
            ...qualityChangedFields])]
            : [],
        skillPolicyUpdate: skillPolicyUpdate?.changed ? skillPolicyUpdate : null
    };
}

/** The selector writes only its own audit, never the config, so the automatic migration is not part of its request. */
function recordTaskTestSelection(
    options: ParsedOptionsRecord,
    roots: WorkflowCommandRoots,
    state: WorkflowConfigState,
    { current, next, requestedFields }: WorkflowSetPlan
): WorkflowSetResult | null {
    // Only this selector command refuses a replay in an intact review cycle; navigation and rendering never load the guard.
    if (typeof options.taskId === 'string' && ['taskTestSelectionReason', 'focusedRequiredTestPath', 'taskTestPlan'].some(key => options[key] !== undefined)) {
        const refusal = readOutOfOrderTaskTestRefusal(fs.realpathSync.native(roots.targetRoot), assertValidTaskId(options.taskId), 'task-test-selection');
        if (refusal) throw new Error(`Task-scoped test selection rejected: ${refusal.refusal}`);
    }
    const taskTestSelection = resolveTaskTestSelectionAuthority(options, roots, current, next, requestedFields);
    if (!taskTestSelection) return null;
    if (taskTestSelection.require_operator_confirmation) {
        requireWorkflowSetOperatorConfirmation(options);
        taskTestSelection.operator_confirmed_at_utc = String(options.operatorConfirmedAtUtc).trim();
    }
    const auditPath = publishTaskTestSelection(roots, taskTestSelection, () => {
        const latest = readWorkflowConfigState(roots.configPath, roots.bundleRoot);
        if (latest.exists !== state.exists || !isDeepStrictEqual(latest.rawConfig, state.rawConfig))
            throw new Error('Workflow settings changed while selecting task tests. Repeat the selection.');
    });
    return {
        ...buildWorkflowShowResult(roots, {
            rawConfig: current, config: current, exists: state.exists,
            missingReviewExecutionPolicyMode: null
        }),
        action: 'set', status: 'CHANGED', changed: true,
        requested_fields: requestedFields, changed_fields: ['task_test_selection.command'], noop_fields: [], automatic_fields: [],
        audit_path: normalizeOutputPath(auditPath), protected_manifest_path: null,
        task_test_selection_command: taskTestSelection.command,
        task_test_selection_files: taskTestSelection.targets.map(target => target.path)
    };
}

/** Writes the changed files with their audit records, or only the audit of a permission the operator confirms again. */
function publishWorkflowSet(
    options: ParsedOptionsRecord,
    roots: WorkflowCommandRoots,
    configExists: boolean,
    plan: WorkflowSetPlan,
    transaction: RecoverableFileTransaction,
    auditBindings: WorkflowConfigAuditBinding[]
): { auditPath: string | null; protectedManifestPath: string | null } {
    const { next, requestedFields, configChanged, skillPolicyUpdate } = plan;
    // A requested local-commit permission or validation contract is recorded even when its value stays the same.
    const alwaysRecordedFields = ['local_commit.enabled', 'project_validation'].filter((field) => requestedFields.includes(field));
    const auditWriteOptions = {
        ...(requestedFields.includes('project_validation')
            ? { projectValidationAdmissionSha256: validationDigest(next.project_validation) } : {}),
        transaction,
        mutationSource: normalizeWorkflowConfigMutationSource(options.mutationSource),
        targetRoot: roots.targetRoot,
        onAuditWritten: (binding: WorkflowConfigAuditBinding) => auditBindings.push(binding)
    };
    let auditPath: string | null = null;
    if (configChanged || skillPolicyUpdate) {
        // Confirmation-free only when the write is the hardening alone: an automatic baseline migration in the same
        // write changes the quality rules, which only the operator confirms.
        const safeSelfGuardHardening = plan.automaticFields.length === 0
            && requestedFields.length === 1
            && requestedFields[0] === 'orchestrator_work_policy.mode'
            && next.orchestrator_work_policy?.mode === 'deny_agent_entry';
        if (!safeSelfGuardHardening) {
            requireWorkflowSetOperatorConfirmation(options);
        }
        if (configChanged || alwaysRecordedFields.length > 0) {
            const currentFileText = configExists ? fs.readFileSync(roots.configPath, 'utf8') : '';
            if (configChanged) writeWorkflowConfig(roots.configPath, next, transaction);
            auditPath = writeWorkflowConfigAuditRecord(
                roots.bundleRoot,
                roots.configPath,
                [...new Set([...plan.configChangedFields, ...alwaysRecordedFields])],
                currentFileText,
                configChanged ? plan.nextSerialized : currentFileText,
                { ...auditWriteOptions, automaticFields: configChanged ? plan.automaticFields : [] }
            );
        }
        if (skillPolicyUpdate) {
            transaction.write(roots.optionalSkillSelectionPolicyPath, skillPolicyUpdate.nextSerialized);
            auditPath = writeWorkflowConfigAuditRecord(
                roots.bundleRoot,
                roots.optionalSkillSelectionPolicyPath,
                SKILL_POLICY_FIELDS,
                skillPolicyUpdate.currentSerialized ?? '',
                skillPolicyUpdate.nextSerialized,
                auditWriteOptions
            );
        }
    } else {
        const taskResetAuditRepairRequested = requestedFields.includes('task_reset.enabled')
            && next.task_reset?.enabled === true
            && String(options.operatorConfirmed || '').trim() === 'yes';
        const recordedFields = [...(taskResetAuditRepairRequested ? ['task_reset.enabled'] : []), ...alwaysRecordedFields];
        if (recordedFields.length === 0) return { auditPath: null, protectedManifestPath: null };
        requireWorkflowSetOperatorConfirmation(options);
        const currentFileText = fs.readFileSync(roots.configPath, 'utf8');
        auditPath = writeWorkflowConfigAuditRecord(
            roots.bundleRoot,
            roots.configPath,
            recordedFields,
            currentFileText,
            currentFileText,
            auditWriteOptions
        );
    }
    return {
        auditPath,
        protectedManifestPath: refreshWorkflowProtectedManifest(resolveProtectedManifestRefreshRoot(roots), transaction)
    };
}

function applyWorkflowSet(
    options: ParsedOptionsRecord,
    roots: WorkflowCommandRoots,
    transaction: RecoverableFileTransaction | null,
    auditBindings: WorkflowConfigAuditBinding[]
): WorkflowSetResult {
    const state = readWorkflowConfigState(roots.configPath, roots.bundleRoot);
    const plan = planWorkflowSet(state, applyRequestedWorkflowSettings(options, roots, state));
    const { next, requestedFields, configChanged, skillPolicyUpdate } = plan;
    const selectionResult = recordTaskTestSelection(options, roots, state, plan);
    if (selectionResult) return selectionResult;
    if (!transaction) throw new Error('A project setting requires the workflow configuration transaction.');

    const { auditPath, protectedManifestPath } = publishWorkflowSet(
        options, roots, state.exists, plan, transaction, auditBindings
    );
    const changed = configChanged || skillPolicyUpdate !== null;
    const changedFields = [...plan.configChangedFields, ...(skillPolicyUpdate ? SKILL_POLICY_FIELDS : [])];
    return {
        ...buildWorkflowShowResult(roots, {
            rawConfig: next,
            config: next,
            exists: state.exists || configChanged,
            missingReviewExecutionPolicyMode: null
        }),
        action: 'set',
        status: changed ? 'CHANGED' : 'NO_CHANGE',
        changed,
        requested_fields: requestedFields,
        changed_fields: changedFields,
        noop_fields: requestedFields.filter((field) => !changedFields.includes(field)),
        automatic_fields: plan.automaticFields,
        audit_path: auditPath ? normalizeOutputPath(auditPath) : null,
        protected_manifest_path: protectedManifestPath ? normalizeOutputPath(protectedManifestPath) : null
    };
}
