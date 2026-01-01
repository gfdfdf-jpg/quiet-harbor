import {
    getStringField,
    normalizeReviewerLaunchInputMode,
    REVIEWER_LAUNCH_INPUT_MODE_COPY_PASTE_PROMPT,
    REVIEWER_LAUNCH_INPUT_MODE_LAUNCH_ARTIFACT_PATH
} from './review-launch-artifact-fields';
import { fileSha256, gateHelpers, normalizePath } from './review-launch-entrypoints';
import { stringSha256 } from './review-launch-input-attestation';

/** What a launch artifact records about the prompt or input file the reviewer was started with. */
export function readLaunchInputFields(artifact: Record<string, unknown>) {
    const rawMode = getStringField(artifact, 'launch_input_mode', 'launchInputMode');
    return {
        copyPastePrompt: getStringField(
            artifact,
            'copy_paste_reviewer_launch_prompt',
            'copyPasteReviewerLaunchPrompt'
        ),
        copyPastePromptSha256: getStringField(
            artifact,
            'copy_paste_reviewer_launch_prompt_sha256',
            'copyPasteReviewerLaunchPromptSha256'
        ).toLowerCase(),
        rawMode,
        mode: normalizeReviewerLaunchInputMode(rawMode),
        sha256: getStringField(artifact, 'launch_input_sha256', 'launchInputSha256').toLowerCase(),
        artifactPath: getStringField(artifact, 'launch_input_artifact_path', 'launchInputArtifactPath'),
        artifactSha256: getStringField(artifact, 'launch_input_artifact_sha256', 'launchInputArtifactSha256').toLowerCase(),
        preparedArtifactSha256: getStringField(
            artifact,
            'prepared_reviewer_launch_artifact_sha256',
            'preparedReviewerLaunchArtifactSha256'
        ).toLowerCase(),
        reviewerInputArtifactPath: getStringField(
            artifact,
            'reviewer_launch_input_artifact_path',
            'reviewerLaunchInputArtifactPath'
        ),
        reviewerInputArtifactSha256: getStringField(
            artifact,
            'reviewer_launch_input_artifact_sha256',
            'reviewerLaunchInputArtifactSha256'
        ).toLowerCase()
    };
}

export type LaunchInputFields = ReturnType<typeof readLaunchInputFields>;

export function resolveReviewerInputArtifactPath(repoRoot: string, launchInput: LaunchInputFields): string | null {
    return launchInput.reviewerInputArtifactPath
        ? gateHelpers.resolvePathInsideRepo(launchInput.reviewerInputArtifactPath, repoRoot, { allowMissing: true })
        : null;
}

/** The attested input file must be the reviewer-facing one, with the bytes that were pinned at preparation. */
function findLaunchInputFileViolation(repoRoot: string, launchInput: LaunchInputFields): string | null {
    if (!launchInput.artifactPath) {
        return 'launch_input_artifact_path is required for launch_artifact_path mode';
    }
    const resolvedArtifactPath = gateHelpers.resolvePathInsideRepo(launchInput.artifactPath, repoRoot, { allowMissing: true });
    const resolvedReviewerInputPath = resolveReviewerInputArtifactPath(repoRoot, launchInput);
    if (!resolvedArtifactPath) {
        return 'launch_input_artifact_path could not be resolved inside the repository';
    }
    const reviewerInputPathKey = resolvedReviewerInputPath
        ? normalizePath(resolvedReviewerInputPath).toLowerCase()
        : '';
    if (!reviewerInputPathKey) {
        return 'reviewer_launch_input_artifact_path is required for launch_artifact_path attestation';
    }
    if (normalizePath(resolvedArtifactPath).toLowerCase() !== reviewerInputPathKey) {
        return 'launch_input_artifact_path must match ReviewerLaunchInputArtifactPath; ' +
            'ReviewerLaunchArtifactPath control metadata is not valid reviewer launch input';
    }
    const actualSha256 = fileSha256(resolvedArtifactPath) || '';
    if (!actualSha256) {
        return 'ReviewerLaunchInputArtifactPath must be hashable';
    }
    if (!/^[0-9a-f]{64}$/.test(launchInput.reviewerInputArtifactSha256)) {
        return 'reviewer_launch_input_artifact_sha256 is required for ReviewerLaunchInputArtifactPath attestation';
    }
    if (actualSha256 !== launchInput.reviewerInputArtifactSha256) {
        return 'ReviewerLaunchInputArtifactPath contents must match the immutable prepare-time handoff hash';
    }
    if (launchInput.artifactSha256 && actualSha256 !== launchInput.artifactSha256) {
        return 'launch_input_artifact_sha256 must match ReviewerLaunchInputArtifactPath contents';
    }
    if (launchInput.sha256 && actualSha256 !== launchInput.sha256) {
        return 'launch_input_sha256 must match ReviewerLaunchInputArtifactPath contents';
    }
    return null;
}

function getLaunchInputArtifactViolations(repoRoot: string, launchInput: LaunchInputFields): string[] {
    const { sha256, artifactSha256, preparedArtifactSha256 } = launchInput;
    const violations: string[] = [];
    const fileViolation = findLaunchInputFileViolation(repoRoot, launchInput);
    if (fileViolation) {
        violations.push(fileViolation);
    }
    if (!artifactSha256) {
        violations.push('launch_input_artifact_sha256 is required for launch_artifact_path mode');
    }
    if (!preparedArtifactSha256) {
        violations.push('prepared_reviewer_launch_artifact_sha256 is required for launch_artifact_path mode');
    }
    if (artifactSha256 && preparedArtifactSha256 && artifactSha256 !== preparedArtifactSha256) {
        violations.push('launch_input_artifact_sha256 must match prepared_reviewer_launch_artifact_sha256');
    }
    if (sha256 && preparedArtifactSha256 && sha256 !== preparedArtifactSha256) {
        violations.push('launch_input_sha256 must match prepared_reviewer_launch_artifact_sha256 for launch_artifact_path mode');
    }
    return violations;
}

/** Every launched artifact must attest its input; an unfinished one only when it already records part of it. */
export function getLaunchInputFidelityViolations(
    repoRoot: string,
    launchInput: LaunchInputFields,
    isLaunched: boolean
): string[] {
    const { copyPastePrompt, copyPastePromptSha256, rawMode, mode, sha256 } = launchInput;
    const launchInputFidelityRequired = isLaunched || Boolean(
        copyPastePrompt
        || copyPastePromptSha256
        || rawMode
        || sha256
        || launchInput.artifactPath
        || launchInput.artifactSha256
        || launchInput.preparedArtifactSha256
    );
    if (!launchInputFidelityRequired) {
        return [];
    }
    const violations: string[] = [];
    if (!copyPastePrompt) {
        violations.push('copy_paste_reviewer_launch_prompt is required for launch input fidelity');
    }
    if (!copyPastePromptSha256) {
        violations.push('copy_paste_reviewer_launch_prompt_sha256 is required');
    } else if (!/^[0-9a-f]{64}$/.test(copyPastePromptSha256)) {
        violations.push('copy_paste_reviewer_launch_prompt_sha256 must be a lowercase sha256 hex digest');
    } else if (copyPastePrompt && copyPastePromptSha256 !== stringSha256(copyPastePrompt)) {
        violations.push('copy_paste_reviewer_launch_prompt_sha256 must match copy_paste_reviewer_launch_prompt');
    }
    if (!rawMode) {
        violations.push('launch_input_mode is required');
    } else if (!mode) {
        violations.push(
            `launch_input_mode must be '${REVIEWER_LAUNCH_INPUT_MODE_COPY_PASTE_PROMPT}' ` +
            `or '${REVIEWER_LAUNCH_INPUT_MODE_LAUNCH_ARTIFACT_PATH}'`
        );
    }
    if (!sha256) {
        violations.push('launch_input_sha256 is required');
    } else if (!/^[0-9a-f]{64}$/.test(sha256)) {
        violations.push('launch_input_sha256 must be a lowercase sha256 hex digest');
    } else if (
        mode === REVIEWER_LAUNCH_INPUT_MODE_COPY_PASTE_PROMPT
        && copyPastePromptSha256
        && sha256 !== copyPastePromptSha256
    ) {
        violations.push('launch_input_sha256 must match copy_paste_reviewer_launch_prompt_sha256 for copy_paste_prompt mode');
    } else if (mode === REVIEWER_LAUNCH_INPUT_MODE_LAUNCH_ARTIFACT_PATH) {
        return [...violations, ...getLaunchInputArtifactViolations(repoRoot, launchInput)];
    }
    return violations;
}
