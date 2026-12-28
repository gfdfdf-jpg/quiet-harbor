import type { HandshakeRuntimeFields } from './handshake-diagnostics-identity';
import type { HandshakeDiagnostic } from './handshake-diagnostics-types';

/** Checks append in call order; a violation fails the handshake, a diagnostic alone only reports. */
export interface HandshakeFindings {
    diagnostics: HandshakeDiagnostic[];
    violations: string[];
}

export function checkRuntimeIdentity(
    { diagnostics, violations }: HandshakeFindings,
    runtime: HandshakeRuntimeFields,
    executionProvider: string | null
): void {
    for (const violation of runtime.runtime_identity_violations) {
        if (!violations.includes(violation)) {
            violations.push(violation);
        }
    }
    const source = runtime.execution_provider_source || 'unknown';
    const routedTo = runtime.routed_to || 'none';
    if (runtime.runtime_identity_status === 'resolved') {
        diagnostics.push({
            check: 'runtime_identity',
            status: 'ok',
            detail: `Runtime identity resolved: execution_provider=${executionProvider || 'unknown'}, source=${source}, routed_to=${routedTo}.`
        });
    } else if (runtime.runtime_identity_status === 'missing') {
        const detail = 'Runtime execution identity is missing. Handshake requires provider bridge, routed entrypoint, or explicit provider selection.';
        diagnostics.push({ check: 'runtime_identity', status: 'error', detail });
        violations.push(detail);
    } else {
        diagnostics.push({
            check: 'runtime_identity',
            status: 'error',
            detail: `Runtime execution identity is contradictory. Source=${source}, routed_to=${routedTo}.`
        });
    }
}

export function checkReviewerSubagentLaunch(
    { diagnostics, violations }: HandshakeFindings,
    runtime: HandshakeRuntimeFields,
    executionProvider: string | null
): void {
    if (runtime.reviewer_subagent_launch_status === 'launchable') {
        diagnostics.push({
            check: 'reviewer_subagent_launch',
            status: 'ok',
            detail: runtime.reviewer_subagent_launch_reason
                || `Reviewer subagent launch is attested for provider '${executionProvider || 'unknown'}'.`
        });
        return;
    }
    const detail = runtime.reviewer_subagent_launch_reason
        || (runtime.reviewer_subagent_launch_status === 'blocked'
            ? 'Reviewer subagent launch is blocked for this runtime session.'
            : 'Reviewer subagent launchability is unknown for this runtime session.');
    const remediation = runtime.reviewer_subagent_launch_remediation;
    diagnostics.push({ check: 'reviewer_subagent_launch', status: 'error', detail });
    violations.push(remediation ? `${detail} ${remediation}` : detail);
}

export function checkNoDelegateMode({ diagnostics }: HandshakeFindings, runtime: HandshakeRuntimeFields): void {
    diagnostics.push(runtime.no_delegate_mode_active
        ? {
            check: 'no_delegate_mode',
            status: 'error',
            detail: runtime.no_delegate_mode_reason
                || `No-delegate mode is active from '${runtime.no_delegate_mode_source || 'unknown'}'.`
        }
        : { check: 'no_delegate_mode', status: 'ok', detail: 'No-delegate mode is inactive.' });
}

export function checkCanonicalOwnership(
    { diagnostics, violations }: HandshakeFindings,
    canonicalSourceOfTruth: string | null,
    canonicalEntrypoint: string | null,
    canonicalEntrypointExists: boolean
): void {
    if (!canonicalSourceOfTruth) {
        const detail = 'Canonical SourceOfTruth is missing. Handshake requires explicit workspace ownership from init answers or version metadata.';
        diagnostics.push({ check: 'canonical_source_of_truth', status: 'error', detail });
        violations.push(detail);
    }
    if (!canonicalEntrypoint) {
        diagnostics.push({
            check: 'canonical_entrypoint',
            status: 'warning',
            detail: 'No provider specified; canonical entrypoint could not be resolved.'
        });
    } else if (canonicalEntrypointExists) {
        diagnostics.push({
            check: 'canonical_entrypoint',
            status: 'ok',
            detail: `Canonical entrypoint '${canonicalEntrypoint}' exists.`
        });
    } else {
        diagnostics.push({
            check: 'canonical_entrypoint',
            status: 'error',
            detail: `Canonical entrypoint '${canonicalEntrypoint}' not found in workspace.`
        });
        violations.push(`Canonical entrypoint '${canonicalEntrypoint}' is missing from workspace root.`);
    }
}

export function checkProviderBridge(
    { diagnostics, violations }: HandshakeFindings,
    providerBridge: string | null,
    providerBridgeExists: boolean,
    executionProviderSource: string | null
): void {
    if (!providerBridge) {
        diagnostics.push({
            check: 'provider_bridge',
            status: 'ok',
            detail: 'No provider bridge expected for this provider family (root-entrypoint-only).'
        });
    } else if (providerBridgeExists) {
        diagnostics.push({
            check: 'provider_bridge',
            status: 'ok',
            detail: `Provider bridge '${providerBridge}' exists.`
        });
    } else if (executionProviderSource === 'provider_bridge') {
        diagnostics.push({
            check: 'provider_bridge',
            status: 'error',
            detail: `Provider bridge '${providerBridge}' not found. Expected bridge file is missing for this bridge-routed runtime session.`
        });
        violations.push(`Provider bridge '${providerBridge}' is missing from workspace for the active bridge-routed runtime session.`);
    } else {
        diagnostics.push({
            check: 'provider_bridge',
            status: 'warning',
            detail: `Provider bridge '${providerBridge}' not found, but the current runtime session is '${executionProviderSource || 'unknown'}' so bridge presence is telemetry-only here.`
        });
    }
}

export function checkStartTaskRouter({ diagnostics, violations }: HandshakeFindings, routerPath: string, routerExists: boolean): void {
    if (routerExists) {
        diagnostics.push({
            check: 'start_task_router',
            status: 'ok',
            detail: `Shared start-task router '${routerPath}' exists.`
        });
        return;
    }
    diagnostics.push({
        check: 'start_task_router',
        status: 'error',
        detail: `Shared start-task router '${routerPath}' not found.`
    });
    violations.push(`Shared start-task router '${routerPath}' is missing from workspace.`);
}

export function checkCliPath(
    { diagnostics, violations }: HandshakeFindings,
    cliPath: string,
    expectedCliPath: string,
    executionContext: string
): void {
    if (cliPath === expectedCliPath) {
        diagnostics.push({
            check: 'cli_path',
            status: 'ok',
            detail: `CLI path '${cliPath}' matches expected path for ${executionContext}.`
        });
        return;
    }
    diagnostics.push({
        check: 'cli_path',
        status: 'error',
        detail: `CLI path '${cliPath}' differs from expected '${expectedCliPath}' for ${executionContext}. Inconsistent launcher path is a handshake defect.`
    });
    violations.push(
        `CLI path mismatch: got '${cliPath}', expected '${expectedCliPath}' for ${executionContext}. ` +
        'Inconsistent launcher path indicates the session may not be using the correct orchestrator entrypoint.'
    );
}

export function checkProviderFamily(
    { diagnostics }: HandshakeFindings,
    executionProvider: string | null,
    requestedProvider: string | null | undefined
): void {
    if (executionProvider) {
        diagnostics.push({
            check: 'provider_family',
            status: 'ok',
            detail: `Active execution provider: ${executionProvider}.`
        });
        return;
    }
    diagnostics.push({
        check: 'provider_family',
        status: 'warning',
        detail: requestedProvider
            ? `Provider '${String(requestedProvider).trim()}' is not a recognized provider family.`
            : 'No provider specified; provider family unknown.'
    });
}
