import * as path from 'node:path';
import { resolveGardaCliPrefix } from '../../../../core/garda-cli-prefix';
import { assertValidTaskId } from '../../../../gate-runtime/task-events';
import {
    getReviewOutputCorrectionArtifactPath,
    getReviewOutputCorrectionLaunchArtifactPath,
    readReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionArtifact
} from '../../../../gates/review/review-output-correction';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import { normalizePathValue } from '../../cli-helpers';
import { parseGateOptions as parseOptions } from '../../gate-reset-preflight';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { withReviewerLaunchLaneTransaction } from '../launch/reviewer-launch-lane-transaction';
import { assertCanonicalReviewTypeId } from '../review-lane-contract';
import { getReviewLaneLockPath, withReviewLaneLock } from './review-lane-locks';

export const REVIEW_OUTPUT_CORRECTION_TRANSPORT_LOCK = '.record-review-output-correction-transport.lock';

export interface ReviewOutputCorrectionCommand {
    options: ParsedOptionsRecord;
    repoRoot: string;
    taskId: string;
    reviewType: string;
}

type CommandOptionDefinitions = Parameters<typeof parseOptions>[1];

function parseReviewOutputCorrectionCommand(
    gateArgv: string[],
    definitions: CommandOptionDefinitions
): ReviewOutputCorrectionCommand {
    const { options: rawOptions } = parseOptions(gateArgv, definitions, { allowPositionals: false });
    const options = rawOptions as ParsedOptionsRecord;
    const taskId = assertValidTaskId(options.taskId);
    const reviewType = assertCanonicalReviewTypeId(options.reviewType);
    return { options, repoRoot: normalizePathValue(options.repoRoot || '.'), taskId, reviewType };
}

function resolveCanonicalReviewArtifactPath({ repoRoot, taskId, reviewType }: ReviewOutputCorrectionCommand): string {
    return gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-${reviewType}.md`));
}

/** Correction commands exclude launch changes of the same correction and other writers of the given lock. */
export async function runReviewOutputCorrectionCommand(
    gateArgv: string[],
    definitions: CommandOptionDefinitions,
    lock: { fileName: string; ownerName: string },
    action: (command: ReviewOutputCorrectionCommand) => Promise<void>
): Promise<void> {
    const command = parseReviewOutputCorrectionCommand(gateArgv, definitions);
    const launchArtifactPath = getReviewOutputCorrectionLaunchArtifactPath(resolveCanonicalReviewArtifactPath(command));
    const lockPath = getReviewLaneLockPath(command, lock.fileName);
    await withReviewerLaunchLaneTransaction(launchArtifactPath, () => withReviewLaneLock(
        lockPath,
        `${lock.ownerName}:${command.taskId}:${command.reviewType}`,
        // Parsing again under the lock repeats the containment check of the paths the command reads.
        async () => action(parseReviewOutputCorrectionCommand(gateArgv, definitions))
    ));
}

/** Read the canonical correction package; `subject` names the refused operation in the error. */
export function readCanonicalCorrectionPackage(
    command: ReviewOutputCorrectionCommand,
    subject: string
): { artifact: ReviewOutputCorrectionArtifact; artifactPath: string } {
    const artifactPath = getReviewOutputCorrectionArtifactPath(resolveCanonicalReviewArtifactPath(command));
    const suppliedArtifactPath = path.resolve(
        command.repoRoot,
        String(command.options.correctionArtifactPath || '').trim()
    );
    if (normalizePath(suppliedArtifactPath).toLowerCase() !== normalizePath(artifactPath).toLowerCase()) {
        throw new Error(`${subject} requires canonical artifact '${normalizePath(artifactPath)}'.`);
    }
    const { artifact, violations } = readReviewOutputCorrectionArtifact(artifactPath);
    if (violations.length > 0 || !artifact) {
        throw new Error(`${subject} requires intact correction evidence: ${violations.join(' ')}`);
    }
    return { artifact, artifactPath };
}

export function printCorrectionNextStep(repoRoot: string, taskId: string): void {
    console.log(`NextStep: ${resolveGardaCliPrefix(repoRoot)} next-step "${taskId}" --repo-root "."`);
}
