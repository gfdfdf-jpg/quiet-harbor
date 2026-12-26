import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { sameFileIdentity, statFileIdentitySync } from '../../../../core/file-stat';
import { LOST_LAUNCH_CONTROL_RECOVERY, reviewArtifactReadRecovery } from '../../../../gates/review/review-artifact-recovery';
import { normalizePath, type ReviewDependencyTimelineEvent } from './review-launch-entrypoints';

export {
    findMatchingReviewerDelegationStartedEvent,
    findMatchingReviewerLaunchCompletedEvent,
    findMatchingReviewerLaunchPreparedEvent
} from './review-launch-cycle-events';

export type ReviewerLaunchInputMode = 'copy_paste_prompt' | 'launch_artifact_path';

export interface ReviewerLaunchArtifactValidationResult {
    artifactPath: string;
    artifactSha256: string;
    reviewerLaunchAttemptId: string;
    attestationSource: string;
    launchTool: string;
    providerInvocationId: string;
    launchPreparedAtUtc: string | null;
    delegationStartedAtUtc: string | null;
    launchedAtUtc: string;
    launchCompletedAtUtc: string | null;
    launchInputMode: ReviewerLaunchInputMode | null;
    launchInputSha256: string | null;
    copyPasteReviewerLaunchPromptSha256: string | null;
}

export interface SupersededReviewerLaunchArtifactSnapshot {
    artifact_path: string;
    artifact_sha256: string;
    snapshot_path: string;
    superseded_reason: string;
    mismatches: string[];
}

export const PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE = 'delegated_reviewer_launch_preparation';
export const COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE = 'delegated_reviewer_launch';
export const PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE = 'garda_prepare_reviewer_launch';
const FORBIDDEN_COMPLETED_REVIEWER_LAUNCH_ATTESTATION_SOURCES = new Set([
    PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE,
    'orchestrator_mock',
    'mock',
    'manual'
]);
export const LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY = (
    'Local reviewer launch artifacts are convenience metadata for a real delegated reviewer launch; ' +
    'they are not non-forgeable proof without provider-owned recording.'
);
const REVIEWER_LAUNCH_COMPLETION_FIELD_HINTS = Object.freeze([
    "evidence_type='delegated_reviewer_launch'",
    "attestation_state='launched'",
    'attestation_source=<provider/controller source, not garda_prepare_reviewer_launch/manual/mock>',
    'provider_invocation_id or controller_invocation_id=<actual delegated reviewer invocation id>',
    'delegation_started_at_utc=<gate-owned UTC timestamp recorded by record-reviewer-delegation-started>',
    'launched_at_utc=<same reviewer delegation start timestamp for compatibility>',
    'launch_input_mode=copy_paste_prompt or launch_artifact_path',
    'launch_input_sha256=<ReviewerLaunchInputArtifactSha256 for launch_artifact_path, or CopyPasteReviewerLaunchPromptSha256>',
    'launch_input_artifact_sha256=<artifact JSON field for ReviewerLaunchInputArtifactSha256 when launch_input_mode=launch_artifact_path>',
    'fresh_context=true, isolated_context=true, or fork_context=false'
]);

export const REVIEWER_LAUNCH_INPUT_MODE_COPY_PASTE_PROMPT: ReviewerLaunchInputMode = 'copy_paste_prompt';
export const REVIEWER_LAUNCH_INPUT_MODE_LAUNCH_ARTIFACT_PATH: ReviewerLaunchInputMode = 'launch_artifact_path';
const REVIEWER_LAUNCH_INPUT_MODES = new Set<ReviewerLaunchInputMode>([
    REVIEWER_LAUNCH_INPUT_MODE_COPY_PASTE_PROMPT,
    REVIEWER_LAUNCH_INPUT_MODE_LAUNCH_ARTIFACT_PATH
]);
const UTC_ISO_8601_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/;

export function normalizeReviewerLaunchAttestationSource(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

export function isForbiddenReviewerLaunchAttestationSource(value: string): boolean {
    return FORBIDDEN_COMPLETED_REVIEWER_LAUNCH_ATTESTATION_SOURCES.has(
        normalizeReviewerLaunchAttestationSource(value)
    );
}

export function assertReviewerLaunchPublicationRecovery(
    persistedState: 'delegation_started' | 'launched',
    isPersistedTransition: boolean
): void {
    if (!isPersistedTransition) {
        throw new Error(`Reviewer launch publication recovery requires a persisted '${persistedState}' transition. Run next-step again for the current transition.`);
    }
}

function unreadableReviewerLaunchPublication(): Error {
    return new Error('Reviewer launch publication recovery cannot read and hash the launch artifact. Run next-step again to recover the current evidence.');
}

function changedReviewerLaunchPublication(): Error {
    return new Error('Reviewer launch publication recovery refused changed artifact bytes. Run next-step again to obtain the current digest.');
}

export interface ReviewerLaunchPublicationDigest {
    readonly sha256: string;
    readonly assertCurrent: () => void;
}

function readReviewerLaunchPublication(artifactPath: string, expected: string): {
    bytes: Buffer;
    digest: ReviewerLaunchPublicationDigest;
} {
    let identity: fs.BigIntStats;
    let bytes: Buffer;
    try {
        identity = statFileIdentitySync(artifactPath, { bigint: true });
        if (!identity.isFile()) throw unreadableReviewerLaunchPublication();
        const descriptor = fs.openSync(artifactPath, 'r');
        try {
            if (!sameFileIdentity(identity, fs.fstatSync(descriptor, { bigint: true }))) {
                throw unreadableReviewerLaunchPublication();
            }
            bytes = fs.readFileSync(descriptor);
            if (BigInt(bytes.length) !== identity.size
                || !sameFileIdentity(identity, fs.fstatSync(descriptor, { bigint: true }))) {
                throw unreadableReviewerLaunchPublication();
            }
        } finally {
            fs.closeSync(descriptor);
        }
    } catch {
        throw unreadableReviewerLaunchPublication();
    }
    const assertCurrent = () => {
        let current: fs.BigIntStats;
        try { current = statFileIdentitySync(artifactPath, { bigint: true }); }
        catch { throw unreadableReviewerLaunchPublication(); }
        if (!sameFileIdentity(identity, current)) throw changedReviewerLaunchPublication();
    };
    assertCurrent();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== expected) throw changedReviewerLaunchPublication();
    return { bytes, digest: { sha256, assertCurrent } };
}

export function readReviewerLaunchTransitionArtifact(artifactPath: string, expectedSha256: unknown): {
    originalArtifactText: string;
    artifact: Record<string, unknown>;
    recoveryDigest: ReviewerLaunchPublicationDigest | null;
} {
    if (expectedSha256 !== undefined
        && (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedSha256))) {
        throw new Error('--recover-publication-sha256 requires 64 lowercase hexadecimal characters. Run next-step again for the exact recovery command.');
    }
    let originalArtifactText: string;
    let recoveryDigest: ReviewerLaunchPublicationDigest | null = null;
    if (expectedSha256 === undefined) {
        if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
            throw new Error(`Reviewer launch artifact not found: ${normalizePath(artifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`);
        }
        originalArtifactText = fs.readFileSync(artifactPath, 'utf8');
    } else {
        const { bytes, digest } = readReviewerLaunchPublication(artifactPath, expectedSha256);
        originalArtifactText = bytes.toString('utf8');
        recoveryDigest = digest;
    }
    const artifact = readJsonFile(artifactPath, 'Reviewer launch artifact', originalArtifactText);
    return { originalArtifactText, artifact, recoveryDigest };
}

export function getStringField(record: Record<string, unknown>, ...keys: string[]): string {
    for (const key of keys) {
        const value = record[key];
        if (value == null) {
            continue;
        }
        const text = String(value).trim();
        if (text) {
            return text;
        }
    }
    return '';
}

export function readJsonFile(pathValue: string, label: string, text?: string): Record<string, unknown> {
    const recovery = reviewArtifactReadRecovery(label);
    let parsed: unknown;
    try {
        parsed = JSON.parse(text ?? fs.readFileSync(pathValue, 'utf8')) as unknown;
    } catch (error: unknown) {
        if (error instanceof SyntaxError) {
            throw new Error(`${label} must contain valid JSON: ${error.message}` + (recovery ? ` Path: ${normalizePath(pathValue)}. ${recovery}` : ''));
        }
        if (recovery) throw new Error(`${label} is unreadable at ${normalizePath(pathValue)}. ${recovery}`);
        throw error;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${label} must contain a JSON object.` + (recovery ? ` Path: ${normalizePath(pathValue)}. ${recovery}` : ''));
    }
    return parsed as Record<string, unknown>;
}

export function normalizeReviewerLaunchInputMode(value: unknown): ReviewerLaunchInputMode | null {
    const normalized = String(value || '').trim().toLowerCase();
    return REVIEWER_LAUNCH_INPUT_MODES.has(normalized as ReviewerLaunchInputMode)
        ? normalized as ReviewerLaunchInputMode
        : null;
}

export function isValidUtcIso8601Timestamp(value: string): boolean {
    const match = UTC_ISO_8601_TIMESTAMP_PATTERN.exec(value);
    if (!match) {
        return false;
    }
    const timestampMs = Date.parse(value);
    if (!Number.isFinite(timestampMs)) {
        return false;
    }
    const parsed = new Date(timestampMs);
    const [, year, month, day, hour, minute, second] = match.map(Number);
    return parsed.getUTCFullYear() === year
        && parsed.getUTCMonth() + 1 === month
        && parsed.getUTCDate() === day
        && parsed.getUTCHours() === hour
        && parsed.getUTCMinutes() === minute
        && parsed.getUTCSeconds() === second;
}

export function buildReviewerLaunchCompletionHint(): string {
    return [
        'Completion hint:',
        '- Start from the prepared reviewer-launch artifact; do not search for or recompute its hashes.',
        '- Attest the exact launch input: copy_paste_prompt uses CopyPasteReviewerLaunchPromptSha256; launch_artifact_path uses the reviewer-facing ReviewerLaunchInputArtifactPath and ReviewerLaunchInputArtifactSha256. ReviewerLaunchArtifactPath remains main-agent control metadata. The CLI flag is --launch-input-sha256; launch_input_sha256 and launch_input_artifact_sha256 are artifact JSON fields.',
        `- Required completed-launch updates: ${REVIEWER_LAUNCH_COMPLETION_FIELD_HINTS.join('; ')}.`,
        `- Trust boundary: ${LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY}`
    ].join('\n');
}

/** Reviewer output timing is measured from the prepared time, so it must be the one REVIEWER_LAUNCH_PREPARED recorded. */
export function isPreparedTimeFromPreparedEvent(
    artifact: Record<string, unknown>,
    preparedEvent: ReviewDependencyTimelineEvent
): boolean {
    const recorded = getStringField(preparedEvent.details || {}, 'launch_prepared_at_utc', 'launchPreparedAtUtc');
    return !!recorded && getStringField(artifact, 'launch_prepared_at_utc', 'launchPreparedAtUtc') === recorded;
}
