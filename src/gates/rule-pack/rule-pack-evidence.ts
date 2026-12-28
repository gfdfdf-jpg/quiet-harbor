import { readInvocationTextFile } from '../../core/invocation-file-observation';
import * as fs from 'node:fs';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { fileSha256, normalizePath, resolvePathInsideRepo } from '../shared';
import { validatePreflightForReview } from '../required-reviews';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../task-mode';
import { buildCompatibleRulePackBindings, classificationBindsRulePack, getStageRulePackBindingSha256 } from './rule-pack-binding';
import { resolveRulePackArtifactPath } from './rule-pack-artifact-store';
import { isRecord } from './rule-pack-records';
import {
    findStaleLoadedRuleFile,
    getRulePackRequiredEntryFiles,
    getRulePackRequiredFilesFromPreflight,
    getRulePackStageKey,
    isCompatiblePostPreflightRuleFileSet,
    isCompatibleTaskEntryRuleFileSet,
    ruleFileSet
} from './rule-pack-selection';
import {
    collectOrderedTimelineEvents,
    compareRulePackStageWithEvent,
    getLatestRulePackTimelineArtifactPath,
    getLatestRulePackTimelineEvent,
    getTaskTimelinePath
} from './rule-pack-timeline';
import {
    type RulePackEvidenceResult,
    type RulePackStageLabel,
    type TimelineEventEntry
} from './rule-pack-types';

interface RulePackEvidenceOptions {
    artifactPath?: string;
    preflightPath?: string;
    taskModePath?: string;
}

/** What the stage must have loaded, or the evidence status that refuses it. */
type StageExpectation = { ruleFiles: string[]; recordedRuleSetCompatible: boolean } | { refusal: string };

function createEvidenceResult(taskId: string | null, stage: RulePackStageLabel): RulePackEvidenceResult {
    return {
        task_id: taskId,
        stage,
        evidence_path: null,
        timeline_artifact_path: null,
        evidence_hash: null,
        evidence_status: 'UNKNOWN',
        evidence_outcome: null,
        evidence_task_id: null,
        evidence_source: null,
        evidence_stage: null,
        evidence_preflight_path: null,
        evidence_preflight_hash: null,
        evidence_preflight_rule_pack_binding_sha256: null,
        binding_equivalent_to_current_preflight: false,
        effective_depth: null,
        required_rule_files: [],
        loaded_rule_files: [],
        missing_rule_files: [],
        stale_loaded_rule_file: null
    };
}

function normalizePathList(value: unknown): string[] {
    return Array.isArray(value) ? value.map(function (item) { return normalizePath(item); }) : [];
}

function applyStageArtifact(result: RulePackEvidenceResult, stageArtifact: Record<string, unknown>): void {
    result.evidence_stage = String(stageArtifact.stage || '').trim() || null;
    result.evidence_status = String(stageArtifact.status || '').trim().toUpperCase();
    result.evidence_outcome = String(stageArtifact.outcome || '').trim().toUpperCase() || null;
    result.evidence_preflight_path = String(stageArtifact.preflight_path || '').trim() || null;
    result.evidence_preflight_hash = String(stageArtifact.preflight_hash_sha256 || '').trim() || null;
    result.evidence_preflight_rule_pack_binding_sha256 = getStageRulePackBindingSha256(stageArtifact);
    result.effective_depth = typeof stageArtifact.effective_depth === 'number' ? stageArtifact.effective_depth : null;
    result.required_rule_files = normalizePathList(stageArtifact.required_rule_files);
    result.loaded_rule_files = normalizePathList(stageArtifact.loaded_rule_files);
    result.missing_rule_files = normalizePathList(stageArtifact.missing_rule_files);
}

/** The ordered task events, or null when the timeline is missing or damaged. */
function readIntactTimeline(repoRoot: string, taskId: string): TimelineEventEntry[] | null {
    const violations: string[] = [];
    const events = collectOrderedTimelineEvents(getTaskTimelinePath(repoRoot, taskId), violations);
    return violations.length === 0 ? events : null;
}

function findTimelineRefusal(
    result: RulePackEvidenceResult,
    timelineEvents: TimelineEventEntry[],
    stageArtifact: Record<string, unknown>
): string | null {
    result.timeline_artifact_path = getLatestRulePackTimelineArtifactPath(
        timelineEvents,
        result.stage,
        result.evidence_preflight_path
    );
    if (
        result.timeline_artifact_path
        && result.evidence_path
        && result.timeline_artifact_path.toLowerCase() !== result.evidence_path.toLowerCase()
    ) {
        return 'EVIDENCE_ARTIFACT_PATH_MISMATCH';
    }
    // Every reader accepts a passed stage only as the exact stage its latest event recorded: an edited stage, a
    // stage whose newer event was appended but never published, and a stage without a recorded digest are all
    // loaded again. A failed stage is refused by its own status.
    const latestEvent = getLatestRulePackTimelineEvent(timelineEvents, result.stage, result.evidence_preflight_path);
    return latestEvent && result.evidence_status === 'PASSED' && !compareRulePackStageWithEvent(stageArtifact, latestEvent).matches
        ? 'EVIDENCE_EVENT_STAGE_MISMATCH'
        : null;
}

function resolveTaskEntryExpectation(
    repoRoot: string,
    taskId: string,
    taskModePath: string,
    recordedRuleFiles: string[]
): StageExpectation {
    const taskModeEvidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    if (getTaskModeEvidenceViolations(taskModeEvidence).length > 0) {
        return { refusal: 'EVIDENCE_TASK_MODE_INVALID' };
    }
    const effectiveDepth = taskModeEvidence.effective_depth || 2;
    return {
        ruleFiles: getRulePackRequiredEntryFiles(repoRoot, effectiveDepth),
        recordedRuleSetCompatible: isCompatibleTaskEntryRuleFileSet(repoRoot, recordedRuleFiles, effectiveDepth)
    };
}

function resolvePostPreflightExpectation(
    result: RulePackEvidenceResult,
    repoRoot: string,
    taskId: string,
    options: RulePackEvidenceOptions,
    stageArtifact: Record<string, unknown>,
    timelineEvents: TimelineEventEntry[] | null,
    artifactPath: string
): StageExpectation {
    const resolvedPreflightPath = resolvePathInsideRepo(String(options.preflightPath || '').trim(), repoRoot);
    if (!resolvedPreflightPath) {
        return { refusal: 'EVIDENCE_PREFLIGHT_REQUIRED' };
    }
    const taskModePath = String(options.taskModePath || '');
    const validatedPreflight = validatePreflightForReview(resolvedPreflightPath, taskId, taskModePath);
    const taskModeEvidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    if (getTaskModeEvidenceViolations(taskModeEvidence).length > 0) {
        return { refusal: 'EVIDENCE_TASK_MODE_INVALID' };
    }
    // Prefer risk-aware promoted depth from preflight when available.
    const riskAwareDepth = validatedPreflight.preflight?.risk_aware_depth;
    const effectiveDepth = riskAwareDepth && typeof riskAwareDepth.effective_depth === 'number'
        ? riskAwareDepth.effective_depth
        : taskModeEvidence.effective_depth || 2;
    const requiredReviews = validatedPreflight.required_reviews;
    const ruleFiles = getRulePackRequiredFilesFromPreflight(repoRoot, requiredReviews, effectiveDepth);
    const bindings = buildCompatibleRulePackBindings({
        repoRoot,
        preflightPath: validatedPreflight.preflight_path,
        preflightPayload: validatedPreflight.preflight,
        effectiveDepth,
        requiredRuleFiles: ruleFiles,
        requiredReviews
    });
    result.binding_equivalent_to_current_preflight = !!(
        result.evidence_preflight_rule_pack_binding_sha256
        && bindings.compatibleBindingSha256s.includes(result.evidence_preflight_rule_pack_binding_sha256)
    ) || (timelineEvents !== null && classificationBindsRulePack(timelineEvents, stageArtifact, artifactPath,
        validatedPreflight.preflight_path, validatedPreflight.preflight_hash, bindings.bindingSha256));

    const normalizedPreflightPath = normalizePath(validatedPreflight.preflight_path);
    if ((result.evidence_preflight_path || '').toLowerCase() !== normalizedPreflightPath.toLowerCase()) {
        return { refusal: 'EVIDENCE_PREFLIGHT_PATH_MISMATCH' };
    }
    if (
        (result.evidence_preflight_hash || '').toLowerCase() !== String(validatedPreflight.preflight_hash || '').toLowerCase()
        && !result.binding_equivalent_to_current_preflight
    ) {
        return { refusal: 'EVIDENCE_PREFLIGHT_HASH_MISMATCH' };
    }
    return {
        ruleFiles,
        recordedRuleSetCompatible: isCompatiblePostPreflightRuleFileSet(
            repoRoot,
            result.required_rule_files,
            requiredReviews || {},
            effectiveDepth
        )
    };
}

export function getRulePackEvidence(
    repoRoot: string,
    taskId: string | null,
    stage: RulePackStageLabel,
    options: RulePackEvidenceOptions = {}
): RulePackEvidenceResult {
    const result = createEvidenceResult(taskId, stage);

    if (!taskId) {
        result.evidence_status = 'TASK_ID_MISSING';
        return result;
    }

    const resolvedTaskId = assertValidTaskId(taskId);
    const resolvedPath = resolveRulePackArtifactPath(repoRoot, resolvedTaskId, String(options.artifactPath || ''));
    result.evidence_path = normalizePath(resolvedPath);

    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        result.evidence_status = 'EVIDENCE_FILE_MISSING';
        return result;
    }

    result.evidence_hash = fileSha256(resolvedPath);

    let artifact: Record<string, unknown>;
    try {
        const parsedArtifact = JSON.parse(readInvocationTextFile(resolvedPath));
        artifact = isRecord(parsedArtifact) ? parsedArtifact : {};
    } catch {
        result.evidence_status = 'EVIDENCE_INVALID_JSON';
        return result;
    }

    result.evidence_task_id = String(artifact.task_id || '').trim() || null;
    result.evidence_source = String(artifact.event_source || '').trim() || null;
    if (result.evidence_task_id !== resolvedTaskId) {
        result.evidence_status = 'EVIDENCE_TASK_MISMATCH';
        return result;
    }
    if ((result.evidence_source || '').toLowerCase() !== 'load-rule-pack') {
        result.evidence_status = 'EVIDENCE_SOURCE_INVALID';
        return result;
    }

    const stages = isRecord(artifact.stages) ? artifact.stages : null;
    const stageKey = getRulePackStageKey(stage);
    const stageArtifact = stages && isRecord(stages[stageKey]) ? stages[stageKey] : null;
    if (!stageArtifact) {
        result.evidence_status = 'EVIDENCE_STAGE_MISSING';
        return result;
    }

    applyStageArtifact(result, stageArtifact);
    if (result.evidence_stage !== stage) {
        result.evidence_status = 'EVIDENCE_STAGE_INVALID';
        return result;
    }

    const timelineEvents = readIntactTimeline(repoRoot, resolvedTaskId);
    const timelineRefusal = timelineEvents ? findTimelineRefusal(result, timelineEvents, stageArtifact) : null;
    if (timelineRefusal) {
        result.evidence_status = timelineRefusal;
        return result;
    }

    const expectation = stage === 'TASK_ENTRY'
        ? resolveTaskEntryExpectation(repoRoot, resolvedTaskId, String(options.taskModePath || ''), result.required_rule_files)
        : resolvePostPreflightExpectation(result, repoRoot, resolvedTaskId, options, stageArtifact, timelineEvents, resolvedPath);
    if ('refusal' in expectation) {
        result.evidence_status = expectation.refusal;
        return result;
    }
    if (!expectation.recordedRuleSetCompatible) {
        result.evidence_status = 'EVIDENCE_RULE_SET_INVALID';
        return result;
    }

    const loadedSet = ruleFileSet(result.loaded_rule_files);
    const requiredRecordedSet = ruleFileSet(result.required_rule_files);
    if (
        result.missing_rule_files.length > 0
        || !expectation.ruleFiles.every(loadedSet.has)
        || !result.required_rule_files.every(loadedSet.has)
        || !expectation.ruleFiles.every(requiredRecordedSet.has)
    ) {
        result.evidence_status = 'EVIDENCE_REQUIRED_RULES_MISSING';
        return result;
    }

    const staleLoadedRuleFile = findStaleLoadedRuleFile(repoRoot, stageArtifact.loaded_rule_hashes, result.loaded_rule_files);
    if (staleLoadedRuleFile) {
        result.stale_loaded_rule_file = staleLoadedRuleFile;
        result.evidence_status = 'EVIDENCE_LOADED_RULE_STALE';
        return result;
    }

    if (result.evidence_status === 'PASSED' && result.evidence_outcome === 'PASS') {
        result.evidence_status = 'PASS';
        return result;
    }

    result.evidence_status = 'EVIDENCE_NOT_PASS';
    return result;
}
