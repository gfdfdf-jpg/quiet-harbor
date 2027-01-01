import { createHash } from 'node:crypto';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import { resolveDeclaredTestRoleRefresh } from '../../../../gates/preflight/declared-test-role-refresh';
import { restoredPreflightText } from '../../../../gates/preflight/preflight-restoration';
import { findOtherActiveImplementationOwners } from '../../../../gates/workspace/active-implementation-ownership';
import { readEarlierClaimTimes } from '../../../../gates/workspace/task-file-claims';
import { writeTextArtifact } from '../../../gate-cli/gates-artifacts';
import type { ClassifyChangeCommandOptions } from './compile-flow-classify';
import type { ClassifyAttempt } from './compile-flow-classify-attempt';
import { publishOptionalSkillSelection, type previewOptionalSkillSelection } from './compile-flow-classify-optional-skills';
import { restoreReviewedPreflight } from './compile-flow-classify-restoration';
import type { TaskScopeAdmission } from './compile-flow-classify-scope';
import { settleTaskReviews } from './compile-flow-classify-task-reviews';
import { resolveClassifyChangeOutputPath } from './compile-flow-shared-evidence';

interface PublishedPreflight {
    /** The preflight artifact, or null when neither a task id nor an output path selects one. */
    outputPath: string | null;
    outputText: string;
    /** The lost preflight of the recorded reviews is back, so this classification ends without an event of its own. */
    restored: boolean;
    /** Beside other unfinished tasks: since when this task holds the files it classified before. */
    claimedSince: Record<string, string>;
    optionalSkillSelectionArtifactPath: string | null;
}

function serializePreflight(result: ClassifyChangeResult): string {
    return `${JSON.stringify(result, null, 2)}\n`;
}

/**
 * Publishes the classification with its optional skill selection. Optional-skill evidence must bind the bytes that
 * are published: the retained preflight, when the freshly computed facts match it, or the new classification.
 */
function writeClassifiedPreflight(
    outputPath: string,
    retainedPreflightText: string | null,
    optionalSkills: ReturnType<typeof previewOptionalSkillSelection>,
    result: ClassifyChangeResult
): { outputText: string; optionalSkillSelectionArtifactPath: string | null } {
    const outputText = serializePreflight(result);
    const preflightArtifactText = retainedPreflightText ?? outputText;
    const preflightSha256 = createHash('sha256').update(preflightArtifactText, 'utf8').digest('hex');
    writeTextArtifact(outputPath, preflightArtifactText);
    if (!optionalSkills) return { outputText, optionalSkillSelectionArtifactPath: null };
    const published = publishOptionalSkillSelection(optionalSkills, outputPath, preflightSha256, result);
    return {
        outputText: published.rewrittenPreflightText ?? outputText,
        optionalSkillSelectionArtifactPath: published.artifactPath
    };
}

/** Settles the reviews of the task and writes its preflight, or returns the lost preflight of the recorded reviews. */
export function publishClassifiedPreflight(
    { repoRoot, orchestratorRoot, taskId, lostPreflight, emitStarted }: ClassifyAttempt,
    admission: TaskScopeAdmission | null,
    result: ClassifyChangeResult,
    options: Pick<ClassifyChangeCommandOptions, 'outputPath' | 'restoreReviewedPreflight'>
): PublishedPreflight {
    const outputPath = resolveClassifyChangeOutputPath(repoRoot, taskId || null, options.outputPath);
    // Read before this classification replaces the bytes that the previous event binds.
    const claimedSince = taskId && findOtherActiveImplementationOwners(repoRoot, taskId).length > 0
        ? readEarlierClaimTimes(repoRoot, taskId, 'classified', null) : {};
    const unwritten = { outputPath, restored: false, claimedSince, optionalSkillSelectionArtifactPath: null };
    if (!outputPath) return { ...unwritten, outputText: serializePreflight(result) };

    const optionalSkills = admission ? settleTaskReviews(admission.task, admission.reviewPolicy) : null;
    // Read before this classification replaces the bytes it would refresh.
    const roleRefresh = taskId && !lostPreflight
        ? resolveDeclaredTestRoleRefresh({ repoRoot, taskId, preflightPath: outputPath, result }) : null;
    if (roleRefresh) result.declared_test_role_refresh = roleRefresh;
    const retainedPreflightText = lostPreflight ? restoredPreflightText(lostPreflight, result) : null;
    if (taskId && lostPreflight && !retainedPreflightText) {
        const reviewedText = options.restoreReviewedPreflight
            ? restoreReviewedPreflight(repoRoot, orchestratorRoot, taskId, outputPath, lostPreflight) : null;
        if (reviewedText) return { ...unwritten, outputText: reviewedText, restored: true };
        emitStarted();
    }
    return { ...unwritten, ...writeClassifiedPreflight(outputPath, retainedPreflightText, optionalSkills, result) };
}
