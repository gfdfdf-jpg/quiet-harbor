import * as fs from 'node:fs';
import * as path from 'node:path';

import { redactPath } from '../../core/redaction';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { SHARED_START_TASK_WORKFLOW_RELATIVE_PATH } from '../../materialization/common';
import {
    isOrchestratorSourceCheckout,
    toPosix
} from '../shared/helpers';
import {
    checkCanonicalOwnership,
    checkCliPath,
    checkNoDelegateMode,
    checkProviderBridge,
    checkProviderFamily,
    checkReviewerSubagentLaunch,
    checkRuntimeIdentity,
    checkStartTaskRouter,
    type HandshakeFindings
} from './handshake-diagnostics-checks';
import { resolveHandshakeIdentity } from './handshake-diagnostics-identity';
import { resolveCliPath } from './handshake-diagnostics-paths';
import type {
    BuildHandshakeDiagnosticsOptions,
    HandshakeDiagnosticsArtifact
} from './handshake-diagnostics-types';

function isWorkspaceFile(repoRoot: string, relativePath: string | null): boolean {
    if (!relativePath) return false;
    const fullPath = path.resolve(repoRoot, relativePath);
    return fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();
}

export function buildHandshakeDiagnostics(options: BuildHandshakeDiagnosticsOptions): HandshakeDiagnosticsArtifact {
    const taskId = assertValidTaskId(options.taskId);
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    const { executionProvider, canonicalSourceOfTruth, canonicalEntrypoint, providerBridge, runtime } =
        resolveHandshakeIdentity(options, repoRoot);
    const executionContext = isSourceCheckout ? 'source-checkout' : 'materialized-bundle';
    const expectedCliPath = resolveCliPath(isSourceCheckout);
    const cliPath = options.cliPath ? String(options.cliPath).trim() : expectedCliPath;
    const effectiveCwd = options.effectiveCwd ? String(options.effectiveCwd).trim() : toPosix(repoRoot);
    const startTaskRouterPath = SHARED_START_TASK_WORKFLOW_RELATIVE_PATH;
    const findings: HandshakeFindings = {
        diagnostics: [],
        violations: Array.isArray(options.precheckViolations)
            ? options.precheckViolations.map((entry) => String(entry || '').trim()).filter(Boolean)
            : []
    };

    const buildArtifact = (observed: {
        canonicalEntrypoint: string | null;
        canonicalEntrypointExists: boolean;
        providerBridge: string | null;
        providerBridgeExists: boolean;
        startTaskRouterExists: boolean;
    }): HandshakeDiagnosticsArtifact => {
        const hasErrors = findings.violations.length > 0;
        return {
            schema_version: 1,
            timestamp_utc: new Date().toISOString(),
            event_source: 'handshake-diagnostics',
            task_id: taskId,
            status: hasErrors ? 'FAILED' : 'PASSED',
            outcome: hasErrors ? 'FAIL' : 'PASS',
            provider: executionProvider,
            execution_provider: executionProvider,
            canonical_source_of_truth: canonicalSourceOfTruth,
            canonical_entrypoint: observed.canonicalEntrypoint,
            canonical_entrypoint_exists: observed.canonicalEntrypointExists,
            provider_bridge: observed.providerBridge,
            provider_bridge_exists: observed.providerBridgeExists,
            ...runtime,
            start_task_router_path: startTaskRouterPath,
            start_task_router_exists: observed.startTaskRouterExists,
            execution_context: executionContext,
            cli_path: cliPath,
            effective_cwd: redactPath(effectiveCwd, repoRoot),
            workspace_root: redactPath(toPosix(repoRoot)),
            diagnostics: findings.diagnostics,
            violations: findings.violations
        };
    };

    if (findings.violations.length > 0) {
        return buildArtifact({
            canonicalEntrypoint: null,
            canonicalEntrypointExists: false,
            providerBridge: null,
            providerBridgeExists: false,
            startTaskRouterExists: false
        });
    }
    const canonicalEntrypointExists = isWorkspaceFile(repoRoot, canonicalEntrypoint);
    const providerBridgeExists = isWorkspaceFile(repoRoot, providerBridge);

    checkRuntimeIdentity(findings, runtime, executionProvider);
    checkReviewerSubagentLaunch(findings, runtime, executionProvider);
    checkNoDelegateMode(findings, runtime);
    checkCanonicalOwnership(findings, canonicalSourceOfTruth, canonicalEntrypoint, canonicalEntrypointExists);
    checkProviderBridge(findings, providerBridge, providerBridgeExists, runtime.execution_provider_source);
    const startTaskRouterExists = isWorkspaceFile(repoRoot, startTaskRouterPath);
    checkStartTaskRouter(findings, startTaskRouterPath, startTaskRouterExists);
    findings.diagnostics.push({
        check: 'execution_context',
        status: 'ok',
        detail: `Execution context: ${executionContext}.`
    });
    checkCliPath(findings, cliPath, expectedCliPath, executionContext);
    findings.diagnostics.push({
        check: 'effective_cwd',
        status: 'ok',
        detail: `Effective cwd: ${effectiveCwd}.`
    });
    checkProviderFamily(findings, executionProvider, options.provider);

    return buildArtifact({
        canonicalEntrypoint,
        canonicalEntrypointExists,
        providerBridge,
        providerBridgeExists,
        startTaskRouterExists
    });
}
