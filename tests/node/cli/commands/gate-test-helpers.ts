/**
 * One import for the helpers of the CLI gate tests:
 *   gate-test-repo-bootstrap  — temp repo creation, git helpers, path utils
 *   gate-test-seed-helpers     — rule/config/evidence seeding, artifact writers
 *   gate-test-cli-capture      — CLI output capture and error assertion
 */

export {
    getReviewsRoot,
    getOrchestratorRoot,
    createTempRepo,
    createRunScopedTempRepo,
    cloneTempRepo,
    cloneRunScopedTempRepo,
    removeTempRepoWithRetry,
    createWindowsBatchNodeFixture,
    createDependentValidationFixture,
    writeNodeFoundationManifest,
    runGit,
    initializeGitRepo,
    ageFixturePath,
    backdateFileMtime
} from './gate-test-repo-bootstrap';

export {
    runClassifyChangeCommand,
    PROVIDER_ENTRYPOINT_BY_SOURCE,
    PROVIDER_BRIDGE_BY_SOURCE,
    writeReviewCapabilitiesConfig,
    writeBudgetOutputFilters,
    writeBalancedProfilesConfig,
    seedTaskQueue,
    seedInitAnswers,
    runEnterTaskMode,
    dropRecordedTaskModeDigest,
    createReviewerRoutingFixture,
    resolveReviewerExecutionFixture,
    bindFixtureEffectiveReviewSnapshot,
    writePreflight,
    prepareReviewDiffFixture,
    writeCompilePassEvidence,
    writeReceiptBackedReviewArtifact,
    writeCleanReviewArtifact,
    writePassingReviewOutputFromContext,
    seedReusableReviewEvidence,
    loadTaskEntryRulePack,
    loadPostPreflightRulePack,
    runHandshakeForTask,
    runShellSmokeForTask,
    initializeGitRepoWithMaterializedScope,
    prepareCurrentReviewPhase,
    runExplicitPreflight,
    readTaskTimelineEvents,
    findLastTimelineEventIndex,
    readTaskQueueStatusFromTaskFile,
    writeReviewFollowUpMaterializationArtifact
} from './gate-test-seed-helpers';

export {
    captureExpectedAsyncError,
    runCliWithCapturedOutput
} from './gate-test-cli-capture';
