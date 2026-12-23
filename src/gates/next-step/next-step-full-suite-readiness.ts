import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { bindFullSuiteValidationBarrier, type CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import { navigationLatestEvent, navigationQueryForEvents } from '../../gate-runtime/timeline/task-navigation-query';
import {
    buildFullSuiteTimeoutForecast,
    formatFullSuitePerformanceGuidance,
    formatFullSuiteTimeoutForecast,
    isFullSuiteNotRequiredForDocsOnlyScope,
    isFullSuiteNotRequiredForZeroDiffNoReviewableScope,
    loadFullSuiteValidationConfig,
    resolveWorkflowConfigPath,
    type FullSuiteTimeoutForecast,
    type FullSuiteValidationConfig
} from '../full-suite/full-suite-validation';
import { loadTaskFullSuiteConfig } from '../full-suite/task-full-suite-config';
import { taskTestProcessEvidenceViolations } from '../full-suite/task-test-execution-proof';
import type { SemanticCycleResumeRoutingState } from '../semantic-cycle-resume/semantic-cycle-routing';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import type { GateOutcome } from '../task-audit/task-audit-summary-collectors';
import { readImmutableOrderedTaskEvents, type TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { NextStepFullSuiteSummary } from './next-step';
import { toRepoDisplayPath } from './next-step-command-formatters';
import {
    fullSuiteArtifactMatchesCurrentCycle,
    hasAcceptedDocsOnlyFullSuiteSkipArtifact
} from './next-step-readiness-readers';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { isFullSuiteSatisfiedBySemanticCycleResume } from './next-step-review-reuse-routing';

type TaskFullSuiteConfig = ReturnType<typeof loadTaskFullSuiteConfig>;

/** What this task has to run: its selected tests and the validation settings bound to its review graph. */
export interface FullSuiteSettings {
    config: FullSuiteValidationConfig;
    selection: TaskFullSuiteConfig['selection'];
    selectionCurrent: boolean;
    timeoutForecast: FullSuiteTimeoutForecast | null;
    timeoutForecastLine: string | null;
}

/** Scopes that close without a task test run. */
export interface FullSuiteScopeExemption {
    docsOnly: boolean;
    zeroDiff: boolean;
    applies: boolean;
}

/** What the recorded validation proves for the current cycle, selection and configuration. */
export interface FullSuiteReadiness {
    /** PASS under an accepted semantic resume; null when the recorded gate result is not current. */
    gateStatus: GateOutcome['status'] | null;
    gatePassed: boolean;
    /** The artifact belongs to this preflight and compile, whatever it ran. */
    artifactMatchesCycle: boolean;
    /** It also ran the configured command, and rejected process evidence did not disqualify it. */
    artifactMatchesCycleAndConfig: boolean;
    /** This cycle ran the configured command and failed or is authenticated. Process evidence is not considered. */
    timeoutAttributable: boolean;
    currentRunFailed: boolean;
    /** An accepted and authenticated run of the current selection. */
    selectedTestsAccepted: boolean;
    processViolations: string[];
    artifactSha256: string | null | undefined;
}

export function readFullSuiteSettings(context: NextStepResolutionContext, options: {
    /** An earlier barrier ends this invocation, so the selection is reported missing without being read. */
    deferSelection: boolean;
    dependencyGraph: CompiledReviewDependencyGraph | null;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
}): FullSuiteSettings {
    const { repoRoot, taskId } = context;
    const taskConfig: TaskFullSuiteConfig = options.deferSelection
        ? { config: loadFullSuiteValidationConfig(repoRoot), selection: { status: 'missing', command: null, targets: [] } }
        : loadTaskFullSuiteConfig(repoRoot, taskId, null, options.workspaceSnapshotRequest);
    const config = bindFullSuiteValidationBarrier(taskConfig.config, options.dependencyGraph);
    const timeoutForecast = config.enabled ? buildFullSuiteTimeoutForecast(repoRoot, config) : null;
    return {
        config,
        selection: taskConfig.selection,
        selectionCurrent: taskConfig.selection.status === 'current',
        timeoutForecast,
        timeoutForecastLine: timeoutForecast ? formatFullSuiteTimeoutForecast(timeoutForecast) : null
    };
}

export function resolveFullSuiteScopeExemption(
    preflight: Record<string, unknown> | null,
    requiredReviewTypes: readonly string[]
): FullSuiteScopeExemption {
    const docsOnly = isFullSuiteNotRequiredForDocsOnlyScope(preflight || {});
    const zeroDiff = !!preflight
        && requiredReviewTypes.length === 0
        && isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight);
    return { docsOnly, zeroDiff, applies: docsOnly || zeroDiff };
}

export function readFullSuiteReadiness(context: NextStepResolutionContext, options: {
    settings: FullSuiteSettings;
    exemption: FullSuiteScopeExemption;
    summary: TaskAuditSummaryResult;
    semanticCycleResume: SemanticCycleResumeRoutingState;
}): FullSuiteReadiness {
    const { repoRoot, reviewsRoot, taskId, preflightPath, preflightSha256 } = context;
    const { settings, exemption, summary, semanticCycleResume } = options;
    const { config, selection, selectionCurrent } = settings;
    const artifact = context.readinessArtifacts.fullSuiteValidation;
    const gate = summary.gates.find(entry => entry.gate === 'full-suite-validation');
    const recordedGateStatus = gate?.status || null;
    const recordedGatePassed = recordedGateStatus === 'PASS';
    const semanticResumeReusable = semanticCycleResume.status === 'REUSABLE';

    const matchesCycle = fullSuiteArtifactMatchesCurrentCycle(
        artifact, taskId, preflightPath, preflightSha256, summary, repoRoot
    );
    const processViolations = artifact?.status === 'FAILED' ? []
        : taskTestProcessEvidenceViolations(selection.plan, artifact,
            semanticResumeReusable && semanticCycleResume.accepted_full_suite);
    const artifactSha256 = artifact
        ? summary.evidence.find(entry => entry.kind === 'full-suite-validation')?.sha256 : null;
    let authenticated = false;
    if (artifact && ['PASSED', 'WARNED'].includes(String(artifact.status))) {
        authenticated = isAuthenticatedExecutionArtifact(context.taskEventsPath, gate?.event_type ?? '', artifact, artifactSha256);
        if (!authenticated)
            processViolations.push('Task test artifact integrity: authenticated hash or execution binding differs. Rerun task-test-validation for the selected own tests.');
    }

    const matchesCommand = (selectionCurrent || exemption.applies) && (!config.enabled
        || (
            artifact != null
            && artifact.enabled === true
            && String(artifact.command || '').trim() === config.command
            && String(artifact.placement || '').trim() === config.placement
        ));
    // Execution success controls admission; command/cycle identity also preserves failure repair routes.
    const matchesConfig = matchesCommand
        && (!config.enabled || artifact?.status === 'FAILED' || !processViolations.length);
    const matchesCycleAndConfig = matchesCycle && matchesConfig;
    const semanticReuse = isFullSuiteSatisfiedBySemanticCycleResume({
        semanticResumeReusable,
        acceptedFullSuite: semanticCycleResume.accepted_full_suite,
        currentConfigMatches: matchesConfig
    });
    const warningAccepted = isFullSuiteWarningOnlyContinuationArtifact(
        artifact, matchesCycleAndConfig, recordedGatePassed,
        hasFullSuiteTimeoutWarningLifecyclePolicy(repoRoot, taskId, artifact)
    );
    const passAccepted = isFullSuiteLifecyclePassArtifactAccepted(artifact, matchesCycleAndConfig, recordedGatePassed);
    const gatePassed = !exemption.applies && config.enabled && !selectionCurrent ? false
        : semanticReuse ? true
        : exemption.docsOnly ? hasAcceptedDocsOnlyFullSuiteSkipArtifact(
            reviewsRoot, taskId, config.command, preflightPath, preflightSha256, summary)
        : exemption.zeroDiff ? true
        : passAccepted || warningAccepted;

    return {
        gateStatus: semanticReuse ? 'PASS' : matchesCycleAndConfig ? recordedGateStatus : null,
        gatePassed,
        artifactMatchesCycle: matchesCycle,
        artifactMatchesCycleAndConfig: matchesCycleAndConfig,
        timeoutAttributable: matchesCycle && matchesCommand && (artifact?.status === 'FAILED' || authenticated),
        currentRunFailed: recordedGateStatus === 'FAIL' && matchesCycleAndConfig,
        selectedTestsAccepted: selectionCurrent && passAccepted && authenticated,
        processViolations,
        artifactSha256
    };
}

/**
 * The shared workflow-config command can be another active task's selection: until this task has a current
 * selection, the navigator names no command to run and routes to the task test selection instead.
 */
export function buildNextStepFullSuiteSummary(
    repoRoot: string,
    settings: FullSuiteSettings,
    exemption: FullSuiteScopeExemption
): Extract<NextStepFullSuiteSummary, { enabled: boolean }> {
    const { config, selectionCurrent, timeoutForecast, timeoutForecastLine } = settings;
    const selectionNote = selectionCurrent ? ''
        : 'No task test selection is current for this task; select this task\'s tests through the task-test-selection route. '
            + 'The shared workflow-config command is not shown: it may belong to another task. ';
    const requirementNote = !config.enabled
        ? 'Task test validation is disabled in the effective workflow config.'
        : exemption.docsOnly
            ? 'Task test validation is enabled, but this docs-only scope only requires a NOT_REQUIRED artifact.'
            : exemption.zeroDiff
                ? 'Task test validation is enabled, but this BASELINE_ONLY pre-implementation scope has no reviewable diff and requires audited no-op evidence instead.'
                : 'Task test validation is mandatory because the effective workflow config enables it.';
    return {
        enabled: config.enabled,
        command: selectionCurrent ? config.command : '',
        placement: config.placement,
        config_path: toRepoDisplayPath(repoRoot, resolveWorkflowConfigPath(repoRoot)),
        config_source: selectionCurrent ? 'task_test_selection' : 'project_command_reference',
        recommended_timeout_seconds: selectionCurrent ? timeoutForecast?.recommended_timeout_seconds ?? null : null,
        timeout_forecast_note: selectionCurrent ? timeoutForecastLine : null,
        performance_guidance_note: selectionCurrent ? formatFullSuitePerformanceGuidance(config.command) : null,
        note: selectionNote + requirementNote
    };
}

export function getFullSuiteTimeoutPolicy(artifact: Record<string, unknown> | null): Record<string, unknown> | null {
    return isPlainRecord(artifact?.timeout_policy) ? artifact.timeout_policy : null;
}

/** Only the latest native gate event can vouch for the artifact bytes and the command they record. */
function isAuthenticatedExecutionArtifact(
    timelinePath: string,
    eventType: string,
    artifact: Record<string, unknown>,
    artifactSha256: string | null | undefined
): boolean {
    const events = readImmutableOrderedTaskEvents(timelinePath).events;
    const query = navigationQueryForEvents(events);
    const native = query ? navigationLatestEvent(query, eventType)
        : [...events].reverse().find(event => event.event_type === eventType);
    const details = isPlainRecord(native?.details) ? native.details : null;
    return native?.actor === 'gate' && details?.artifact_sha256 === artifactSha256
        && details?.command === artifact.command;
}

function fullSuiteCycleBindingMatches(left: Record<string, unknown> | null, right: Record<string, unknown> | null): boolean {
    if (!left || !right) {
        return false;
    }
    const leftPreflightPath = normalizePath(left.preflight_path || '');
    const rightPreflightPath = normalizePath(right.preflight_path || '');
    const leftPreflightSha = String(left.preflight_sha256 || '').trim().toLowerCase();
    const rightPreflightSha = String(right.preflight_sha256 || '').trim().toLowerCase();
    const leftCompileTimestamp = String(left.compile_gate_timestamp || '').trim();
    const rightCompileTimestamp = String(right.compile_gate_timestamp || '').trim();
    return !!leftPreflightPath
        && leftPreflightPath === rightPreflightPath
        && !!leftPreflightSha
        && leftPreflightSha === rightPreflightSha
        && !!leftCompileTimestamp
        && leftCompileTimestamp === rightCompileTimestamp;
}

/** Reads the canonical runtime timeline even when the invocation uses another events root. */
function hasFullSuiteTimeoutWarningLifecyclePolicy(
    repoRoot: string,
    taskId: string,
    artifact: Record<string, unknown> | null
): boolean {
    const artifactCycleBinding = isPlainRecord(artifact?.cycle_binding) ? artifact.cycle_binding : null;
    if (!artifactCycleBinding) {
        return false;
    }
    const taskEventPath = path.join(
        joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')),
        `${taskId}.jsonl`
    );
    const orderedEvents = readImmutableOrderedTaskEvents(taskEventPath);
    return countNextStepArrayCopy('visit:next-step:copy:884', countNextStepArrayCopy('visit:next-step:copy:884', [...orderedEvents.events]).reverse()).some((event: TaskAuditEvent) => {
        countNextStepWork('visit:next-step:event:884');
        if (String(event.event_type || '').trim() !== 'FULL_SUITE_VALIDATION_WARNED') {
            return false;
        }
        if (String(event.outcome || '').trim().toUpperCase() !== 'WARN') {
            return false;
        }
        const details = isPlainRecord(event.details) ? event.details : null;
        const lifecycleTimeoutPolicy = isPlainRecord(details?.timeout_policy) ? details.timeout_policy : null;
        const lifecycleCycleBinding = isPlainRecord(details?.cycle_binding) ? details.cycle_binding : null;
        return !!lifecycleTimeoutPolicy
            && lifecycleTimeoutPolicy.timeout_blocker === false
            && lifecycleTimeoutPolicy.warning_only_continuation === true
            && fullSuiteCycleBindingMatches(artifactCycleBinding, lifecycleCycleBinding);
    });
}

function isFullSuiteWarningOnlyContinuationArtifact(
    artifact: Record<string, unknown> | null,
    currentCycle: boolean,
    lifecycleGatePassed: boolean,
    lifecycleWarningPolicyPresent: boolean
): boolean {
    const timeoutPolicy = getFullSuiteTimeoutPolicy(artifact);
    return currentCycle
        && lifecycleGatePassed
        && lifecycleWarningPolicyPresent
        && artifact?.status === 'WARNED'
        && artifact.timed_out === true
        && timeoutPolicy?.timeout_blocker === false
        && timeoutPolicy.warning_only_continuation === true;
}

function isFullSuiteLifecyclePassArtifactAccepted(
    artifact: Record<string, unknown> | null,
    currentCycle: boolean,
    lifecycleGatePassed: boolean
): boolean {
    return currentCycle && lifecycleGatePassed
        && !(artifact?.status === 'WARNED' && artifact.timed_out === true);
}
