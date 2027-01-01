import * as fs from 'node:fs';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { getStringField } from '../launch/review-launch-artifact-fields';

interface AuthenticatedReviewOutputCorrectionCapabilities {
    liveReviewerContinuation: boolean;
    apiConversationContinuation: boolean;
    providerId: string | null;
    providerInvocationId: string | null;
}

/** The completed launch artifact named by the invocation, or null when its hash or attempt binding does not match. */
function readInvocationBoundLaunchArtifact(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    reviewContextSha256: string;
    invocationDetails: Record<string, unknown>;
}): Record<string, unknown> | null {
    const launchArtifactPathValue = getStringField(
        options.invocationDetails,
        'reviewer_launch_artifact_path',
        'reviewerLaunchArtifactPath'
    );
    const expectedLaunchArtifactSha256 = getStringField(
        options.invocationDetails,
        'reviewer_launch_artifact_sha256',
        'reviewerLaunchArtifactSha256'
    ).toLowerCase();
    const launchArtifactPath = gateHelpers.resolvePathInsideRepo(
        launchArtifactPathValue,
        options.repoRoot,
        { allowMissing: true }
    );
    if (
        !launchArtifactPath
        || !fs.existsSync(launchArtifactPath)
        || !fs.statSync(launchArtifactPath).isFile()
        || !expectedLaunchArtifactSha256
        || fileSha256(launchArtifactPath)?.toLowerCase() !== expectedLaunchArtifactSha256
    ) {
        return null;
    }
    let launchArtifact: unknown;
    try {
        launchArtifact = JSON.parse(fs.readFileSync(launchArtifactPath, 'utf8')) as unknown;
    } catch {
        return null;
    }
    return isPlainRecord(launchArtifact)
        && getStringField(launchArtifact, 'attestation_state', 'attestationState') === 'launched'
        && getStringField(launchArtifact, 'task_id', 'taskId') === options.taskId
        && getStringField(launchArtifact, 'review_type', 'reviewType').toLowerCase() === options.reviewType
        && getStringField(launchArtifact, 'reviewer_identity', 'reviewerIdentity') === options.reviewerIdentity
        && getStringField(launchArtifact, 'review_context_sha256', 'reviewContextSha256').toLowerCase()
            === options.reviewContextSha256.toLowerCase()
        ? launchArtifact
        : null;
}

export function resolveAuthenticatedReviewOutputCorrectionCapabilities(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    reviewContextSha256: string;
    invocationDetails: Record<string, unknown>;
}): AuthenticatedReviewOutputCorrectionCapabilities {
    const launchArtifact = readInvocationBoundLaunchArtifact(options);
    if (!launchArtifact) {
        return {
            liveReviewerContinuation: false,
            apiConversationContinuation: false,
            providerId: null,
            providerInvocationId: null
        };
    }
    const provider = getStringField(launchArtifact, 'provider');
    const providerInvocationId = getStringField(
        launchArtifact,
        'provider_invocation_id',
        'providerInvocationId',
        'controller_invocation_id',
        'controllerInvocationId'
    );
    const invocationProviderInvocationId = getStringField(
        options.invocationDetails,
        'provider_invocation_id',
        'providerInvocationId'
    );
    const attestationSource = getStringField(
        launchArtifact,
        'attestation_source',
        'attestationSource'
    ) || getStringField(
        options.invocationDetails,
        'reviewer_launch_attestation_source',
        'reviewerLaunchAttestationSource',
        'attestation_source',
        'attestationSource'
    );
    const launchCompletedAtUtc = getStringField(
        launchArtifact,
        'launch_completed_at_utc',
        'launchCompletedAtUtc'
    );
    const hasProviderOwnedLiveSessionBinding = (
        getStringField(
            launchArtifact,
            'reviewer_execution_mode',
            'reviewerExecutionMode'
        ) === 'delegated_subagent'
        && !!providerInvocationId
        && providerInvocationId === invocationProviderInvocationId
        && !/^(?:unknown|n\/a|na|null|none|manual|mock|test|placeholder|<.*>)$/iu.test(providerInvocationId)
        && !!attestationSource
        && !/^(?:garda_prepare_reviewer_launch|orchestrator_mock|manual|mock|test|placeholder)$/iu.test(
            attestationSource
        )
        // This flag describes the native integration only; the calling agent may
        // still return to this reviewer through the provider-independent route.
        && ![
            'multi_agent_v1',
            'multi_agent_v1.spawn_agent',
            'collaboration.spawn_agent'
        ].includes(attestationSource.toLowerCase())
        && Number.isFinite(Date.parse(launchCompletedAtUtc))
    );
    return {
        // A provider capability alone is not liveness evidence. The continuation
        // branch is enabled only while the still-unconsumed attempt is bound to an
        // actual provider invocation and its completed delegated launch.
        liveReviewerContinuation: !!provider && hasProviderOwnedLiveSessionBinding,
        apiConversationContinuation: false,
        providerId: provider || null,
        providerInvocationId: providerInvocationId || null
    };
}
