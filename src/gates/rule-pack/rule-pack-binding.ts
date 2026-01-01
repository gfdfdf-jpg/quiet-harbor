import { assertValidTaskId } from '../../gate-runtime/task-events';
import { normalizePath, stringSha256 } from '../shared/helpers';
import { readExistingRulePackArtifact, resolveRulePackArtifactPath } from './rule-pack-artifact-store';
import {
    readCurrentPreflight,
    readStoredPostPreflightStage,
    resolveCurrentPostPreflightRulePackBinding
} from './rule-pack-current-binding';
import { stringifyNormalizedRequiredReviews } from './rule-pack-records';
import {
    findStaleLoadedRuleFile,
    getRulePackRequiredFilesFromPreflight,
    isCompatiblePostPreflightRuleFileSet,
    normalizeRuleFileList,
    readRuleFileHashSet,
    ruleFileSet
} from './rule-pack-selection';
import {
    collectOrderedTimelineEvents,
    compareRulePackStageWithEvent,
    getLatestPostPreflightRulePackEventAfter,
    getLatestTaskModeSequence,
    getTaskTimelinePath
} from './rule-pack-timeline';
import { type PostPreflightRulePackRebindDecision, type TimelineEventEntry } from './rule-pack-types';

export {
    buildCompatibleRulePackBindings,
    buildRulePackBindingSha256,
    getStageRulePackBindingSha256
} from './rule-pack-current-binding';
export {
    classificationBindsRulePack,
    getPostPreflightSequenceEvidence,
    getPreflightClassificationBinding
} from './rule-pack-sequence';

/** Bind a changed classification to the original opened files in PREFLIGHT_CLASSIFIED itself.
 * The stage remains immutable. Older classifications without this link still use the explicit bind path. */
export function buildClassifiedRulePackBinding(
    repoRoot: string, taskId: string, preflightPath: string, preflightHash: string,
    options: { artifactPath?: string; taskModePath?: string }
) {
    const artifactPath = resolveRulePackArtifactPath(repoRoot, taskId, options.artifactPath || '');
    const stage = readExistingRulePackArtifact(artifactPath)?.stages?.post_preflight;
    if (!stage || stage.preflight_hash_sha256 === preflightHash
        || stage.preflight_path !== normalizePath(preflightPath)) return null;
    const decision = getPostPreflightRulePackRebindDecision(repoRoot, taskId, preflightPath, options);
    if (!decision.can_bind || decision.previous_rule_pack_sequence == null) return null;
    const current = resolveCurrentPostPreflightRulePackBinding(repoRoot, taskId, preflightPath, options.taskModePath);
    if (current.violations.length || !current.bindingSha256 || current.preflightHash !== preflightHash
        || current.compatibleBindingSha256s.includes(stage.preflight_rule_pack_binding_sha256 || '')) return null;
    return {
        stage_sha256: stringSha256(JSON.stringify(stage)),
        rule_pack_sequence: decision.previous_rule_pack_sequence,
        preflight_rule_pack_binding_sha256: current.bindingSha256
    };
}

function refuseRebind(
    reason: string,
    facts: Partial<PostPreflightRulePackRebindDecision> = {}
): PostPreflightRulePackRebindDecision {
    return {
        can_bind: false,
        reason,
        loaded_rule_files: [],
        required_rule_files: [],
        previous_preflight_path: null,
        previous_rule_pack_sequence: null,
        ...facts
    };
}

/** The load of this artifact in the current task-mode cycle, or the reason there is none to reuse. */
function findReusableRulePackEvent(
    repoRoot: string,
    taskId: string,
    artifactPath: string
): { event: TimelineEventEntry } | { refusal: string } {
    const timelineViolations: string[] = [];
    const timelineEvents = collectOrderedTimelineEvents(getTaskTimelinePath(repoRoot, taskId), timelineViolations);
    if (timelineViolations.length > 0) {
        return { refusal: `Rule-pack rebinding cannot verify the current task-mode cycle: ${timelineViolations.join(' ')}` };
    }
    const latestTaskModeSequence = getLatestTaskModeSequence(timelineEvents);
    if (latestTaskModeSequence == null) {
        return { refusal: 'Rule-pack rebinding requires current task-mode evidence; read the rule files in the active task cycle.' };
    }
    const event = getLatestPostPreflightRulePackEventAfter(timelineEvents, latestTaskModeSequence, artifactPath);
    return event ? { event } : {
        refusal: 'No POST_PREFLIGHT rule-pack evidence exists for this rule-pack artifact in the current task-mode cycle; rule files must be read again.'
    };
}

/** Why the rule files opened for the stored stage do not cover the current preflight, or null when they do. */
function findRuleCoverageRefusal(
    repoRoot: string,
    stage: Record<string, unknown>,
    loadedRuleFiles: string[],
    current: { requiredRuleFiles: string[]; requiredReviews: Record<string, boolean>; effectiveDepth: number }
): string | null {
    const previousRequiredRuleFiles = normalizeRuleFileList(repoRoot, stage.required_rule_files);
    if (!isCompatiblePostPreflightRuleFileSet(
        repoRoot,
        previousRequiredRuleFiles,
        current.requiredReviews,
        current.effectiveDepth
    )) {
        return 'Current preflight requires a different downstream rule set; rule files must be read and recorded.';
    }
    if (
        stringifyNormalizedRequiredReviews(stage.required_reviews)
        !== stringifyNormalizedRequiredReviews(current.requiredReviews)
    ) {
        return 'Current preflight changed required review decisions; rule files must be read and recorded.';
    }
    const opened = ruleFileSet(loadedRuleFiles);
    if (!current.requiredRuleFiles.every(opened.has) || !previousRequiredRuleFiles.every(opened.has)
        || !current.requiredRuleFiles.every(ruleFileSet(previousRequiredRuleFiles).has)) {
        return 'Prior POST_PREFLIGHT evidence did not load every rule file required by the current preflight.';
    }
    return null;
}

export function getPostPreflightRulePackRebindDecision(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    options: {
        artifactPath?: string;
        taskModePath?: string;
    } = {}
): PostPreflightRulePackRebindDecision {
    const resolvedTaskId = assertValidTaskId(taskId);
    const artifactPath = resolveRulePackArtifactPath(repoRoot, resolvedTaskId, String(options.artifactPath || ''));
    const stage = readStoredPostPreflightStage(artifactPath);
    if (!stage) {
        return refuseRebind('No prior POST_PREFLIGHT rule-pack stage exists; rule files must be read and recorded.');
    }
    const stageStatus = String(stage.status || '').trim().toUpperCase();
    const stageOutcome = String(stage.outcome || '').trim().toUpperCase();
    if (stageStatus !== 'PASSED' || stageOutcome !== 'PASS') {
        return refuseRebind('Prior POST_PREFLIGHT rule-pack evidence did not pass; rule files must be read and recorded again.');
    }
    const reusable = findReusableRulePackEvent(repoRoot, resolvedTaskId, artifactPath);
    if ('refusal' in reusable) {
        return refuseRebind(reusable.refusal);
    }
    const loadedRuleFiles = normalizeRuleFileList(repoRoot, stage.loaded_rule_files);
    if (loadedRuleFiles.length === 0) {
        return refuseRebind('Prior POST_PREFLIGHT rule-pack evidence has no loaded rule files to reuse.');
    }

    const { validatedPreflight, effectiveDepth, violations } = readCurrentPreflight(
        repoRoot, resolvedTaskId, preflightPath, String(options.taskModePath || ''));
    if (violations.length > 0) {
        return refuseRebind(`Rule-pack rebinding cannot validate the current preflight/task-mode evidence: ${violations.join(' ')}`);
    }
    const current = {
        requiredReviews: validatedPreflight.required_reviews,
        effectiveDepth: effectiveDepth || 2,
        requiredRuleFiles: getRulePackRequiredFilesFromPreflight(repoRoot, validatedPreflight.required_reviews, effectiveDepth || 2)
    };
    const facts = {
        loaded_rule_files: loadedRuleFiles,
        required_rule_files: current.requiredRuleFiles,
        previous_preflight_path: String(stage.preflight_path || '').trim() || null,
        previous_rule_pack_sequence: reusable.event.sequence
    };
    // Only the exact stage that event recorded may be reused: an edited stage or one recorded without a digest is read
    // again. The decision names the files of the current preflight, so the reload it asks for is executable.
    if (!compareRulePackStageWithEvent(stage, reusable.event).matches) {
        return refuseRebind(
            'The stored POST_PREFLIGHT rule-pack stage is not the stage its latest RULE_PACK_LOADED event recorded; rule files must be read again.',
            { ...facts, loaded_rule_files: [] }
        );
    }
    const coverageRefusal = findRuleCoverageRefusal(repoRoot, stage, loadedRuleFiles, current);
    if (coverageRefusal) {
        return refuseRebind(coverageRefusal, facts);
    }

    // Hash once: the same content hashes decide staleness here and bound what the rebinding may stamp.
    const checkedRuleHashes = readRuleFileHashSet(repoRoot, loadedRuleFiles);
    const staleRuleFile = findStaleLoadedRuleFile(repoRoot, stage.loaded_rule_hashes, loadedRuleFiles, checkedRuleHashes);
    if (staleRuleFile) {
        return refuseRebind(`Previously loaded rule file '${normalizePath(staleRuleFile)}' changed or cannot be hashed; read the rule file again.`, facts);
    }
    return {
        can_bind: true,
        reason: 'Required downstream rule files and rule hashes are unchanged in the current task-mode cycle; only the preflight binding must be refreshed.',
        ...facts,
        checked_loaded_rule_hashes: Object.fromEntries(Object.entries(checkedRuleHashes).map(([file, hashes]) => [file, hashes.content]))
    };
}
