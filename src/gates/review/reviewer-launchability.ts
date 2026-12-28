import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ReviewDelegationPolicyResult } from '../../core/review-delegation-policy';
import type { ReviewerSubagentLaunchStatus, RuntimeProviderIdentitySource, RuntimeProviderIdentityStatus } from './reviewer-routing';

/** What the task-mode artifact recorded about launching reviewer subagents. */
export interface PersistedReviewerLaunch {
    status: ReviewerSubagentLaunchStatus | null;
    route: string | null;
    reason: string | null;
    remediation: string | null;
}

export interface ReviewerLaunchability {
    status: ReviewerSubagentLaunchStatus;
    route: string | null;
    reason: string;
    remediation: string | null;
}

interface ReviewerLaunchabilityOptions {
    repoRoot: string;
    executionProvider: string | null;
    executionProviderSource: RuntimeProviderIdentitySource;
    identityStatus: RuntimeProviderIdentityStatus;
    providerEntrypoint: string | null;
    providerBridge: string | null;
    routedTo: string | null;
    /** Routes this resolver accepts for the execution provider (its bridge or entry files). */
    acceptsRoute: (route: string | null) => boolean;
    /** Set only while the runtime identity still comes from the task-mode artifact. */
    persistedLaunch: PersistedReviewerLaunch | null;
    noDelegateMode: ReviewDelegationPolicyResult;
}

function reentryRemediation(routeHint: string | null): string {
    return routeHint
        ? `Re-enter task mode through '${routeHint}' and rerun handshake-diagnostics before preparing required reviews.`
        : 'Re-enter task mode with explicit runtime identity and rerun handshake-diagnostics before preparing required reviews.';
}

function describePersistedBlock(options: ReviewerLaunchabilityOptions, persisted: PersistedReviewerLaunch,
    routeHint: string | null): ReviewerLaunchability {
    // A persisted route (an older artifact may name a retired bridge) is echoed only when it is still accepted
    // and, other than the provider's entry file, still on disk like the route hint's bridge; a remediation naming a
    // route is kept only with that route.
    const persistedRoute = options.acceptsRoute(persisted.route)
        && (persisted.route === options.providerEntrypoint
            || fs.existsSync(path.join(options.repoRoot, persisted.route as string)))
        ? persisted.route
        : null;
    const persistedRemediation = persistedRoute || !persisted.route
        ? persisted.remediation
        : null;
    return {
        status: 'blocked',
        route: persistedRoute || routeHint,
        reason: persisted.reason
            || `Reviewer subagent launch is blocked for persisted task-mode runtime '${options.executionProvider}'.`,
        remediation: persistedRemediation
            || 'Re-enter task mode with a runtime session that can launch delegated reviewer subagents and rerun handshake-diagnostics before preparing required reviews.'
    };
}

export function resolveReviewerLaunchability(options: ReviewerLaunchabilityOptions): ReviewerLaunchability {
    // A bridge that is not on disk (Windsurf/Antigravity before setup writes it) fails handshake when
    // retried through, so it is suggested only when present; otherwise the provider's native entry file.
    const existingProviderBridge = options.providerBridge
        && fs.existsSync(path.join(options.repoRoot, options.providerBridge))
        ? options.providerBridge
        : null;
    const routeHint = options.routedTo || existingProviderBridge || options.providerEntrypoint || null;
    if (options.noDelegateMode.active) {
        return {
            status: 'blocked',
            route: routeHint,
            reason: options.noDelegateMode.reason
                || `Reviewer subagent launch is blocked because no-delegate mode is active from '${options.noDelegateMode.source}'.`,
            remediation: options.noDelegateMode.remediation
                || 'Disable no-delegate mode before starting mandatory review workflows.'
        };
    }
    if (!options.executionProvider || options.identityStatus !== 'resolved') {
        return {
            status: 'unknown',
            route: routeHint,
            reason: options.identityStatus === 'missing'
                ? 'Reviewer subagent launchability is unknown because runtime identity is missing.'
                : options.identityStatus === 'contradictory'
                    ? 'Reviewer subagent launchability is unknown because runtime identity is contradictory.'
                    : 'Reviewer subagent launchability is unknown because runtime identity is unresolved.',
            remediation: reentryRemediation(routeHint)
        };
    }
    if (options.persistedLaunch?.status === 'blocked') {
        return describePersistedBlock(options, options.persistedLaunch, routeHint);
    }
    switch (options.executionProviderSource) {
        case 'provider_bridge':
        case 'provider_entrypoint':
            return {
                status: 'launchable',
                route: options.routedTo || routeHint,
                reason: `Reviewer routing is available via ${options.executionProviderSource} '${options.routedTo || routeHint || options.executionProvider}'.`,
                remediation: null
            };
        case 'explicit_provider':
            return {
                status: 'launchable',
                route: routeHint,
                reason: `Reviewer routing is available via explicit provider selection '${options.executionProvider}' inside the orchestrator runtime.`,
                remediation: null
            };
        case 'task_mode':
            return {
                status: 'launchable',
                route: routeHint,
                reason: `Reviewer routing is available via persisted task-mode runtime identity for '${options.executionProvider}'.`,
                remediation: null
            };
        default:
            return {
                status: 'unknown',
                route: routeHint,
                reason: `Reviewer subagent launchability is unknown for runtime identity source '${options.executionProviderSource || 'unknown'}'.`,
                remediation: reentryRemediation(routeHint)
            };
    }
}
