import {
    createProjectMemoryImpactLifecycleReader,
    type ProjectMemoryImpactLifecycleEvidence
} from '../project-memory-impact/project-memory-impact';
import { supportingDocsConflict } from './next-step-preflight-workspace-readiness';
import { readPassedDocImpactArtifact } from './next-step-doc-closeout-readiness-evidence';
import { buildProjectMemoryReviewHint } from '../project-memory-impact/project-memory-review-hint';
import type { PostReviewCloseoutRouteState } from './next-step-closeout-routing';
import { buildProjectMemoryImpactCommand } from './next-step-command-formatters';
import {
    buildDocImpactCommandPlan,
    buildDocImpactCompatibilityHint,
    buildProjectMemoryNextStepSummary,
    isProjectMemoryEvidenceCurrentForCloseout,
    readDocImpactProjectMemoryClaimConflicts,
    readMissingDocImpactProjectMemoryAnswer,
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
    | 'projectMemoryAffectedMemoryFiles' | 'projectMemoryViolations' | 'projectMemoryCommand' | 'projectMemoryArguments'
    | 'projectMemoryReviewHint'>;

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
    projectMemory: NextStepProjectMemoryReader,
    currentDocs?: string[]
): string[] {
    const { docImpactPath } = context.readinessArtifacts.paths;
    const impact = readPassedDocImpactArtifact(docImpactPath);
    if (supportingDocsConflict(context.repoRoot, context.preflight, impact, currentDocs)) {
        return ['The supporting documents changed. Refresh doc-impact for the current files.'];
    }
    return readDocImpactProjectMemoryClaimConflicts(docImpactPath, projectMemory.readRecordedStatus());
}

interface CloseoutTimelineOptions {
    fullSuiteValidationEnabled: boolean;
    timelineSnapshot: NextStepCloseoutTimelineSnapshot;
}

function buildCloseoutCurrencyInput(
    context: NextStepResolutionContext, projectMemory: NextStepProjectMemoryReader, options: CloseoutTimelineOptions
): Parameters<typeof isProjectMemoryEvidenceCurrentForCloseout>[0] {
    return {
        eventsRoot: context.eventsRoot,
        taskId: context.taskId,
        docImpactPath: context.readinessArtifacts.paths.docImpactPath,
        evidenceCurrent: projectMemory.readEvidence().evidence_status === 'CURRENT',
        fullSuiteValidationEnabled: options.fullSuiteValidationEnabled,
        timelineSnapshot: options.timelineSnapshot
    };
}

export function readDocImpactCloseoutState(
    context: NextStepResolutionContext,
    projectMemory: NextStepProjectMemoryReader,
    acceptedDocsOnlyDeltaFiles: string[],
    options: CloseoutTimelineOptions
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
    const missingAnswer = readMissingDocImpactProjectMemoryAnswer(
        buildCloseoutCurrencyInput(context, projectMemory, options), recordedStatus);
    return {
        docImpactEvidenceConflicts: missingAnswer
            ? [`The record gives no project-memory answer, although project-memory-impact already recorded ${recordedStatus}: `
                + `add ${missingAnswer}. Do not repeat project-memory-impact.`]
            : readDocImpactEvidenceConflicts(context, projectMemory, acceptedDocsOnlyDeltaFiles),
        docImpactRequiresProjectMemoryBeforeAssessment: commandPlan.requiresProjectMemoryBeforeAssessment,
        docImpactCompatibilityHint: recordedStatus === 'UPDATE_NEEDED' && commandPlan.command.includes('--internal-changelog-updated true')
            ? 'Before running this command, ensure the internal changelog records this task ID and behavior change. The memory check requested an update and did not record one. ' + buildDocImpactCompatibilityHint()
            : buildDocImpactCompatibilityHint(),
        docImpactCommand: missingAnswer && !commandPlan.command.includes(missingAnswer)
            ? commandPlan.command.replace(/ --rationale /u, ` ${missingAnswer} --rationale `) : commandPlan.command
    };
}

export function readProjectMemoryCloseoutState(
    context: NextStepResolutionContext,
    projectMemory: NextStepProjectMemoryReader,
    options: CloseoutTimelineOptions
): ProjectMemoryCloseoutState {
    const evidence = projectMemory.readEvidence();
    const currency = buildCloseoutCurrencyInput(context, projectMemory, options);
    const summary = projectMemory.readSummary();
    // The same assessment the gate records: neither an open update nor one the agent has already confirmed.
    const nothingToUpdate = summary.update_needed === false && summary.updated_memory_files.length === 0;
    return {
        projectMemoryRequired: evidence.required,
        // An answer missing from the documentation record is fixed there, not by repeating a current memory record.
        projectMemoryEvidenceCurrent: isProjectMemoryEvidenceCurrentForCloseout(currency)
            || readMissingDocImpactProjectMemoryAnswer(currency, projectMemory.readRecordedStatus()) !== null,
        projectMemoryVisibleSummaryLine: evidence.visible_summary_line,
        projectMemoryAffectedMemoryFiles: evidence.affected_memory_files,
        projectMemoryViolations: evidence.violations,
        projectMemoryCommand: buildProjectMemoryImpactCommand(
            context.cliPrefix, context.taskId, context.preflightCommandPath, summary),
        projectMemoryArguments: nothingToUpdate
            ? { task_id: context.taskId, preflight_path: context.preflightCommandPath, mode: summary.mode } : null,
        projectMemoryReviewHint: () => buildSuggestedUpdateReviewHint(context, summary)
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
