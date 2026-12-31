import * as path from 'node:path';

import {
    getBundleCliCommand,
    getSourceCliCommand,
    resolveBundleNameForTarget
} from '../../../../core/constants';
import { quoteCommandValue } from '../../../../core/command-quoting';
import { REVIEWER_PROVIDER_HINT, REVIEWER_PROVIDER_PLACEHOLDER } from '../../../../gate-runtime/review/reviewer-provider-model';
import {
    REVIEW_CONTEXT_OPAQUE_HANDOFF_INSTRUCTION,
    REVIEWER_LAUNCH_ACCESS,
    REVIEWER_ONE_SHOT_LAUNCH_DEFAULT_INSTRUCTION,
    REVIEWER_REAL_SUBAGENT_OR_STOP_INSTRUCTION
} from '../../../../gate-runtime/reviewer-session-contract';
import {
    REVIEWER_CALLER_OUTPUT_CHECK_NOTE,
    REVIEWER_RETURNED_OUTPUT_SAVE_NOTE,
    REVIEWER_START_PLACEHOLDER_NOTE,
    SECURITY_REVIEW_OTHER_MODEL_NOTE
} from '../../../../gates/review/reviewer-execution-contract';
import { isOrchestratorSourceCheckout, normalizePath } from '../../../../gates/shared/helpers';

export interface ReviewerLaunchCommandTemplateOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewContextPath: string;
    launchArtifactPath: string;
    launchInputArtifactPath: string;
    launchInputArtifactSha256: string;
    copyPasteReviewerLaunchPromptSha256: string;
    /** The client whose own reviewer this launch starts. */
    reviewerProvider: string | null;
}

interface ReviewerLaunchInputCommandTemplateOptions extends ReviewerLaunchCommandTemplateOptions {
    launchInputMode: 'copy_paste_prompt' | 'launch_artifact_path';
}

const RESOLVED_REVIEWER_IDENTITY_PLACEHOLDER = '<agent:resolved-provider-reviewer-id-from-delegated-agent>';
const PROVIDER_INVOCATION_ID_PLACEHOLDER = '<provider-owned invocation id from delegated reviewer launch result>';
const PROVIDER_ATTESTATION_SOURCE_PLACEHOLDER = '<provider-owned attestation source from delegated reviewer launch result>';
const PROVIDER_FAILURE_REASON_PLACEHOLDER = '<replace with provider/controller failure reason>';

function quoteLaunchCommandValue(value: string): string {
    const normalizedValue = value.replace(/\\/g, '/');
    if (normalizedValue.includes("'")) {
        return quoteCommandValue(normalizedValue);
    }
    return `'${normalizedValue}'`;
}

function toRepoRelativeLaunchCommandPath(repoRoot: string, artifactPath: string): string {
    if (/^<[^>]+>$/.test(String(artifactPath || '').trim())) {
        return artifactPath;
    }
    const relativePath = path.relative(repoRoot, artifactPath);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        return normalizePath(artifactPath);
    }
    return normalizePath(relativePath);
}

function buildLaunchCommandCliPrefix(repoRoot: string): string {
    return isOrchestratorSourceCheckout(repoRoot)
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleNameForTarget(repoRoot));
}

export function buildPreparedReviewerLaunchNextAction(handoffArtifactNames: string): string {
    return (
        `Launch a fresh delegated reviewer once with ${handoffArtifactNames} as opaque handoff artifacts using the exact CopyPasteReviewerLaunchPrompt or reviewer-facing ReviewerLaunchInputArtifactPath. ` +
        'Use ReviewerLaunchArtifactPath only as main-agent control metadata, not as the clean-context reviewer prompt. ' +
        `${REVIEWER_ONE_SHOT_LAUNCH_DEFAULT_INSTRUCTION} ` +
        `${REVIEWER_REAL_SUBAGENT_OR_STOP_INSTRUCTION} ` +
        'Do not open or summarize the generated review context in the main agent. Then update only the ' +
        'after_launch_required_updates fields while preserving the prepared hashes. ' +
        'Run record-reviewer-delegation-started as soon as the provider launch returns the reviewer id. ' +
        'If the reviewer returns a transport or runtime error without valid review output, run record-reviewer-launch-failed and do not run complete-reviewer-launch. ' +
        'After successful review, pipe the exact final JSON to complete-reviewer-launch with --review-output-stdin. Garda saves the report at the assigned path.'
    );
}

/** What the main agent may need while it launches a reviewer and is not printed with the launch. */
export function buildReviewerLauncherInstructions(reviewType: string): string[] {
    return [
        ...(reviewType === 'security' ? [SECURITY_REVIEW_OTHER_MODEL_NOTE] : []),
        REVIEW_CONTEXT_OPAQUE_HANDOFF_INSTRUCTION,
        `${REVIEWER_LAUNCH_ACCESS} Run --check-only before completion.`,
        REVIEWER_START_PLACEHOLDER_NOTE,
        REVIEWER_PROVIDER_HINT,
        'For launch_artifact_path mode, pass reviewer_launch_input_artifact_sha256 to --launch-input-sha256; '
            + 'launch_input_sha256 and launch_input_artifact_sha256 are artifact JSON fields, not CLI flags.',
        REVIEWER_RETURNED_OUTPUT_SAVE_NOTE,
        REVIEWER_CALLER_OUTPUT_CHECK_NOTE
    ];
}

function buildLaunchInputCommandArguments(options: ReviewerLaunchInputCommandTemplateOptions): string[] {
    const argumentsForMode = [
        '--launch-input-mode', quoteLaunchCommandValue(options.launchInputMode)
    ];
    if (options.launchInputMode === 'launch_artifact_path') {
        argumentsForMode.push(
            '--launch-input-artifact-path',
            quoteLaunchCommandValue(toRepoRelativeLaunchCommandPath(options.repoRoot, options.launchInputArtifactPath))
        );
    }
    argumentsForMode.push(
        '--launch-input-sha256',
        quoteLaunchCommandValue(
            options.launchInputMode === 'launch_artifact_path'
                ? options.launchInputArtifactSha256
                : options.copyPasteReviewerLaunchPromptSha256
        )
    );
    return argumentsForMode;
}

export function buildRecordReviewerDelegationStartedCommandTemplate(
    options: ReviewerLaunchInputCommandTemplateOptions
): string {
    const cliPrefix = buildLaunchCommandCliPrefix(options.repoRoot);
    return [
        `${cliPrefix} gate record-reviewer-delegation-started`,
        '--task-id', quoteLaunchCommandValue(options.taskId),
        '--review-type', quoteLaunchCommandValue(options.reviewType),
        '--review-context-path', quoteLaunchCommandValue(toRepoRelativeLaunchCommandPath(options.repoRoot, options.reviewContextPath)),
        '--reviewer-execution-mode', quoteLaunchCommandValue('delegated_subagent'),
        '--reviewer-identity', quoteLaunchCommandValue(RESOLVED_REVIEWER_IDENTITY_PLACEHOLDER),
        '--reviewer-launch-artifact-path', quoteLaunchCommandValue(toRepoRelativeLaunchCommandPath(options.repoRoot, options.launchArtifactPath)),
        '--provider-invocation-id', quoteLaunchCommandValue(PROVIDER_INVOCATION_ID_PLACEHOLDER),
        '--attestation-source', quoteLaunchCommandValue(PROVIDER_ATTESTATION_SOURCE_PLACEHOLDER),
        '--reviewer-provider', quoteLaunchCommandValue(options.reviewerProvider || REVIEWER_PROVIDER_PLACEHOLDER),
        ...buildLaunchInputCommandArguments(options),
        '--fork-context', 'false',
        '--repo-root', quoteLaunchCommandValue('.')
    ].join(' ');
}

export function buildCompleteReviewerLaunchCommandTemplate(
    options: ReviewerLaunchInputCommandTemplateOptions
): string {
    const cliPrefix = buildLaunchCommandCliPrefix(options.repoRoot);
    return [
        `${cliPrefix} gate complete-reviewer-launch`,
        '--task-id', quoteLaunchCommandValue(options.taskId),
        '--review-type', quoteLaunchCommandValue(options.reviewType),
        '--review-context-path', quoteLaunchCommandValue(toRepoRelativeLaunchCommandPath(options.repoRoot, options.reviewContextPath)),
        '--reviewer-execution-mode', quoteLaunchCommandValue('delegated_subagent'),
        '--reviewer-identity', quoteLaunchCommandValue(RESOLVED_REVIEWER_IDENTITY_PLACEHOLDER),
        '--reviewer-launch-artifact-path', quoteLaunchCommandValue(toRepoRelativeLaunchCommandPath(options.repoRoot, options.launchArtifactPath)),
        '--provider-invocation-id', quoteLaunchCommandValue(PROVIDER_INVOCATION_ID_PLACEHOLDER),
        '--attestation-source', quoteLaunchCommandValue(PROVIDER_ATTESTATION_SOURCE_PLACEHOLDER),
        ...buildLaunchInputCommandArguments(options),
        '--fork-context', 'false',
        '--record-invocation',
        '--repo-root', quoteLaunchCommandValue('.')
    ].join(' ');
}

export function buildRecordReviewerLaunchFailedCommandTemplate(options: ReviewerLaunchCommandTemplateOptions): string {
    const cliPrefix = buildLaunchCommandCliPrefix(options.repoRoot);
    return [
        `${cliPrefix} gate record-reviewer-launch-failed`,
        '--task-id', quoteLaunchCommandValue(options.taskId),
        '--review-type', quoteLaunchCommandValue(options.reviewType),
        '--review-context-path', quoteLaunchCommandValue(toRepoRelativeLaunchCommandPath(options.repoRoot, options.reviewContextPath)),
        '--reviewer-execution-mode', quoteLaunchCommandValue('delegated_subagent'),
        '--reviewer-identity', quoteLaunchCommandValue(RESOLVED_REVIEWER_IDENTITY_PLACEHOLDER),
        '--reviewer-launch-artifact-path', quoteLaunchCommandValue(toRepoRelativeLaunchCommandPath(options.repoRoot, options.launchArtifactPath)),
        '--provider-invocation-id', quoteLaunchCommandValue(PROVIDER_INVOCATION_ID_PLACEHOLDER),
        '--failure-reason', quoteLaunchCommandValue(PROVIDER_FAILURE_REASON_PLACEHOLDER),
        '--repo-root', quoteLaunchCommandValue('.')
    ].join(' ');
}
