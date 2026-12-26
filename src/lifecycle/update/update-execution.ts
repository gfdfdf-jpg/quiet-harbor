import type { RuleRefreshEntry } from '../../materialization/rule-refresh-files';
import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { pathExists } from '../../core/filesystem';
import { readJsonFile } from '../../core/json';
import { runInstall } from '../../materialization/install';
import { writeProtectedControlPlaneManifest } from '../../gates/shared/helpers';
import { getExpectedBundleInvariantPaths, validateBundleInvariants } from '../../validators/workspace-layout';
import {
    buildRefreshAgentInitState,
    doesAgentInitStateMatchAnswers,
    readAgentInitStateSafe,
    writeAgentInitState
} from '../../runtime/agent-init-state';
import { getActiveAgentEntrypointFiles } from '../../materialization/common';
import { restoreRollbackSnapshot } from '../common';
import { getLiveVersionPayload, type ResolvedUpdateSources } from './update-source';
import { readPreservableCompileGateCommandFromFile } from '../agent-init/contract-migrations';
import { captureWorkflowConfigMigration, isTaskTestSettingUntouched, recordWorkflowConfigMigration } from '../../core/workflow-config-migration';
import { traceUpdateProgress } from './update-progress';
import { removeShippedRetiredProviderProfiles } from './retired-provider-profiles';
import {
    planRetiredSkillCopyRemoval,
    removeShippedRetiredSkillCopies,
    type RetiredSkillCopyOutcome
} from '../retired-skill-removal';
import {
    runUpdateMaterializationStage,
    type MaterializationRunner,
    type ProjectMemoryLifecycleDiagnostics
} from './update-materialization-stage';
import {
    hasProviderAnswers,
    removeProviderAnswers,
    selectSharedAgentRules,
    writeInitAnswers
} from './update-provider-answers';

export type { MaterializationRunnerOptions, ProjectMemoryLifecycleDiagnostics } from './update-materialization-stage';

export interface InstallRunnerOptions {
    targetRoot: string;
    bundleRoot: string;
    dryRun?: boolean;
    runInit?: boolean;
    assistantLanguage: string;
    assistantBrevity: string;
    sourceOfTruth: string;
    initAnswersPath: string;
    lifecycleLockAlreadyHeld?: boolean;
}

export interface VerifyRunnerOptions {
    targetRoot: string;
    sourceOfTruth: string;
    initAnswersPath: string;
}

export interface ManifestRunnerOptions {
    targetRoot: string;
}

export interface ContractMigrationResult {
    appliedCount?: number;
    appliedFiles?: string[];
}

export interface ContractMigrationRunnerOptions {
    rootPath: string;
    preservedCompileGateCommand?: string | null;
}

interface RollbackRecord {
    relativePath: string;
    existed: boolean;
    pathType: string;
}

export interface UpdatePipelineRunners {
    installRunner?: ((options: InstallRunnerOptions) => Record<string, unknown> | void) | null;
    materializationRunner?: MaterializationRunner | null;
    verifyRunner?: ((options: VerifyRunnerOptions) => unknown) | null;
    manifestRunner?: ((options: ManifestRunnerOptions) => unknown) | null;
    contractMigrationRunner?: ((options: ContractMigrationRunnerOptions) => ContractMigrationResult) | null;
}

export interface UpdatePipelineStageResult {
    installStatus: string;
    materializationStatus: string;
    workflowConfigMergeStatus: string | null;
    optionalQualityChecksNotice?: string | null;
    projectMemoryMaintenanceSummaryLine?: string | null;
    projectMemoryRefreshHandoffPrompt?: string | null;
    projectMemoryDiagnostics?: ProjectMemoryLifecycleDiagnostics | null;
    ruleRefresh?: RuleRefreshEntry[];
    contractMigrationStatus: string;
    contractMigrationCount: number;
    contractMigrationFiles: string[];
    verifyStatus: string;
    manifestStatus: string;
    invariantStatus: string;
    updatedVersion: string;
    /** Per retired baseline skill id: removed, kept or absent (would-remove/would-keep on dry-run). */
    retiredSkillCopies?: RetiredSkillCopyOutcome[];
}

interface UpdatePipelineOptions {
    normalizedTarget: string;
    bundleRoot: string;
    dryRun: boolean;
    skipVerify: boolean;
    skipManifestValidation: boolean;
    lifecycleLockAlreadyHeld: boolean;
    sources: ResolvedUpdateSources;
    runners: UpdatePipelineRunners;
    rollbackSnapshotCreated: boolean;
    rollbackSnapshotPath: string;
    rollbackRecords: RollbackRecord[];
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function runOptionalCheck<T>(skip: boolean, runner: ((options: T) => unknown) | null | undefined, options: T): string {
    if (skip) return 'SKIPPED';
    if (!runner) return 'SKIPPED_NO_RUNNER';
    runner(options);
    return 'PASS';
}

function refreshAgentInitState(
    targetRoot: string, previousSources: ResolvedUpdateSources, sources: ResolvedUpdateSources,
    skipped: { verify: boolean; manifestValidation: boolean }
): void {
    const previousState = readAgentInitStateSafe(targetRoot).state;
    const preserveExistingCheckpoints = doesAgentInitStateMatchAnswers(previousState, {
        AssistantLanguage: sources.assistantLanguage,
        SourceOfTruth: previousSources.sourceOfTruth,
        ActiveAgentFiles: getActiveAgentEntrypointFiles(previousSources.activeAgentFilesSeed, previousSources.sourceOfTruth)
    });

    writeAgentInitState(targetRoot, buildRefreshAgentInitState({
        previousState,
        preserveExistingCheckpoints,
        assistantLanguage: sources.assistantLanguage,
        sourceOfTruth: sources.sourceOfTruth,
        orchestratorVersion: sources.bundleVersion,
        activeAgentFiles: getActiveAgentEntrypointFiles(sources.activeAgentFilesSeed, sources.sourceOfTruth),
        verificationPassed: skipped.verify ? null : true,
        manifestValidationPassed: skipped.manifestValidation ? null : true,
        autoConfirmPrompts: true,
        autoAcceptRules: true
    }));
}

function readUpdatedVersion(liveVersionPath: string, bundleVersion: string): string {
    if (!pathExists(liveVersionPath)) return bundleVersion;
    try {
        const { Version: liveVersion } = getLiveVersionPayload(readJsonFile(liveVersionPath));
        return liveVersion ? String(liveVersion).trim() || bundleVersion : bundleVersion;
    } catch (_e) {
        return 'unknown';
    }
}

function undoFailedUpdate(
    targetRoot: string, snapshot: { path: string; records: RollbackRecord[] } | null, stage: string, error: unknown
): never {
    const errorMessage = getErrorMessage(error);
    if (!snapshot) {
        throw new Error(`Update failed during ${stage}. Error: ${errorMessage}`);
    }
    try {
        restoreRollbackSnapshot(targetRoot, snapshot.path, snapshot.records);
    } catch (rollbackError: unknown) {
        throw new Error(
            `Update failed during ${stage}. Original error: ${errorMessage}. Rollback failed: ${getErrorMessage(rollbackError)}`
        );
    }
    throw new Error(
        `Update failed during ${stage} and rollback completed successfully. Original error: ${errorMessage}`
    );
}

function readPreservedCompileGateCommand(targetRoot: string): string | null {
    return readPreservableCompileGateCommandFromFile(path.join(
        targetRoot,
        resolveBundleName(),
        'live',
        'docs',
        'agent-rules',
        '40-commands.md'
    ));
}

/** Installs the bundle and returns the sources every later stage works with. */
function runInstallStage(
    options: Pick<UpdatePipelineOptions,
        'normalizedTarget' | 'bundleRoot' | 'dryRun' | 'lifecycleLockAlreadyHeld' | 'sources' | 'rollbackSnapshotCreated'>,
    installRunner: UpdatePipelineRunners['installRunner']
): { sources: ResolvedUpdateSources; migrate: boolean } {
    const { normalizedTarget, bundleRoot, dryRun, lifecycleLockAlreadyHeld, sources: originalSources, rollbackSnapshotCreated } = options;
    // Keep the original answers inside the existing rollback transaction until validation succeeds.
    const migrate = hasProviderAnswers(originalSources.initAnswers);
    if (migrate && !dryRun && !rollbackSnapshotCreated) throw new Error('Updating legacy rules requires a rollback snapshot.');
    const sources = migrate ? selectSharedAgentRules(originalSources) : originalSources;
    if (migrate && !dryRun) writeInitAnswers(normalizedTarget, sources.initAnswersResolvedPath, sources.initAnswers);
    const installOptions = {
        targetRoot: normalizedTarget,
        bundleRoot,
        dryRun,
        assistantLanguage: sources.assistantLanguage,
        assistantBrevity: sources.assistantBrevity,
        sourceOfTruth: sources.sourceOfTruth,
        initAnswersPath: sources.initAnswersResolvedPath,
        lifecycleLockAlreadyHeld
    };
    if (installRunner) {
        installRunner(installOptions);
    } else {
        runInstall({
            ...installOptions,
            previewAnswers: dryRun && migrate ? sources.initAnswers : undefined,
            runInit: false
        });
    }
    return { sources, migrate };
}

function runContractMigrationStage(
    rootPath: string,
    preservedCompileGateCommand: string | null,
    contractMigrationRunner: UpdatePipelineRunners['contractMigrationRunner']
): Pick<UpdatePipelineStageResult, 'contractMigrationStatus' | 'contractMigrationCount' | 'contractMigrationFiles'> {
    if (!contractMigrationRunner) {
        return { contractMigrationStatus: 'SKIPPED_NO_RUNNER', contractMigrationCount: 0, contractMigrationFiles: [] };
    }
    const migration = contractMigrationRunner({ rootPath, preservedCompileGateCommand });
    return {
        contractMigrationStatus: 'PASS',
        contractMigrationCount: migration.appliedCount || 0,
        contractMigrationFiles: migration.appliedFiles || []
    };
}

function assertBundleInvariants(targetRoot: string, expectedPaths: readonly string[]): void {
    const invariantResult = validateBundleInvariants(path.join(targetRoot, resolveBundleName()), expectedPaths);
    if (!invariantResult.isValid) {
        throw new Error(`Bundle invariant violation after update: ${invariantResult.violations.join('; ')}`);
    }
}

/**
 * Executes the update pipeline stages (install, materialization, contract
 * migrations, verify, manifest validation, invariant check, agent-init-state
 * sync) and returns per-stage status. On failure, attempts rollback if a
 * snapshot exists and re-throws.
 */
export function executeUpdatePipelineStages(options: UpdatePipelineOptions): UpdatePipelineStageResult & { rollbackStatus: string } {
    const {
        normalizedTarget,
        bundleRoot,
        dryRun,
        skipVerify,
        skipManifestValidation,
        lifecycleLockAlreadyHeld,
        sources: originalSources,
        runners,
        rollbackSnapshotCreated,
        rollbackSnapshotPath,
        rollbackRecords
    } = options;

    const result: UpdatePipelineStageResult & { rollbackStatus: string } = {
        installStatus: 'NOT_RUN',
        materializationStatus: 'NOT_RUN',
        workflowConfigMergeStatus: null,
        optionalQualityChecksNotice: null,
        projectMemoryMaintenanceSummaryLine: null,
        projectMemoryRefreshHandoffPrompt: null,
        projectMemoryDiagnostics: null,
        contractMigrationStatus: 'NOT_RUN',
        contractMigrationCount: 0,
        contractMigrationFiles: [],
        ruleRefresh: [],
        verifyStatus: 'NOT_RUN',
        manifestStatus: 'NOT_RUN',
        invariantStatus: 'NOT_RUN',
        updatedVersion: originalSources.bundleVersion,
        rollbackStatus: !dryRun && rollbackSnapshotCreated ? 'NOT_TRIGGERED' : 'NOT_NEEDED',
        retiredSkillCopies: []
    };
    const preservedCompileGateCommand = dryRun ? null : readPreservedCompileGateCommand(normalizedTarget);

    const expectedInvariantPaths = getExpectedBundleInvariantPaths(bundleRoot);
    const workflowMigration = dryRun ? null : captureWorkflowConfigMigration(
        normalizedTarget, rollbackSnapshotCreated ? rollbackSnapshotPath : normalizedTarget);
    // Earlier installations recorded "off" by themselves; only a change in the settings journal is somebody's choice.
    const turnTaskTestsOn = !dryRun && isTaskTestSettingUntouched(normalizedTarget);
    let currentStage = 'INSTALL';

    try {
        traceUpdateProgress('lifecycle:install');
        const { sources, migrate } = runInstallStage(options, runners.installRunner);
        result.installStatus = 'PASS';

        if (dryRun) {
            result.materializationStatus = 'SKIPPED_DRY_RUN';
            result.contractMigrationStatus = 'SKIPPED_DRY_RUN';
            result.verifyStatus = 'SKIPPED_DRY_RUN';
            result.manifestStatus = 'SKIPPED_DRY_RUN';
            result.retiredSkillCopies = planRetiredSkillCopyRemoval(bundleRoot);
        } else {
            currentStage = 'MATERIALIZATION';
            traceUpdateProgress('lifecycle:materialization');
            Object.assign(result, runUpdateMaterializationStage(normalizedTarget, bundleRoot, sources,
                preservedCompileGateCommand, turnTaskTestsOn, lifecycleLockAlreadyHeld, runners.materializationRunner));
            result.materializationStatus = 'PASS';

            currentStage = 'CONTRACT_MIGRATIONS';
            traceUpdateProgress('lifecycle:contract-migrations');
            Object.assign(result, runContractMigrationStage(normalizedTarget, preservedCompileGateCommand,
                runners.contractMigrationRunner));

            currentStage = 'VERIFY';
            traceUpdateProgress('lifecycle:verify');
            result.verifyStatus = runOptionalCheck(skipVerify, runners.verifyRunner, {
                targetRoot: normalizedTarget,
                sourceOfTruth: sources.sourceOfTruth,
                initAnswersPath: sources.initAnswersResolvedPath
            });

            // Removal runs after verify on purpose: an older caller may pass its own verify, which
            // still requires the retired copies. The rollback snapshot of live/ restores them if a
            // later stage fails.
            currentStage = 'RETIRED_SKILLS';
            traceUpdateProgress('lifecycle:retired-skills');
            result.retiredSkillCopies = removeShippedRetiredSkillCopies(normalizedTarget, bundleRoot);
            removeShippedRetiredProviderProfiles(normalizedTarget);

            currentStage = 'MANIFEST_VALIDATION';
            traceUpdateProgress('lifecycle:manifest-validation');
            result.manifestStatus = runOptionalCheck(skipManifestValidation, runners.manifestRunner, { targetRoot: normalizedTarget });

            currentStage = 'INVARIANT_CHECK';
            traceUpdateProgress('lifecycle:invariant-check');
            assertBundleInvariants(normalizedTarget, expectedInvariantPaths);
            result.invariantStatus = 'PASS';
            writeProtectedControlPlaneManifest(normalizedTarget);

            refreshAgentInitState(normalizedTarget, originalSources, sources,
                { verify: skipVerify, manifestValidation: skipManifestValidation });
            result.updatedVersion = readUpdatedVersion(sources.liveVersionPath, sources.bundleVersion);
            if (migrate) removeProviderAnswers(normalizedTarget, sources.initAnswersResolvedPath);
            if (workflowMigration) {
                recordWorkflowConfigMigration(normalizedTarget, workflowMigration, { turnTaskTestsOn });
            }
        }
    } catch (error: unknown) {
        undoFailedUpdate(normalizedTarget,
            !dryRun && rollbackSnapshotCreated ? { path: rollbackSnapshotPath, records: rollbackRecords } : null,
            currentStage, error);
    }

    return result;
}
