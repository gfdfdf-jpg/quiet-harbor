import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { pathExists } from '../../core/filesystem';
import { getTimestamp, validateTargetRoot } from '../common';
import { assertUpdateApplyAllowedInSwitchMode } from '../update/update-off-mode';
import { assertNoActiveTasksBeforeUpdateApply } from '../update/active-task-preflight';
import {
    applyAvailableUpdate,
    applyUpdateAvailabilitySnapshot,
    evaluateUpdateAvailability,
    readCurrentBundleVersionOrThrow,
    readLatestSourceVersionOrThrow
} from './check-update-bundle-sync';
import { acquireUpdateSource } from './check-update-source';
import { type AcquiredUpdateSource, type CheckUpdateOptions, type CheckUpdateResult } from './check-update-types';
import { traceUpdateProgress } from '../update/update-progress';

/** The result of a check that has acquired its source and compared nothing yet. */
function createCheckUpdateResult(
    source: AcquiredUpdateSource,
    request: Pick<CheckUpdateResult, 'targetRoot' | 'currentVersion' | 'applyRequested' | 'noPrompt' | 'dryRun'>
): CheckUpdateResult {
    return {
        targetRoot: request.targetRoot,
        sourceType: source.sourceType,
        sourceReference: source.sourceReference,
        packageSpec: source.packageSpec,
        requestedPackageSpec: source.requestedPackageSpec,
        exactPackageSpec: source.exactPackageSpec,
        resolvedPackageVersion: source.resolvedPackageVersion,
        resolvedPackageIntegrity: source.resolvedPackageIntegrity,
        releaseProvenanceStatus: source.releaseProvenanceStatus,
        releaseProvenanceSummary: source.releaseProvenanceSummary,
        releaseProvenanceRecommendation: source.releaseProvenanceRecommendation,
        sourcePath: source.sourceType === 'path' ? source.sourceReference : null,
        packageName: source.packageName,
        currentVersion: request.currentVersion,
        latestVersion: null,
        updateAvailable: false,
        versionDiffDetected: false,
        contentDriftDetected: false,
        driftedSyncItems: [],
        applyRequested: request.applyRequested,
        noPrompt: request.noPrompt,
        dryRun: request.dryRun,
        trustPolicy: source.trustPolicy || 'enforced',
        trustOverrideUsed: source.trustOverrideUsed,
        trustOverrideSource: source.trustOverrideSource || 'none',
        syncItemsDetected: 0,
        syncItemsBackedUp: 0,
        syncItemsUpdated: 0,
        syncBackupRoot: 'not-created',
        syncBackupMetadataPath: 'not-created',
        syncRollbackStatus: 'NOT_NEEDED',
        syncedItems: [],
        updateApplied: false,
        checkUpdateResult: 'UNKNOWN'
    };
}

/** Opens the installed bundle that the check compares and refuses an apply that is not allowed on it now. */
function openInstalledBundle(
    targetRoot: string, bundleRoot: string, apply: boolean, dryRun: boolean
): { normalizedTarget: string; deployedBundleRoot: string; currentVersion: string } {
    const normalizedTarget = validateTargetRoot(targetRoot, bundleRoot);
    const deployedBundleRoot = path.join(normalizedTarget, resolveBundleName());
    if (!pathExists(deployedBundleRoot)) {
        throw new Error(`Deployed bundle not found: ${deployedBundleRoot}`);
    }
    assertUpdateApplyAllowedInSwitchMode({
        targetRoot: normalizedTarget,
        bundleRoot: deployedBundleRoot,
        applyRequested: apply,
        dryRun,
        commandName: 'update apply'
    });
    if (apply && !dryRun) assertNoActiveTasksBeforeUpdateApply(normalizedTarget, deployedBundleRoot);
    return { normalizedTarget, deployedBundleRoot, currentVersion: readCurrentBundleVersionOrThrow(deployedBundleRoot) };
}

export async function runCheckUpdate(options: CheckUpdateOptions): Promise<CheckUpdateResult> {
    traceUpdateProgress('check:validate');
    const {
        initAnswersPath = path.join(resolveBundleName(), 'runtime', 'init-answers.json'),
        apply = false,
        noPrompt = false,
        dryRun = false,
        skipVerify = false,
        skipManifestValidation = false,
        runningScriptPath = null,
        updateRunner = null,
        _testHooks = null
    } = options;

    const { normalizedTarget, deployedBundleRoot, currentVersion } = openInstalledBundle(
        options.targetRoot, options.bundleRoot, apply, dryRun
    );

    const syncBackupRoot = path.join(deployedBundleRoot, 'runtime', 'bundle-backups', getTimestamp());
    traceUpdateProgress('check:acquire-source');
    const source = await acquireUpdateSource({
        deployedBundleRoot,
        packageSpec: options.packageSpec,
        sourcePath: options.sourcePath,
        trustOverride: options.trustOverride,
        signal: options.signal,
        onProgress: options.onProgress,
        diagnosticSourceReference: options.diagnosticSourceReference,
        diagnosticTool: options.diagnosticTool,
        prevalidatedPathTrustResult: options.prevalidatedPathTrustResult,
        npmViewRunner: options.npmViewRunner,
        npmInstallRunner: options.npmInstallRunner,
        installedPackageRootResolver: options.installedPackageRootResolver
    });

    const result = createCheckUpdateResult(source, {
        targetRoot: normalizedTarget, currentVersion, applyRequested: apply, noPrompt, dryRun
    });

    try {
        const effectiveDiagnosticSource = source.diagnosticSourceReference || source.sourceReference;
        const effectiveDiagnosticTool = source.diagnosticTool || source.sourceType || 'update-source';
        const latestVersion = readLatestSourceVersionOrThrow(source.sourceRoot, effectiveDiagnosticSource, effectiveDiagnosticTool);
        result.latestVersion = latestVersion;

        traceUpdateProgress('check:compare-source');
        applyUpdateAvailabilitySnapshot(
            result,
            evaluateUpdateAvailability(currentVersion, latestVersion, source.sourceType, source.sourceRoot, deployedBundleRoot)
        );

        if (result.updateAvailable && apply) {
            traceUpdateProgress('check:apply');
            await applyAvailableUpdate({
                normalizedTarget,
                deployedBundleRoot,
                source,
                result,
                initAnswersPath,
                noPrompt,
                dryRun,
                skipVerify,
                skipManifestValidation,
                runningScriptPath,
                updateRunner,
                testHooks: _testHooks,
                effectiveDiagnosticSource,
                effectiveDiagnosticTool,
                syncBackupRoot
            });
        }
    } finally {
        source.cleanup();
    }

    traceUpdateProgress('check:complete');
    return result;
}
