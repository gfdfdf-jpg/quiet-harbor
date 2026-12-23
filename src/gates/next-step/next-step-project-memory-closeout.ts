import {
    createProjectMemoryImpactLifecycleReader,
    type ProjectMemoryImpactLifecycleEvidence
} from '../project-memory-impact/project-memory-impact';
import { buildProjectMemoryReviewHint } from '../project-memory-impact/project-memory-review-hint';
import type { PostReviewCloseoutRouteState } from './next-step-closeout-routing';
import { buildProjectMemoryImpactCommand } from './next-step-command-formatters';
import {
    buildDocImpactCommandPlan,
    buildDocImpactCompatibilityHint,
    buildProjectMemoryNextStepSummary,
    isProjectMemoryEvidenceCurrentForCloseout,
    readDocImpactProjectMemoryClaimConflicts,
    type NextStepCloseoutTimelineSnapshot,
    type NextStepProjectMemorySummary
} from './next-step-doc-closeout-readiness';
import type { NextStepResolutionContext } from './next-step-resolution-context';

/**
 * Project memory of one navigator invocation. Assessing it reads every live and template memory document, so only routes
 * that report the summary (or route closeout on the evidence) do, once per invocation and inside the same read observation.
 */
export interface NextStepProjectMemoryReader {
    /** Where the required impact record belongs; null when this task needs none. Known without an assessment. */
    requiredArtifactPath: string | null;
    readEvidence: () => ProjectMemoryImpactLifecycleEvidence;
    readSummary: () => NextStepProjectMemorySummary;
    /** The status completion checks doc-impact claims against; null without a current required record. */
    readRecordedStatus: () => string | null;
}

type DocImpactCloseoutState = Pick<PostReviewCloseoutRouteState,
    'docImpactEvidenceConflicts' | 'docImpactRequiresProjectMemoryBeforeAssessment'
    | 'docImpactCompatibilityHint' | 'docImpactCommand'>;

type ProjectMemoryCloseoutState = Pick<PostReviewCloseoutRouteState,
    'projectMemoryRequired' | 'projectMemoryEvidenceCurrent' | 'projectMemoryVisibleSummaryLine'
    | 'projectMemoryAffectedMemoryFiles' | 'projectMemoryViolations' | 'projectMemoryCommand' | 'projectMemoryReviewHint'>;

export function createNextStepProjectMemoryReader(context: NextStepResolutionContext): NextStepProjectMemoryReader {
    const { repoRoot, taskId, preflightPath } = context;
    const impactArtifact = createProjectMemoryImpactLifecycleReader({ repoRoot, taskId, preflightPath });
    let evidence: ProjectMemoryImpactLifecycleEvidence | undefined;
    let summary: NextStepProjectMemorySummary | undefined;
    const readEvidence = (): ProjectMemoryImpactLifecycleEvidence => evidence ??= impactArtifact.read();
    return {
        requiredArtifactPath: impactArtifact.required ? impactArtifact.artifact_path : null,
        readEvidence,
        readSummary: () => summary ??= buildProjectMemoryNextStepSummary(repoRoot, readEvidence(), { taskId, preflightPath }),
        readRecordedStatus: () => {
            const current = readEvidence();
            return current.required && current.evidence_status === 'CURRENT' ? current.status : null;
        }
    };
}

/** Claims of the passed doc-impact record that the recorded project-memory status contradicts. */
export function readDocImpactEvidenceConflicts(
    context: NextStepResolutionContext,
    projectMemory: NextStepProjectMemoryReader
): string[] {
    return readDocImpactProjectMemoryClaimConflicts(
        context.readinessArtifacts.paths.docImpactPath, projectMemory.readRecordedStatus());
}

export function readDocImpactCloseoutState(
    context: NextStepResolutionContext,
    projectMemory: NextStepProjectMemoryReader,
    acceptedDocsOnlyDeltaFiles: string[]
): DocImpactCloseoutState {
    const recordedStatus = projectMemory.readRecordedStatus();
    const commandPlan = buildDocImpactCommandPlan(
        context.cliPrefix,
        context.taskId,
        context.preflightCommandPath,
        context.preflight,
        context.repoRoot,
        acceptedDocsOnlyDeltaFiles,
        recordedStatus
    );
    return {
        docImpactEvidenceConflicts: readDocImpactEvidenceConflicts(context, projectMemory),
        docImpactRequiresProjectMemoryBeforeAssessment: commandPlan.requiresProjectMemoryBeforeAssessment,
        docImpactCompatibilityHint: buildDocImpactCompatibilityHint(),
        docImpactCommand: commandPlan.command
    };
}

export function readProjectMemoryCloseoutState(
    context: NextStepResolutionContext,
    projectMemory: NextStepProjectMemoryReader,
    options: { fullSuiteValidationEnabled: boolean; timelineSnapshot: NextStepCloseoutTimelineSnapshot }
): ProjectMemoryCloseoutState {
    const evidence = projectMemory.readEvidence();
    return {
        projectMemoryRequired: evidence.required,
        projectMemoryEvidenceCurrent: isProjectMemoryEvidenceCurrentForCloseout({
            eventsRoot: context.eventsRoot,
            taskId: context.taskId,
            docImpactPath: context.readinessArtifacts.paths.docImpactPath,
            evidenceCurrent: evidence.evidence_status === 'CURRENT',
            fullSuiteValidationEnabled: options.fullSuiteValidationEnabled,
            timelineSnapshot: options.timelineSnapshot
        }),
        projectMemoryVisibleSummaryLine: evidence.visible_summary_line,
        projectMemoryAffectedMemoryFiles: evidence.affected_memory_files,
        projectMemoryViolations: evidence.violations,
        projectMemoryCommand: buildProjectMemoryImpactCommand(
            context.cliPrefix, context.taskId, context.preflightCommandPath, projectMemory.readSummary()),
        projectMemoryReviewHint: () => buildSuggestedUpdateReviewHint(context, projectMemory.readSummary())
    };
}

/** Only the suggested --confirm-updated command needs review guidance. */
function buildSuggestedUpdateReviewHint(context: NextStepResolutionContext, summary: NextStepProjectMemorySummary): string {
    if (summary.update_needed !== true || summary.affected_memory_files.length === 0
        || summary.command_update_inference_error) return '';
    const changedFiles = context.preflight?.changed_files;
    return buildProjectMemoryReviewHint({
        repoRoot: context.repoRoot,
        affectedMemoryFiles: summary.affected_memory_files,
        updatedMemoryFiles: summary.command_updated_memory_files,
        changedFiles: Array.isArray(changedFiles) ? changedFiles.map(String) : []
    });
}
