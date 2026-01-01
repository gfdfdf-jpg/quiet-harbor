import * as path from 'node:path';
import { compactGuidance } from '../../../../core/compact/guidance';
import { redactSecretText } from '../../../../core/redaction';
import { buildExhaustiveReviewContractLines } from '../../../../gates/review-context/review-context-artifacts';
import {
    REVIEWER_CALLER_CHECK_CORRECTION_LINE,
    buildReviewerFocusedSelfValidationContractLines,
    buildReviewerTerminalContractLines
} from '../../../../gates/review/reviewer-execution-contract';

import {
    getBundleCliCommand,
    getSourceCliCommand,
    resolveBundleNameForTarget
} from '../../../../core/constants';
import { buildReviewerSelfCheckCommand, quoteCommandValue } from '../../../../core/command-quoting';
import { isOrchestratorSourceCheckout, normalizePath } from '../../../../gates/shared/helpers';
import {
    resolveReviewerHandoffArtifactBindings,
} from '../../../../gates/review/review-prompt-artifact';
import { resolveRuntimeReviewerIdentity } from '../../../../gates/review/reviewer-routing';
import {
    getObjectField,
    getStringField,
    toReviewerHandoffAbsolutePath
} from '../support/review-handler-common';
import type { ReviewExecutionRuntimeBindings } from '../context/review-context-runtime-validation';

export {
    getLaunchAttemptStanding,
    isCompletedReviewerLaunchAttemptConsumed,
    isReviewerLaunchAttemptSupersededByAuthenticatedRestart,
    type LaunchAttemptStanding
} from './reviewer-launch-attempt-standing';

export interface ReviewerHandoffBindings {
    rolePromptPath: string | null;
    rolePromptSha256: string | null;
    promptTemplatePath: string;
    promptTemplateSha256: string;
    outputTemplatePath: string;
    outputTemplateSha256: string;
    evidenceManifestPath: string;
    evidenceManifestSha256: string;
}

export interface ReviewerLaunchPromptOptions {
    repoRoot: string;
    executionProvider?: string | null;
    taskId?: string | null;
    reviewType: string;
    rolePromptPath: string | null;
    rolePromptSha256: string | null;
    reviewerPromptPath: string;
    reviewerPromptSha256: string;
    promptTemplatePath: string;
    promptTemplateSha256: string;
    outputTemplatePath: string;
    outputTemplateSha256: string;
    evidenceManifestPath: string;
    evidenceManifestSha256: string;
    reviewContextPath: string;
    reviewOutputPath: string;
    reportTemplateJson: string;
}

export function buildReviewerCompletenessCheckNotice(executionProvider: unknown): string {
    void executionProvider;
    return 'Garda checks the completeness of your review.';
}

export interface ReviewerLaunchInputHandoffArtifactOptions extends Omit<ReviewerLaunchPromptOptions, 'executionProvider' | 'reportTemplateJson'> {
    taskId: string;
    reviewerLaunchAttemptId: string;
    reviewerExecutionMode: 'delegated_subagent';
    reviewerIdentity: string;
    reviewContextPath: string;
    reviewContextSha256: string;
    routingEventSha256: string;
    routingEventTaskSequence: number;
    launchBindingSha256: string;
    reviewOutputAttemptSha256: string;
    reviewTreeStateSha256: string | null;
    reviewExecutionBindings: ReviewExecutionRuntimeBindings;
    copyPasteReviewerLaunchPrompt: string;
    copyPasteReviewerLaunchPromptSha256: string;
    preparedLaunchEventSha256: string;
    preparedLaunchEventTaskSequence: number | null;
    reviewLaneArtifactEvidence: Readonly<Record<string, string>>;
    localTrustBoundary: string;
}

function quoteReviewerLaunchCommandValue(value: string): string {
    const normalizedValue = value.replace(/\\/g, '/');
    return normalizedValue.includes("'")
        ? quoteCommandValue(normalizedValue)
        : `'${normalizedValue}'`;
}

function quoteRecordReviewResultCommandValue(value: string): string {
    return quoteCommandValue(value.replace(/\\/g, '/'));
}

function toRepoRelativeCommandPath(repoRoot: string, artifactPath: string): string {
    if (/^<[^>]+>$/.test(String(artifactPath || '').trim())) {
        return artifactPath;
    }
    const relativePath = path.relative(repoRoot, artifactPath);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        return normalizePath(artifactPath);
    }
    return normalizePath(relativePath);
}

function buildReviewerHandoffCliPrefix(repoRoot: string): string {
    return isOrchestratorSourceCheckout(repoRoot)
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleNameForTarget(repoRoot));
}

export function getReviewerScopedDiffHandoffPaths(repoRoot: string, reviewContext: Record<string, unknown>) {
    const scopedDiff = getObjectField(reviewContext, 'scoped_diff');
    if (!scopedDiff) {
        return {
            metadataPath: '',
            outputPath: '',
            cachePath: ''
        };
    }
    const metadata = getObjectField(scopedDiff, 'metadata');
    return {
        metadataPath: toReviewerHandoffAbsolutePath(repoRoot, getStringField(scopedDiff, 'metadata_path')),
        outputPath: toReviewerHandoffAbsolutePath(repoRoot, metadata ? getStringField(metadata, 'output_path') : ''),
        cachePath: toReviewerHandoffAbsolutePath(repoRoot, metadata ? getStringField(metadata, 'cache_path', 'diff_cache_path') : getStringField(scopedDiff, 'diff_cache_path'))
    };
}

export function buildRecordReviewInvocationCommand(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerExecutionMode: 'delegated_subagent';
    reviewerIdentity: string;
    reviewContextPath: string;
    reviewerLaunchArtifactPath: string;
}): string {
    const cliPrefix = buildReviewerHandoffCliPrefix(options.repoRoot);
    const commandParts = [
        `${cliPrefix} gate record-review-invocation`,
        '--task-id', quoteReviewerLaunchCommandValue(options.taskId),
        '--review-type', quoteReviewerLaunchCommandValue(options.reviewType),
        '--review-context-path', quoteReviewerLaunchCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewContextPath)),
        '--reviewer-execution-mode', quoteReviewerLaunchCommandValue(options.reviewerExecutionMode),
        '--reviewer-identity', quoteReviewerLaunchCommandValue(options.reviewerIdentity),
        '--reviewer-launch-artifact-path', quoteReviewerLaunchCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewerLaunchArtifactPath)),
        '--repo-root', quoteReviewerLaunchCommandValue('.')
    ];
    return commandParts.join(' ');
}

export function buildCompleteReviewerLaunchCommand(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerExecutionMode: 'delegated_subagent';
    reviewerIdentity: string;
    reviewContextPath: string;
    reviewerLaunchArtifactPath: string;
    providerInvocationId?: string | null;
    controllerInvocationId?: string | null;
    attestationSource: string;
    launchInputMode: 'copy_paste_prompt' | 'launch_artifact_path';
    launchInputArtifactPath?: string | null;
    launchInputSha256: string;
    forkContext: boolean;
    recordInvocation?: boolean;
}): string {
    const cliPrefix = buildReviewerHandoffCliPrefix(options.repoRoot);
    const commandParts = [
        `${cliPrefix} gate complete-reviewer-launch`,
        '--task-id', quoteReviewerLaunchCommandValue(options.taskId),
        '--review-type', quoteReviewerLaunchCommandValue(options.reviewType),
        '--review-context-path', quoteReviewerLaunchCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewContextPath)),
        '--reviewer-execution-mode', quoteReviewerLaunchCommandValue(options.reviewerExecutionMode),
        '--reviewer-identity', quoteReviewerLaunchCommandValue(options.reviewerIdentity),
        '--reviewer-launch-artifact-path', quoteReviewerLaunchCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewerLaunchArtifactPath))
    ];
    if (options.providerInvocationId) {
        commandParts.push('--provider-invocation-id', quoteReviewerLaunchCommandValue(options.providerInvocationId));
    } else if (options.controllerInvocationId) {
        commandParts.push('--controller-invocation-id', quoteReviewerLaunchCommandValue(options.controllerInvocationId));
    }
    commandParts.push(
        '--attestation-source', quoteReviewerLaunchCommandValue(options.attestationSource),
        '--launch-input-mode', quoteReviewerLaunchCommandValue(options.launchInputMode),
    );
    if (options.launchInputMode === 'launch_artifact_path') {
        const launchInputArtifactPath = String(options.launchInputArtifactPath || '').trim();
        if (launchInputArtifactPath) {
            commandParts.push(
                '--launch-input-artifact-path',
                quoteReviewerLaunchCommandValue(toRepoRelativeCommandPath(options.repoRoot, launchInputArtifactPath))
            );
        }
    }
    commandParts.push(
        '--launch-input-sha256', quoteReviewerLaunchCommandValue(options.launchInputSha256),
        '--fork-context', options.forkContext ? 'true' : 'false'
    );
    if (options.recordInvocation) {
        commandParts.push('--record-invocation');
    }
    commandParts.push('--repo-root', quoteReviewerLaunchCommandValue('.'));
    return commandParts.join(' ');
}

export function buildRecordReviewerLaunchFailedCommand(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerExecutionMode: 'delegated_subagent';
    reviewerIdentity: string;
    reviewContextPath: string;
    reviewerLaunchArtifactPath: string;
    providerInvocationId?: string | null;
    controllerInvocationId?: string | null;
    failureReason: string;
}): string {
    const cliPrefix = buildReviewerHandoffCliPrefix(options.repoRoot);
    const commandParts = [
        `${cliPrefix} gate record-reviewer-launch-failed`,
        '--task-id', quoteReviewerLaunchCommandValue(options.taskId),
        '--review-type', quoteReviewerLaunchCommandValue(options.reviewType),
        '--review-context-path', quoteReviewerLaunchCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewContextPath)),
        '--reviewer-execution-mode', quoteReviewerLaunchCommandValue(options.reviewerExecutionMode),
        '--reviewer-identity', quoteReviewerLaunchCommandValue(options.reviewerIdentity),
        '--reviewer-launch-artifact-path', quoteReviewerLaunchCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewerLaunchArtifactPath))
    ];
    if (options.providerInvocationId) {
        commandParts.push('--provider-invocation-id', quoteReviewerLaunchCommandValue(options.providerInvocationId));
    } else if (options.controllerInvocationId) {
        commandParts.push('--controller-invocation-id', quoteReviewerLaunchCommandValue(options.controllerInvocationId));
    }
    commandParts.push(
        '--failure-reason', quoteReviewerLaunchCommandValue(options.failureReason),
        '--repo-root', quoteReviewerLaunchCommandValue('.')
    );
    return commandParts.join(' ');
}

export function buildRecordReviewResultCommand(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    preflightPath: string;
    reviewContextPath: string;
    reviewOutputPath: string;
    taskModePath?: string | null;
}): string {
    const cliPrefix = buildReviewerHandoffCliPrefix(options.repoRoot);
    const commandParts = [
        `${cliPrefix} gate record-review-result`,
        '--task-id', quoteRecordReviewResultCommandValue(options.taskId),
        '--review-type', quoteRecordReviewResultCommandValue(options.reviewType),
        '--preflight-path', quoteRecordReviewResultCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.preflightPath)),
        '--review-context-path', quoteRecordReviewResultCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewContextPath)),
        '--review-output-path', quoteRecordReviewResultCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewOutputPath)),
        '--reviewer-execution-mode', quoteRecordReviewResultCommandValue(options.reviewerExecutionMode),
        '--reviewer-identity', quoteRecordReviewResultCommandValue(options.reviewerIdentity)
    ];
    if (options.taskModePath) {
        commandParts.push(
            '--task-mode-path',
            quoteRecordReviewResultCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.taskModePath))
        );
    }
    commandParts.push('--repo-root', quoteRecordReviewResultCommandValue('.'));
    return commandParts.join(' ');
}

export function resolveReviewerDraftOutputPath(
    reviewerLaunchArtifactPath: string,
    reviewOutputAttemptSha256?: string | null
): string {
    const normalizedAttemptSha256 = String(reviewOutputAttemptSha256 || '').trim().toLowerCase();
    const attemptSuffix = /^[0-9a-f]{64}$/.test(normalizedAttemptSha256)
        ? `-${normalizedAttemptSha256.slice(0, 16)}`
        : '';
    return path.join(path.dirname(reviewerLaunchArtifactPath), `review-output${attemptSuffix}.md`);
}

export function buildCopyPasteReviewerLaunchPrompt(options: ReviewerLaunchPromptOptions): string {
    // Both self-check modes must open the review context this launch is bound to,
    // including a context built with a non-default output path.
    const selfCheck = buildReviewerSelfCheckCommand(buildReviewerHandoffCliPrefix(options.repoRoot), options.taskId || '<task-id>',
        options.reviewType, toRepoRelativeCommandPath(options.repoRoot, options.reviewContextPath));
    // Text that is identical for every task, lane and provider comes first, so a provider's prompt cache can reuse it
    // across reviewer launches; the launch-specific lane, provider, paths, hashes, template and commands follow it,
    // and the fixed terminal contract stays last.
    const lines = [
        'Reviewer-only boundary: you are not the main orchestrating agent for TASK.md.',
        'Do not run Garda workflow gates or record results. The required read-only record-review-result --check-only command below is the sole exception.',
        'Do not launch another reviewer or subagent, and do not modify reviewer launch/control artifacts, task events, preflight artifacts, review context artifacts, receipts, TASK.md, or project memory.',
        'Only read the artifacts named in this handoff and write the completed review JSON to the single ReviewOutputPath when file writing is available.',
        'Read every handoff file as UTF-8; the files have no byte order mark. Damaged letters mean a wrong read, not a wrong file. '
            + 'In Windows PowerShell use: [Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Content -Raw -Encoding UTF8 -LiteralPath "<file>"',
        'Copy the generated review_execution object and coverage_ledger.coverage_contract_sha256 exactly. Fill every coverage entry with actual evidence and remove instructional examples from reviewer_notes.',
        'Look up each obligation ID in the review context for its criteria and evidence requirements.',
        'Do not replace the required JSON object with a summary sentence.',
        // The full findings rules are carried by the hash-bound prompt and output templates.
        // A bound role prompt also carries the exhaustive-review rules for the actual coverage contract, and the
        // prompt template or role prompt carries the focused self-check rules, so they repeat here only without one.
        ...(options.rolePromptPath
            ? []
            : [...buildExhaustiveReviewContractLines(), ...buildReviewerFocusedSelfValidationContractLines()]),
        `You are the delegated ${options.reviewType} reviewer for this Garda task.`,
        buildReviewerCompletenessCheckNotice(options.executionProvider),
        `Repository: ${options.repoRoot}`,
        ...[compactGuidance(options.repoRoot, options.taskId || '', true)].filter(Boolean)
    ];
    if (options.rolePromptPath) {
        lines.push(`First open and read RolePromptPath: ${options.rolePromptPath}`);
        if (options.rolePromptSha256) {
            lines.push(`RolePromptSha256: ${options.rolePromptSha256}`);
        }
        lines.push(`Then open and read PromptTemplatePath: ${options.promptTemplatePath}`);
    } else {
        lines.push(`First open and read PromptTemplatePath: ${options.promptTemplatePath}`);
    }
    lines.push(
        `PromptTemplateSha256: ${options.promptTemplateSha256}`,
        `Then open and read ReviewerPromptPath: ${options.reviewerPromptPath}`,
        `ReviewerPromptSha256: ${options.reviewerPromptSha256}`,
        `Use EvidenceManifestPath to locate the review context, scoped diff, and supporting evidence: ${options.evidenceManifestPath}`,
        `EvidenceManifestSha256: ${options.evidenceManifestSha256}`,
        `Fill OutputTemplatePath exactly, preserving the required JSON object shape: ${options.outputTemplatePath}`,
        `OutputTemplateSha256: ${options.outputTemplateSha256}`,
        'Required review JSON template:',
        '```json',
        options.reportTemplateJson.trimEnd(),
        '```',
        REVIEWER_CALLER_CHECK_CORRECTION_LINE,
        'Use the applicable check below only if you can run commands and supply the draft.',
        `Write the draft review JSON to ReviewOutputPath when writable: ${options.reviewOutputPath}`,
        `Required last step, from the repository root: ${selfCheck} --review-output-path ${quoteRecordReviewResultCommandValue(toRepoRelativeCommandPath(options.repoRoot, options.reviewOutputPath))} --repo-root "."`,
        `Required last step if ReviewOutputPath is not writable: pipe the complete draft JSON to stdin of this command from the repository root: ${selfCheck} --review-output-stdin --repo-root "."`,
        'This check is read-only. Fix every diagnostic and rerun it until it passes; only then return the same JSON object. It does not record the review.',
        // The terminal contract stays the last instruction the reviewer reads.
        ...buildReviewerTerminalContractLines()
    );
    return redactSecretText(lines.join('\n'));
}

export function buildReviewerLaunchInputHandoffArtifact(
    options: ReviewerLaunchInputHandoffArtifactOptions
): Record<string, unknown> {
    return {
        reviewer_handoff_contract: `You are the delegated ${options.reviewType} reviewer for this Garda task.`,
        schema_version: 1,
        artifact_type: 'delegated_reviewer_handoff',
        handoff_role: 'delegated_reviewer',
        task_id: options.taskId,
        reviewer_launch_attempt_id: options.reviewerLaunchAttemptId,
        review_type: options.reviewType,
        reviewer_execution_mode: options.reviewerExecutionMode,
        reviewer_identity: options.reviewerIdentity,
        repository: options.repoRoot,
        review_context_path: options.reviewContextPath,
        review_context_sha256: options.reviewContextSha256,
        routing_event_sha256: options.routingEventSha256,
        routing_event_task_sequence: options.routingEventTaskSequence,
        launch_binding_sha256: options.launchBindingSha256,
        ...options.reviewLaneArtifactEvidence,
        prepared_launch_event_sha256: options.preparedLaunchEventSha256,
        prepared_launch_event_task_sequence: options.preparedLaunchEventTaskSequence,
        ...(options.rolePromptPath
            ? {
                role_prompt_path: options.rolePromptPath,
                role_prompt_sha256: options.rolePromptSha256
            }
            : {}),
        prompt_template_path: options.promptTemplatePath,
        prompt_template_sha256: options.promptTemplateSha256,
        reviewer_prompt_path: options.reviewerPromptPath,
        reviewer_prompt_sha256: options.reviewerPromptSha256,
        evidence_manifest_path: options.evidenceManifestPath,
        evidence_manifest_sha256: options.evidenceManifestSha256,
        output_template_path: options.outputTemplatePath,
        output_template_sha256: options.outputTemplateSha256,
        review_output_path: options.reviewOutputPath,
        review_output_attempt_sha256: options.reviewOutputAttemptSha256,
        review_tree_state_sha256: options.reviewTreeStateSha256,
        ...options.reviewExecutionBindings,
        copy_paste_reviewer_launch_prompt: options.copyPasteReviewerLaunchPrompt,
        copy_paste_reviewer_launch_prompt_sha256: options.copyPasteReviewerLaunchPromptSha256,
        reviewer_only_instructions: [
            ...[compactGuidance(options.repoRoot, options.taskId || '', true)].filter(Boolean),
            'Act as the delegated reviewer named by this artifact.',
            'You are not the main orchestrating agent for TASK.md.',
            'Do not launch another reviewer or subagent.',
            'Do not run Garda workflow gates or record results. The required read-only record-review-result --check-only command in the launch prompt is the sole exception.',
            'Do not modify reviewer launch/control artifacts, task events, preflight artifacts, review context artifacts, receipts, TASK.md, or project memory.',
            'Only read the artifacts named in this handoff.',
            ...(options.rolePromptPath
                ? []
                : buildReviewerFocusedSelfValidationContractLines().map((line) => line.replace(/^- /u, ''))),
            REVIEWER_CALLER_CHECK_CORRECTION_LINE,
            'If commands and the required input are available: Run the required read-only self-check from the launch prompt using review_output_path when writable or stdin otherwise. Fix every diagnostic and return the same JSON only after the check passes.',
            ...buildReviewerTerminalContractLines().map((line) => line.replace(/^- /u, ''))
        ],
        local_trust_boundary: options.localTrustBoundary
    };
}

export function resolveReviewerHandoffBindings(options: {
    repoRoot: string;
    contextPath: string;
    reviewContext: Record<string, unknown>;
    gateName: string;
}): ReviewerHandoffBindings {
    const { rolePrompt, promptTemplate, outputTemplate, evidenceManifest } = resolveReviewerHandoffArtifactBindings(options);
    return {
        rolePromptPath: rolePrompt?.artifactPath || null,
        rolePromptSha256: rolePrompt?.artifactSha256 || null,
        promptTemplatePath: promptTemplate.artifactPath,
        promptTemplateSha256: promptTemplate.artifactSha256,
        outputTemplatePath: outputTemplate.artifactPath,
        outputTemplateSha256: outputTemplate.artifactSha256,
        evidenceManifestPath: evidenceManifest.artifactPath,
        evidenceManifestSha256: evidenceManifest.artifactSha256
    };
}

export function getReviewTreeStateSha256(reviewContext: Record<string, unknown>): string {
    const treeState = reviewContext.tree_state
        && typeof reviewContext.tree_state === 'object'
        && !Array.isArray(reviewContext.tree_state)
        ? reviewContext.tree_state as Record<string, unknown>
        : null;
    return treeState
        ? getStringField(treeState, 'tree_state_sha256', 'treeStateSha256').toLowerCase()
        : '';
}

export function getReviewTreeStateLaunchSummary(reviewContext: Record<string, unknown>): Record<string, unknown> | null {
    const treeState = reviewContext.tree_state
        && typeof reviewContext.tree_state === 'object'
        && !Array.isArray(reviewContext.tree_state)
        ? reviewContext.tree_state as Record<string, unknown>
        : null;
    if (!treeState) {
        return null;
    }
    return {
        tree_state_sha256: getStringField(treeState, 'tree_state_sha256', 'treeStateSha256').toLowerCase(),
        detection_source: getStringField(treeState, 'detection_source', 'detectionSource'),
        use_staged: treeState.use_staged === true,
        include_untracked: treeState.include_untracked === true,
        changed_files: Array.isArray(treeState.changed_files) ? treeState.changed_files : [],
        stale_staged_snapshot_files: Array.isArray(treeState.stale_staged_snapshot_files)
            ? treeState.stale_staged_snapshot_files
            : []
    };
}

export function resolveProviderLaunchMetadata(runtimeIdentity: ReturnType<typeof resolveRuntimeReviewerIdentity>): {
    provider: string | null;
    launchTool: string;
    launchInstruction: string;
} {
    const provider = runtimeIdentity.execution_provider || null;
    return {
        provider,
        launchTool: provider || 'delegated_subagent',
        launchInstruction: 'Launch a fresh reviewer with isolated context using your own subagent tool. Stop only when no reviewer can be started at all.'
    };
}
