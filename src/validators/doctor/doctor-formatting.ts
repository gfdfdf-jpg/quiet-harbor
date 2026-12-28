import { formatManifestResult } from '../validate-manifest';
import { formatVerifyResult } from '../verify';
import { resolveBundleName } from '../../core/constants';
import { getBundlePath } from '../workspace-layout';
import {
    formatProviderComplianceDetail
} from '../provider-compliance';
import { buildProfileAwareQueueNextLine } from '../task-command';
import { formatDoctorFailureSummary } from './doctor-failure-summary';
import {
    pushCompletionFinalizationLocks,
    pushLockCleanup,
    pushReviewArtifactLocks,
    pushTaskEventLocks
} from './doctor-lock-formatting';
import type { DoctorResult } from '../doctor';

function formatLargeModuleTaskRefs(
    ownerTasks: readonly { task_id: string; status: string }[],
    todoFollowUpExists: boolean
): string {
    if (ownerTasks.length === 0) {
        return ' owner=unknown follow_up=no';
    }
    const refs = ownerTasks.slice(0, 4).map((task) => `${task.task_id}(${task.status})`).join(', ');
    const suffix = ownerTasks.length > 4 ? `, +${ownerTasks.length - 4}` : '';
    return ` owner=${refs}${suffix} follow_up=${todoFollowUpExists ? 'yes' : 'no'}`;
}

function pushLargeModuleFileLines(
    lines: string[],
    title: string,
    entries: readonly {
        relative_path: string;
        line_count: number;
        owner_tasks: readonly { task_id: string; status: string }[];
        todo_follow_up_exists: boolean;
    }[]
): void {
    lines.push(`  ${title}:`);
    if (entries.length === 0) {
        lines.push('    none');
        return;
    }
    for (const entry of entries.slice(0, 5)) {
        lines.push(
            '    ' + entry.relative_path + ': ' + entry.line_count + ' lines' +
            formatLargeModuleTaskRefs(entry.owner_tasks, entry.todo_follow_up_exists)
        );
    }
}

function pushLargeModuleReport(lines: string[], report: DoctorResult['largeModuleReport']): void {
    const nextStepBudget = report.next_step_module_budget;
    lines.push('Large Module Decomposition Report');
    lines.push('  Mode: ' + report.mode);
    lines.push('  Role: recurring size and responsibility signal for decomposition work; report-only, non-blocking.');
    lines.push('  ScannedRoots: ' + (report.scanned_roots.length > 0 ? report.scanned_roots.join(', ') : 'none'));
    lines.push(
        '  Summary: files=' + report.summary.scanned_file_count +
        ', total_lines=' + report.summary.total_lines +
        ', largest_source=' + report.summary.largest_source_lines +
        ', largest_test=' + report.summary.largest_test_lines +
        ', files_with_follow_up=' + report.summary.files_with_todo_follow_up
    );
    lines.push(
        '  Next-step module budget: status=' + nextStepBudget.status +
        ', modules=' + nextStepBudget.total_module_count +
        ', total_lines=' + nextStepBudget.total_lines +
        ', coordinator_budget=' + nextStepBudget.coordinator_line_budget +
        ', helper_budget=' + nextStepBudget.helper_line_budget +
        ', largest_helper=' + nextStepBudget.largest_helper_lines +
        ', over_budget=' + nextStepBudget.over_budget_count
    );
    if (nextStepBudget.modules.length > 0) {
        lines.push('  Next-step modules:');
        for (const entry of nextStepBudget.modules.slice(0, 5)) {
            const exception = entry.exception_reason ? ' exception=' + entry.exception_reason : '';
            lines.push(
                '    ' + entry.relative_path + ': ' + entry.line_count + '/' + entry.line_budget +
                ' lines role=' + entry.role +
                ' status=' + entry.budget_status +
                ' responsibility=' + entry.responsibility +
                formatLargeModuleTaskRefs(entry.owner_tasks, entry.todo_follow_up_exists) +
                exception
            );
        }
    }
    pushLargeModuleFileLines(lines, 'Largest source/script files', report.top_source_files);
    pushLargeModuleFileLines(lines, 'Largest test files', report.top_test_files);
    lines.push('  Largest declarations:');
    if (report.top_declarations.length === 0) {
        lines.push('    none');
    } else {
        for (const declaration of report.top_declarations.slice(0, 5)) {
            lines.push(
                '    ' + declaration.relative_path + ':' + declaration.start_line +
                ' ' + declaration.declaration_kind + ' ' + declaration.declaration_name +
                ' spans ' + declaration.line_count + ' lines' +
                formatLargeModuleTaskRefs(declaration.owner_tasks, declaration.todo_follow_up_exists)
            );
        }
    }
    lines.push('');
}

function pushTaskResetState(lines: string[], result: DoctorResult): void {
    const evidence = result.taskResetEvidence;
    if (!evidence) return;
    lines.push('Task Reset');
    lines.push('  Configured: ' + evidence.configured);
    lines.push('  Effective: ' + evidence.effective);
    if (evidence.warning) {
        lines.push('  Warning: ' + evidence.warning);
    } else if (evidence.reason) {
        lines.push('  Reason: ' + evidence.reason);
    }
    lines.push('');
}

function pushSourceParity(lines: string[], parity: DoctorResult['parityResult']): void {
    lines.push('Source Parity (Self-hosted)');
    if (parity.isStale) {
        lines.push('  Status: STALE');
        for (var k = 0; k < parity.violations.length; k++) {
            lines.push('  Violation: ' + parity.violations[k]);
        }
        if (parity.remediation) {
            lines.push('  Fix: ' + parity.remediation);
        }
    } else {
        lines.push('  Status: MATCH');
        lines.push('  Version: ' + (parity.rootVersion || 'unknown'));
    }
    lines.push('');
}

function pushProtectedManifest(
    lines: string[],
    evidence: NonNullable<DoctorResult['protectedManifestEvidence']>,
    assessment: DoctorResult['protectedManifestAssessment']
): void {
    lines.push('Protected Control-Plane Manifest');
    lines.push('  Status: '+evidence.status);
    lines.push('  ManifestPath: '+evidence.manifest_path);
    lines.push('  Role: trusted protected control-plane baseline for lifecycle drift checks.');
    if (evidence.status === 'DRIFT') {
        var driftFiles = evidence.changed_files;
        lines.push('  DriftCount: '+driftFiles.length);
        for (var dfi = 0; dfi < driftFiles.length; dfi++) {
            lines.push('  - '+driftFiles[dfi]);
        }
        if (assessment?.code === 'INFO_SOURCE_CHECKOUT') {
            lines.push('  Assessment: INFO_SOURCE_CHECKOUT');
            lines.push('  Impact: Informational in a self-hosted source checkout while protected source and generated bundle files evolve together.');
            lines.push('  Fix: Optional: re-run setup/update/reinit after intentional control-plane changes settle and you want to refresh the trusted manifest.');
        } else if (assessment?.code === 'INFO_SOURCE_CHECKOUT_INHERITED_DRIFT') {
            lines.push('  Assessment: INFO_SOURCE_CHECKOUT_INHERITED_DRIFT');
            lines.push('  Impact: Informational for task start because the clean source checkout inherited protected-manifest drift from prior committed control-plane work.');
            lines.push('  Fix: Optional: run repair protected-manifest after operator verification to refresh the trusted manifest.');
        } else if (assessment?.code === 'INFO_TASK_CONTEXT_ALLOWED_DRIFT') {
            lines.push('  Assessment: INFO_TASK_CONTEXT_ALLOWED_DRIFT');
            lines.push('  Impact: Informational because the current task context already explains this inherited protected drift.');
        } else {
            lines.push('  Fix: Re-run setup/update/reinit to refresh the trusted manifest, or verify changes are intentional.');
        }
    } else if (evidence.status === 'INVALID') {
        lines.push('  Fix: Re-run setup/update/reinit to regenerate the trusted manifest.');
    }
    lines.push('');
}

function pushTimelineEvidence(
    lines: string[],
    evidence: DoctorResult['timelineEvidence'],
    warnings: DoctorResult['timelineWarnings']
): void {
    lines.push('Timeline Evidence');
    lines.push('  Canonical: runtime/task-events/<task-id>.jsonl');
    lines.push('  Derived indexes: runtime/task-events/all-tasks.jsonl, runtime/task-events/.timeline-summary.json');
    for (var i = 0; i < evidence.length; i++) {
        var te = evidence[i];
        lines.push(
            '  ' + te.task_id + ': integrity=' + te.status +
            ', completeness=' + te.completeness_status +
            ' (' + te.integrity_event_count + ' events)'
        );
    }
    if (warnings.length > 0) {
        lines.push('Timeline Warnings');
        for (var j = 0; j < warnings.length; j++) {
            lines.push('  - ' + warnings[j]);
        }
    }
    lines.push('');
}

function pushNestedBundleDuplicates(lines: string[], duplicatePaths: readonly string[]): void {
    lines.push('Nested Bundle Duplication (IDE Index Risk)');
    lines.push('  Status: DUPLICATES_FOUND');
    for (const dp of duplicatePaths) {
        lines.push('  Duplicate: ' + dp);
    }
    lines.push('  Fix: Remove nested copies or ensure .vscode/settings.json excludes them from indexing.');
    lines.push('');
}

function pushRuntimeCompatibility(lines: string[], evidence: DoctorResult['runtimeMismatchEvidence']): void {
    const runtimeWarnings = evidence.warnings || [];
    const runtimeStatus = evidence.passed
        ? (runtimeWarnings.length > 0 ? 'WARN' : 'OK')
        : 'FAILED';
    lines.push('Runtime Compatibility');
    lines.push('  Node: ' + evidence.current_node_version);
    lines.push('  Required: ' + evidence.required_range);
    lines.push('  Status: ' + runtimeStatus);
    for (const rv of evidence.violations) {
        lines.push('  Violation: ' + rv);
    }
    for (const warning of runtimeWarnings) {
        lines.push('  Warning: ' + warning);
    }
    lines.push('');
}

function pushPermissionFailures(lines: string[], evidence: DoctorResult['permissionEvidence']): void {
    var permFailed = evidence.checks.filter(function (c) {
        return c.exists && !c.accessible;
    });
    if (permFailed.length > 0 || !evidence.passed) {
        lines.push('Permission Checks');
        lines.push('  Status: FAIL');
        for (const pf of permFailed) {
            lines.push('  ' + pf.path + ' (' + pf.kind + '): ' + (pf.error || 'not accessible'));
        }
        lines.push('  Fix: Ensure the current user has read/write access to the listed paths.');
        lines.push('');
    }
}

function pushRootScratchArtifacts(lines: string[], evidence: DoctorResult['rootScratchArtifactEvidence']): void {
    lines.push('Root Reviewer Scratch Artifacts');
    lines.push('  Status: FAIL');
    lines.push('  Root: ' + evidence.checked_root);
    lines.push('  ForbiddenNames: ' + evidence.forbidden_names.join(', '));
    for (const entry of evidence.found) {
        lines.push('  - ' + entry.path + ' kind=' + entry.kind);
    }
    lines.push('  Fix: Preserve needed review output, then move scratch files into runtime/tmp/reviews/<task-id>/<review-type>/ or remove them.');
    lines.push('');
}

function pushPartialState(lines: string[], violations: readonly string[]): void {
    lines.push('Partial State');
    lines.push('  Status: DETECTED');
    for (const pv of violations) {
        lines.push('  - ' + pv);
    }
    lines.push('  Recovery: rerun update/rollback/setup instead of deleting lifecycle sentinels or locks manually.');
    lines.push('');
}

function pushRollbackSnapshots(lines: string[], evidence: DoctorResult['rollbackHealthEvidence']): void {
    lines.push('Rollback Snapshots');
    lines.push('  Root: ' + evidence.snapshots_root);
    lines.push('  Count: ' + evidence.snapshot_count);
    lines.push('  Status: ' + (evidence.passed ? 'HEALTHY' : 'DEGRADED'));
    for (const snap of evidence.snapshots) {
        lines.push(
            '  ' + snap.name + ': records=' + (snap.has_records ? 'present' : 'MISSING') +
            (snap.has_records ? ' valid=' + (snap.records_valid ? 'yes' : 'no') : '')
        );
    }
    if (evidence.violations.length > 0) {
        for (const rbv of evidence.violations) {
            lines.push('  Warning: ' + rbv);
        }
    }
    lines.push('');
}

function pushTaskHistoryLedgers(lines: string[], summary: DoctorResult['taskHistoryLedgerSummary']): void {
    lines.push('Task History Ledgers');
    lines.push('  Root: ' + summary.root_path);
    lines.push('  Files: ' + summary.file_count);
    lines.push(
        '  Status: verified=' + summary.verified_count +
        ', incomplete=' + summary.incomplete_count +
        ', contradictory=' + summary.contradictory_count +
        ', invalid=' + summary.invalid_count
    );
    lines.push('');
}

function pushProfileHealth(lines: string[], evidence: NonNullable<DoctorResult['profileHealthEvidence']>): void {
    lines.push('Profile Health');
    if (evidence.config_exists) {
        lines.push('  ActiveProfile: ' + (evidence.active_profile || 'none'));
        if (evidence.profile_source) {
            lines.push('  ProfileSource: ' + evidence.profile_source);
        }
        lines.push('  ProfileCount: ' + evidence.profile_count);
        const { passed, warnings } = evidence;
        lines.push('  Status: ' + (passed ? (warnings?.length ? 'WARNING' : 'HEALTHY') : 'DEGRADED'));
        for (const pv of evidence.violations) {
            lines.push('  - ' + pv);
        }
        lines.push(...(warnings ?? []).map(warning => '  Warning: ' + warning));
    } else {
        lines.push('  Status: NOT_CONFIGURED');
    }
    lines.push('');
}

export function formatDoctorResult(result: DoctorResult): string {
    var lines: string[] = [];
    const failureSummary = formatDoctorFailureSummary(result);
    if (failureSummary.length > 0) {
        lines.push(...failureSummary);
        lines.push('');
        lines.push('Detailed Evidence');
        lines.push('');
    }
    lines.push(formatVerifyResult(result.verifyResult));
    lines.push('');

    if (result.parityResult.isSourceCheckout) {
        pushSourceParity(lines, result.parityResult);
    }

    if (result.manifestResult) lines.push(formatManifestResult(result.manifestResult));
    else if (result.manifestError) { lines.push('MANIFEST_VALIDATION_FAILED'); lines.push('Error: '+result.manifestError); }
    lines.push('');

    if (result.protectedManifestEvidence) {
        pushProtectedManifest(lines, result.protectedManifestEvidence, result.protectedManifestAssessment);
    }
    if (result.timelineEvidence.length > 0) {
        pushTimelineEvidence(lines, result.timelineEvidence, result.timelineWarnings);
    }

    if (result.lockCleanup) {
        pushLockCleanup(lines, 'Task-Event Lock Cleanup', result.lockCleanup);
    }
    if (result.lockHealth.locks.length > 0 || result.lockCleanup) {
        pushTaskEventLocks(lines, result.lockHealth);
    }
    if (result.reviewLockCleanup) {
        pushLockCleanup(lines, 'Review Artifact Lock Cleanup', result.reviewLockCleanup);
    }
    if ((result.reviewLockHealth && result.reviewLockHealth.locks.length > 0) || result.reviewLockCleanup) {
        pushReviewArtifactLocks(lines, result.reviewLockHealth);
    }
    if (result.completionFinalizationLockHealth && result.completionFinalizationLockHealth.locks.length > 0) {
        pushCompletionFinalizationLocks(lines, result.completionFinalizationLockHealth);
    }

    if (result.providerComplianceResult) {
        for (const cl of formatProviderComplianceDetail(result.providerComplianceResult)) {
            lines.push(cl);
        }
        lines.push('');
    }
    if (result.nestedBundleDuplication.duplicatesFound) {
        pushNestedBundleDuplicates(lines, result.nestedBundleDuplication.duplicatePaths);
    }

    pushRuntimeCompatibility(lines, result.runtimeMismatchEvidence);
    pushPermissionFailures(lines, result.permissionEvidence);
    if (!result.rootScratchArtifactEvidence.passed) {
        pushRootScratchArtifacts(lines, result.rootScratchArtifactEvidence);
    }
    if (!result.partialStateEvidence.passed) {
        pushPartialState(lines, result.partialStateEvidence.violations);
    }
    if (result.rollbackHealthEvidence.snapshot_count > 0) {
        pushRollbackSnapshots(lines, result.rollbackHealthEvidence);
    }
    if (result.taskHistoryLedgerSummary.file_count > 0) {
        pushTaskHistoryLedgers(lines, result.taskHistoryLedgerSummary);
    }

    pushLargeModuleReport(lines, result.largeModuleReport);
    if (result.profileHealthEvidence) {
        pushProfileHealth(lines, result.profileHealthEvidence);
    }
    pushTaskResetState(lines, result);

    if (result.passed) {
        lines.push('Doctor: PASSED');
        lines.push(buildProfileAwareQueueNextLine(result.targetRoot, getBundlePath(result.targetRoot), `node ${resolveBundleName()}/bin/garda.js`));
    }
    else { lines.push('Doctor: FAIL'); lines.push('Resolve listed issues and rerun doctor.'); }
    lines.push(...(result.trackedBundleWarnings || []).map(warning => 'Warning: ' + warning));
    lines.push(...(result.ruleRefreshWarnings || []).map(warning => 'Warning: ' + warning));
    return lines.join('\n');
}

/**
 * Format doctor result in compact mode.
 * On success: single summary line. On failure: full output (delegates to formatDoctorResult).
 */
export function formatDoctorResultCompact(result: DoctorResult): string {
    if (!result.passed || result.trackedBundleWarnings?.length || result.ruleRefreshWarnings?.length) {
        return formatDoctorResult(result);
    }
    const manifestStatus = result.manifestResult
        ? (result.manifestResult.passed ? 'PASSED' : 'FAIL')
        : (result.manifestError ? 'ERROR' : 'SKIPPED');
    const profileSuffix = result.profileHealthEvidence && result.profileHealthEvidence.active_profile
        ? ` | profile=${result.profileHealthEvidence.active_profile}`
        : '';
    return [`Doctor: PASSED | verify=PASSED | manifest=${manifestStatus}${profileSuffix}`,
        ...(result.profileHealthEvidence?.warnings ?? []).map(warning => 'Warning: ' + warning),
        ...(result.taskResetEvidence?.warning ? ['Warning: ' + result.taskResetEvidence.warning] : [])].join('\n');
}

export function formatDoctorResultJson(result: DoctorResult): string {
    return JSON.stringify(result, null, 2);
}
