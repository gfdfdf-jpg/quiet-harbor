import {
    getProviderEntriesByEntrypointFile,
    normalizeProviderId
} from '../../core/provider-registry';
import { getProviderOrchestratorProfileDefinitions } from '../../materialization/common';
import type { TaskModeEvidenceResult } from './task-mode-contracts';

function normalizeLegacySourceOfTruthValue(value: unknown): string | null {
    return normalizeProviderId(value);
}

function normalizeLegacyRoutePath(value: unknown): string | null {
    const text = String(value || '').trim().replace(/\\/g, '/');
    if (!text) {
        return null;
    }
    return text.replace(/^\.\//, '');
}

export function resolveLegacyRouteIdentity(routedTo: string | null): {
    provider: string | null;
    routeKind: 'provider_bridge' | 'provider_entrypoint' | null;
} {
    const normalizedRoute = normalizeLegacyRoutePath(routedTo);
    if (!normalizedRoute) {
        return {
            provider: null,
            routeKind: null
        };
    }

    for (const profile of getProviderOrchestratorProfileDefinitions()) {
        if (normalizeLegacyRoutePath(profile.orchestratorRelativePath) === normalizedRoute) {
            return {
                provider: normalizeLegacySourceOfTruthValue(profile.providerId),
                routeKind: 'provider_bridge'
            };
        }
    }

    const sharedEntrypointProviders = getProviderEntriesByEntrypointFile(normalizedRoute)
        .map((entry) => normalizeLegacySourceOfTruthValue(entry.id))
        .filter((provider): provider is string => provider !== null);
    if (sharedEntrypointProviders.length === 1) {
        return {
            provider: sharedEntrypointProviders[0],
            routeKind: 'provider_entrypoint'
        };
    }

    return {
        provider: null,
        routeKind: null
    };
}

/** Fills nothing in: an entry without runtime identity stays invalid. Remove together with its last call. */
export function applyLegacyTaskModeIdentityBackfill(_repoRoot: string, _result: TaskModeEvidenceResult): void {}
