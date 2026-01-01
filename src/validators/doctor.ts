import * as path from 'node:path';
import { resolveInitAnswersRelativePath } from '../core/constants';
import { pathExists } from '../core/filesystem';
import { scanTaskHistoryLedgerRoot, type TaskHistoryLedgerScanSummary } from '../gate-runtime/task-history-ledger';
import type { DoctorTimelineEvidence } from '../gate-runtime/timeline-summary';
import type { validateManifest } from './validate-manifest';
import { runVerify } from './verify';
import { getBundlePath, detectSourceBundleParity as getSourceBundleParity } from './workspace-layout';
import { collectDoctorAdvisories, type TaskResetEvidence } from './doctor/doctor-advisories';
import { checkRuntimeMismatch, type RuntimeMismatchEvidence } from './doctor/doctor-runtime';
import { checkProfileHealth, type ProfileHealthEvidence } from './doctor/doctor-profile';
import {
    collectLockHealth,
    type LockHealthEvidence,
    type TaskEventLockScanResult,
    type TaskEventLockCleanupResult,
    type ReviewArtifactLockScanResult,
    type ReviewArtifactLockCleanupResult,
    type CompletionGateFinalizationLockScanResult
} from './doctor/doctor-lock-health';
import { checkPartialState, type PartialStateEvidence } from './doctor/doctor-partial-state';
import {
    checkPermissions,
    type PermissionCheckEvidence
} from './doctor/doctor-permissions';
import { checkRollbackHealth, type RollbackHealthEvidence } from './doctor/doctor-rollback-health';
import {
    checkRootScratchArtifacts,
    type RootScratchArtifactEvidence
} from './doctor/doctor-root-scratch';
import { collectTimelineEvidence } from './doctor/doctor-timeline';
import {
    collectManifestEvidence
} from './doctor/doctor-manifest';
import {
    collectComplianceEvidence
} from './doctor/doctor-compliance';
import type { ProtectedControlPlaneManifestEvidence } from '../gates/shared/helpers';
import type { ProviderComplianceResult } from './provider-compliance';
import type { NestedBundleDuplicationResult } from './workspace-layout';
import {
    assessProtectedManifest,
    type ProtectedManifestAssessment
} from './protected-manifest-assessment';
import {
    collectLargeModuleReport,
    type LargeModuleReport
} from './large-module-report';

// Re-export extracted collectors for backward compatibility
export { checkRuntimeMismatch, nodeVersionSatisfiesRange, type RuntimeMismatchEvidence } from './doctor/doctor-runtime';
export { checkProfileHealth, type ProfileHealthEvidence } from './doctor/doctor-profile';
export {
    collectLockHealth,
    type LockHealthEvidence,
    type LockHealthOptions
} from './doctor/doctor-lock-health';
export {
    checkPermissions,
    type PermissionCheckEvidence,
    type PermissionCheckEntry
} from './doctor/doctor-permissions';
export {
    FORBIDDEN_ROOT_REVIEW_SCRATCH_FILES,
    checkRootScratchArtifacts,
    type RootScratchArtifactEvidence,
    type RootScratchArtifactEntry
} from './doctor/doctor-root-scratch';
export {
    collectManifestEvidence,
    type ManifestEvidence
} from './doctor/doctor-manifest';
export {
    collectComplianceEvidence,
    type ComplianceEvidence
} from './doctor/doctor-compliance';
export { checkPartialState, type PartialStateEvidence } from './doctor/doctor-partial-state';
export {
    checkRollbackHealth,
    type RollbackHealthEvidence,
    type RollbackSnapshotInfo
} from './doctor/doctor-rollback-health';
export type { TaskResetEvidence } from './doctor/doctor-advisories';

interface DoctorOptions {
    targetRoot: string;
    sourceOfTruth: string;
    initAnswersPath?: string;
    cleanupStaleLocks?: boolean;
    dryRun?: boolean;
    activeAgentFiles?: readonly string[];
}

export interface DoctorResult {
    ruleRefreshWarnings?: string[];
    taskResetEvidence?: TaskResetEvidence;
    passed: boolean;
    targetRoot: string;
    verifyResult: ReturnType<typeof runVerify>;
    manifestResult: ReturnType<typeof validateManifest> | null;
    manifestError: string | null;
    timelineEvidence: DoctorTimelineEvidence[];
    trackedBundleWarnings?: string[];
    timelineWarnings: string[];
    lockHealth: TaskEventLockScanResult;
    lockCleanup: TaskEventLockCleanupResult | null;
    reviewLockHealth?: ReviewArtifactLockScanResult;
    reviewLockCleanup?: ReviewArtifactLockCleanupResult | null;
    completionFinalizationLockHealth?: CompletionGateFinalizationLockScanResult;
    parityResult: ReturnType<typeof getSourceBundleParity>;
    providerComplianceResult: ProviderComplianceResult | null;
    nestedBundleDuplication: NestedBundleDuplicationResult;
    protectedManifestEvidence: ProtectedControlPlaneManifestEvidence | null;
    protectedManifestAssessment: ProtectedManifestAssessment | null;
    runtimeMismatchEvidence: RuntimeMismatchEvidence;
    permissionEvidence: PermissionCheckEvidence;
    rootScratchArtifactEvidence: RootScratchArtifactEvidence;
    partialStateEvidence: PartialStateEvidence;
    rollbackHealthEvidence: RollbackHealthEvidence;
    taskHistoryLedgerSummary: TaskHistoryLedgerScanSummary;
    profileHealthEvidence: ProfileHealthEvidence | null;
    largeModuleReport: LargeModuleReport;
}

type DoctorVerdictEvidence = LockHealthEvidence & Pick<DoctorResult,
    'verifyResult' | 'manifestResult' | 'manifestError' | 'parityResult' | 'providerComplianceResult'
    | 'nestedBundleDuplication' | 'protectedManifestAssessment' | 'runtimeMismatchEvidence' | 'permissionEvidence'
    | 'rootScratchArtifactEvidence' | 'partialStateEvidence' | 'rollbackHealthEvidence' | 'profileHealthEvidence'>;

/** Everything that can fail doctor. The rest of the result is advisory. */
function passesDoctor(evidence: DoctorVerdictEvidence): boolean {
    const { manifestResult, providerComplianceResult, protectedManifestAssessment, profileHealthEvidence } = evidence;
    const manifestPassed = manifestResult ? manifestResult.passed : false;
    const compliancePassed = providerComplianceResult === null || providerComplianceResult.passed;
    const protectedManifestOk = protectedManifestAssessment === null || !protectedManifestAssessment.blocks;
    const profileHealthOk = profileHealthEvidence === null || !profileHealthEvidence.config_exists || profileHealthEvidence.passed;
    return evidence.verifyResult.passed
        && manifestPassed
        && !evidence.manifestError
        && evidence.lockHealth.stale_count === 0
        && evidence.reviewLockHealth.stale_count === 0
        && evidence.completionFinalizationLockHealth.stale_count === 0
        && !evidence.parityResult.isStale
        && compliancePassed
        && !evidence.nestedBundleDuplication.duplicatesFound
        && protectedManifestOk
        && evidence.runtimeMismatchEvidence.passed
        && evidence.permissionEvidence.passed
        && evidence.rootScratchArtifactEvidence.passed
        && evidence.partialStateEvidence.passed
        && evidence.rollbackHealthEvidence.passed
        && profileHealthOk;
}

export function runDoctor(options: DoctorOptions): DoctorResult {
    const targetRoot = path.resolve(options.targetRoot);
    const initAnswersPath = options.initAnswersPath || resolveInitAnswersRelativePath();
    const bundlePath = getBundlePath(targetRoot);

    if (!pathExists(bundlePath)) {
        throw new Error(
            'Deployed bundle not found: '+bundlePath+'\n'+
            "Run 'npx garda-agent-orchestrator' first, then rerun 'doctor'."
        );
    }

    const verifyResult = runVerify({ targetRoot, sourceOfTruth: options.sourceOfTruth, initAnswersPath });
    const { manifestResult, manifestError, protectedManifestEvidence } = collectManifestEvidence(bundlePath, targetRoot);
    const parityResult = getSourceBundleParity(targetRoot);
    const protectedManifestAssessment = assessProtectedManifest({
        evidence: protectedManifestEvidence,
        parityResult,
        allowSourceCheckoutInfo: true
    });
    const timelineScan = collectTimelineEvidence(targetRoot, bundlePath);
    const lockEvidence = collectLockHealth({
        bundlePath,
        cleanupStaleLocks: options.cleanupStaleLocks,
        dryRun: options.dryRun
    });
    const complianceEvidence = collectComplianceEvidence(targetRoot, options.activeAgentFiles || []);
    const runtimeMismatchEvidence = checkRuntimeMismatch();
    const permissionEvidence = checkPermissions(targetRoot);
    const rootScratchArtifactEvidence = checkRootScratchArtifacts(targetRoot);
    const partialStateEvidence = checkPartialState(targetRoot);
    const rollbackHealthEvidence = checkRollbackHealth(targetRoot);
    const taskHistoryLedgerSummary = scanTaskHistoryLedgerRoot(bundlePath);
    const largeModuleReport = collectLargeModuleReport(targetRoot);

    let profileHealthEvidence: ProfileHealthEvidence | null = null;
    try {
        profileHealthEvidence = checkProfileHealth(targetRoot);
    } catch {
        // profile health check failure is non-fatal
    }
    const advisories = collectDoctorAdvisories(targetRoot, bundlePath);

    const evidence = {
        targetRoot,
        verifyResult,
        manifestResult,
        manifestError,
        timelineEvidence: timelineScan.evidence,
        trackedBundleWarnings: advisories.trackedBundleWarnings,
        timelineWarnings: timelineScan.warnings,
        ruleRefreshWarnings: advisories.ruleRefreshWarnings,
        taskResetEvidence: advisories.taskResetEvidence,
        ...lockEvidence,
        parityResult,
        ...complianceEvidence,
        protectedManifestEvidence,
        protectedManifestAssessment,
        runtimeMismatchEvidence,
        permissionEvidence,
        rootScratchArtifactEvidence,
        partialStateEvidence,
        rollbackHealthEvidence,
        taskHistoryLedgerSummary,
        profileHealthEvidence,
        largeModuleReport
    };
    return { passed: passesDoctor(evidence), ...evidence };
}

// Re-export formatting functions for backward compatibility
export {
    formatDoctorResult,
    formatDoctorResultCompact,
    formatDoctorResultJson
} from './doctor/doctor-formatting';
