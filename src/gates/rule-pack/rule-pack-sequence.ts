import { resolveGardaCliPrefix } from '../../core/garda-cli-prefix';
import { buildNavigatorCommand } from '../next-step/next-step-command-parts';
import { normalizePath } from '../shared/helpers';
import { resolveRulePackArtifactPath } from './rule-pack-artifact-store';
import {
    getStageRulePackBindingSha256,
    readStoredPostPreflightStage,
    resolveCurrentPostPreflightRulePackBinding
} from './rule-pack-current-binding';
import { isRecord } from './rule-pack-records';
import {
    collectOrderedTimelineEvents,
    compareRulePackStageWithEvent,
    findLatestTimelineEvent,
    getLatestPostPreflightRulePackEventAfter,
    getLatestRulePackTimelineEvent,
    getLatestTaskModeSequence,
    getTaskTimelinePath,
    normalizeTimelinePathDetail
} from './rule-pack-timeline';
import { type PostPreflightSequenceEvidence, type TimelineEventEntry } from './rule-pack-types';

/** A later classification can carry only the latest authenticated load from its own cycle. */
export function classificationBindsRulePack(events: TimelineEventEntry[], stage: Record<string, unknown>,
    artifactPath: string, preflightPath: string, preflightHash: string | null, binding: string | null): boolean {
    if (!preflightHash || !binding) return false;
    const classified = findLatestTimelineEvent(events, event => event.event_type === 'PREFLIGHT_CLASSIFIED');
    const link = classified?.details?.post_preflight_rule_pack;
    const cycle = getLatestTaskModeSequence(events);
    if (!classified || !isRecord(link) || cycle == null || classified.details?.output_sha256 !== preflightHash
        || normalizeTimelinePathDetail(classified.details?.output_path) !== normalizePath(preflightPath)
        || link.preflight_rule_pack_binding_sha256 !== binding) return false;
    const loaded = getLatestPostPreflightRulePackEventAfter(events, cycle, artifactPath);
    return !!loaded && loaded.sequence < classified.sequence && loaded.sequence === link.rule_pack_sequence
        && normalizeTimelinePathDetail(loaded.details?.preflight_path) === normalizePath(preflightPath)
        && loaded.details?.stage_sha256 === link.stage_sha256 && compareRulePackStageWithEvent(stage, loaded).matches;
}

export function getPreflightClassificationBinding(
    repoRoot: string,
    taskId: string,
    preflightPath: string
): {
    timeline_path: string;
    latest_preflight_sequence: number | null;
    latest_preflight_path: string | null;
    violations: string[];
} {
    const normalizedPreflightPath = normalizePath(preflightPath);
    const timelinePath = getTaskTimelinePath(repoRoot, taskId);
    const violations: string[] = [];
    const events = collectOrderedTimelineEvents(timelinePath, violations);
    if (violations.length > 0) {
        return {
            timeline_path: normalizePath(timelinePath),
            latest_preflight_sequence: null,
            latest_preflight_path: null,
            violations
        };
    }
    const latestPreflight = findLatestTimelineEvent(events, function (entry) {
        return entry.event_type === 'PREFLIGHT_CLASSIFIED';
    });
    if (!latestPreflight) {
        violations.push(
            `Task timeline '${normalizePath(timelinePath)}' is missing PREFLIGHT_CLASSIFIED for '${normalizedPreflightPath}'. ` +
            `Run ${buildNavigatorCommand(resolveGardaCliPrefix(repoRoot), taskId)}.`
        );
        return {
            timeline_path: normalizePath(timelinePath),
            latest_preflight_sequence: null,
            latest_preflight_path: null,
            violations
        };
    }

    const latestPreflightPath = normalizeTimelinePathDetail(
        latestPreflight.details?.output_path ?? latestPreflight.details?.outputPath
    );
    if (!latestPreflightPath) {
        violations.push(
            `Latest PREFLIGHT_CLASSIFIED evidence in '${normalizePath(timelinePath)}' is missing output_path details. ` +
            'Re-run classify-change before continuing the current task cycle.'
        );
    } else if (latestPreflightPath.toLowerCase() !== normalizedPreflightPath.toLowerCase()) {
        violations.push(
            `Current preflight artifact '${normalizedPreflightPath}' is not the latest PREFLIGHT_CLASSIFIED evidence in ` +
            `'${normalizePath(timelinePath)}'. Latest classified preflight path='${latestPreflightPath}'. ` +
            'Use the latest preflight artifact, then rerun downstream gates sequentially ' +
            "(classify-change -> load-rule-pack --stage POST_PREFLIGHT -> compile-gate)."
        );
    }

    return {
        timeline_path: normalizePath(timelinePath),
        latest_preflight_sequence: latestPreflight.sequence,
        latest_preflight_path: latestPreflightPath,
        violations
    };
}

/** A stage loaded before the latest classification, unless it still binds it, or before the current task-mode cycle. */
function getRulePackOrderViolations(
    rulePackSequence: number,
    evidence: PostPreflightSequenceEvidence,
    latestTaskModeSequence: number | null,
    subject: { repoRoot: string; taskId: string; preflightPath: string; timelinePath: string }
): string[] {
    const { repoRoot, taskId, timelinePath } = subject;
    const normalizedPreflightPath = normalizePath(subject.preflightPath);
    const violations: string[] = [];
    if (
        evidence.latest_preflight_sequence != null
        && rulePackSequence <= evidence.latest_preflight_sequence
        && !evidence.binding_equivalent_to_current_preflight
    ) {
        violations.push(
            `Stale POST_PREFLIGHT rule-pack binding in '${timelinePath}': POST_PREFLIGHT RULE_PACK_LOADED (seq ${rulePackSequence}) ` +
            `does not occur after the latest PREFLIGHT_CLASSIFIED (seq ${evidence.latest_preflight_sequence}) for '${normalizedPreflightPath}'. ` +
            'Do not parallelize classify-change, load-rule-pack --stage POST_PREFLIGHT, and compile-gate for the same task cycle. ' +
            `Run ${buildNavigatorCommand(resolveGardaCliPrefix(repoRoot), taskId)}.`
        );
    }
    if (latestTaskModeSequence != null && rulePackSequence <= latestTaskModeSequence) {
        violations.push(
            `Unsafe stale task-mode cycle detected in '${timelinePath}': POST_PREFLIGHT RULE_PACK_LOADED (seq ${rulePackSequence}) ` +
            `does not occur after the latest TASK_MODE_ENTERED (seq ${latestTaskModeSequence}) for '${normalizedPreflightPath}'. ` +
            'Re-run load-rule-pack --stage POST_PREFLIGHT or bind-rule-pack-to-preflight in the current task-mode cycle, then rerun compile-gate.'
        );
    }
    return violations;
}

export function getPostPreflightSequenceEvidence(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    options: {
        artifactPath?: string;
        taskModePath?: string;
    } = {}
): PostPreflightSequenceEvidence {
    const currentBinding = resolveCurrentPostPreflightRulePackBinding(
        repoRoot,
        taskId,
        preflightPath,
        String(options.taskModePath || '')
    );
    const binding = getPreflightClassificationBinding(repoRoot, taskId, preflightPath);
    const result: PostPreflightSequenceEvidence = {
        timeline_path: binding.timeline_path,
        latest_preflight_sequence: binding.latest_preflight_sequence,
        latest_preflight_path: binding.latest_preflight_path,
        latest_post_preflight_rule_pack_sequence: null,
        latest_post_preflight_rule_pack_path: null,
        current_preflight_rule_pack_binding_sha256: currentBinding.bindingSha256,
        latest_post_preflight_rule_pack_binding_sha256: null,
        binding_equivalent_to_current_preflight: false,
        violations: [...currentBinding.violations, ...binding.violations]
    };
    if (result.violations.length > 0) {
        return result;
    }

    const normalizedPreflightPath = normalizePath(preflightPath);
    const events = collectOrderedTimelineEvents(result.timeline_path, result.violations);
    if (result.violations.length > 0) {
        return result;
    }
    const latestTaskModeSequence = getLatestTaskModeSequence(events);
    const latestPostPreflightRulePack = getLatestRulePackTimelineEvent(events, 'POST_PREFLIGHT', normalizedPreflightPath);
    const subject = { repoRoot, taskId, preflightPath, timelinePath: result.timeline_path };
    if (!latestPostPreflightRulePack) {
        result.violations.push(
            `Task timeline '${result.timeline_path}' is missing POST_PREFLIGHT RULE_PACK_LOADED evidence for '${normalizedPreflightPath}'. ` +
            'These same-task transitions are not safe to parallelize. ' +
            `Run ${buildNavigatorCommand(resolveGardaCliPrefix(repoRoot), taskId)}.`
        );
        return result;
    }

    result.latest_post_preflight_rule_pack_sequence = latestPostPreflightRulePack.sequence;
    result.latest_post_preflight_rule_pack_path = normalizeTimelinePathDetail(
        latestPostPreflightRulePack.details?.preflight_path ?? latestPostPreflightRulePack.details?.preflightPath
    );
    const artifactPath = resolveRulePackArtifactPath(repoRoot, taskId, String(options.artifactPath || ''));
    const storedStage = readStoredPostPreflightStage(artifactPath);
    // The stored stage must be the one that event recorded; an event without a recorded digest never matches.
    if (!storedStage || !compareRulePackStageWithEvent(storedStage, latestPostPreflightRulePack).matches) {
        result.violations.push(
            `The stored POST_PREFLIGHT rule-pack stage is not the stage recorded by RULE_PACK_LOADED (seq ${latestPostPreflightRulePack.sequence}) `
            + `in '${result.timeline_path}'. Re-run load-rule-pack --stage POST_PREFLIGHT for '${normalizedPreflightPath}', then rerun compile-gate.`
        );
        return result;
    }
    result.latest_post_preflight_rule_pack_binding_sha256 = getStageRulePackBindingSha256(storedStage);
    result.binding_equivalent_to_current_preflight = !!(
        result.latest_post_preflight_rule_pack_binding_sha256
        && currentBinding.compatibleBindingSha256s.includes(result.latest_post_preflight_rule_pack_binding_sha256)
    ) || classificationBindsRulePack(events, storedStage, artifactPath, preflightPath,
        currentBinding.preflightHash, currentBinding.bindingSha256);
    result.violations.push(...getRulePackOrderViolations(latestPostPreflightRulePack.sequence, result, latestTaskModeSequence, subject));
    return result;
}
