import { fileSha256, normalizePath, resolvePathInsideRepo, stringSha256 } from '../shared/helpers';
import { normalizeDomainScopeFingerprints, supportingDocuments } from '../scope/domain-scope-fingerprints';
import { validatePreflightForReview } from '../required-reviews/required-reviews-check';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../task-mode';
import { readExistingRulePackArtifact } from './rule-pack-artifact-store';
import { isRecord, normalizeRequiredReviewRecord } from './rule-pack-records';
import { getLegacyPostPreflightRulePackFiles, getRulePackRequiredFilesFromPreflight } from './rule-pack-selection';

function stripVolatilePreflightFields(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(stripVolatilePreflightFields);
    }
    if (!isRecord(value)) {
        return value;
    }

    const sanitizedEntries = Object.entries(value)
        .filter(([key]) => key !== 'timestamp_utc')
        .sort(([left], [right]) => left.localeCompare(right))
        .map(function ([key, nestedValue]) {
            return [key, stripVolatilePreflightFields(nestedValue)] as const;
        });

    return Object.fromEntries(sanitizedEntries);
}

function buildChangedFileContentBindingSha256(repoRoot: string, changedFiles: unknown): string | null {
    const normalizedChangedFiles = Array.isArray(changedFiles)
        ? [...new Set(changedFiles.map(function (entry) {
            return normalizePath(String(entry || '').trim());
        }).filter(Boolean))].sort()
        : [];

    return stringSha256(JSON.stringify(normalizedChangedFiles.map(function (changedFile) {
        const resolvedPath = resolvePathInsideRepo(changedFile, repoRoot, { allowMissing: true });
        return {
            path: changedFile,
            sha256: resolvedPath ? fileSha256(resolvedPath) : null
        };
    })));
}

interface RulePackBindingInput {
    repoRoot: string;
    preflightPath: string | null;
    preflightPayload?: unknown;
    effectiveDepth: number | null;
    requiredRuleFiles: string[];
    requiredReviews: Record<string, boolean> | null;
}

// The preflight payload still binds the frozen docs. Only live ordinary docs
// alongside implementation can change at doc-impact without changing the rules.
function liveRuleInputs({ repoRoot, preflightPayload: payload }: RulePackBindingInput): unknown {
    if (!isRecord(payload) || !Array.isArray(payload.changed_files)) return [];
    if (!isRecord(payload.metrics)) return payload.changed_files;
    const docs = supportingDocuments(repoRoot, normalizeDomainScopeFingerprints(payload.metrics.domain_scope_fingerprints));
    return payload.changed_files.filter(file => !docs.includes(file));
}

function rulePackBindingPayload(options: RulePackBindingInput) {
    if (!options.preflightPath) {
        return null;
    }

    return {
        preflight_path: normalizePath(options.preflightPath),
        preflight_payload: stripVolatilePreflightFields(options.preflightPayload),
        changed_file_contents_sha256: buildChangedFileContentBindingSha256(
            options.repoRoot,
            liveRuleInputs(options)
        ),
        effective_depth: typeof options.effectiveDepth === 'number' ? options.effectiveDepth : null,
        required_rule_files: [...options.requiredRuleFiles].map(normalizePath).sort(),
        required_reviews: normalizeRequiredReviewRecord(options.requiredReviews)
    };
}

export function buildRulePackBindingSha256(options: RulePackBindingInput): string | null {
    const payload = rulePackBindingPayload(options);
    return payload && stringSha256(JSON.stringify(payload));
}

/** Both readers compare against one observation of the current files. Only depth one
 * omits entry rules that were mandatory in the legacy format. */
export function buildCompatibleRulePackBindings(options: RulePackBindingInput) {
    const payload = rulePackBindingPayload(options);
    const bindingSha256 = payload && stringSha256(JSON.stringify(payload));
    const compatibleBindingSha256s = bindingSha256 ? [bindingSha256] : [];
    if (payload && options.effectiveDepth === 1) {
        const files = getLegacyPostPreflightRulePackFiles(options.repoRoot, options.requiredReviews ?? {}, 1);
        const current = payload.required_rule_files;
        if (files.length !== current.length || files.some((file, i) => file !== current[i])) {
            const legacy = stringSha256(JSON.stringify({ ...payload, required_rule_files: files }));
            if (legacy) compatibleBindingSha256s.push(legacy);
        }
    }
    return { bindingSha256, compatibleBindingSha256s };
}

export function getStageRulePackBindingSha256(stageArtifact: Record<string, unknown>): string | null {
    const explicitBindingHash = String(stageArtifact.preflight_rule_pack_binding_sha256 || '').trim().toLowerCase();
    return explicitBindingHash || null;
}

export function readStoredPostPreflightStage(artifactPath: string): Record<string, unknown> | null {
    const stage: unknown = readExistingRulePackArtifact(artifactPath)?.stages?.post_preflight;
    return isRecord(stage) ? stage : null;
}

/** The current preflight as its gates accept it, with the depth that selects its rule files. */
export function readCurrentPreflight(repoRoot: string, taskId: string, preflightPath: string, taskModePath: string) {
    const validatedPreflight = validatePreflightForReview(preflightPath, taskId, taskModePath);
    const taskModeEvidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    const riskAwareDepth = validatedPreflight.preflight?.risk_aware_depth;
    const effectiveDepth: number | null = riskAwareDepth && typeof riskAwareDepth.effective_depth === 'number'
        ? riskAwareDepth.effective_depth
        : taskModeEvidence.effective_depth || null;
    return {
        validatedPreflight,
        effectiveDepth,
        violations: [...validatedPreflight.errors, ...getTaskModeEvidenceViolations(taskModeEvidence)]
    };
}

export function resolveCurrentPostPreflightRulePackBinding(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    taskModePath = ''
): {
    bindingSha256: string | null;
    preflightHash: string | null;
    compatibleBindingSha256s: string[];
    violations: string[];
} {
    const { validatedPreflight, effectiveDepth, violations } = readCurrentPreflight(repoRoot, taskId, preflightPath, taskModePath);
    const requiredRuleFiles = getRulePackRequiredFilesFromPreflight(
        repoRoot,
        validatedPreflight.required_reviews,
        effectiveDepth || 2
    );
    const bindings = buildCompatibleRulePackBindings({
        repoRoot,
        preflightPath: normalizePath(validatedPreflight.preflight_path),
        preflightPayload: validatedPreflight.preflight,
        effectiveDepth,
        requiredRuleFiles,
        requiredReviews: validatedPreflight.required_reviews
    });

    return {
        ...bindings,
        preflightHash: validatedPreflight.preflight_hash,
        violations
    };
}
