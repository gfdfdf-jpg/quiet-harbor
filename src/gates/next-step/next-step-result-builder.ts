import { LEGACY_REVIEW_EXECUTION_POLICY_MODE } from '../../core/review-execution-policy';
import { buildTaskQueueStatusContract } from '../../core/task-queue-status-contract';
import {
    buildForcedSourceCheckoutRuntimeBuildCommand,
    detectSourceCheckoutRuntimeStaleness,
    type SourceCheckoutRuntimeStalenessResult
} from '../../validators/workspace-layout';
import { collectKnownNonBlockingSignals } from '../shared/known-nonblocking-signals';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import type { TaskModeMarkdownWorkingPlanMetadata } from '../task-mode/task-mode';
import type {
    NextStepArtifactState,
    NextStepCommand,
    NextStepFinalReportSummary,
    NextStepFullSuiteSummary,
    NextStepOptionalSkillSelectionSummary,
    NextStepProfileSummary,
    NextStepProjectMemorySummary,
    NextStepQualityChecklistSummary,
    NextStepResult,
    NextStepReviewCycleBlock,
    NextStepReviewSummary,
    NextStepRouteStatus
} from './next-step';
import { buildCommand, formatExecutionProviderHint, toRepoDisplayPath } from './next-step-command-formatters';
import type { UnavailableNavigationAudit } from './next-step-navigation-audit';
import { buildInvalidationImpactSummary, renderNextStepOutput } from './next-step-output-rendering';
import type { NextStepRouteDecision } from './next-step-progress-invariant';
import { buildNextStepCoreArtifactSpecs } from './next-step-readiness-readers';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewFindingPolicySummary } from './next-step-review-summary';
import type { NextStepTaskStartGuidanceSummary } from './next-step-task-start-guidance';
import { fileExists } from './next-step-workflow-guard-config';

export interface NextStepResultParams {
    taskId: string;
    navigatorCommand: string;
    status: NextStepRouteStatus;
    nextGate: string | null;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    fullSuite: NextStepFullSuiteSummary;
    projectMemory?: NextStepProjectMemorySummary | null;
    review: NextStepReviewSummary;
    auditStatus: TaskAuditSummaryResult['status'];
    profile: NextStepProfileSummary | null;
    markdownWorkingPlan?: TaskModeMarkdownWorkingPlanMetadata | null;
    optionalSkillSelection?: NextStepOptionalSkillSelectionSummary | null;
    taskStartGuidance?: NextStepTaskStartGuidanceSummary | null;
    qualityChecklist?: NextStepQualityChecklistSummary | null;
    warnings?: string[];
    reviewCycleBlock?: NextStepReviewCycleBlock | null;
    finalReport?: NextStepFinalReportSummary | null;
    decision?: NextStepRouteDecision | null;
    sourceRuntimeStaleness?: SourceCheckoutRuntimeStalenessResult | null;
}

/** What every answer about the task shows, whatever step it names. */
export type NextStepTaskPresentation = Pick<NextStepResultParams,
    'taskId' | 'navigatorCommand' | 'profile' | 'markdownWorkingPlan' | 'optionalSkillSelection'>;

/** The lifecycle artifacts of this task that exist and that are still missing. */
export function readCoreArtifactStates(
    { repoRoot, readinessArtifacts }: NextStepResolutionContext,
    projectMemoryArtifactPath?: string | null
): { present: NextStepArtifactState[]; missing: NextStepArtifactState[] } {
    const states = buildNextStepCoreArtifactSpecs(readinessArtifacts, projectMemoryArtifactPath).map((spec) => ({
        key: spec.key,
        path: toRepoDisplayPath(repoRoot, spec.path),
        exists: fileExists(spec.path)
    }));
    return {
        present: states.filter((state) => state.exists),
        missing: states.filter((state) => !state.exists)
    };
}

export function filterNotRequiredCoreMissingArtifacts(
    missingArtifacts: NextStepArtifactState[],
    options: {
        fullSuiteRequired: boolean;
        compileGateRequired: boolean;
        completionGatePassed: boolean;
    }
): NextStepArtifactState[] {
    return missingArtifacts.filter((artifact) => {
        if (!options.fullSuiteRequired && artifact.key === 'full-suite-validation') {
            return false;
        }
        if (!options.compileGateRequired && artifact.key === 'compile-gate') {
            return false;
        }
        if (options.completionGatePassed && artifact.key === 'completion-gate') {
            return false;
        }
        return true;
    });
}

export function buildResult(params: NextStepResultParams): NextStepResult {
    const intendedGateCommand = params.commands.find((command) => /\bgate\s+[a-z0-9-]+/iu.test(command.command));
    if (
        params.sourceRuntimeStaleness?.isStale
        && params.nextGate !== 'source-runtime-remediation'
        && intendedGateCommand
    ) {
        return buildSourceRuntimeRemediationResult({
            ...params,
            intendedGate: params.nextGate || intendedGateCommand.label,
            intendedCommand: intendedGateCommand.command,
            staleness: params.sourceRuntimeStaleness
        });
    }
    const invalidationImpact = buildInvalidationImpactSummary(params);
    const knownNonBlockingSignals = collectKnownNonBlockingSignals({
        projectMemory: params.projectMemory || null,
        nextGate: params.nextGate,
        reason: params.reason,
        commands: params.commands
    });
    return renderNextStepOutput({
        ...params,
        // The no-provider entry reason may already carry the hint; print it once.
        reason: params.commands.some(({ command }) =>
            /\bgate enter-task-mode\b.*--provider "<provider>"/u.test(command))
            && !params.reason.includes(formatExecutionProviderHint())
            ? `${params.reason} ${formatExecutionProviderHint()}.` : params.reason,
        review: params.status === 'DONE' && params.nextGate === null
            ? {
                ...params.review,
                launchable_review_types: [],
                blocked_review_lanes: [],
                blocked_review_dependencies: [],
                next_review_type: null,
                failed_review_type: null
            }
            : params.review,
        invalidationImpact,
        knownNonBlockingSignals,
        taskQueueStatusContract: buildTaskQueueStatusContract(params.taskId)
    });
}

function buildSourceRuntimeRemediationResult(params: {
    taskId: string;
    navigatorCommand: string;
    intendedGate: string;
    intendedCommand: string;
    staleness: SourceCheckoutRuntimeStalenessResult;
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    fullSuite: NextStepFullSuiteSummary;
    projectMemory?: NextStepProjectMemorySummary | null;
    review: NextStepReviewSummary;
    auditStatus: TaskAuditSummaryResult['status'];
    profile: NextStepProfileSummary | null;
    markdownWorkingPlan?: TaskModeMarkdownWorkingPlanMetadata | null;
}): NextStepResult {
    const violationSummary = params.staleness.violations.length > 0
        ? params.staleness.violations.join('; ')
        : 'source checkout generated runtime may be stale';
    const remediation = params.staleness.remediation
        || `Run "${buildForcedSourceCheckoutRuntimeBuildCommand()}" before continuing gate execution from this source checkout. ` +
            'This disables build-script and publish-runtime reuse so stale generated runtime evidence is refreshed.';
    return buildResult({
        taskId: params.taskId,
        navigatorCommand: params.navigatorCommand,
        status: 'BLOCKED',
        nextGate: 'source-runtime-remediation',
        title: 'Rebuild source-checkout runtime before continuing.',
        reason:
            `Source checkout generated runtime is stale: ${violationSummary}. ` +
            `Remediation blocks intended gate '${params.intendedGate}'. ` +
            'Use the forced rebuild command below so build-script and publish-runtime reuse cannot leave stale runtime evidence in place. ' +
            `After the rebuild, rerun the navigator to continue with '${params.intendedGate}': ${params.intendedCommand}.`,
        commands: [
            buildCommand('Rebuild source-checkout runtime', remediation.replace(/^Run\s+"([^"]+)".*$/u, '$1'))
        ],
        missingArtifacts: params.missingArtifacts,
        presentArtifacts: params.presentArtifacts,
        fullSuite: params.fullSuite,
        projectMemory: params.projectMemory || null,
        review: params.review,
        auditStatus: params.auditStatus,
        profile: params.profile,
        markdownWorkingPlan: params.markdownWorkingPlan || null
    });
}

/** The status-only answer before the task audit exists: no review, validation or project-memory fact is available. */
export function buildUnavailableReadinessResult(
    context: NextStepResolutionContext,
    presentation: NextStepTaskPresentation,
    findingPolicy: ReviewFindingPolicySummary,
    { route, until }: UnavailableNavigationAudit
): NextStepResult {
    const coreArtifacts = readCoreArtifactStates(context);
    return buildResult({
        ...presentation,
        ...route,
        missingArtifacts: coreArtifacts.missing,
        presentArtifacts: coreArtifacts.present,
        fullSuite: {
            enabled: null,
            command: null,
            placement: null,
            config_path: null,
            config_source: 'unavailable_workflow_config',
            note: `Task test validation is unavailable until ${until}.`
        },
        review: {
            required_reviews: [],
            review_execution_policy_mode: LEGACY_REVIEW_EXECUTION_POLICY_MODE,
            review_execution_policy_source: 'workflow_config_fallback',
            ...findingPolicy,
            launchable_review_types: [],
            blocked_review_lanes: [],
            failed_review_type: null,
            next_review_type: null,
            blocked_review_dependencies: [],
            ordinary_doc_review_skips: [],
            trust: null,
            trust_note: `Review trust is unavailable until ${until}.`
        },
        auditStatus: 'INCOMPLETE',
        sourceRuntimeStaleness: detectSourceCheckoutRuntimeStaleness(context.repoRoot)
    });
}
