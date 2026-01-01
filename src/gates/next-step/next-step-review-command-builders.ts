import {
    normalizePath,
    resolvePathInsideRepo
} from '../shared/helpers';
import {
    buildBundleRelativePath,
    buildCommand,
    quoteCommandValue,
    toRepoDisplayPath
} from './next-step-command-formatters';
import type { NextStepCommand } from './next-step';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import {
    isRestartWorkflowConfigScopeAuthorized,
    omitWorkflowConfigChangedFiles,
    readRestartPlannedFiles,
    resolveRestartCommandScope
} from '../recovery/restart-command-scope';
import {
    isSourceCheckoutGeneratedRuntimeArtifactPath
} from '../shared/generated-runtime-artifacts';
import {
    isOrchestratorSourceCheckout
} from '../protected-control-plane/protected-control-plane';
const PROVIDER_INVOCATION_ID_PLACEHOLDER = '<provider-owned invocation id from delegated reviewer launch result>';
const PROVIDER_ATTESTATION_SOURCE_PLACEHOLDER = '<provider-owned attestation source from delegated reviewer launch result>';

/** The nondefault task-mode path that commands must pass explicitly, as a repository display path. */
export function resolveTaskModePathCommandValue(
    repoRoot: string,
    taskId: string,
    taskModePath: string | null
): string | null {
    const trimmedTaskModePath = String(taskModePath || '').trim();
    if (!trimmedTaskModePath) {
        return null;
    }
    const resolvedTaskModePath = resolvePathInsideRepo(trimmedTaskModePath, repoRoot, { allowMissing: true });
    if (!resolvedTaskModePath) {
        return null;
    }
    const defaultTaskModePath = resolvePathInsideRepo(
        buildBundleRelativePath(repoRoot, `runtime/reviews/${taskId}-task-mode.json`),
        repoRoot,
        { allowMissing: true }
    );
    if (
        defaultTaskModePath
        && normalizePath(resolvedTaskModePath).toLowerCase() === normalizePath(defaultTaskModePath).toLowerCase()
    ) {
        return null;
    }
    return toRepoDisplayPath(repoRoot, resolvedTaskModePath);
}

export function buildTaskModePathCommandParts(
    repoRoot: string,
    taskId: string,
    taskModePath: string | null
): string[] {
    const taskModePathValue = resolveTaskModePathCommandValue(repoRoot, taskId, taskModePath);
    return taskModePathValue ? [`--task-mode-path "${taskModePathValue}"`] : [];
}

export function buildReviewPhaseCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    gateName: string,
    parts: string[],
    taskModePath: string | null
): string {
    return [
        `${cliPrefix} gate ${gateName}`,
        `--task-id "${taskId}"`,
        ...parts,
        ...buildTaskModePathCommandParts(repoRoot, taskId, taskModePath),
        '--repo-root "."'
    ].join(' ');
}

export function buildScopedDiffCommand(params: {
    cliPrefix: string;
    reviewType: string;
    preflightCommandPath: string;
    outputPath: string;
    metadataPath: string;
}): string {
    return [
        `${params.cliPrefix} gate build-scoped-diff`,
        `--review-type "${params.reviewType}"`,
        `--preflight-path "${params.preflightCommandPath}"`,
        `--output-path "${params.outputPath}"`,
        `--metadata-path "${params.metadataPath}"`,
        '--repo-root "."'
    ].join(' ');
}

/**
 * The lane's scoped-diff step. Every input is derived from the current preflight and lane, so the command carries a
 * mechanical descriptor whose arguments are the same repo-relative values the rendered command shows.
 */
export function buildScopedDiffStepCommand(params: {
    repoRoot: string;
    cliPrefix: string;
    taskId: string;
    reviewType: string;
    preflightCommandPath: string;
    /** The current preflight digest; without one the command stays a plain stop. */
    preflightSha256: string | null;
    scopedDiffOutputPath: string;
    scopedDiffMetadataPath: string;
}): NextStepCommand {
    const outputPath = toRepoDisplayPath(params.repoRoot, params.scopedDiffOutputPath);
    const metadataPath = toRepoDisplayPath(params.repoRoot, params.scopedDiffMetadataPath);
    const command = buildCommand('Build scoped diff', buildScopedDiffCommand({
        cliPrefix: params.cliPrefix, reviewType: params.reviewType, preflightCommandPath: params.preflightCommandPath,
        outputPath, metadataPath
    }));
    const preflightSha256 = String(params.preflightSha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/u.test(preflightSha256)) return command;
    return attachNextStepCommandExecution(command, 'mechanical', {
        operation_id: 'build-scoped-diff',
        arguments: { task_id: params.taskId, review_type: params.reviewType, preflight_path: params.preflightCommandPath,
            output_path: outputPath, metadata_path: metadataPath, preflight_sha256: preflightSha256 }
    });
}

export function buildReviewRoutingCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    reviewType: string,
    reviewerIdentity: string | null | undefined,
    taskModePath: string | null
): string {
    const parts = [
        `--review-type "${reviewType}"`,
        '--reviewer-execution-mode "delegated_subagent"'
    ];
    if (String(reviewerIdentity || '').trim()) {
        parts.push(`--reviewer-identity "${String(reviewerIdentity).trim()}"`);
    }
    return buildReviewPhaseCommand(repoRoot, cliPrefix, taskId, 'record-review-routing', parts, taskModePath);
}

export function buildPrepareReviewerLaunchCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    reviewType: string,
    reviewerIdentity: string | null | undefined,
    launchArtifactPath: string,
    taskModePath: string | null
): string {
    const parts = [
        `--review-type "${reviewType}"`,
        '--reviewer-execution-mode "delegated_subagent"',
        `--reviewer-launch-artifact-path "${launchArtifactPath}"`
    ];
    if (String(reviewerIdentity || '').trim()) {
        parts.push(`--reviewer-identity "${String(reviewerIdentity).trim()}"`);
    }
    return buildReviewPhaseCommand(repoRoot, cliPrefix, taskId, 'prepare-reviewer-launch', parts, taskModePath);
}

export function buildRecordReviewerDelegationStartedCommand(params: {
    cliPrefix: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    launchArtifactPath: string;
    launchInputMode: 'copy_paste_prompt' | 'launch_artifact_path';
    launchInputArtifactPath?: string | null;
    launchInputSha256?: string | null;
    providerInvocationId?: string | null;
    controllerInvocationId?: string | null;
    attestationSource?: string | null;
    recoverPublicationSha256?: string | null;
    /** Only for a launch that has not started; a recovery keeps the recorded reviewer. */
    reviewerProvider?: string;
}): string {
    const launchInputSha256 = String(params.launchInputSha256 || '').trim()
        || (
            params.launchInputMode === 'launch_artifact_path'
                ? '<ReviewerLaunchInputArtifactSha256>'
                : '<CopyPasteReviewerLaunchPromptSha256>'
        );
    const providerInvocationId = String(params.providerInvocationId || '').trim();
    const controllerInvocationId = String(params.controllerInvocationId || '').trim();
    const invocationArgument = controllerInvocationId
        ? `--controller-invocation-id ${quoteCommandValue(controllerInvocationId)}`
        : `--provider-invocation-id ${quoteCommandValue(
            providerInvocationId || PROVIDER_INVOCATION_ID_PLACEHOLDER
        )}`;
    const attestationSource = String(params.attestationSource || '').trim()
        || PROVIDER_ATTESTATION_SOURCE_PLACEHOLDER;
    const commandParts = [
        `${params.cliPrefix} gate record-reviewer-delegation-started`,
        `--task-id ${quoteCommandValue(params.taskId)}`,
        `--review-type ${quoteCommandValue(params.reviewType)}`,
        '--reviewer-execution-mode "delegated_subagent"',
        `--reviewer-identity ${quoteCommandValue(params.reviewerIdentity)}`,
        `--reviewer-launch-artifact-path ${quoteCommandValue(normalizePath(params.launchArtifactPath))}`,
        invocationArgument,
        `--attestation-source ${quoteCommandValue(attestationSource)}`,
        ...(params.reviewerProvider ? [`--reviewer-provider ${quoteCommandValue(params.reviewerProvider)}`] : []),
        `--launch-input-mode ${quoteCommandValue(params.launchInputMode)}`
    ];
    if (params.launchInputMode === 'launch_artifact_path') {
        const launchInputArtifactPath = String(params.launchInputArtifactPath || '').trim()
            || '<ReviewerLaunchInputArtifactPath>';
        commandParts.push(
            `--launch-input-artifact-path ${quoteCommandValue(normalizePath(launchInputArtifactPath))}`
        );
    }
    commandParts.push(
        `--launch-input-sha256 ${quoteCommandValue(launchInputSha256)}`,
        '--fork-context false',
        ...(params.recoverPublicationSha256
            ? [`--recover-publication-sha256 ${quoteCommandValue(params.recoverPublicationSha256)}`] : []),
        '--repo-root "."'
    );
    return commandParts.join(' ');
}

/** Closes a started launch whose reviewer left no report it stands by; the agent states the real reason. */
export function buildRecordReviewerLaunchFailedCommand(params: {
    cliPrefix: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    launchArtifactPath: string;
    providerInvocationId?: string | null;
    controllerInvocationId?: string | null;
    /** Set only when the launch evidence itself states what happened. */
    failureReason?: string;
}): string {
    const invocation = params.controllerInvocationId
        ? `--controller-invocation-id ${quoteCommandValue(params.controllerInvocationId)}`
        : `--provider-invocation-id ${quoteCommandValue(params.providerInvocationId || PROVIDER_INVOCATION_ID_PLACEHOLDER)}`;
    return [
        `${params.cliPrefix} gate record-reviewer-launch-failed`,
        `--task-id ${quoteCommandValue(params.taskId)}`,
        `--review-type ${quoteCommandValue(params.reviewType)}`,
        '--reviewer-execution-mode "delegated_subagent"',
        `--reviewer-identity ${quoteCommandValue(params.reviewerIdentity)}`,
        `--reviewer-launch-artifact-path ${quoteCommandValue(normalizePath(params.launchArtifactPath))}`,
        invocation,
        `--failure-reason ${quoteCommandValue(params.failureReason
            || '<what happened to the reviewer, its report or its write access>')}`,
        '--repo-root "."'
    ].join(' ');
}

export function buildCompleteReviewerLaunchCommand(params: {
    cliPrefix: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    launchArtifactPath: string;
    launchInputMode: 'copy_paste_prompt' | 'launch_artifact_path';
    launchInputArtifactPath?: string | null;
    launchInputSha256?: string | null;
    providerInvocationId?: string | null;
    controllerInvocationId?: string | null;
    attestationSource?: string | null;
    recordInvocation?: boolean;
    recoverPublicationSha256?: string | null;
}): string {
    const launchInputSha256 = String(params.launchInputSha256 || '').trim()
        || (
            params.launchInputMode === 'launch_artifact_path'
                ? '<ReviewerLaunchInputArtifactSha256>'
                : '<CopyPasteReviewerLaunchPromptSha256>'
        );
    const providerInvocationId = String(params.providerInvocationId || '').trim();
    const controllerInvocationId = String(params.controllerInvocationId || '').trim();
    const invocationArguments = controllerInvocationId
        ? [`--controller-invocation-id ${quoteCommandValue(controllerInvocationId)}`]
        : providerInvocationId
            ? [`--provider-invocation-id ${quoteCommandValue(providerInvocationId)}`]
            : [];
    const attestationSource = String(params.attestationSource || '').trim()
        || PROVIDER_ATTESTATION_SOURCE_PLACEHOLDER;
    const commandParts = [
        `${params.cliPrefix} gate complete-reviewer-launch`,
        `--task-id ${quoteCommandValue(params.taskId)}`,
        `--review-type ${quoteCommandValue(params.reviewType)}`,
        '--reviewer-execution-mode "delegated_subagent"',
        `--reviewer-identity ${quoteCommandValue(params.reviewerIdentity)}`,
        `--reviewer-launch-artifact-path ${quoteCommandValue(normalizePath(params.launchArtifactPath))}`,
        ...invocationArguments,
        `--attestation-source ${quoteCommandValue(attestationSource)}`,
        `--launch-input-mode ${quoteCommandValue(params.launchInputMode)}`
    ];
    if (params.launchInputMode === 'launch_artifact_path') {
        const launchInputArtifactPath = String(params.launchInputArtifactPath || '').trim()
            || '<ReviewerLaunchInputArtifactPath>';
        commandParts.push(
            `--launch-input-artifact-path ${quoteCommandValue(normalizePath(launchInputArtifactPath))}`
        );
    }
    commandParts.push(
        `--launch-input-sha256 ${quoteCommandValue(launchInputSha256)}`,
        '--fork-context false',
        ...(params.recoverPublicationSha256
            ? [`--recover-publication-sha256 ${quoteCommandValue(params.recoverPublicationSha256)}`] : []),
        ...(params.recordInvocation ? ['--record-invocation'] : []),
        '--repo-root "."'
    );
    return commandParts.join(' ');
}

export function buildRecordReviewerInvocationCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    reviewType: string,
    reviewerIdentity: string,
    launchArtifactPath: string,
    taskModePath: string | null
): string {
    return buildReviewPhaseCommand(repoRoot, cliPrefix, taskId, 'record-review-invocation', [
        `--review-type ${quoteCommandValue(reviewType)}`,
        '--reviewer-execution-mode "delegated_subagent"',
        `--reviewer-identity ${quoteCommandValue(reviewerIdentity)}`,
        `--reviewer-launch-artifact-path ${quoteCommandValue(normalizePath(launchArtifactPath))}`
    ], taskModePath);
}

export function buildRecordReviewResultCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    reviewType: string,
    reviewerIdentity: string | null | undefined,
    preflightCommandPath: string,
    taskModePath: string | null,
    reviewOutputPath?: string | null
): string {
    const hasReviewOutputPath = Boolean(String(reviewOutputPath || '').trim());
    const reviewOutputSourcePart = hasReviewOutputPath
        ? `--review-output-path "${toRepoDisplayPath(repoRoot, String(reviewOutputPath))}"`
        : '--review-output-stdin';
    const reviewerIdentityValue = String(reviewerIdentity || '').trim();
    const command = buildReviewPhaseCommand(repoRoot, cliPrefix, taskId, 'record-review-result', [
        `--review-type "${reviewType}"`,
        `--preflight-path "${preflightCommandPath}"`,
        reviewOutputSourcePart,
        '--reviewer-execution-mode "delegated_subagent"',
        ...(reviewerIdentityValue ? [`--reviewer-identity ${quoteCommandValue(reviewerIdentityValue)}`] : [])
    ], taskModePath);
    return hasReviewOutputPath
        ? command
        : `'<paste exact delegated reviewer output here>' | ${command}`;
}

export function buildRestartReviewCycleCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    taskIntent: string,
    preflightCommandPath: string,
    taskModePath: string | null,
    additionalChangedFiles: readonly string[] = [],
    options: {
        includeChangedFileScope?: boolean;
        reviewType?: string;
        reviewEvidenceOnly?: boolean;
        /** The restart reopens a closed review gate: the agent fills in the time of the user's approval. */
        reviewRestartApproval?: boolean;
    } = {}
): string {
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    const includeWorkflowConfigFiles = isRestartWorkflowConfigScopeAuthorized(repoRoot, taskId, taskModePath);
    const includeChangedFileScope = options.includeChangedFileScope !== false;
    const prior = includeChangedFileScope
        ? resolveRestartCommandScope(repoRoot, preflightCommandPath, { includeWorkflowConfigFiles })
        : null;
    const changedFiles = prior
        ? [...new Set([
            ...prior.changedFiles,
            ...additionalChangedFiles.map((entry) => normalizePath(entry)).filter(Boolean)
        ])]
            .filter((entry) => includeWorkflowConfigFiles || omitWorkflowConfigChangedFiles([entry]).length > 0)
            .filter((entry) => !isSourceCheckoutGeneratedRuntimeArtifactPath(entry, isSourceCheckout))
            .sort()
        : [];
    // Only a scoped review fix can extend staged replay. A generic refresh may include unrelated files.
    const planned = prior?.useStaged && options.reviewType ? readRestartPlannedFiles(repoRoot, taskId, taskModePath) : [];
    const useStaged = prior?.useStaged && (!options.reviewType
        || changedFiles.every(file => prior.changedFiles.includes(file) || planned.includes(file)));
    return [
        `${cliPrefix} gate restart-review-cycle`,
        `--task-id "${taskId}"`,
        `--task-intent ${quoteCommandValue(taskIntent)}`,
        `--preflight-path ${quoteCommandValue(preflightCommandPath)}`,
        ...(options.reviewType ? [`--review-type ${quoteCommandValue(options.reviewType)}`] : []),
        ...(useStaged ? ['--use-staged'] : []),
        ...(options.reviewEvidenceOnly ? ['--review-evidence-only'] : []),
        ...(options.reviewRestartApproval
            ? ['--review-restart-approved yes', `--review-restart-approved-at-utc ${quoteCommandValue('<ISO-8601 timestamp of the user approval>')}`]
            : []),
        ...(useStaged ? [] : changedFiles.map((changedFile) => `--changed-file ${quoteCommandValue(changedFile)}`)),
        ...buildTaskModePathCommandParts(repoRoot, taskId, taskModePath),
        '--repo-root "."'
    ].join(' ');
}

export {
    buildPassedReviewRemediationRecovery,
    buildRecordFinishedReviewRecovery,
    resolvePassedReviewRemediationOrigin,
    type ScopeChangeAfterReviewRecovery
} from './next-step-scope-change-after-review';
export { resolveReviewedTreeUpstreamReadiness, reviewedFilesUnchanged, reviewerFinishedBeforeWorkspaceChange } from '../review-remediation/reviewed-tree-upstream-reviews';
