import * as path from 'node:path';
import { resolveInitAnswersRelativePathForTarget } from '../core/constants';
import { detectSourceBundleParity } from './workspace-layout';
import { assessProtectedManifest } from './protected-manifest-assessment';
import { buildTaskQueueStatusMap, readTaskQueueStatusMap } from './task-status-map';
import type { TaskQueueEntry } from '../core/task-queue-read';
import { RECOMMENDED_UI_ACTIONS_COMMAND } from '../core/onboarding-contract';
import {
    readInitializationState,
    resolveAgentInitializationProgress,
    type InitializationState
} from './status/status-agent-initialization';
import {
    readActiveProfile,
    readMandatoryFullSuiteConfig,
    readReviewRemediationModePolicyStatus
} from './status/status-bundle-config';
import { resolveCommitGuard } from './status/status-init-answers';
import { buildRecommendedNextCommand } from './status/status-recommendations';
import {
    readLatestUpdateNotice,
    readProtectedManifestEvidence,
    readProviderComplianceResult,
    readScopeBudgetGuardStatus,
    readTimelineSummary,
    readToxinMetricsSummary
} from './status/status-runtime-evidence';
import type {
    AgentInitState,
    InitAnswers,
    StatusSnapshot,
    TaskCycleStatusSnapshot
} from './status/status-types';

export type { StatusSnapshot, TaskCycleStatusSnapshot } from './status/status-types';
export {
    formatStatusSnapshot,
    formatStatusSnapshotCompact,
    formatStatusSnapshotJson
} from './status/status-rendering';
export { readInitAnswersSafe, readTaskCommitGuard, resolveInitAnswersPath } from './status/status-init-answers';
export type { AgentInitializationReadinessSnapshot } from './status/status-agent-initialization';
export {
    getAgentInitializationReadinessSnapshot,
    readTaskEntryInitializationRefusal
} from './status/status-agent-initialization';

function resolveAssistantLanguageState(
    answers: InitAnswers | null,
    agentInitState: AgentInitState | null
): { assistantLanguage: string | null; assistantLanguageConfirmed: boolean | null } {
    const assistantLanguageConfirmed = agentInitState
        ? agentInitState.AssistantLanguageConfirmed
        : null;
    let assistantLanguage = answers ? answers.AssistantLanguage : null;

    if (assistantLanguageConfirmed === true && agentInitState?.AssistantLanguage) {
        assistantLanguage = agentInitState.AssistantLanguage;
    } else if (!assistantLanguage && agentInitState?.AssistantLanguage) {
        assistantLanguage = agentInitState.AssistantLanguage;
    }

    return { assistantLanguage, assistantLanguageConfirmed };
}

function assessTaskReadiness(
    resolvedTargetRoot: string,
    initAnswersPath: string | undefined,
    initialization: InitializationState,
    taskId: string | undefined
) {
    const { bundlePath, bundlePresent, initAnswersState, primaryInitializationComplete } = initialization;
    const parityResult = detectSourceBundleParity(resolvedTargetRoot);
    const { activeAgentFiles, pendingReasons } = resolveAgentInitializationProgress(initialization);
    const agentInitializationPendingReason = pendingReasons[0] || null;
    const providerComplianceResult = readProviderComplianceResult(
        resolvedTargetRoot,
        bundlePresent,
        activeAgentFiles,
        taskId
    );
    const protectedManifestEvidence = readProtectedManifestEvidence(resolvedTargetRoot, bundlePresent);
    const protectedManifestAssessment = assessProtectedManifest({
        evidence: protectedManifestEvidence,
        parityResult,
        allowSourceCheckoutInfo: true
    });
    const agentInitializationComplete = primaryInitializationComplete && agentInitializationPendingReason === null;
    const compliancePassed = providerComplianceResult === null || providerComplianceResult.passed;
    const protectedManifestOk = protectedManifestAssessment === null || !protectedManifestAssessment.blocks;
    const readyForTasks = agentInitializationComplete && !parityResult.isStale && compliancePassed && protectedManifestOk;
    const recommendedNextCommand = buildRecommendedNextCommand({
        readyForTasks,
        bundlePath,
        parityResult,
        protectedManifestAssessment,
        primaryInitializationComplete,
        agentInitializationPendingReason,
        bundlePresent,
        initAnswersPresent: initAnswersState.present,
        initAnswersError: initAnswersState.error,
        resolvedTargetRoot,
        initAnswersPath
    });
    return {
        parityResult,
        activeAgentFiles,
        agentInitializationPendingReasons: pendingReasons,
        agentInitializationPendingReason,
        agentInitializationComplete,
        providerComplianceResult,
        protectedManifestEvidence,
        protectedManifestAssessment,
        readyForTasks,
        recommendedNextCommand
    };
}

function collectStatusSnapshot(
    targetRoot: string,
    initAnswersPath?: string,
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>,
    options: {
        taskId?: string;
        includeGlobalRuntimeMetrics: boolean;
        readOnly?: boolean;
    } = { includeGlobalRuntimeMetrics: true }
): StatusSnapshot {
    const resolvedTargetRoot = path.resolve(targetRoot);
    const initialization = readInitializationState(resolvedTargetRoot, initAnswersPath, true);
    const { bundlePath, bundlePresent, taskPresent, agentInitStateResult, initAnswersState, liveVersionState } = initialization;
    const answers = initAnswersState.answers;
    const readiness = assessTaskReadiness(resolvedTargetRoot, initAnswersPath, initialization, options.taskId);
    const { assistantLanguage, assistantLanguageConfirmed } = resolveAssistantLanguageState(
        answers,
        agentInitStateResult.state
    );
    const taskStatuses = taskQueueEntries
        ? buildTaskQueueStatusMap(taskQueueEntries)
        : readTaskQueueStatusMap(initialization.taskPath, taskPresent);
    const timelineSummary = readTimelineSummary(bundlePath, bundlePresent, taskStatuses, options.taskId);
    const activeProfile = readActiveProfile(bundlePath, bundlePresent);
    const reviewRemediationModePolicy = readReviewRemediationModePolicyStatus(
        bundlePath,
        bundlePresent,
        activeProfile
    );
    const toxinMetricsSummary = options.includeGlobalRuntimeMetrics
        ? readToxinMetricsSummary(resolvedTargetRoot, bundlePath, bundlePresent, options.readOnly === true)
        : null;
    const scopeBudgetGuardStatus = options.includeGlobalRuntimeMetrics
        ? readScopeBudgetGuardStatus(resolvedTargetRoot, bundlePath, bundlePresent, taskStatuses)
        : null;
    const mandatoryFullSuiteConfig = bundlePresent
        ? readMandatoryFullSuiteConfig(bundlePath)
        : { enabled: null, command: null, performance: null };
    const latestUpdateNotice = bundlePresent ? readLatestUpdateNotice(bundlePath) : null;

    return {
        targetRoot: resolvedTargetRoot,
        enforceNoAutoCommit: resolveCommitGuard(liveVersionState.payload, answers),
        bundlePath,
        initAnswersResolvedPath: initAnswersState.resolvedPath,
        initAnswersPathForDisplay: initAnswersPath || resolveInitAnswersRelativePathForTarget(resolvedTargetRoot),
        bundlePresent,
        initAnswersPresent: initAnswersState.present,
        initAnswersError: initAnswersState.error,
        taskPresent,
        livePresent: initialization.livePresent,
        usagePresent: initialization.usagePresent,
        commandsRulePath: initialization.commandsRulePath,
        missingProjectCommands: initialization.missingProjectCommands,
        assistantLanguage,
        assistantLanguageConfirmed,
        sourceOfTruth: initialization.sourceOfTruth,
        canonicalEntrypoint: initialization.canonicalEntrypoint,
        collectedVia: answers?.CollectedVia || null,
        agentInitStatePath: agentInitStateResult.statePath,
        agentInitStateError: agentInitStateResult.error,
        agentInitState: agentInitStateResult.state,
        agentInitializationPendingReasons: readiness.agentInitializationPendingReasons,
        activeAgentFiles: readiness.activeAgentFiles.length > 0 ? readiness.activeAgentFiles.join(', ') : null,
        liveVersionError: liveVersionState.error,
        primaryInitializationComplete: initialization.primaryInitializationComplete,
        agentInitializationPendingReason: readiness.agentInitializationPendingReason,
        agentInitializationComplete: readiness.agentInitializationComplete,
        readyForTasks: readiness.readyForTasks,
        recommendedUiCommand: RECOMMENDED_UI_ACTIONS_COMMAND,
        recommendedNextCommand: readiness.recommendedNextCommand,
        activeProfile,
        reviewRemediationModePolicy,
        timelineTaskCount: timelineSummary.taskCount,
        timelineHealthy: timelineSummary.healthy,
        timelineWarnings: timelineSummary.warnings,
        timelineWarningDetails: timelineSummary.warningDetails,
        parityResult: readiness.parityResult,
        providerComplianceResult: readiness.providerComplianceResult,
        protectedManifestEvidence: readiness.protectedManifestEvidence,
        protectedManifestAssessment: readiness.protectedManifestAssessment,
        toxinMetricsSummary,
        scopeBudgetGuardStatus,
        mandatoryFullSuiteEnabled: mandatoryFullSuiteConfig.enabled,
        mandatoryFullSuiteCommand: mandatoryFullSuiteConfig.command,
        mandatoryFullSuitePerformance: mandatoryFullSuiteConfig.performance,
        latestUpdateNotice
    };
}

export function getStatusSnapshot(
    targetRoot: string,
    initAnswersPath?: string,
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>,
    options: { readOnly?: boolean } = {}
): StatusSnapshot {
    return collectStatusSnapshot(targetRoot, initAnswersPath, taskQueueEntries, {
        includeGlobalRuntimeMetrics: true,
        readOnly: options.readOnly
    });
}

export function getTaskCycleStatusSnapshot(
    targetRoot: string,
    taskId: string,
    initAnswersPath?: string,
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>
): TaskCycleStatusSnapshot {
    const snapshot = collectStatusSnapshot(targetRoot, initAnswersPath, taskQueueEntries, {
        taskId,
        includeGlobalRuntimeMetrics: false
    });
    return {
        enforceNoAutoCommit: snapshot.enforceNoAutoCommit,
        assistantLanguage: snapshot.assistantLanguage,
        assistantLanguageConfirmed: snapshot.assistantLanguageConfirmed,
        readyForTasks: snapshot.readyForTasks,
        recommendedNextCommand: snapshot.recommendedNextCommand,
        latestUpdateNotice: snapshot.latestUpdateNotice,
        timelineWarningDetails: snapshot.timelineWarningDetails || []
    };
}
