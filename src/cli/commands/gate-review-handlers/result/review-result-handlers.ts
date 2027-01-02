import * as fs from 'node:fs';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION } from '../../../../gate-runtime/reviewer-session-contract';
import { assertRequiredUpstreamReviewDependencies } from '../../../../gates/review/review-dependencies';
import { assertReviewLifecycleGuard } from '../../../../gates/review/review-lifecycle-guard';
import {
    persistReviewOutputCorrectionTransportSelection,
    REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE,
    type ReviewOutputCorrectionSessionAvailability
} from '../../../../gates/review/review-output-correction';
import { normalizePath } from '../../../../gates/shared/helpers';
import { captureReviewArtifactFile, restoreReviewArtifactFile } from './review-artifact-family-rollback';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { parseReviewLaneCommand, withReviewLaneCommandLocks } from './review-lane-command';
import { getReviewTaskTimelinePath } from './review-launch-history';
import {
    printCorrectionNextStep,
    readCanonicalCorrectionPackage,
    REVIEW_OUTPUT_CORRECTION_TRANSPORT_LOCK,
    runReviewOutputCorrectionCommand,
    type ReviewOutputCorrectionCommand
} from './review-output-correction-command';
import { handleRecordReviewOutputCorrectionResponse } from './review-output-correction-response';
import {
    correctionTransportEventMatchesPersistedSelection,
    emitCorrectionTransportSelection,
    resolveFrozenTransportSelection,
    type PersistedCorrectionTransportSelection
} from './review-output-correction-transport-selection';
import { runReviewOutputSelfCheck } from './review-output-self-check';
import { recordReviewReceiptFromArtifacts } from './review-receipt-recording';
import {
    type ReviewResultHandlers,
    type ReviewResultHandlersDependencies,
    recordReviewOutputCorrectionTransportOptionDefinitions,
    recordReviewReceiptOptionDefinitions,
    recordReviewResultOptionDefinitions
} from './review-result-handler-contract';
import { recordReviewResult, type ReviewLaneCommand } from './review-result-recording';

export { restoreReviewerLaunchArtifactTextForResultRollback } from './review-accepted-correction-launch';
export {
    recoverReviewArtifactFamilyRollbackIfPresent,
    restoreReviewArtifactFamily,
    restoreReviewArtifactFile
} from './review-artifact-family-rollback';
export { restoreFollowUpTaskOpenLowFindingsFromReceipts } from './review-open-low-findings';
export { reviewSelfCheckAccessDiagnostic } from './review-output-self-check';

const REVIEW_RESULT_LOCK = { fileName: '.record-review-result.lock', ownerName: 'record-review-result' };

async function recordReviewReceipt(
    { options, repoRoot, taskId, reviewType }: ReviewLaneCommand,
    dependencies: ReviewResultHandlersDependencies
): Promise<void> {
    assertReviewLifecycleGuard(repoRoot, taskId, 'record-review-receipt', 'review_phase');
    const { preflightPath, artifactPath, contextPath } = dependencies.resolveCanonicalReviewPaths(
        repoRoot,
        taskId,
        reviewType,
        options.preflightPath,
        options.reviewContextPath
    );
    const { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason } = dependencies.parseReviewerIdentity(
        options,
        "ReviewerExecutionMode is required. Expected 'delegated_subagent'."
    );
    const preflightPayload = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    assertRequiredUpstreamReviewDependencies({
        taskId,
        preflightPath,
        preflightPayload,
        reviewType,
        timelineEvents: readDependencyTimelineEvents(getReviewTaskTimelinePath(repoRoot, taskId)),
        taskModePath: String(options.taskModePath || '').trim()
    });
    const receiptPath = await recordReviewReceiptFromArtifacts({
        repoRoot,
        taskId,
        reviewType,
        preflightPath,
        artifactPath,
        contextPath,
        rawReviewOutputPath: artifactPath,
        rawReviewOutputSha256: fileSha256(artifactPath),
        rawReviewOutputSourceMtimeUtc: fs.statSync(artifactPath).mtime.toISOString(),
        taskModePath: String(options.taskModePath || '').trim(),
        reviewerExecutionMode,
        reviewerIdentity,
        reviewerFallbackReason,
        requireStrictBindingMetadata: !!options.reviewContextPath
    }, dependencies);
    console.log(`REVIEW_RECORDED: ${reviewType} (Receipt: ${normalizePath(receiptPath)})`);
    console.log(`ReviewerCleanup: ${REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION}`);
}

async function handleRecordReviewReceipt(
    gateArgv: string[],
    dependencies: ReviewResultHandlersDependencies
): Promise<void> {
    const command = parseReviewLaneCommand(gateArgv, recordReviewReceiptOptionDefinitions());
    await withReviewLaneCommandLocks(command, [REVIEW_RESULT_LOCK],
        // Parsing again under the lock repeats the check that the preflight has not been reset meanwhile.
        async () => recordReviewReceipt(parseReviewLaneCommand(gateArgv, recordReviewReceiptOptionDefinitions()), dependencies)
    );
}

async function handleRecordReviewResult(
    gateArgv: string[],
    dependencies: ReviewResultHandlersDependencies
): Promise<void> {
    const command = parseReviewLaneCommand(gateArgv, recordReviewResultOptionDefinitions());
    if (command.options.checkOnly === true) {
        await runReviewOutputSelfCheck(command, command.options, dependencies);
        return;
    }
    await withReviewLaneCommandLocks(
        command,
        [{ fileName: REVIEW_OUTPUT_CORRECTION_TRANSPORT_LOCK, ownerName: 'review-output-correction-transport' }, REVIEW_RESULT_LOCK],
        // Parsing again under the lock repeats the check that the preflight has not been reset meanwhile.
        async () => recordReviewResult(parseReviewLaneCommand(gateArgv, recordReviewResultOptionDefinitions()), dependencies)
    );
}

async function recordReviewOutputCorrectionTransport(command: ReviewOutputCorrectionCommand): Promise<void> {
    const { options, repoRoot, taskId, reviewType } = command;
    assertReviewLifecycleGuard(repoRoot, taskId, 'record-review-output-correction-transport', 'review_phase');
    const { artifact: correctionArtifact, artifactPath: correctionArtifactPath } = readCanonicalCorrectionPackage(
        command,
        'Correction transport selection'
    );
    const sessionAvailability = String(options.sessionAvailability || '').trim().toLowerCase();
    if (!['closed', 'stateless'].includes(sessionAvailability)) {
        throw new Error(
            "Correction transport selection requires fail-closed --session-availability 'closed' or 'stateless'. " +
            'Live continuation is frozen only with an authenticated corrected response in record-review-result.'
        );
    }
    const reviewerIdentity = String(options.reviewerIdentity || '').trim();
    const providerInvocationId = String(options.providerInvocationId || '').trim();
    const attestationSource = String(options.attestationSource || '').trim().toLowerCase()
        || REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE;
    const timelinePath = getReviewTaskTimelinePath(repoRoot, taskId);
    const existingEvents = readDependencyTimelineEvents(timelinePath);
    const emitPersistedTransportSelection = (selection: PersistedCorrectionTransportSelection): Promise<void> =>
        emitCorrectionTransportSelection(repoRoot, selection, { taskId, reviewType, reviewerIdentity, providerInvocationId });
    if (correctionArtifact.transport_binding?.session_availability !== 'pending') {
        const frozen = resolveFrozenTransportSelection(correctionArtifact, correctionArtifactPath, {
            reviewType, sessionAvailability, reviewerIdentity, providerInvocationId, attestationSource
        }, existingEvents);
        if (frozen.status === 'unrecorded') {
            await emitPersistedTransportSelection(frozen.selection);
        }
        console.log(frozen.status === 'recorded'
            ? `REVIEW_OUTPUT_CORRECTION_TRANSPORT_ALREADY_RECORDED: ${reviewType}`
            : `REVIEW_OUTPUT_CORRECTION_TRANSPORT_RECOVERED: ${reviewType}`);
        console.log(`SelectedTransport: ${correctionArtifact.recovery.selected_transport}`);
        printCorrectionNextStep(repoRoot, taskId);
        return;
    }
    const correctionArtifactSnapshot = captureReviewArtifactFile(repoRoot, correctionArtifactPath);
    let persisted: ReturnType<typeof persistReviewOutputCorrectionTransportSelection> | null = null;
    try {
        persisted = persistReviewOutputCorrectionTransportSelection({
            repoRoot,
            artifactPath: correctionArtifactPath,
            artifact: correctionArtifact,
            sessionAvailability: sessionAvailability as Extract<
                ReviewOutputCorrectionSessionAvailability,
                'closed' | 'stateless'
            >,
            reviewerIdentity,
            providerInvocationId,
            attestationSource
        });
        await emitPersistedTransportSelection(persisted);
        console.log(`REVIEW_OUTPUT_CORRECTION_TRANSPORT_RECORDED: ${reviewType}`);
        console.log(`SessionAvailability: ${sessionAvailability}`);
        console.log(`SelectedTransport: ${persisted.artifact.recovery.selected_transport}`);
        printCorrectionNextStep(repoRoot, taskId);
    } catch (error) {
        if (!correctionTransportEventMatchesPersistedSelection({
            timelinePath,
            reviewType,
            selection: persisted
        })) {
            restoreReviewArtifactFile(repoRoot, correctionArtifactSnapshot);
        }
        throw error;
    }
}

async function handleRecordReviewOutputCorrectionTransport(gateArgv: string[]): Promise<void> {
    await runReviewOutputCorrectionCommand(gateArgv, recordReviewOutputCorrectionTransportOptionDefinitions(), {
        fileName: REVIEW_OUTPUT_CORRECTION_TRANSPORT_LOCK,
        ownerName: 'record-review-output-correction-transport'
    }, recordReviewOutputCorrectionTransport);
}

export function createReviewResultHandlers(dependencies: ReviewResultHandlersDependencies): ReviewResultHandlers {
    return {
        handleRecordReviewResult: (gateArgv) => handleRecordReviewResult(gateArgv, dependencies),
        handleRecordReviewReceipt: (gateArgv) => handleRecordReviewReceipt(gateArgv, dependencies),
        handleRecordReviewOutputCorrectionTransport,
        handleRecordReviewOutputCorrectionResponse: (argv) => handleRecordReviewOutputCorrectionResponse(argv, dependencies)
    };
}
