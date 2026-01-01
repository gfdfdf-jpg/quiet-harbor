import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';

import {
    type OptionalSkillSelectionArtifact,
    type OptionalSkillSelectionArtifactData,
    type OptionalSkillSelectionPolicyMode,
    type OptionalSkillSelectionTimelineEvidence,
    isPostDiffOptionalSkillSelection,
    isMandatoryOptionalSkillSelectionPolicyMode,
    normalizeOptionalSkillSelectionPolicyMode,
    resolvePortableRepoPath,
    toPortableBundlePath,
    toTimestampMs
} from './types';

import {
    readOptionalSkillSelectionTimelineEvidence,
    buildCurrentCycleOptionalSkillActivationIndex,
    buildMandatoryCurrentCycleOptionalSkillActivationIndex,
    buildFreshCurrentCycleOptionalSkillActivationPointIndex,
    getCurrentImplementationStartPoint,
    didActivationOccurAfterImplementationStart,
    getCurrentCycleOptionalSkillReferenceLoads
} from './timeline-evidence';

import {
    loadSkillsHeadlines
} from './headlines-cache';

import {
    readOptionalSkillSelectionPolicyConfig,
    isOptionalSkillSelectionPolicyConfigured
} from './config';

import {
    getOptionalSkillSelectionArtifactPath,
    readOptionalSkillSelectionArtifact
} from './artifact-reader';

import {
    type OptionalSkillSelectionBindingExpectations,
    getSelectedSkills,
    pushArtifactBindingViolations,
    pushArtifactContractViolations,
    pushArtifactDecisionViolations,
    pushMandatorySelectionViolations,
    pushPolicyOffViolations
} from './artifact-payload-validation';

import {
    type OptionalSkillHeadlinesSurface,
    pushHeadlinesBindingViolations,
    pushRecommendedPackViolations,
    pushSelectedSkillViolations,
    readOptionalSkillInventory
} from './artifact-inventory-validation';

import { buildVisibleSummaryLine } from './artifact-builder';

export function isPathWithinResolvedRoot(rootPath: string, candidatePath: string): boolean {
    const resolvedRootPath = path.resolve(rootPath);
    const resolvedCandidatePath = path.resolve(candidatePath);
    const relativePath = path.relative(resolvedRootPath, resolvedCandidatePath);
    return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

export function collectOptionalSkillReferenceLoadViolations(
    bundleRoot: string,
    taskId: string,
    policyMode: OptionalSkillSelectionPolicyMode,
    payload: OptionalSkillSelectionArtifact,
    taskEventsPath?: string | null,
    timelineEvidence?: OptionalSkillSelectionTimelineEvidence | null
): string[] {
    const resolvedTimelineEvidence = timelineEvidence || readOptionalSkillSelectionTimelineEvidence(bundleRoot, taskId, taskEventsPath);
    if (!resolvedTimelineEvidence.exists || resolvedTimelineEvidence.invalidJson) {
        return [];
    }

    const allowedPaths = new Set(
        Array.isArray(payload.selected_installed_skills)
            ? payload.selected_installed_skills
                .map((entry) => resolvePortableRepoPath(bundleRoot, String(entry.allowed_skill_path || '').trim()))
                .filter(Boolean)
            : []
    );
    const allowedRoots = new Set(
        Array.isArray(payload.selected_installed_skills)
            ? payload.selected_installed_skills
                .map((entry) => resolvePortableRepoPath(bundleRoot, String(entry.allowed_skill_path || '').trim()))
                .filter(Boolean)
                .map((resolvedPath) => path.dirname(resolvedPath))
            : []
    );
    const selectedSkillIds = new Set(
        Array.isArray(payload.selected_installed_skills)
            ? payload.selected_installed_skills
                .map((entry) => String(entry.id || '').trim())
                .filter(Boolean)
            : []
    );
    const activationIndex = isMandatoryOptionalSkillSelectionPolicyMode(policyMode)
        ? buildMandatoryCurrentCycleOptionalSkillActivationIndex(payload, resolvedTimelineEvidence)
        : buildCurrentCycleOptionalSkillActivationIndex(payload, resolvedTimelineEvidence);
    const violations: string[] = [];
    for (const referenceLoad of getCurrentCycleOptionalSkillReferenceLoads(payload, resolvedTimelineEvidence)) {
        if (policyMode === 'off') {
            violations.push(
                `Optional skill reference '${referenceLoad.referencePath}' was loaded while policy mode is 'off'.`
            );
            continue;
        }
        const isAuthorized = allowedPaths.has(referenceLoad.resolvedReferencePath)
            || [...allowedRoots].some((allowedRoot) => isPathWithinResolvedRoot(allowedRoot, referenceLoad.resolvedReferencePath));
        if (!isAuthorized) {
            violations.push(
                `Optional skill reference '${referenceLoad.referencePath}' is not authorized by the current optional skill selection artifact.`
            );
            continue;
        }
        const activatedSkillId = String(referenceLoad.skillId || '').trim();
        const activationTimestampMs = activationIndex.get(activatedSkillId);
        if (!activatedSkillId || !selectedSkillIds.has(activatedSkillId) || activationTimestampMs === undefined) {
            violations.push(
                `Optional skill reference '${referenceLoad.referencePath}' was loaded before the selected optional skill was activated for the current task cycle.`
            );
            continue;
        }
        const referenceTimestampMs = toTimestampMs(referenceLoad.timestampUtc);
        if (referenceTimestampMs === null || referenceTimestampMs < activationTimestampMs) {
            violations.push(
                `Optional skill reference '${referenceLoad.referencePath}' was loaded before optional skill activation completed for the current task cycle.`
            );
            continue;
        }
    }

    return violations;
}

interface OptionalSkillSelectionArtifactValidationOptions extends OptionalSkillSelectionBindingExpectations {
    requireMaterializedArtifact?: boolean;
    expectedPolicyMode?: OptionalSkillSelectionPolicyMode | null;
    enforceMandatorySelection?: boolean;
    validateAgainstCurrentHeadlines?: boolean;
    validateAgainstCurrentInventory?: boolean;
    loadedHeadlinesCache?: OptionalSkillHeadlinesSurface | null;
}

function pushArtifactLocationViolations(
    violations: string[],
    bundleRoot: string,
    artifact: OptionalSkillSelectionArtifactData,
    requireMaterializedArtifact: boolean
): void {
    const expectedArtifactPath = getOptionalSkillSelectionArtifactPath(bundleRoot, artifact.payload.task_id);
    if (requireMaterializedArtifact && !pathExists(artifact.artifactPath)) {
        violations.push(
            `Optional skill selection artifact is missing for current task cycle: ${toPortableBundlePath(bundleRoot, artifact.artifactPath)}`
        );
    }
    if (path.resolve(artifact.artifactPath) !== path.resolve(expectedArtifactPath)) {
        violations.push(
            `Optional skill selection artifact path must match the canonical location '${toPortableBundlePath(bundleRoot, expectedArtifactPath)}'.`
        );
    }
}

export function getOptionalSkillSelectionArtifactViolations(
    bundleRoot: string,
    artifact: OptionalSkillSelectionArtifactData,
    options: OptionalSkillSelectionArtifactValidationOptions = {}
): string[] {
    const violations: string[] = [];
    const { payload } = artifact;
    const policyMode = normalizeOptionalSkillSelectionPolicyMode(String(payload.policy_mode || '').trim());
    const validateAgainstCurrentHeadlines = options.validateAgainstCurrentHeadlines !== false;
    const validateAgainstCurrentInventory = options.validateAgainstCurrentInventory !== false;

    pushArtifactLocationViolations(violations, bundleRoot, artifact, options.requireMaterializedArtifact === true);
    pushArtifactContractViolations(violations, payload, options.expectedPolicyMode);

    const loadedHeadlines = validateAgainstCurrentHeadlines || validateAgainstCurrentInventory
        ? options.loadedHeadlinesCache || artifact.loadedHeadlinesCache || loadSkillsHeadlines(bundleRoot, policyMode)
        : null;
    const inventory = validateAgainstCurrentInventory
        ? readOptionalSkillInventory(bundleRoot, policyMode, loadedHeadlines)
        : null;
    if (loadedHeadlines && validateAgainstCurrentHeadlines) {
        pushHeadlinesBindingViolations(violations, bundleRoot, payload, loadedHeadlines);
    }
    pushArtifactBindingViolations(violations, payload, options);

    if (policyMode === 'off') {
        pushPolicyOffViolations(violations, payload);
        return violations;
    }
    pushArtifactDecisionViolations(violations, payload);
    if (options.enforceMandatorySelection === true && policyMode === 'mandatory') {
        pushMandatorySelectionViolations(violations, payload);
    }
    if (inventory) {
        pushRecommendedPackViolations(violations, payload, inventory);
    }
    pushSelectedSkillViolations(violations, bundleRoot, payload, inventory);
    return violations;
}

function collectMandatoryActivationViolations(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): string[] {
    if (timelineEvidence.invalidJson) {
        return ['Mandatory optional skill selection requires readable current task timeline evidence before implementation.'];
    }
    const activationPointIndex = buildFreshCurrentCycleOptionalSkillActivationPointIndex(payload, timelineEvidence);
    const implementationStart = getCurrentImplementationStartPoint(payload, timelineEvidence);
    const selectedSkillIds = getSelectedSkills(payload)
        .map((entry) => String(entry.id || '').trim())
        .filter(Boolean);
    const missingSkillIds = selectedSkillIds.filter((skillId) => !activationPointIndex.has(skillId));
    const lateSkillIds = implementationStart
        ? selectedSkillIds.filter((skillId) => {
            const activation = activationPointIndex.get(skillId);
            return activation ? didActivationOccurAfterImplementationStart(activation, implementationStart) : false;
        })
        : [];
    const violations: string[] = [];
    if (missingSkillIds.length > 0) {
        violations.push(
            `Mandatory optional skill selection requires current-cycle activation evidence for selected optional skill(s): ${missingSkillIds.join(', ')}.`
        );
    }
    if (lateSkillIds.length > 0) {
        violations.push(
            `Mandatory optional skill selection requires selected optional skill activation before implementation starts; activation was recorded too late for selected optional skill(s): ${lateSkillIds.join(', ')}.`
        );
    }
    return violations;
}

export function getOptionalSkillSelectionGateViolations(
    bundleRoot: string,
    taskId: string,
    options: {
        expectedPreflightPath?: string | null;
        expectedPreflightSha256?: string | null;
        expectedTaskTextSha256?: string | null;
        taskEventsPath?: string | null;
        timelineEvidence?: OptionalSkillSelectionTimelineEvidence | null;
        loadedHeadlinesCache?: OptionalSkillSelectionArtifactData['loadedHeadlinesCache'];
    } = {}
): string[] {
    if (!isOptionalSkillSelectionPolicyConfigured(bundleRoot)) {
        return [];
    }
    const policyConfig = readOptionalSkillSelectionPolicyConfig(bundleRoot);
    const requireMaterializedArtifact = isMandatoryOptionalSkillSelectionPolicyMode(policyConfig.mode);
    const artifact = readOptionalSkillSelectionArtifact(bundleRoot, taskId);
    if (!artifact) {
        if (!requireMaterializedArtifact) {
            return [];
        }
        const expectedArtifactPath = getOptionalSkillSelectionArtifactPath(bundleRoot, taskId);
        return [
            `Optional skill selection artifact is missing for current task cycle: ${toPortableBundlePath(bundleRoot, expectedArtifactPath)}`
        ];
    }
    const validationOptions: Parameters<typeof getOptionalSkillSelectionArtifactViolations>[2] = {
        requireMaterializedArtifact,
        expectedPreflightPath: options.expectedPreflightPath || null,
        expectedPreflightSha256: options.expectedPreflightSha256 || null,
        expectedPolicyMode: policyConfig.mode,
        enforceMandatorySelection: true,
        loadedHeadlinesCache: options.loadedHeadlinesCache || null
    };
    if (Object.prototype.hasOwnProperty.call(options, 'expectedTaskTextSha256')) {
        validationOptions.expectedTaskTextSha256 = options.expectedTaskTextSha256 ?? null;
    }
    const artifactViolations = getOptionalSkillSelectionArtifactViolations(bundleRoot, artifact, validationOptions);
    if (artifactViolations.length > 0 && requireMaterializedArtifact) {
        return artifactViolations;
    }

    const fallbackAsIsReason = policyConfig.mode === 'off'
        ? 'policy_off'
        : artifact.payload.as_is_reason || 'generic_context_sufficient';
    const enforcementPayload: OptionalSkillSelectionArtifact = artifactViolations.length === 0
        ? artifact.payload
        : {
            ...artifact.payload,
            policy_mode: policyConfig.mode,
            decision: 'as_is',
            selected_installed_skills: [],
            recommended_missing_packs: [],
            as_is_reason: fallbackAsIsReason,
            visible_summary_line: buildVisibleSummaryLine({
                decision: 'as_is',
                selectedInstalledSkills: [],
                recommendedMissingPacks: [],
                asIsReason: fallbackAsIsReason
            })
        };
    const timelineEvidence = options.timelineEvidence
        || readOptionalSkillSelectionTimelineEvidence(bundleRoot, taskId, options.taskEventsPath || null);
    const mandatoryActivationViolations =
        isMandatoryOptionalSkillSelectionPolicyMode(policyConfig.mode) && !isPostDiffOptionalSkillSelection(enforcementPayload)
            ? collectMandatoryActivationViolations(enforcementPayload, timelineEvidence)
            : [];

    return [
        ...mandatoryActivationViolations,
        ...collectOptionalSkillReferenceLoadViolations(
            bundleRoot,
            taskId,
            policyConfig.mode,
            enforcementPayload,
            options.taskEventsPath || null,
            timelineEvidence
        )
    ];
}
