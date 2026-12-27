import * as path from 'node:path';

import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { REVIEW_CONTRACTS } from '../required-reviews/required-reviews-check';
import { selectRulePackFiles } from '../review-context/review-context-token-economy';
import { selectTaskEntryRulePackFileNames } from '../rule-pack/rule-pack-selection';
import { resolveSplitCheckpointTaskScope } from '../split-required/split-checkpoint-scope';
import { normalizeWorkspaceRelativePath } from '../workspace/dirty-worktree-protection';
import type { NextStepCommand } from './next-step';
import {
    attachNextStepCommandExecution,
    type NextStepBuildReviewContextArguments,
    type NextStepClassifyChangeArguments,
    type NextStepPreflightGateArguments,
    type NextStepRequiredReviewsCheckArguments,
    type NextStepRulePackBindArguments
} from './next-step-command-execution';
import {
    buildBundleRelativePath,
    buildGatePathCommandParts,
    quoteCommandValue,
    toRepoDisplayPath
} from './next-step-command-formatters';
import { expandDirectoryPlaceholdersForCommand, readCurrentStagedChangedFiles } from './next-step-command-workspace-files';
import { getPreflightChangedFiles } from './next-step-doc-closeout-readiness';
import { buildTaskModePathCommandParts, resolveTaskModePathCommandValue } from './next-step-review-command-builders';
import { getStringField } from './next-step-task-mode-entry-commands';
import {
    getTaskModeClassifyChangedFiles,
    getTaskModeDirtyWorkspaceBaselineChangedFiles,
    getTaskModePlannedChangedFiles,
    readForeignEntryFiles
} from './next-step-task-mode-scope-files';
import type { TaskQueueEntry } from './next-step-task-queue';

export { readCurrentStagedChangedFiles, withNextStepCommandWorkspaceReadSnapshot } from './next-step-command-workspace-files';
export { buildQualityChecklistInvocation } from './next-step-quality-checklist-command';
export {
    buildEnterTaskModeCommand,
    buildFreshEnterTaskModeArguments,
    buildOrchestratorWorkRestartCommand,
    buildReviewPolicyAdoptionCommand,
    buildTaskRepairScopeHint,
    getStringField,
    quoteProviderForCommand
} from './next-step-task-mode-entry-commands';
export {
    getTaskModeDirtyWorkspaceBaselineChangedFiles,
    getTaskModeDirtyWorkspaceBaselineCommandChangedFiles,
    getTaskModeDirtyWorkspaceBaselineFileHashes,
    getTaskModePlannedChangedFiles
} from './next-step-task-mode-scope-files';

export interface AuthenticatedSplitCheckpointCommandScope {
    detectionSource: string;
    changedFiles: string[];
    violation: string | null;
}

export function getPreflightRefreshChangedFiles(
    repoRoot: string,
    taskMode: Record<string, unknown> | null,
    preflight: Record<string, unknown> | null
): string[] {
    const plannedChangedFiles = taskMode?.workflow_config_work === true
        ? [...new Set([
            ...getTaskModePlannedChangedFiles(taskMode),
            ...getTaskModeDirtyWorkspaceBaselineChangedFiles(repoRoot, taskMode)
        ])].sort()
        : getTaskModePlannedChangedFiles(taskMode).length > 0
            ? getTaskModePlannedChangedFiles(taskMode)
            : getTaskModeDirtyWorkspaceBaselineChangedFiles(repoRoot, taskMode);
    const detectionSource = String(preflight?.detection_source || '').trim().toLowerCase();
    const explicitPreflightChangedFiles = detectionSource === 'explicit_changed_files'
        ? getPreflightChangedFiles(preflight)
        : [];
    if (plannedChangedFiles.length > 0 || explicitPreflightChangedFiles.length > 0) {
        return [...new Set([
            ...plannedChangedFiles,
            ...explicitPreflightChangedFiles
        ])].sort();
    }
    if (detectionSource === 'explicit_changed_files') {
        return getPreflightChangedFiles(preflight);
    }
    return [];
}

export function resolveAuthenticatedSplitCheckpointCommandScope(
    repoRoot: string,
    taskId: string,
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>
): AuthenticatedSplitCheckpointCommandScope | null {
    const resolution = resolveSplitCheckpointTaskScope(repoRoot, taskId, taskQueueEntries);
    if (resolution.scope) {
        return {
            detectionSource: resolution.scope.detection_source,
            changedFiles: [...resolution.scope.changed_files],
            violation: null
        };
    }
    if (resolution.violation) {
        return {
            detectionSource: '',
            changedFiles: [],
            violation: resolution.violation
        };
    }
    return null;
}

export interface ClassifyChangeCommandParams {
    repoRoot: string;
    cliPrefix: string;
    taskId: string;
    taskMode: Record<string, unknown> | null;
    taskModePath: string | null;
    preflightCommandPath: string;
    rulePackCommandPath?: string | null;
    includePlannedScope: boolean;
    changedFiles?: string[];
    detectionSource?: string | null;
    taskIntent?: string | null;
    /** The agent has to add files that only it knows, so the command has no typed arguments. */
    agentNamesFiles?: boolean;
}

const MISSING_TASK_INTENT_PLACEHOLDER = '<task summary>';

/** The rendered command and the same values as typed arguments; a placeholder yields no arguments. */
export function buildClassifyChangeInvocation(params: ClassifyChangeCommandParams): {
    command: string;
    arguments: NextStepClassifyChangeArguments | null;
} {
    const taskIntent = String(params.taskIntent || '').trim()
        || getStringField(params.taskMode, 'task_summary', MISSING_TASK_INTENT_PLACEHOLDER);
    const changedFiles = params.changedFiles || (params.includePlannedScope
        ? getTaskModeClassifyChangedFiles(params.repoRoot, params.taskMode)
        : []);
    const expandedChangedFiles = expandDirectoryPlaceholdersForCommand(params.repoRoot, changedFiles,
        readForeignEntryFiles(params.repoRoot, params.taskMode));
    const detectionSource = String(params.detectionSource || '').trim();
    const useStaged = !params.agentNamesFiles && expandedChangedFiles.length === 0 && readCurrentStagedChangedFiles(params.repoRoot).length > 0;
    const taskModePath = resolvePreflightTaskModePathCommandValue(params.repoRoot, params.taskId, params.taskModePath,
        params.preflightCommandPath);
    const parts = [
        `${params.cliPrefix} gate classify-change`,
        `--task-id ${quoteCommandValue(params.taskId)}`,
        `--task-intent ${quoteCommandValue(taskIntent)}`
    ];
    if (detectionSource) {
        parts.push(`--detection-source ${quoteCommandValue(detectionSource)}`);
    }
    for (const changedFile of expandedChangedFiles) {
        parts.push(`--changed-file ${quoteCommandValue(changedFile)}`);
    }
    if (params.agentNamesFiles) {
        parts.push('--changed-file "<task-owned-file>"');
    }
    if (useStaged) {
        parts.push('--use-staged');
    }
    parts.push(...buildGatePathCommandParts({
        task_mode_path: taskModePath,
        rule_pack_path: params.rulePackCommandPath,
        output_path: params.preflightCommandPath
    }));
    parts.push('--repo-root "."');
    return {
        command: parts.join(' '),
        arguments: params.agentNamesFiles || taskIntent === MISSING_TASK_INTENT_PLACEHOLDER ? null : {
            task_id: params.taskId,
            task_intent: taskIntent,
            changed_files: expandedChangedFiles,
            detection_source: detectionSource || null,
            use_staged: useStaged,
            task_mode_path: taskModePath,
            ...(params.rulePackCommandPath ? { rule_pack_path: params.rulePackCommandPath } : {}),
            output_path: params.preflightCommandPath
        }
    };
}

export function getEffectiveDepthForPostPreflightRules(
    preflight: Record<string, unknown> | null,
    taskMode: Record<string, unknown> | null
): number {
    const riskAwareDepth = isPlainRecord(preflight?.risk_aware_depth) ? preflight.risk_aware_depth : null;
    const preflightDepth = typeof riskAwareDepth?.effective_depth === 'number'
        ? riskAwareDepth.effective_depth
        : Number(riskAwareDepth?.effective_depth);
    if (Number.isInteger(preflightDepth) && preflightDepth >= 1) {
        return preflightDepth;
    }
    const taskModeDepth = typeof taskMode?.effective_depth === 'number'
        ? taskMode.effective_depth
        : Number(taskMode?.effective_depth);
    if (Number.isInteger(taskModeDepth) && taskModeDepth >= 1) {
        return taskModeDepth;
    }
    return 2;
}

export function getPostPreflightRuleFileNames(
    preflight: Record<string, unknown> | null,
    taskMode: Record<string, unknown> | null
): string[] {
    const requiredReviews = isPlainRecord(preflight?.required_reviews) ? preflight.required_reviews : {};
    const effectiveDepth = getEffectiveDepthForPostPreflightRules(preflight, taskMode);
    const fileNames = new Set<string>(selectTaskEntryRulePackFileNames({ effectiveDepth }));
    for (const [reviewType, required] of Object.entries(requiredReviews)) {
        countNextStepWork('visit:next-step-lifecycle-command-builders:event:636');
        if (required !== true) {
            continue;
        }
        for (const fileName of selectRulePackFiles(reviewType, effectiveDepth)) {
            fileNames.add(fileName);
        }
    }
    return [...fileNames].sort();
}

/**
 * The task-mode flag of a rule-pack command. Outside the default reviews root the rule-pack gates would look for the
 * task-mode artifact beside the preflight, so the path the navigator read is named even when it is the default one.
 */
function buildRulePackTaskModePathParts(repoRoot: string, taskId: string, taskModePath: string | null,
    rulePackCommandPath: string | null): string[] {
    return rulePackCommandPath && taskModePath
        ? buildGatePathCommandParts({ task_mode_path: toRepoDisplayPath(repoRoot, taskModePath) })
        : buildTaskModePathCommandParts(repoRoot, taskId, taskModePath);
}

export function buildPostPreflightRulePackCommandForFiles(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    ruleFileNames: string[],
    taskModePath: string | null,
    preflightCommandPath = buildBundleRelativePath(repoRoot, `runtime/reviews/${taskId}-preflight.json`),
    rulePackCommandPath: string | null = null
): string {
    // The reload targets the preflight and rule pack the navigator evaluated, so following it never reloads others.
    return [
        `${cliPrefix} gate load-rule-pack`,
        `--task-id "${taskId}"`,
        '--stage "POST_PREFLIGHT"',
        ...buildGatePathCommandParts({ preflight_path: preflightCommandPath, artifact_path: rulePackCommandPath }),
        ...buildRulePackTaskModePathParts(repoRoot, taskId, taskModePath, rulePackCommandPath),
        ...ruleFileNames.map((fileName) => (
            `--loaded-rule-file "${buildBundleRelativePath(repoRoot, `live/docs/agent-rules/${fileName}`)}"`
        )),
        '--repo-root "."'
    ].join(' ');
}

/** Typed arguments of a gate bound to the current preflight, from the same values its command renders. */
function buildPreflightGateArguments(
    repoRoot: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    rulePackCommandPath?: string | null
): NextStepPreflightGateArguments {
    return {
        task_id: taskId,
        preflight_path: preflightCommandPath,
        task_mode_path: resolvePreflightTaskModePathCommandValue(repoRoot, taskId, taskModePath, preflightCommandPath),
        ...(rulePackCommandPath ? { rule_pack_path: rulePackCommandPath } : {})
    };
}

function resolvePreflightTaskModePathCommandValue(
    repoRoot: string, taskId: string, taskModePath: string | null, preflightCommandPath: string
): string | null {
    const defaultReviews = path.resolve(repoRoot, buildBundleRelativePath(repoRoot, 'runtime/reviews'));
    const preflightDirectory = path.dirname(path.resolve(repoRoot, preflightCommandPath));
    return taskModePath && path.relative(defaultReviews, preflightDirectory)
        ? toRepoDisplayPath(repoRoot, taskModePath)
        : resolveTaskModePathCommandValue(repoRoot, taskId, taskModePath);
}

function buildPreflightGateCommand(
    cliPrefix: string, gate: string, { task_id, ...paths }: NextStepPreflightGateArguments, extra: string[] = []
): string {
    return [`${cliPrefix} gate ${gate}`, `--task-id "${task_id}"`, ...buildGatePathCommandParts(paths),
        ...extra, '--repo-root "."'].join(' ');
}

export function buildPostPreflightRulePackBindInvocation(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    taskModePath: string | null,
    preflightCommandPath = buildBundleRelativePath(repoRoot, `runtime/reviews/${taskId}-preflight.json`),
    rulePackCommandPath: string | null = null
): { command: string; arguments: NextStepRulePackBindArguments } {
    return {
        command: [
            `${cliPrefix} gate bind-rule-pack-to-preflight`,
            `--task-id "${taskId}"`,
            ...buildGatePathCommandParts({ preflight_path: preflightCommandPath, artifact_path: rulePackCommandPath }),
            ...buildRulePackTaskModePathParts(repoRoot, taskId, taskModePath, rulePackCommandPath),
            '--repo-root "."'
        ].join(' '),
        arguments: { ...buildPreflightGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath),
            ...(rulePackCommandPath ? { artifact_path: rulePackCommandPath } : {}),
            ...(rulePackCommandPath && taskModePath ? { task_mode_path: toRepoDisplayPath(repoRoot, taskModePath) } : {}) }
    };
}

export function buildCompileGateInvocation(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    rulePackCommandPath?: string | null
): { command: string; arguments: NextStepPreflightGateArguments } {
    const args = buildPreflightGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath, rulePackCommandPath);
    return {
        command: buildPreflightGateCommand(cliPrefix, 'compile-gate', args),
        arguments: args
    };
}

export function buildCompileGateCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    rulePackCommandPath?: string | null
): string {
    return buildCompileGateInvocation(repoRoot, cliPrefix, taskId, preflightCommandPath, taskModePath, rulePackCommandPath).command;
}

/** Typed arguments of a plain review-context build; a focused-test binding keeps the command agent-run. */
export function buildReviewContextArguments(
    repoRoot: string,
    taskId: string,
    reviewType: string,
    reviewDepth: number,
    preflightCommandPath: string,
    taskModePath: string | null
): NextStepBuildReviewContextArguments {
    return {
        ...buildPreflightGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath),
        review_type: reviewType,
        depth: reviewDepth
    };
}

/** Types a plain review-context build: its lane and depth come from the current preflight. */
export function attachReviewContextExecution(
    { repoRoot, taskId, preflightCommandPath, taskModePath }: {
        repoRoot: string; taskId: string; preflightCommandPath: string; taskModePath: string | null;
    },
    reviewType: string,
    reviewDepth: number,
    command: NextStepCommand
): NextStepCommand {
    return attachNextStepCommandExecution(command, 'mechanical', { operation_id: 'build-review-context',
        arguments: buildReviewContextArguments(repoRoot, taskId, reviewType, reviewDepth, preflightCommandPath, taskModePath) });
}

export function buildReviewContextCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    reviewType: string,
    reviewDepth: number,
    preflightCommandPath: string,
    taskModePath: string | null,
    focusedRequiredTestPath?: string | null
): string {
    const focusedRequiredTest = normalizeWorkspaceRelativePath(repoRoot, String(focusedRequiredTestPath || '').trim());
    return [
        `${cliPrefix} gate build-review-context`,
        `--review-type "${reviewType}"`,
        `--depth "${reviewDepth}"`,
        ...buildGatePathCommandParts({ preflight_path: preflightCommandPath,
            task_mode_path: resolvePreflightTaskModePathCommandValue(repoRoot, taskId, taskModePath, preflightCommandPath) }),
        ...(focusedRequiredTest
            ? [`--focused-required-test-path ${quoteCommandValue(focusedRequiredTest)}`]
            : []),
        '--repo-root "."'
    ].join(' ');
}

export function buildRequiredReviewsCheckCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    reviewAuthorshipAttestationDefaults?: Record<string, boolean>
): string {
    return buildRequiredReviewsCheckInvocation(
        repoRoot, cliPrefix, taskId, preflightCommandPath, taskModePath, reviewAuthorshipAttestationDefaults
    ).command;
}

/**
 * The required-reviews command and its typed step. With no required review there is nothing to attest. When Garda's
 * own persisted delegated-review evidence proves every required lane, the step carries exactly the attestation the
 * navigator prints and is mechanical. Otherwise the attestation is the agent's statement: the step is an agent
 * boundary that carries the per-lane template the agent answers (`task <id> finish --review-authorship-attestation-json`).
 * The gate validates every supplied attestation unchanged in all cases.
 */
export function buildRequiredReviewsCheckInvocation(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    reviewAuthorshipAttestationDefaults?: Record<string, boolean>,
    rulePackCommandPath?: string | null
): { command: string; boundary: 'mechanical' | 'agent'; arguments: NextStepRequiredReviewsCheckArguments } {
    const args = buildPreflightGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath, rulePackCommandPath);
    const attestationPlaceholder = buildReviewAuthorshipAttestationDefault(
        repoRoot,
        preflightCommandPath,
        reviewAuthorshipAttestationDefaults
    );
    const proven = attestationPlaceholder !== null
        && Object.values(JSON.parse(attestationPlaceholder) as Record<string, boolean>).every((value) => value === true);
    return {
        command: buildPreflightGateCommand(cliPrefix, 'required-reviews-check', args, attestationPlaceholder
            ? [`--review-authorship-attestation-json ${quoteCommandValue(attestationPlaceholder)}`] : []),
        boundary: attestationPlaceholder === null || proven ? 'mechanical' : 'agent',
        arguments: {
            ...args,
            review_authorship_attestation_json: proven ? attestationPlaceholder : null,
            review_authorship_attestation_template: attestationPlaceholder !== null && !proven ? attestationPlaceholder : null
        }
    };
}

function buildReviewAuthorshipAttestationDefault(
    repoRoot: string,
    preflightCommandPath: string,
    reviewAuthorshipAttestationDefaults?: Record<string, boolean>
): string | null {
    try {
        const preflightPath = path.resolve(repoRoot, preflightCommandPath);
        const preflight = JSON.parse(readInvocationTextFile(preflightPath)) as Record<string, unknown>;
        const requiredReviews = isPlainRecord(preflight.required_reviews)
            ? preflight.required_reviews
            : {};
        const requiredReviewTypes = REVIEW_CONTRACTS
            .map(([reviewType]) => reviewType)
            .filter((reviewType) => requiredReviews[reviewType] === true);
        if (requiredReviewTypes.length === 0) {
            return null;
        }
        return JSON.stringify(Object.fromEntries(requiredReviewTypes.map((reviewType) => [
            reviewType,
            reviewAuthorshipAttestationDefaults?.[reviewType] === true
        ])));
    } catch {
        return null;
    }
}

export function buildCompletionGateArguments(
    repoRoot: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    rulePackCommandPath?: string | null
): NextStepPreflightGateArguments {
    return buildPreflightGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath, rulePackCommandPath);
}

export function buildCompletionGateCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    rulePackCommandPath?: string | null
): string {
    return buildPreflightGateCommand(cliPrefix, 'completion-gate',
        buildCompletionGateArguments(repoRoot, taskId, preflightCommandPath, taskModePath, rulePackCommandPath));
}
