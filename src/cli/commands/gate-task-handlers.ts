import {
    runBindRulePackToPreflightCommand,
    runHandshakeDiagnosticsCommand,
    runHumanCommitCommand,
    runLoadRulePackCommand,
    runLogTaskEventCommand,
    runRecordNoOpCommand,
    runRecordReviewCycleContinuationCommand,
    runRecordReviewCycleSplitDecisionCommand,
    runRecordStrictDecompositionDecisionCommand,
    runListSplitRequiredWipCommand,
    runRestoreSplitRequiredWipCommand,
    runRetireSplitRequiredWipCommand,
    runRestartCoherentCycleCommand,
    runRestartReviewCycleCommand,
    runShellSmokePreflightCommand,
    runCommandTimeoutDiagnosticsCommand,
    runIntermediateCommandCommand,
    runProjectMemoryImpactCommand,
    runQualityChecklistCommand
} from './gates';
import { runGateCliHandler } from './gate-cli-handler';
import { runMaterializeDecompositionChildrenCommand } from './gate-flows/task-mode/task-mode-decomposition-children-command';

export { handleCompletionGate } from './gate-completion-handler';
export {
    handleFullSuiteRunMarkerRecovery,
    handleFullSuiteValidation,
    handleMaterializeFullSuiteRepairTask,
    handleRestoreFullSuiteRepairWip
} from './gate-full-suite-handlers';
export { handleNextStep } from './gate-next-step-handler';
export { handleEnterTaskMode, handleRecoverTaskModeProtectedManifest, runEnterTaskModeGate } from './gate-task-entry-handlers';
export { handleTaskReset } from './gate-task-reset-handler';
export { handleTaskAuditSummary, handleTaskEventsSummary } from './gate-task-summary-handlers';

export async function handleLoadRulePack(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--stage': { key: 'stage', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--loaded-rule-file': { key: 'loadedRuleFiles', type: 'string[]' },
        '--loaded-rule-files': { key: 'loadedRuleFiles', type: 'string[]' },
        '--actor': { key: 'actor', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runLoadRulePackCommand);
}

export async function handleBindRulePackToPreflight(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--actor': { key: 'actor', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runBindRulePackToPreflightCommand);
}

export async function handleRestartCoherentCycle(gateArgv: string[]): Promise<void> {
    const defs = {
        '--resume-pending-scope': { key: 'resumePendingScope', type: 'string' },
        '--can-launch-subagents': { key: 'canLaunchSubagents', type: 'string' },
        '--task-id': { key: 'taskId', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--preflight-output-path': { key: 'preflightOutputPath', type: 'string' },
        '--changed-file': { key: 'changedFiles', type: 'string[]' },
        '--changed-files': { key: 'changedFiles', type: 'string[]' },
        '--planned-changed-file': { key: 'plannedChangedFiles', type: 'string[]' },
        '--use-staged': { key: 'useStaged', type: 'boolean' },
        '--include-untracked': { key: 'includeUntracked', type: 'boolean' },
        '--task-intent': { key: 'taskIntent', type: 'string' },
        '--commands-path': { key: 'commandsPath', type: 'string' },
        '--output-filters-path': { key: 'outputFiltersPath', type: 'string' },
        '--fail-tail-lines': { key: 'failTailLines', type: 'string' },
        '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
        '--allow-plan-drift': { key: 'allowPlanDrift', type: 'boolean' },
        '--allow-plan-drift-reason': { key: 'allowPlanDriftReason', type: 'string' },
        '--operator-confirmed-at-utc': { key: 'operatorConfirmedAtUtc', type: 'string' },
        '--review-restart-approved': { key: 'reviewRestartApproved', type: 'string' },
        '--review-restart-approved-at-utc': { key: 'reviewRestartApprovedAtUtc', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRestartCoherentCycleCommand, {
        parseConfig: { defaultPreflightForTask: !gateArgv.some(arg => arg === '--resume-pending-scope' || arg.startsWith('--resume-pending-scope=')) }
    });
}

export async function handleRestartReviewCycle(gateArgv: string[]): Promise<void> {
    const defs = {
        '--can-launch-subagents': { key: 'canLaunchSubagents', type: 'string' },
        '--task-id': { key: 'taskId', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--preflight-output-path': { key: 'preflightOutputPath', type: 'string' },
        '--changed-file': { key: 'changedFiles', type: 'string[]' },
        '--changed-files': { key: 'changedFiles', type: 'string[]' },
        '--use-staged': { key: 'useStaged', type: 'boolean' },
        '--include-untracked': { key: 'includeUntracked', type: 'boolean' },
        '--task-intent': { key: 'taskIntent', type: 'string' },
        '--review-type': { key: 'reviewType', type: 'string' },
        '--try-follow-up-delta': { key: 'tryFollowUpDelta', type: 'boolean' },
        '--review-evidence-only': { key: 'reviewEvidenceOnly', type: 'boolean' },
        '--review-restart-approved': { key: 'reviewRestartApproved', type: 'string' },
        '--review-restart-approved-at-utc': { key: 'reviewRestartApprovedAtUtc', type: 'string' },
        '--allow-plan-drift': { key: 'allowPlanDrift', type: 'boolean' },
        '--allow-plan-drift-reason': { key: 'allowPlanDriftReason', type: 'string' },
        '--commands-path': { key: 'commandsPath', type: 'string' },
        '--output-filters-path': { key: 'outputFiltersPath', type: 'string' },
        '--fail-tail-lines': { key: 'failTailLines', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRestartReviewCycleCommand, {
        parseConfig: { defaultPreflightForTask: true }
    });
}

export async function handleRecordNoOp(gateArgv: string[]): Promise<void> {
    const defs = {
        '--rebind-no-op': { key: 'rebindNoOp', type: 'string' },
        '--task-id': { key: 'taskId', type: 'string' },
        '--classification': { key: 'classification', type: 'string' },
        '--reason': { key: 'reason', type: 'string' },
        '--actor': { key: 'actor', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--rule-pack-path': { key: 'rulePackPath', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRecordNoOpCommand);
}

export async function handleRecordStrictDecompositionDecision(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--decision': { key: 'decision', type: 'string' },
        '--task-profile': { key: 'taskProfile', type: 'string' },
        '--task-summary': { key: 'taskSummary', type: 'string' },
        '--reason': { key: 'reason', type: 'string' },
        '--scope-risk': { key: 'scopeRisk', type: 'string' },
        '--expected-review-type': { key: 'expectedReviewTypes', type: 'string[]' },
        '--expected-review-types': { key: 'expectedReviewTypes', type: 'string[]' },
        '--atomicity-constraint': { key: 'atomicityConstraints', type: 'string[]' },
        '--atomicity-constraints': { key: 'atomicityConstraints', type: 'string[]' },
        '--proposed-child-task-id': { key: 'proposedChildTaskIds', type: 'string[]' },
        '--proposed-child-task-ids': { key: 'proposedChildTaskIds', type: 'string[]' },
        '--work-package-contract-path': { key: 'workPackageContractPath', type: 'string' },
        '--estimated-changed-files': { key: 'estimatedChangedFiles', type: 'string' },
        '--plan-disposition': { key: 'planDispositions', type: 'string[]' },
        '--plan-cap-revision': { key: 'planCapRevision', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--events-root': { key: 'eventsRoot', type: 'string' },
        '--actor': { key: 'actor', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRecordStrictDecompositionDecisionCommand);
}

export async function handleMaterializeDecompositionChildren(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--work-package-contract-path': { key: 'workPackageContractPath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runMaterializeDecompositionChildrenCommand);
}

export async function handleRecordReviewCycleContinuation(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--decision': { key: 'decision', type: 'string' },
        '--reason': { key: 'reason', type: 'string' },
        '--baseline-total-non-test-reviews': { key: 'baselineTotalNonTestReviewCount', type: 'string' },
        '--baseline-failed-non-test-reviews': { key: 'baselineFailedNonTestReviewCount', type: 'string' },
        '--max-total-non-test-reviews': { key: 'maxTotalNonTestReviews', type: 'string' },
        '--max-failed-non-test-reviews': { key: 'maxFailedNonTestReviews', type: 'string' },
        '--excluded-review-type': { key: 'excludedReviewTypes', type: 'string[]' },
        '--excluded-review-types': { key: 'excludedReviewTypes', type: 'string[]' },
        '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
        '--operator-confirmed-at-utc': { key: 'operatorConfirmedAtUtc', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRecordReviewCycleContinuationCommand);
}

export async function handleRecordReviewCycleSplitDecision(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--decision': { key: 'decision', type: 'string' },
        '--reason': { key: 'reason', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--baseline-total-non-test-reviews': { key: 'baselineTotalNonTestReviewCount', type: 'string' },
        '--baseline-failed-non-test-reviews': { key: 'baselineFailedNonTestReviewCount', type: 'string' },
        '--max-total-non-test-reviews': { key: 'maxTotalNonTestReviews', type: 'string' },
        '--max-failed-non-test-reviews': { key: 'maxFailedNonTestReviews', type: 'string' },
        '--excluded-review-type': { key: 'excludedReviewTypes', type: 'string[]' },
        '--excluded-review-types': { key: 'excludedReviewTypes', type: 'string[]' },
        '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
        '--operator-confirmed-at-utc': { key: 'operatorConfirmedAtUtc', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRecordReviewCycleSplitDecisionCommand);
}

export async function handleListSplitRequiredWip(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runListSplitRequiredWipCommand);
}

export async function handleRestoreSplitRequiredWip(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--manifest-path': { key: 'manifestPath', type: 'string' },
        '--include-path': { key: 'includePaths', type: 'string[]' },
        '--include-paths': { key: 'includePaths', type: 'string[]' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRestoreSplitRequiredWipCommand);
}

export async function handleRetireSplitRequiredWip(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--manifest-path': { key: 'manifestPath', type: 'string' },
        '--reason': { key: 'reason', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runRetireSplitRequiredWipCommand);
}

export async function handleHandshakeDiagnostics(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--provider': { key: 'provider', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--cli-path': { key: 'cliPath', type: 'string' },
        '--effective-cwd': { key: 'effectiveCwd', type: 'string' },
        '--canonical-entrypoint': { key: 'canonicalEntrypoint', type: 'string' },
        '--can-launch-subagents': { key: 'canLaunchSubagents', type: 'string' },
        '--provider-bridge': { key: 'providerBridge', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runHandshakeDiagnosticsCommand);
}

export async function handleShellSmokePreflight(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--provider': { key: 'provider', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--effective-cwd': { key: 'effectiveCwd', type: 'string' },
        '--probe-timeout-ms': { key: 'probeTimeoutMs', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runShellSmokePreflightCommand);
}

export async function handleCommandTimeoutDiagnostics(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--provider': { key: 'provider', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--effective-cwd': { key: 'effectiveCwd', type: 'string' },
        '--command-records-path': { key: 'commandRecordsPath', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runCommandTimeoutDiagnosticsCommand);
}

export async function handleQualityChecklist(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--answers-json': { key: 'answersJson', type: 'string' },
        '--answers-path': { key: 'answersPath', type: 'string' },
        '--answers-stdin': { key: 'answersStdin', type: 'boolean' },
        '--action-taken': { key: 'actionTaken', type: 'string[]' },
        '--actions-taken': { key: 'actionsTaken', type: 'string[]' },
        '--action-required': { key: 'actionRequired', type: 'string[]' },
        '--actions-required': { key: 'actionsRequired', type: 'string[]' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runQualityChecklistCommand, {
        parseConfig: { defaultPreflightForTask: true }
    });
}

export const RUN_INTERMEDIATE_COMMAND_DEFINITIONS = {
    '--group': { key: 'groups', type: 'string[]' },
    '--task-id': { key: 'taskId', type: 'string' },
    '--recipe-id': { key: 'recipeId', type: 'string' },
    '--command': { key: 'command', type: 'string' },
    '--command-source': { key: 'commandSource', type: 'string' },
    '--selected-case': { key: 'selectedCases', type: 'string[]' },
    '--report-file': { key: 'reportFiles', type: 'string[]' },
    '--artifact-path': { key: 'artifactPath', type: 'string' },
    '--output-path': { key: 'outputPath', type: 'string' },
    '--timeout-ms': { key: 'timeoutMs', type: 'string' },
    '--preflight-path': { key: 'preflightPath', type: 'string' },
    '--preflight-sha256': { key: 'preflightSha256', type: 'string' },
    '--coverage-contract-sha256': { key: 'coverageContractSha256', type: 'string' },
    '--expect-failure': { key: 'expectFailure', type: 'boolean' },
    '--repo-root': { key: 'repoRoot', type: 'string' },
    '--events-root': { key: 'eventsRoot', type: 'string' }
};

export async function handleRunIntermediateCommand(gateArgv: string[]): Promise<void> {
    return runGateCliHandler(gateArgv, RUN_INTERMEDIATE_COMMAND_DEFINITIONS, runIntermediateCommandCommand);
}

export async function handleProjectMemoryImpact(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--preflight-path': { key: 'preflightPath', type: 'string' },
        '--changed-file': { key: 'changedFiles', type: 'string[]' },
        '--changed-files': { key: 'changedFiles', type: 'string[]' },
        '--confirm-updated': { key: 'confirmUpdated', type: 'boolean' },
        '--updated-memory-file': { key: 'updatedMemoryFiles', type: 'string[]' },
        '--updated-memory-files': { key: 'updatedMemoryFiles', type: 'string[]' },
        '--skipped-memory-file': { key: 'skippedMemoryFiles', type: 'string[]' },
        '--skipped-memory-files': { key: 'skippedMemoryFiles', type: 'string[]' },
        '--skip-unchanged-candidates-rationale': { key: 'skipUnchangedCandidatesRationale', type: 'string' },
        '--mode': { key: 'mode', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--update-artifact-path': { key: 'updateArtifactPath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runProjectMemoryImpactCommand);
}

export async function handleLogTaskEvent(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--event-type': { key: 'eventType', type: 'string' },
        '--outcome': { key: 'outcome', type: 'string' },
        '--message': { key: 'message', type: 'string' },
        '--actor': { key: 'actor', type: 'string' },
        '--details-json': { key: 'detailsJson', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' },
        '--events-root': { key: 'eventsRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runLogTaskEventCommand, {
        formatOutput: (result) => result.outputText,
        resolveExitCode: (result) => result.exitCode
    });
}

export async function handleHumanCommit(gateArgv: string[]): Promise<void> {
    return runGateCliHandler(gateArgv, {}, (
        argv: string[]
    ) => runHumanCommitCommand(argv, { cwd: process.cwd() }), {
        skipParsing: true,
        mapOptions: ({ argv }) => [...argv],
        formatOutput: () => undefined,
        resolveExitCode: (exitCode) => exitCode
    });
}
