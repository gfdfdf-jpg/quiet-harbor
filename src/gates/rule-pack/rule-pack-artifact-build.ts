import * as path from 'node:path';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { normalizePath, resolvePathInsideRepo } from '../shared';
import { validatePreflightForReview } from '../required-reviews';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../task-mode';
import { buildRulePackBindingSha256, getPreflightClassificationBinding } from './rule-pack-binding';
import { readExistingRulePackArtifact, resolveRulePackArtifactPath } from './rule-pack-artifact-store';
import { isRecord } from './rule-pack-records';
import {
    buildRuleFileHashes,
    getRulePackRequiredEntryFiles,
    getRulePackRequiredFilesFromPreflight,
    getRulePackRulesRoot,
    getRulePackStageKey,
    normalizeLoadedRuleFiles,
    ruleFileSet
} from './rule-pack-selection';
import {
    type BuildRulePackArtifactOptions,
    type RulePackArtifact,
    type RulePackStageArtifact
} from './rule-pack-types';

interface RulePackStageRequirement {
    requiredRuleFiles: string[];
    effectiveDepth: number | null;
    violations: string[];
    /** The classification a POST_PREFLIGHT stage is bound to; TASK_ENTRY has none yet. */
    preflight: {
        path: string;
        hash: string | null;
        payload: unknown;
        requiredReviews: Record<string, boolean>;
        eventSequence: number | null;
    } | null;
}

function readTaskEntryRequirement(
    repoRoot: string, taskId: string, taskModePath: string, rulesRoot: string
): RulePackStageRequirement {
    const taskModeEvidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    const violations = getTaskModeEvidenceViolations(taskModeEvidence);
    const effectiveDepth = taskModeEvidence.effective_depth || null;
    return {
        requiredRuleFiles: getRulePackRequiredEntryFiles(repoRoot, effectiveDepth, rulesRoot),
        effectiveDepth,
        violations,
        preflight: null
    };
}

function readPostPreflightRequirement(
    repoRoot: string, taskId: string, taskModePath: string, rulesRoot: string, requestedPreflightPath: string
): RulePackStageRequirement {
    const resolvedPreflightPath = resolvePathInsideRepo(requestedPreflightPath, repoRoot);
    if (!resolvedPreflightPath) {
        throw new Error('PreflightPath is required for POST_PREFLIGHT rule-pack evidence.');
    }
    const validatedPreflight = validatePreflightForReview(resolvedPreflightPath, taskId, taskModePath);
    const preflightPath = normalizePath(validatedPreflight.preflight_path);
    const requiredReviews = validatedPreflight.required_reviews;

    const taskModeEvidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    const taskModeViolations = getTaskModeEvidenceViolations(taskModeEvidence);

    // Prefer risk-aware promoted depth from preflight when available.
    const preflightRiskAwareDepth = validatedPreflight.preflight?.risk_aware_depth;
    const effectiveDepth = preflightRiskAwareDepth && typeof preflightRiskAwareDepth.effective_depth === 'number'
        ? preflightRiskAwareDepth.effective_depth
        : taskModeEvidence.effective_depth || null;
    const requiredRuleFiles = getRulePackRequiredFilesFromPreflight(repoRoot, requiredReviews, effectiveDepth || 2, rulesRoot);
    const preflightBinding = getPreflightClassificationBinding(repoRoot, taskId, preflightPath);
    return {
        requiredRuleFiles,
        effectiveDepth,
        violations: [...validatedPreflight.errors, ...taskModeViolations, ...preflightBinding.violations],
        preflight: {
            path: preflightPath,
            hash: validatedPreflight.preflight_hash,
            payload: validatedPreflight.preflight,
            requiredReviews,
            eventSequence: preflightBinding.latest_preflight_sequence
        }
    };
}

export function buildRulePackArtifact(options: BuildRulePackArtifactOptions): RulePackArtifact {
    const repoRoot = path.resolve(options.repoRoot);
    const taskId = assertValidTaskId(options.taskId);
    const stage = options.stage;
    const actor = String(options.actor || 'orchestrator').trim() || 'orchestrator';
    const rulesRoot = getRulePackRulesRoot(repoRoot);
    const loadedRuleFiles = normalizeLoadedRuleFiles(repoRoot, options.loadedRuleFiles || [], rulesRoot);

    const violations: string[] = [];
    if (loadedRuleFiles.length === 0) {
        violations.push('Explicit loaded rule file list is required. Pass --loaded-rule-file for every opened downstream rule file.');
    }

    const taskModePath = String(options.taskModePath || '');
    const requirement = stage === 'TASK_ENTRY'
        ? readTaskEntryRequirement(repoRoot, taskId, taskModePath, rulesRoot)
        : readPostPreflightRequirement(repoRoot, taskId, taskModePath, rulesRoot, String(options.preflightPath || '').trim());
    const { requiredRuleFiles, effectiveDepth, preflight } = requirement;
    violations.push(...requirement.violations);

    const requiredRuleSet = ruleFileSet(requiredRuleFiles);
    const loadedRuleSet = ruleFileSet(loadedRuleFiles);
    const missingRuleFiles = requiredRuleFiles.filter(file => !loadedRuleSet.has(file));
    if (missingRuleFiles.length > 0) {
        violations.push(
            `Missing required downstream rule files for ${stage}: ${missingRuleFiles.join(', ')}.`
        );
    }
    const extraRuleFiles = loadedRuleFiles.filter(file => !requiredRuleSet.has(file));

    // Both maps describe the same reads. A later bind still builds and verifies a fresh set.
    const hashes = buildRuleFileHashes(repoRoot, [...new Set([...requiredRuleFiles, ...loadedRuleFiles])], rulesRoot);
    const hashesFor = (files: string[]) => Object.fromEntries(files.map(file => [file, hashes[file]]));
    const stageArtifact: RulePackStageArtifact = {
        timestamp_utc: new Date().toISOString(),
        stage,
        status: violations.length > 0 ? 'FAILED' : 'PASSED',
        outcome: violations.length > 0 ? 'FAIL' : 'PASS',
        actor,
        required_rule_files: requiredRuleFiles,
        loaded_rule_files: loadedRuleFiles,
        missing_rule_files: missingRuleFiles,
        extra_rule_files: extraRuleFiles,
        required_rule_hashes: hashesFor(requiredRuleFiles),
        loaded_rule_hashes: hashesFor(loadedRuleFiles),
        required_rule_count: requiredRuleFiles.length,
        loaded_rule_count: loadedRuleFiles.length,
        effective_depth: effectiveDepth,
        preflight_path: preflight?.path ?? null,
        preflight_hash_sha256: preflight?.hash ?? null,
        preflight_rule_pack_binding_sha256: buildRulePackBindingSha256({
            repoRoot,
            preflightPath: preflight?.path ?? null,
            preflightPayload: preflight?.payload,
            effectiveDepth,
            requiredRuleFiles,
            requiredReviews: preflight?.requiredReviews ?? null
        }),
        preflight_event_sequence: preflight?.eventSequence ?? null,
        required_reviews: preflight?.requiredReviews ?? null,
        violations
    };

    const existingArtifact = readExistingRulePackArtifact(
        resolveRulePackArtifactPath(repoRoot, taskId, String(options.artifactPath || ''))
    );
    const stages = isRecord(existingArtifact?.stages) ? { ...existingArtifact.stages } : {};
    stages[getRulePackStageKey(stage)] = stageArtifact;

    return {
        timestamp_utc: stageArtifact.timestamp_utc,
        event_source: 'load-rule-pack',
        task_id: taskId,
        status: stageArtifact.status,
        outcome: stageArtifact.outcome,
        latest_stage: stage,
        stages
    };
}
