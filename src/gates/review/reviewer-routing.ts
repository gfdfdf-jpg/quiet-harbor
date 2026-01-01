import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeExecutionProviderId, EXECUTION_PROVIDER_NAME_MAX_LENGTH } from '../../core/provider/execution-provider';
import { resolveBundleName } from '../../core/constants';
import {
    resolveReviewDelegationPolicy,
    type ReviewDelegationPolicyResult
} from '../../core/review-delegation-policy';
import { normalizeProviderId } from '../../core/provider-registry';
import { getCanonicalEntrypointFile } from '../../materialization/common';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../task-mode';
import { resolveReviewerLaunchability, type PersistedReviewerLaunch } from './reviewer-launchability';
import { normalizeRoutePath, resolveExecutionProviderFromRoutePath, type RuntimeRouteIdentity } from './reviewer-route-identity';

export type ReviewerExecutionMode = 'delegated_subagent';
export type ReviewerCapabilityLevel = 'delegation_required' | 'delegation_conditional' | 'single_agent_only' | 'unknown';
export type RuntimeProviderIdentityStatus = 'resolved' | 'missing' | 'contradictory';
export type ReviewerSubagentLaunchStatus = 'launchable' | 'blocked' | 'unknown';
export type RuntimeProviderIdentitySource =
    | 'provider_bridge'
    | 'provider_entrypoint'
    | 'explicit_provider'
    | 'task_mode'
    | null;

export interface ReviewerRoutingPolicy {
    source_of_truth: string | null;
    capability_level: ReviewerCapabilityLevel;
    delegation_required: boolean;
    fallback_allowed: boolean;
    fallback_reason_required: boolean;
    expected_execution_mode: ReviewerExecutionMode;
    note: string;
}

export interface RuntimeReviewerIdentity {
    canonical_source_of_truth: string | null;
    canonical_entrypoint: string | null;
    execution_entrypoint: string | null;
    execution_provider: string | null;
    execution_provider_source: RuntimeProviderIdentitySource;
    /** Never set; review-flow.ts still reads it. */
    task_mode_identity_backfilled?: false;
    routed_to: string | null;
    provider_bridge: string | null;
    identity_status: RuntimeProviderIdentityStatus;
    capability_level: ReviewerCapabilityLevel;
    delegation_required: boolean;
    fallback_allowed: boolean;
    fallback_reason_required: boolean;
    expected_execution_mode: ReviewerExecutionMode;
    no_delegate_mode: ReviewDelegationPolicyResult;
    reviewer_subagent_launch_status: ReviewerSubagentLaunchStatus;
    reviewer_subagent_launch_route: string | null;
    reviewer_subagent_launch_reason: string;
    reviewer_subagent_launch_remediation: string | null;
    note: string;
    violations: string[];
}

export function normalizeSourceOfTruthValue(value: unknown): string | null {
    return normalizeProviderId(value);
}

function normalizeRuntimeIdentityStatus(value: unknown): RuntimeProviderIdentityStatus | null {
    const normalized = String(value || '').trim().toLowerCase();
    switch (normalized) {
        case 'resolved':
        case 'missing':
        case 'contradictory':
            return normalized;
        default:
            return null;
    }
}

export function normalizeRuntimeIdentitySource(value: unknown): RuntimeProviderIdentitySource {
    const normalized = String(value || '').trim();
    switch (normalized) {
        case 'provider_bridge':
        case 'provider_entrypoint':
        case 'explicit_provider':
        case 'task_mode':
            return normalized;
        default:
            return null;
    }
}

function normalizeReviewerSubagentLaunchStatus(value: unknown): ReviewerSubagentLaunchStatus | null {
    const normalized = String(value || '').trim().toLowerCase();
    switch (normalized) {
        case 'launchable':
        case 'blocked':
        case 'unknown':
            return normalized;
        default:
            return null;
    }
}

function readJsonObjectIfExists(filePath: string): Record<string, unknown> | null {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return null;
    }
    try {
        const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            return payload as Record<string, unknown>;
        }
    } catch {
        // Compatibility fallback only.
    }
    return null;
}

export function resolveReviewerRoutingPolicy(
    sourceOfTruth: unknown,
    executionProviderSource?: unknown
): ReviewerRoutingPolicy {
    const normalized = normalizeExecutionProviderId(sourceOfTruth);
    void executionProviderSource;

    // The client name never grants a capability or a fallback.
    return {
        source_of_truth: normalized,
        capability_level: normalized ? 'delegation_required' : 'unknown',
        delegation_required: true,
        fallback_allowed: false,
        fallback_reason_required: false,
        expected_execution_mode: 'delegated_subagent',
        note: normalized
            ? `${normalized} requires delegated_subagent execution for mandatory reviews.`
            : 'Provider delegation capability is unknown. Mandatory reviews still require delegated_subagent execution.'
    };
}

export function readCanonicalSourceOfTruth(repoRoot: string): string | null {
    const normalizedRepoRoot = path.resolve(repoRoot);
    const initAnswersPath = path.join(normalizedRepoRoot, resolveBundleName(), 'runtime', 'init-answers.json');
    const initAnswersPayload = readJsonObjectIfExists(initAnswersPath);
    if (initAnswersPayload) {
        const sourceOfTruth = normalizeSourceOfTruthValue(initAnswersPayload.SourceOfTruth);
        if (sourceOfTruth) {
            return sourceOfTruth;
        }
    }

    const liveVersionPath = path.join(normalizedRepoRoot, resolveBundleName(), 'live', 'version.json');
    const liveVersionPayload = readJsonObjectIfExists(liveVersionPath);
    if (liveVersionPayload) {
        return normalizeSourceOfTruthValue(liveVersionPayload.SourceOfTruth);
    }

    return null;
}

function resolveCanonicalEntrypoint(canonicalSourceOfTruth: string | null): string | null {
    if (!canonicalSourceOfTruth) {
        return null;
    }
    try {
        return getCanonicalEntrypointFile(canonicalSourceOfTruth);
    } catch {
        return null;
    }
}

type TaskModeEvidence = ReturnType<typeof getTaskModeEvidence>;

/** Runtime identity that a PASS task-mode artifact pinned at entry. */
interface PinnedTaskModeIdentity {
    canonicalSourceOfTruth: string | null;
    identityStatus: RuntimeProviderIdentityStatus | null;
    executionProviderSource: RuntimeProviderIdentitySource;
    launch: PersistedReviewerLaunch;
    provider: string | null;
    routedTo: string | null;
}

/** What the caller or the task-mode artifact states about the running client. */
interface StatedRuntimeIdentity {
    providerRaw: string;
    provider: string | null;
    routeRaw: string;
    route: string | null;
    routeIdentity: RuntimeRouteIdentity;
}

function readPinnedTaskModeIdentity(taskMode: TaskModeEvidence | null): PinnedTaskModeIdentity | null {
    if (taskMode?.evidence_status !== 'PASS') {
        return null;
    }
    return {
        canonicalSourceOfTruth: normalizeSourceOfTruthValue(taskMode.canonical_source_of_truth),
        identityStatus: normalizeRuntimeIdentityStatus(taskMode.runtime_identity_status),
        executionProviderSource: normalizeRuntimeIdentitySource(taskMode.execution_provider_source),
        launch: {
            status: normalizeReviewerSubagentLaunchStatus(taskMode.reviewer_subagent_launch_status),
            route: normalizeRoutePath(taskMode.reviewer_subagent_launch_route),
            reason: String(taskMode.reviewer_subagent_launch_reason || '').trim() || null,
            remediation: String(taskMode.reviewer_subagent_launch_remediation || '').trim() || null
        },
        provider: normalizeExecutionProviderId(taskMode.provider),
        routedTo: normalizeRoutePath(taskMode.routed_to)
    };
}

function readStatedRuntimeIdentity(options: { executionProvider?: unknown; routedTo?: unknown },
    pinned: PinnedTaskModeIdentity | null): StatedRuntimeIdentity {
    // The client name is declared once at entry. Later commands may come from another client.
    const entryProvider = pinned?.provider ? undefined : options.executionProvider;
    const providerRaw = String(entryProvider || '').trim();
    const provider = normalizeExecutionProviderId(entryProvider);
    const route = normalizeRoutePath(options.routedTo) || (!providerRaw ? pinned?.routedTo : null) || null;
    // AGENTS.md is shared. Only old, provider-specific paths can identify a legacy route.
    const sharedRoute = route === 'AGENTS.md' && (provider || pinned?.provider);
    return {
        providerRaw,
        provider,
        routeRaw: String(options.routedTo || '').trim(),
        route,
        routeIdentity: sharedRoute
            ? { provider: sharedRoute, routeKind: 'provider_entrypoint', bridgePath: null, providerCandidates: [sharedRoute] }
            : resolveExecutionProviderFromRoutePath(route)
    };
}

function getTaskModeRuntimeEvidenceViolations(taskMode: TaskModeEvidence | null): string[] {
    return taskMode
        && !['TASK_ID_MISSING', 'EVIDENCE_FILE_MISSING', 'EVIDENCE_INVALID_JSON', 'PASS'].includes(taskMode.evidence_status)
        && (taskMode.declares_runtime_identity_metadata || taskMode.timeline_declares_runtime_identity_metadata)
        ? getTaskModeEvidenceViolations(taskMode)
        : [];
}

function getRuntimeOverrideViolations({ providerRaw, provider, routeRaw, routeIdentity }: StatedRuntimeIdentity): string[] {
    const violations: string[] = [];
    if (providerRaw && !provider) {
        violations.push(
            `Runtime execution provider override '${providerRaw}' is not a safe provider name. ` +
            'Choose a name ' +
            `with a leading letter followed by letters, digits, '.', '_' or '-' (at most ${EXECUTION_PROVIDER_NAME_MAX_LENGTH} characters) ` +
            'that does not look like a secret token, which Garda would redact in its artifacts.'
        );
    }
    if (routeRaw && routeIdentity.providerCandidates.length > 1 && !provider) {
        violations.push(
            `Runtime route override '${routeRaw}' is shared by multiple providers ` +
            `(${routeIdentity.providerCandidates.join(', ')}). Pass explicit --provider to disambiguate the shared entrypoint.`
        );
    } else if (routeRaw && !routeIdentity.provider && routeIdentity.providerCandidates.length === 0) {
        violations.push(
            `Runtime route override '${routeRaw}' is not a recognized provider bridge or canonical entrypoint.`
        );
    }
    return violations;
}

function getPinnedIdentityViolations(taskId: string, pinned: PinnedTaskModeIdentity, workspaceCanonicalSourceOfTruth: string | null): string[] {
    const violations: string[] = [];
    if (!pinned.canonicalSourceOfTruth) {
        violations.push(`Task-mode artifact for '${taskId}' is missing canonical_source_of_truth.`);
    }
    if (!pinned.executionProviderSource) {
        violations.push(`Task-mode artifact for '${taskId}' is missing execution_provider_source.`);
    }
    if (!pinned.identityStatus) {
        violations.push(`Task-mode artifact for '${taskId}' is missing runtime_identity_status.`);
    }
    if (workspaceCanonicalSourceOfTruth && pinned.canonicalSourceOfTruth && workspaceCanonicalSourceOfTruth !== pinned.canonicalSourceOfTruth) {
        violations.push(
            `Workspace canonical SourceOfTruth '${workspaceCanonicalSourceOfTruth}' contradicts ` +
            `task-mode canonical_source_of_truth '${pinned.canonicalSourceOfTruth}'.`
        );
    }
    return violations;
}

/** A route naming one provider contradicts any other; a shared route contradicts only providers outside its list. */
function getRouteContradictions({ provider, route, routeIdentity }: StatedRuntimeIdentity, taskModeProvider: string | null): string[] {
    const violations: string[] = [];
    const sharedCandidates = !routeIdentity.provider && routeIdentity.providerCandidates.length > 1
        ? routeIdentity.providerCandidates : null;
    if (routeIdentity.provider && provider && routeIdentity.provider !== provider) {
        violations.push(
            `Runtime execution provider '${provider}' contradicts routed path '${route}' ` +
            `which identifies provider '${routeIdentity.provider}'.`
        );
    }
    if (sharedCandidates && provider && !sharedCandidates.includes(provider)) {
        violations.push(
            `Runtime execution provider '${provider}' contradicts shared routed path '${route}' ` +
            `which is only valid for providers ${sharedCandidates.join(', ')}.`
        );
    }
    if (routeIdentity.provider && taskModeProvider && routeIdentity.provider !== taskModeProvider) {
        violations.push(
            `Runtime route '${route}' identifies provider '${routeIdentity.provider}', ` +
            `but task-mode provider is '${taskModeProvider}'.`
        );
    }
    if (sharedCandidates && taskModeProvider && !sharedCandidates.includes(taskModeProvider)) {
        violations.push(
            `Runtime route '${route}' is shared by providers ${sharedCandidates.join(', ')}, ` +
            `but task-mode provider is '${taskModeProvider}'.`
        );
    }
    return violations;
}

function selectExecutionProvider({ provider, routeIdentity }: StatedRuntimeIdentity, taskModeProvider: string | null): {
    provider: string | null; source: RuntimeProviderIdentitySource;
} {
    if (routeIdentity.provider && (!provider || provider === routeIdentity.provider)) {
        return { provider: routeIdentity.provider, source: routeIdentity.routeKind };
    }
    const entrypointCandidates = routeIdentity.routeKind === 'provider_entrypoint' ? routeIdentity.providerCandidates : [];
    if (provider && entrypointCandidates.includes(provider)) return { provider, source: 'provider_entrypoint' };
    if (taskModeProvider && entrypointCandidates.includes(taskModeProvider)) {
        return { provider: taskModeProvider, source: 'provider_entrypoint' };
    }
    if (provider) return { provider, source: 'explicit_provider' };
    return taskModeProvider ? { provider: taskModeProvider, source: 'task_mode' } : { provider: null, source: null };
}

export function resolveRuntimeReviewerIdentity(options: {
    repoRoot: string;
    taskId?: string | null;
    taskModePath?: string | null;
    taskModeEvidence?: TaskModeEvidence | null;
    executionProvider?: unknown;
    routedTo?: unknown;
    /** Ignored; review-flow.ts and other callers still pass it. */
    allowLegacyFallback?: boolean;
}): RuntimeReviewerIdentity {
    const normalizedRepoRoot = path.resolve(options.repoRoot);
    const normalizedTaskId = String(options.taskId || '').trim();
    const workspaceCanonicalSourceOfTruth = readCanonicalSourceOfTruth(normalizedRepoRoot);
    const taskMode = normalizedTaskId
        ? (options.taskModeEvidence || getTaskModeEvidence(normalizedRepoRoot, normalizedTaskId, String(options.taskModePath || '').trim()))
        : null;
    const pinned = readPinnedTaskModeIdentity(taskMode);
    const canonicalSourceOfTruth = pinned?.canonicalSourceOfTruth ?? workspaceCanonicalSourceOfTruth;
    const canonicalEntrypoint = resolveCanonicalEntrypoint(canonicalSourceOfTruth);
    const taskModeProvider = pinned?.provider ?? null;
    const stated = readStatedRuntimeIdentity(options, pinned);
    const { route: routedTo, routeIdentity } = stated;
    const violations = [
        ...getTaskModeRuntimeEvidenceViolations(taskMode),
        ...getRuntimeOverrideViolations(stated),
        ...(pinned ? getPinnedIdentityViolations(normalizedTaskId, pinned, workspaceCanonicalSourceOfTruth) : []),
        ...getRouteContradictions(stated, taskModeProvider)
    ];

    // Without an explicit override the identity pinned at entry stays authoritative.
    const inherited = stated.providerRaw || stated.routeRaw ? null : pinned;
    const { provider: executionProvider, source: selectedSource } = selectExecutionProvider(stated, taskModeProvider);
    let executionProviderSource = selectedSource;
    if (inherited?.executionProviderSource) {
        if (!selectedSource || selectedSource === 'task_mode') {
            executionProviderSource = inherited.executionProviderSource;
        } else if (selectedSource !== inherited.executionProviderSource) {
            violations.push(
                `Task-mode execution_provider_source '${inherited.executionProviderSource}' contradicts resolved source '${selectedSource}'.`
            );
        }
    }

    const policy = resolveReviewerRoutingPolicy(executionProvider, executionProviderSource);
    const executionEntrypoint = executionProvider ? canonicalEntrypoint || 'AGENTS.md' : null;
    const noDelegateMode = resolveReviewDelegationPolicy({ repoRoot: normalizedRepoRoot });
    const identityStatus: RuntimeProviderIdentityStatus = violations.length > 0 ? 'contradictory'
        : !executionProvider ? 'missing' : inherited?.identityStatus || 'resolved';
    // A route naming another provider than the stated one contributes no bridge of its own.
    const providerBridge = routeIdentity.provider === executionProvider ? routeIdentity.bridgePath : null;
    const reviewerLaunchability = resolveReviewerLaunchability({
        repoRoot: normalizedRepoRoot,
        executionProvider,
        executionProviderSource,
        identityStatus,
        providerEntrypoint: executionEntrypoint,
        providerBridge,
        routedTo: executionProvider && routeIdentity.providerCandidates.includes(executionProvider) ? routedTo : null,
        acceptsRoute: (route) => !!executionProvider && (route === 'AGENTS.md'
            || resolveExecutionProviderFromRoutePath(route).providerCandidates.includes(executionProvider)),
        persistedLaunch: inherited?.launch ?? null,
        noDelegateMode
    });

    return {
        canonical_source_of_truth: canonicalSourceOfTruth,
        canonical_entrypoint: canonicalEntrypoint,
        execution_entrypoint: executionEntrypoint,
        execution_provider: executionProvider,
        execution_provider_source: executionProviderSource,
        routed_to: routedTo,
        provider_bridge: providerBridge,
        identity_status: identityStatus,
        capability_level: policy.capability_level,
        delegation_required: policy.delegation_required,
        fallback_allowed: policy.fallback_allowed,
        fallback_reason_required: policy.fallback_reason_required,
        expected_execution_mode: policy.expected_execution_mode,
        no_delegate_mode: noDelegateMode,
        reviewer_subagent_launch_status: reviewerLaunchability.status,
        reviewer_subagent_launch_route: reviewerLaunchability.route,
        reviewer_subagent_launch_reason: reviewerLaunchability.reason,
        reviewer_subagent_launch_remediation: reviewerLaunchability.remediation,
        note: policy.note,
        violations
    };
}
