import { REVIEWER_PROVIDER_HINT } from '../../../../gate-runtime/review/reviewer-provider-model';
import { REVIEW_CONTEXT_OPAQUE_HANDOFF_INSTRUCTION } from '../../../../gate-runtime/reviewer-session-contract';
import { buildOperatorNextActionBlock } from '../../../../gates/shared/operator-action-output';
import type { SupersededReviewerLaunchArtifactSnapshot } from './review-launch-artifact-fields';
import type {
    PreparedReviewerLaunchCommandSet,
    ReviewerLaunchAttempt,
    ReviewerLaunchHandoff
} from './reviewer-launch-attempt';
import {
    buildReviewerLaunchNextAction,
    printReviewerLaunchHandoffLines
} from './reviewer-launch-command-templates';
import type { PublishedReviewerLaunch } from './reviewer-launch-publication';

export interface ReviewerLaunchOutputDependencies {
    LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY: typeof import('../index').LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY;
    printCopyPasteReviewerLaunchPrompt: typeof import('../index').printCopyPasteReviewerLaunchPrompt;
    REVIEWER_LAUNCH_COMPLETION_FIELD_HINTS: typeof import('../index').REVIEWER_LAUNCH_COMPLETION_FIELD_HINTS;
    toReviewerHandoffAbsolutePath: typeof import('../index').toReviewerHandoffAbsolutePath;
}

/** The part of a launch that both the current and the newly published listing show. */
export interface PreparedReviewerLaunchListing {
    readonly handoff: ReviewerLaunchHandoff;
    readonly commands: PreparedReviewerLaunchCommandSet;
    readonly preparedLaunchEventSha256: string;
    readonly launchArtifactSha256: string;
    readonly launchInputArtifactSha256: string;
}

function printLaunchBindings(
    attempt: ReviewerLaunchAttempt,
    listing: PreparedReviewerLaunchListing,
    summary: { reason: string; detailsHint: string },
    deps: ReviewerLaunchOutputDependencies
): void {
    const { identity, inputs, launchArtifactPath } = attempt;
    const { handoffBindings, scopedDiffHandoffPaths } = inputs;
    const toAbsolutePath = (artifactPath: string): string =>
        deps.toReviewerHandoffAbsolutePath(attempt.repoRoot, artifactPath);
    console.log(buildOperatorNextActionBlock({
        status: 'PASSED',
        gate: 'prepare-reviewer-launch',
        action: 'Launch one clean-context delegated reviewer',
        reason: summary.reason,
        commandReference: 'launch the reviewer with exactly one handoff mode, then run the matching RecordReviewerDelegationStarted*Command below',
        detailsPath: launchArtifactPath,
        detailsHint: summary.detailsHint
    }).join('\n'));
    console.log('');
    console.log(`REVIEWER_LAUNCH_PREPARED: ${identity.reviewType}`);
    console.log(`ReviewerIdentity: ${identity.reviewerIdentity}`);
    console.log(`RepoRoot: ${toAbsolutePath(attempt.repoRoot)}`);
    console.log(`ReviewContextPath: ${toAbsolutePath(attempt.contextPath)}`);
    console.log(`ReviewContextSha256: ${identity.reviewContextSha256}`);
    console.log(`RoutingEventSha256: ${identity.routingEventSha256}`);
    console.log(`LaunchBindingSha256: ${attempt.launchBindingSha256}`);
    console.log(`PreparedLaunchEventSha256: ${listing.preparedLaunchEventSha256}`);
    console.log(`ReviewerLaunchAttemptId: ${attempt.reviewerLaunchAttemptId}`);
    if (handoffBindings.rolePromptPath) {
        console.log(`RolePromptPath: ${toAbsolutePath(handoffBindings.rolePromptPath)}`);
    }
    console.log(`ReviewerPromptPath: ${toAbsolutePath(inputs.promptPath)}`);
    console.log(`PromptTemplatePath: ${toAbsolutePath(handoffBindings.promptTemplatePath)}`);
    console.log(`OutputTemplatePath: ${toAbsolutePath(handoffBindings.outputTemplatePath)}`);
    console.log(`EvidenceManifestPath: ${toAbsolutePath(handoffBindings.evidenceManifestPath)}`);
    console.log(`ReviewOutputPath: ${toAbsolutePath(listing.handoff.reviewOutputPath)}`);
    if (scopedDiffHandoffPaths.metadataPath) {
        console.log(`ScopedDiffMetadataPath: ${scopedDiffHandoffPaths.metadataPath}`);
    }
    if (scopedDiffHandoffPaths.outputPath) {
        console.log(`ScopedDiffPath: ${scopedDiffHandoffPaths.outputPath}`);
    }
    if (scopedDiffHandoffPaths.cachePath) {
        console.log(`ScopedDiffCachePath: ${scopedDiffHandoffPaths.cachePath}`);
    }
    if (inputs.reviewTreeStateSha256) {
        console.log(`ReviewTreeStateSha256: ${inputs.reviewTreeStateSha256}`);
    }
    console.log(`ReviewerLaunchArtifactPath: ${toAbsolutePath(launchArtifactPath)}`);
    console.log(`ReviewerLaunchArtifactSha256: ${listing.launchArtifactSha256}`);
    console.log(`ReviewerLaunchInputArtifactPath: ${toAbsolutePath(attempt.launchInputArtifactPath)}`);
    console.log(`ReviewerLaunchInputArtifactSha256: ${listing.launchInputArtifactSha256}`);
    printReviewerLaunchHandoffLines();
    console.log(`CopyPasteReviewerLaunchPromptSha256: ${listing.handoff.copyPasteReviewerLaunchPromptSha256}`);
    console.log('LaunchInputCliFlagHelp: for launch_artifact_path mode, pass ReviewerLaunchInputArtifactSha256 to --launch-input-sha256; launch_input_sha256 and launch_input_artifact_sha256 are artifact JSON fields, not CLI flags.');
    console.log('AttestationState: prepared');
}

function printLaunchCommands(commands: PreparedReviewerLaunchCommandSet): void {
    console.log(`RecordReviewerDelegationStartedLaunchArtifactPathCommand: ${commands.recordDelegationStartedLaunchArtifactPath}`);
    console.log(`RecordReviewerDelegationStartedCopyPastePromptCommand: ${commands.recordDelegationStartedCopyPastePrompt}`);
    console.log(`CompleteReviewerLaunchLaunchArtifactPathCommand: ${commands.completeLaunchArtifactPath}`);
    console.log(`CompleteReviewerLaunchCopyPastePromptCommand: ${commands.completeCopyPastePrompt}`);
    console.log(`RecordReviewerLaunchFailedCommand: ${commands.recordLaunchFailed}`);
}

export function printCurrentReviewerLaunch(
    attempt: ReviewerLaunchAttempt,
    listing: PreparedReviewerLaunchListing,
    deps: ReviewerLaunchOutputDependencies
): void {
    printLaunchBindings(attempt, listing, {
        reason: `Current reviewer launch metadata is already prepared for '${attempt.identity.reviewType}'.`,
        detailsHint: 'Current launch artifact paths, hashes, and copy-paste reviewer instructions are listed below.'
    }, deps);
    console.log('SupersededLaunchArtifact: none');
    printLaunchCommands(listing.commands);
    deps.printCopyPasteReviewerLaunchPrompt(listing.handoff.copyPasteReviewerLaunchPrompt);
    console.log(`NextStep: existing reviewer launch metadata is current; ${buildReviewerLaunchNextAction()}`);
}

export function printPublishedReviewerLaunch(
    attempt: ReviewerLaunchAttempt,
    published: PublishedReviewerLaunch,
    supersededLaunchArtifact: SupersededReviewerLaunchArtifactSnapshot | null,
    deps: ReviewerLaunchOutputDependencies
): void {
    const { providerLaunch } = attempt;
    printLaunchBindings(attempt, published, {
        reason: `Reviewer launch metadata prepared for '${attempt.identity.reviewType}'.`,
        detailsHint: 'Launch artifact paths, hashes, and copy-paste reviewer instructions are listed below.'
    }, deps);
    if (supersededLaunchArtifact) {
        console.log(`SupersededLaunchArtifactSnapshotPath: ${deps.toReviewerHandoffAbsolutePath(attempt.repoRoot, supersededLaunchArtifact.snapshot_path)}`);
        console.log(`SupersededLaunchArtifactSha256: ${supersededLaunchArtifact.artifact_sha256}`);
        console.log(`SupersededLaunchArtifactReason: ${supersededLaunchArtifact.superseded_reason}`);
    }
    console.log(`ControllerLaunchTarget: ${providerLaunch.launchTool}`);
    console.log(`ReviewerProviderHint: ${REVIEWER_PROVIDER_HINT}`);
    console.log(`LaunchInstruction: ${providerLaunch.launchInstruction}`);
    console.log(`HandoffInstruction: ${REVIEW_CONTEXT_OPAQUE_HANDOFF_INSTRUCTION}`);
    console.log(`TrustBoundary: ${deps.LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY}`);
    console.log(`RequiredCompletedFields: ${deps.REVIEWER_LAUNCH_COMPLETION_FIELD_HINTS.join('; ')}`);
    console.log(`PreservePreparedFields: ${published.preservePreparedFields.join(', ')}`);
    printLaunchCommands(published.commands);
    console.log(`RecordInvocationCommand: ${published.recordInvocationCommand}`);
    deps.printCopyPasteReviewerLaunchPrompt(published.handoff.copyPasteReviewerLaunchPrompt);
    console.log(`NextStep: ${buildReviewerLaunchNextAction()}`);
}
