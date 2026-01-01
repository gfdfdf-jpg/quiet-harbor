import { getProviderEntriesByEntrypointFile, normalizeProviderId } from '../../core/provider-registry';
import { getProviderOrchestratorProfileDefinitions } from '../../materialization/common';
import type { RuntimeProviderIdentitySource } from './reviewer-routing';

export interface RuntimeRouteIdentity {
    provider: string | null;
    routeKind: Extract<RuntimeProviderIdentitySource, 'provider_bridge' | 'provider_entrypoint'> | null;
    bridgePath: string | null;
    providerCandidates: readonly string[];
}

export function normalizeRoutePath(value: unknown): string | null {
    const text = String(value || '').trim().replace(/\\/g, '/');
    if (!text) {
        return null;
    }
    const relative = text.replace(/^\.\//, '');
    return relative.toLowerCase() === 'agents.md' ? 'AGENTS.md' : relative;
}

function resolveKnownBridgePath(provider: string | null): string | null {
    if (!provider) {
        return null;
    }
    for (const profile of getProviderOrchestratorProfileDefinitions()) {
        if (normalizeProviderId(profile.providerId) === provider) {
            return profile.orchestratorRelativePath;
        }
    }
    return null;
}

export function resolveExecutionProviderFromRoutePath(routedTo: string | null): RuntimeRouteIdentity {
    const normalizedRoutedTo = normalizeRoutePath(routedTo);
    if (!normalizedRoutedTo) {
        return {
            provider: null,
            routeKind: null,
            bridgePath: null,
            providerCandidates: Object.freeze([])
        };
    }
    for (const profile of getProviderOrchestratorProfileDefinitions()) {
        if (normalizeRoutePath(profile.orchestratorRelativePath) === normalizedRoutedTo) {
            return {
                provider: normalizeProviderId(profile.providerId),
                routeKind: 'provider_bridge',
                bridgePath: profile.orchestratorRelativePath,
                providerCandidates: Object.freeze([profile.providerId])
            };
        }
    }
    const providerCandidates = getProviderEntriesByEntrypointFile(normalizedRoutedTo)
        .map((entry) => normalizeProviderId(entry.id))
        .filter((candidate): candidate is string => candidate !== null);
    if (providerCandidates.length === 1) {
        const normalizedProvider = providerCandidates[0];
        return {
            provider: normalizedProvider,
            routeKind: 'provider_entrypoint',
            bridgePath: resolveKnownBridgePath(normalizedProvider),
            providerCandidates: Object.freeze([...providerCandidates])
        };
    }
    if (providerCandidates.length > 1) {
        return {
            provider: null,
            routeKind: 'provider_entrypoint',
            bridgePath: null,
            providerCandidates: Object.freeze([...providerCandidates])
        };
    }
    return {
        provider: null,
        routeKind: null,
        bridgePath: null,
        providerCandidates: Object.freeze([])
    };
}
