import { SOURCE_TO_ENTRYPOINT_MAP } from '../../core/constants';
import { normalizeExecutionProviderId } from '../../core/provider/execution-provider';
import {
    normalizeSourceOfTruthValue,
    resolveReviewerRoutingPolicy,
    resolveRuntimeReviewerIdentity
} from '../review/reviewer-routing';
import type {
    BuildHandshakeDiagnosticsOptions,
    HandshakeDiagnosticsArtifact
} from './handshake-diagnostics-types';

/** The runtime identity fields of the artifact, in the order the artifact writes them. */
export type HandshakeRuntimeFields = Required<Pick<HandshakeDiagnosticsArtifact,
    | 'routed_to'
    | 'execution_provider_source'
    | 'reviewer_capability_level'
    | 'reviewer_expected_execution_mode'
    | 'reviewer_fallback_allowed'
    | 'reviewer_fallback_reason_required'
    | 'reviewer_subagent_launch_status'
    | 'reviewer_subagent_launch_route'
    | 'reviewer_subagent_launch_reason'
    | 'reviewer_subagent_launch_remediation'
    | 'no_delegate_mode_active'
    | 'no_delegate_mode_source'
    | 'no_delegate_mode_reason'
    | 'no_delegate_mode_remediation'
    | 'runtime_identity_status'
    | 'runtime_identity_violations'
>>;

export interface HandshakeIdentity {
    executionProvider: string | null;
    canonicalSourceOfTruth: string | null;
    canonicalEntrypoint: string | null;
    providerBridge: string | null;
    runtime: HandshakeRuntimeFields;
}

function firstText(explicit: unknown, ...resolved: (string | null | undefined)[]): string | null {
    return String(explicit || '').trim() || resolved.find(Boolean) || null;
}

/** An explicit option wins over the identity resolved from the workspace. */
export function resolveHandshakeIdentity(options: BuildHandshakeDiagnosticsOptions, repoRoot: string): HandshakeIdentity {
    const identity = resolveRuntimeReviewerIdentity({
        repoRoot,
        executionProvider: options.provider,
        routedTo: options.routedTo ?? options.providerBridge
    });
    const executionProvider = normalizeExecutionProviderId(options.provider) ?? identity.execution_provider;
    const canonicalSourceOfTruth = normalizeSourceOfTruthValue(options.canonicalSourceOfTruth)
        ?? identity.canonical_source_of_truth;
    const canonicalEntrypoint = options.canonicalEntrypoint
        ? String(options.canonicalEntrypoint).trim()
        : (canonicalSourceOfTruth
            ? (SOURCE_TO_ENTRYPOINT_MAP as Record<string, string>)[canonicalSourceOfTruth] || null
            : null);
    const reviewerPolicy = resolveReviewerRoutingPolicy(executionProvider);
    return {
        executionProvider,
        canonicalSourceOfTruth,
        canonicalEntrypoint,
        providerBridge: options.providerBridge
            ? String(options.providerBridge).trim()
            : identity.provider_bridge,
        runtime: {
            routed_to: firstText(options.routedTo, identity.routed_to),
            execution_provider_source: firstText(options.executionProviderSource, identity.execution_provider_source),
            reviewer_capability_level: firstText(options.reviewerCapabilityLevel,
                identity.capability_level, reviewerPolicy.capability_level),
            reviewer_expected_execution_mode: firstText(options.reviewerExpectedExecutionMode,
                identity.expected_execution_mode, reviewerPolicy.expected_execution_mode),
            reviewer_fallback_allowed: typeof options.reviewerFallbackAllowed === 'boolean'
                ? options.reviewerFallbackAllowed
                : identity.fallback_allowed,
            reviewer_fallback_reason_required: typeof options.reviewerFallbackReasonRequired === 'boolean'
                ? options.reviewerFallbackReasonRequired
                : identity.fallback_reason_required,
            reviewer_subagent_launch_status: firstText(options.reviewerSubagentLaunchStatus,
                identity.reviewer_subagent_launch_status),
            reviewer_subagent_launch_route: firstText(options.reviewerSubagentLaunchRoute,
                identity.reviewer_subagent_launch_route),
            reviewer_subagent_launch_reason: firstText(options.reviewerSubagentLaunchReason,
                identity.reviewer_subagent_launch_reason),
            reviewer_subagent_launch_remediation: firstText(options.reviewerSubagentLaunchRemediation,
                identity.reviewer_subagent_launch_remediation),
            no_delegate_mode_active: typeof options.noDelegateModeActive === 'boolean'
                ? options.noDelegateModeActive
                : identity.no_delegate_mode.active,
            no_delegate_mode_source: firstText(options.noDelegateModeSource, identity.no_delegate_mode.source),
            no_delegate_mode_reason: firstText(options.noDelegateModeReason, identity.no_delegate_mode.reason),
            no_delegate_mode_remediation: firstText(options.noDelegateModeRemediation,
                identity.no_delegate_mode.remediation),
            runtime_identity_status: firstText(options.runtimeIdentityStatus, identity.identity_status),
            runtime_identity_violations: Array.isArray(options.runtimeIdentityViolations)
                ? options.runtimeIdentityViolations.map((entry) => String(entry || '').trim()).filter(Boolean)
                : [...identity.violations]
        }
    };
}
