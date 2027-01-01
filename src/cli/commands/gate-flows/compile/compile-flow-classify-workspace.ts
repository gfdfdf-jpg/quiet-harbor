import * as path from 'node:path';
import { collectUntrackedBuildOutputExclusions } from '../../../../core/build-output-paths';
import { isTestScopePath } from '../../../../core/file-role-bindings';
import { loadReviewExecutionPolicyConfig } from '../../../../core/review-execution-policy';
import { taskValidationRequiresSemanticReview } from '../../../../core/task-validation-plan';
import { loadDeclaredTaskTestSelection } from '../../../../gates/full-suite/task-full-suite-config';
import { readClassificationChangedLines } from '../../../../gates/preflight/build-scoped-diff';
import {
    classifyChange,
    getClassificationConfig,
    getReviewCapabilities,
    type ClassifyChangeResult
} from '../../../../gates/preflight/classify-change';
import { freezeProjectValidationAdmission } from '../../../../gates/project-validation/authority';
import { assertNoInstalledBundleScope } from '../../../../gates/protected-control-plane/installed-bundle-guard';
import { buildDomainScopeFingerprints } from '../../../../gates/scope/domain-scope-fingerprints';
import {
    buildGeneratedRuntimeArtifactHygieneWarnings,
    splitGeneratedRuntimeControlPlaneArtifacts
} from '../../../../gates/shared/generated-runtime-artifacts';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    parseSplitCheckpointDetectionSource,
    resolveAuthenticatedSplitCheckpointPreflightScope,
    resolveSplitCheckpointTaskScope
} from '../../../../gates/split-required/split-checkpoint-scope';
import { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { readTaskWorkspaceSnapshot } from '../../../../gates/workspace/task-workspace-scope';
import { getWorkspaceSnapshotCached } from '../../../../gates/workspace/workspace-snapshot-cache';
import { resolveTaskProfileReviewTriggerPolicy } from '../../../../policy/task-profile-policy-snapshot';
import { expandValueList, parseBooleanOption, parseIntOption } from '../../../gate-cli/gates-parser';
import type { ClassifyChangeCommandOptions } from './compile-flow-classify';
import { getClassificationRenameCount } from './compile-flow-shared-evidence';

/** Resolves the requested detection source to the workspace snapshot this classification covers. */
function resolveWorkspaceScope(
    repoRoot: string,
    resolvedTaskId: string | null,
    resolvedTaskModePath: string,
    options: ClassifyChangeCommandOptions
) {
    const explicitChangedFilesProvided = options.changedFiles !== undefined;
    const taskModeEvidenceForClassification = resolvedTaskId
        ? getTaskModeEvidence(repoRoot, resolvedTaskId, resolvedTaskModePath)
        : null;
    const explicitChangedFiles = expandValueList(options.changedFiles);
    // Generated evidence is excluded by the snapshot, never admitted as task implementation scope.
    const explicitReviewableFiles = splitGeneratedRuntimeControlPlaneArtifacts(explicitChangedFiles
        .map(file => path.relative(repoRoot, path.resolve(repoRoot, file))),
        { isSourceCheckout: gateHelpers.isOrchestratorSourceCheckout(repoRoot) }).reviewableFiles;
    assertNoInstalledBundleScope(repoRoot, explicitReviewableFiles);
    const includeUntracked = parseBooleanOption(options.includeUntracked, options.useStaged ? false : true);
    const requestedDetectionSource = String(options.detectionSource || '').trim().toLowerCase();
    const requestedSplitCheckpointRange = parseSplitCheckpointDetectionSource(requestedDetectionSource);
    if (requestedDetectionSource && !requestedSplitCheckpointRange) {
        throw new Error(`Unsupported classify-change detection source override '${requestedDetectionSource}'.`);
    }
    const detectionSource = requestedSplitCheckpointRange
        ? requestedDetectionSource
        : explicitChangedFilesProvided
        ? 'explicit_changed_files'
        : (options.useStaged ? (includeUntracked ? 'git_staged_plus_untracked' : 'git_staged_only') : 'git_auto');
    const ordinaryWorkspaceSnapshot = requestedSplitCheckpointRange ? null
        : resolvedTaskId && !explicitChangedFilesProvided
            ? readTaskWorkspaceSnapshot(repoRoot, resolvedTaskId, detectionSource, includeUntracked,
                taskModeEvidenceForClassification?.planned_changed_files ?? [])
            : getWorkspaceSnapshotCached(repoRoot, detectionSource, includeUntracked, explicitChangedFiles);
    const splitCheckpointResolution = resolvedTaskId
        && (requestedSplitCheckpointRange
            || (!explicitChangedFilesProvided
                && options.useStaged !== true
                && ordinaryWorkspaceSnapshot?.changed_files.length === 0))
        ? resolveSplitCheckpointTaskScope(repoRoot, resolvedTaskId)
        : { scope: null, violation: null };
    if (splitCheckpointResolution.violation) {
        throw new Error(splitCheckpointResolution.violation);
    }
    if (requestedSplitCheckpointRange && !splitCheckpointResolution.scope) {
        throw new Error(
            'Split checkpoint detection source override requires authenticated split checkpoint scope for this task.'
        );
    }
    if (requestedSplitCheckpointRange) {
        resolveAuthenticatedSplitCheckpointPreflightScope(
            repoRoot,
            resolvedTaskId,
            requestedDetectionSource,
            explicitChangedFiles
        );
    }
    const workspaceSnapshot = splitCheckpointResolution.scope
        ? getWorkspaceSnapshotCached(
            repoRoot,
            splitCheckpointResolution.scope.detection_source,
            false,
            requestedSplitCheckpointRange ? explicitChangedFiles : splitCheckpointResolution.scope.changed_files,
            { noCache: true, readOnly: true }
        )
        : ordinaryWorkspaceSnapshot!;
    assertNoInstalledBundleScope(repoRoot, workspaceSnapshot.changed_files);
    const authorizedFiles = Array.isArray(workspaceSnapshot.authorized_files)
        ? workspaceSnapshot.authorized_files
        : workspaceSnapshot.changed_files;
    return {
        explicitChangedFilesProvided,
        includeUntracked,
        taskModeEvidenceForClassification,
        workspaceSnapshot,
        authorizedFiles,
        splitCheckpointScope: splitCheckpointResolution.scope
    };
}

/** Adds the snapshot's own facts to the result: zero-diff guard, fingerprints and hygiene warnings. */
function recordWorkspaceFacts(
    repoRoot: string,
    result: ClassifyChangeResult,
    scope: ReturnType<typeof resolveWorkspaceScope>,
    classificationConfig: ReturnType<typeof getClassificationConfig>,
    actualZeroDiffDetected: boolean
): void {
    const { workspaceSnapshot, authorizedFiles, splitCheckpointScope } = scope;
    result.zero_diff_guard = {
        zero_diff_detected: actualZeroDiffDetected,
        status: actualZeroDiffDetected ? 'BASELINE_ONLY' : 'DIFF_PRESENT',
        completion_requires_audited_no_op: actualZeroDiffDetected,
        no_op_artifact_suffix: actualZeroDiffDetected ? '-no-op.json' : null,
        rationale: actualZeroDiffDetected
            ? 'Preflight authorized planned scope has no current Git diff. Task completion requires a produced diff or an audited no-op artifact.'
            : 'Workspace diff detected.'
    };
    result.git_change_classification = workspaceSnapshot.git_change_classification;
    const buildOutputExclusions = collectUntrackedBuildOutputExclusions(repoRoot);
    (result as unknown as Record<string, unknown>).build_output_excluded_untracked_count = buildOutputExclusions.count;
    (result as unknown as Record<string, unknown>).build_output_excluded_untracked_files = buildOutputExclusions.files;
    (result.metrics as unknown as Record<string, unknown>).authorized_files_count = authorizedFiles.length;
    (result.metrics as unknown as Record<string, unknown>).authorized_files_sha256 = workspaceSnapshot.authorized_files_sha256;
    result.metrics.changed_files_count = workspaceSnapshot.changed_files_count;
    result.metrics.changed_files_sha256 = workspaceSnapshot.changed_files_sha256;
    result.metrics.scope_content_sha256 = workspaceSnapshot.scope_content_sha256;
    result.metrics.scope_sha256 = workspaceSnapshot.scope_sha256;
    (result.metrics as unknown as Record<string, unknown>).actual_changed_files = workspaceSnapshot.changed_files;
    (result.metrics as unknown as Record<string, unknown>).actual_changed_files_count = workspaceSnapshot.changed_files_count;
    (result.metrics as unknown as Record<string, unknown>).actual_changed_files_sha256 = workspaceSnapshot.changed_files_sha256;
    result.metrics.domain_scope_fingerprints = buildDomainScopeFingerprints({
        repoRoot,
        detectionSource: workspaceSnapshot.detection_source,
        includeUntracked: !!workspaceSnapshot.include_untracked,
        changedFiles: workspaceSnapshot.changed_files,
        classificationConfig
    });
    if (splitCheckpointScope) {
        result.split_checkpoint_scope = splitCheckpointScope;
    }
    const ignoredGeneratedRuntimeFiles = Array.isArray((workspaceSnapshot as Record<string, unknown>).ignored_generated_runtime_files)
        ? ((workspaceSnapshot as Record<string, unknown>).ignored_generated_runtime_files as string[])
        : [];
    if (ignoredGeneratedRuntimeFiles.length > 0) {
        result.metrics.ignored_generated_runtime_files_count = ignoredGeneratedRuntimeFiles.length;
        result.triggers.ignored_generated_runtime_files = ignoredGeneratedRuntimeFiles;
        result.workspace_hygiene_warnings = buildGeneratedRuntimeArtifactHygieneWarnings(ignoredGeneratedRuntimeFiles);
    }

    const ignoredBuildOutputFiles = workspaceSnapshot.ignored_build_output_files;
    result.metrics.ignored_build_output_files_count = ignoredBuildOutputFiles.length;
    result.triggers.ignored_build_output_files = ignoredBuildOutputFiles;
    if (ignoredBuildOutputFiles.length > 0) {
        result.workspace_hygiene_warnings.push(`Excluded build output from task scope: ${ignoredBuildOutputFiles.join(', ')}.`);
    }
}

/** Where each changed file comes from: its previous path after a rename, or nowhere when the change adds it. */
function readFileOrigins(changes: ReturnType<typeof resolveWorkspaceScope>['workspaceSnapshot']['git_change_classification']) {
    const files = changes?.file_classifications ?? [];
    return {
        previousPathsByFile: new Map(files.flatMap(entry => entry.previous_path ? [[entry.path, entry.previous_path] as const] : [])),
        newFiles: new Set(files.filter(entry => ['added', 'untracked'].includes(entry.change_kind)).map(entry => entry.path))
    };
}

/** Classifies the current workspace scope before any profile, protection or lifecycle policy applies. */
export function classifyChangeWorkspace(
    repoRoot: string,
    resolvedTaskId: string | null,
    resolvedTaskModePath: string,
    options: ClassifyChangeCommandOptions
) {
    const scope = resolveWorkspaceScope(repoRoot, resolvedTaskId, resolvedTaskModePath, options);
    const { taskModeEvidenceForClassification, workspaceSnapshot, authorizedFiles } = scope;
    const renameCount = getClassificationRenameCount(
        repoRoot,
        workspaceSnapshot.detection_source,
        workspaceSnapshot.changed_files
    );
    const snapshotReviewTriggerPolicy = taskModeEvidenceForClassification?.evidence_status === 'PASS'
        && taskModeEvidenceForClassification.profile_policy_snapshot_status === 'PASS'
        && taskModeEvidenceForClassification.profile_policy_snapshot
        ? resolveTaskProfileReviewTriggerPolicy(taskModeEvidenceForClassification.profile_policy_snapshot)
        : undefined;
    const classificationConfig = getClassificationConfig(repoRoot, {
        reviewTriggerPolicy: snapshotReviewTriggerPolicy
    });
    const reviewCapabilities = getReviewCapabilities(repoRoot);
    const reviewExecutionPolicy = loadReviewExecutionPolicyConfig(repoRoot);
    const isSourceCheckout = gateHelpers.isOrchestratorSourceCheckout(repoRoot);
    const { binding, declared_test_paths, case_input_paths } = freezeProjectValidationAdmission(repoRoot);
    const taskTestSelection = resolvedTaskId ? loadDeclaredTaskTestSelection(repoRoot, resolvedTaskId) : undefined;
    const semanticTestReviewRequired = taskValidationRequiresSemanticReview(taskTestSelection?.validation_plan,
        workspaceSnapshot.changed_files, classificationConfig.test_trigger_regexes,
        snapshotReviewTriggerPolicy ? taskModeEvidenceForClassification?.profile_policy_snapshot : undefined);
    const taskTestPaths = (taskTestSelection?.targets.map(target => target.path) ?? [])
        .filter(file => !isTestScopePath(file, classificationConfig.test_trigger_regexes, classificationConfig.file_roles));
    const declaredTestPaths = [...new Set([...declared_test_paths, ...taskTestPaths])];
    const result: ClassifyChangeResult = classifyChange({
        declaredTestPaths,
        normalizedFiles: workspaceSnapshot.changed_files,
        changedLinesByFile: readClassificationChangedLines(repoRoot, workspaceSnapshot),
        ...readFileOrigins(workspaceSnapshot.git_change_classification),
        repoRoot,
        isSourceCheckout,
        taskIntent: String(options.taskIntent || ''),
        taskId: resolvedTaskId || undefined,
        fastPathMaxFiles: parseIntOption(options.fastPathMaxFiles, 2, 1),
        fastPathMaxChangedLines: parseIntOption(options.fastPathMaxChangedLines, 40, 1),
        performanceHeuristicMinLines: parseIntOption(options.performanceHeuristicMinLines, 120, 1),
        changedLinesTotal: workspaceSnapshot.changed_lines_total,
        additionsTotal: workspaceSnapshot.additions_total,
        deletionsTotal: workspaceSnapshot.deletions_total,
        changedFileStats: (workspaceSnapshot as Record<string, unknown>).changed_file_stats as
            | Record<string, { additions: number; deletions: number; changed_lines: number }>
            | undefined,
        renameCount,
        detectionSource: workspaceSnapshot.detection_source,
        classificationConfig,
        reviewCapabilities,
        reviewExecutionPolicyMode: reviewExecutionPolicy.mode
    });
    const testReviewRequiredByScope = result.required_reviews.test === true;
    if (semanticTestReviewRequired) result.required_reviews.test = true;
    (result as unknown as Record<string, unknown>).authorized_files = authorizedFiles;
    if (binding) (result as unknown as Record<string, unknown>).project_validation = binding;
    result.changed_files = workspaceSnapshot.changed_files;
    const actualZeroDiffDetected = workspaceSnapshot.changed_files.length === 0;
    recordWorkspaceFacts(repoRoot, result, scope, classificationConfig, actualZeroDiffDetected);
    return {
        explicitChangedFilesProvided: scope.explicitChangedFilesProvided,
        includeUntracked: scope.includeUntracked,
        taskModeEvidenceForClassification,
        workspaceSnapshot,
        authorizedFiles,
        classificationConfig,
        reviewCapabilities,
        reviewExecutionPolicy,
        caseInputPaths: case_input_paths,
        semanticTestReviewRequired,
        testReviewRequiredByScope,
        actualZeroDiffDetected,
        result
    };
}
