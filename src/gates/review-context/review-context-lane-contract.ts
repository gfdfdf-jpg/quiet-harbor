import { hasSameBoundPath } from '../../core/paths';
import { isPlainRecord } from '../../core/records';
import { normalizePath } from '../shared/helpers';
import { normalizeOptionalHash, normalizeOptionalString } from './review-context-contract-values';
import type { ReviewContextLaneBinding } from './review-context-lane';
import { resolveCatalogReviewSkillBinding } from './review-context-skill-binding';

function builtInReviewSkillMatches(
    actual: Record<string, unknown> | null,
    expected: ReturnType<typeof resolveCatalogReviewSkillBinding>
): boolean {
    const matchesPath = (left: unknown, right: string): left is string =>
        typeof left === 'string' && hasSameBoundPath(left, right);
    if (!actual || !matchesPath(actual.skill_path, expected.skill_path)
        || !matchesPath(actual.skill_directory_path, expected.skill_directory_path)) {
        return false;
    }
    const comparable = { ...expected, skill_path: actual.skill_path, skill_directory_path: actual.skill_directory_path };
    const expectedReferences = expected.reference_binding;
    if (expectedReferences) {
        const saved = actual.reference_binding;
        if (!isPlainRecord(saved) || !matchesPath(saved.metadata_path, expectedReferences.metadata_path)
            || !matchesPath(saved.reference_root_path, expectedReferences.reference_root_path)
            || !Array.isArray(saved.required_references)
            || saved.required_references.length !== expectedReferences.required_references.length) {
            return false;
        }
        const references: typeof expectedReferences.required_references = [];
        for (const [index, reference] of expectedReferences.required_references.entries()) {
            const storedReference: unknown = saved.required_references[index];
            if (!isPlainRecord(storedReference) || !matchesPath(storedReference.reference_path, reference.reference_path)) {
                return false;
            }
            references.push({ ...reference, reference_path: storedReference.reference_path });
        }
        comparable.reference_binding = {
            ...expectedReferences,
            metadata_path: saved.metadata_path,
            reference_root_path: saved.reference_root_path,
            required_references: references
        };
    }
    // Paths are substituted only for this comparison; all non-path fields, order, and hashes still match byte-for-byte JSON.
    return JSON.stringify(actual) === JSON.stringify(comparable);
}

/** Binds the recorded lane and its selected skill to the immutable effective review snapshot and the current catalog. */
export function getReviewLaneContractViolations(options: {
    contextPath: string;
    reviewContext: Record<string, unknown>;
    expectedReviewType: string;
    expectedLaneBinding: ReviewContextLaneBinding;
    repoRoot?: string | null;
}): string[] {
    const { reviewContext, expectedReviewType, expectedLaneBinding } = options;
    const violations: string[] = [];
    const normalizedContextPath = normalizePath(options.contextPath);
    const laneLabel = expectedLaneBinding.built_in ? 'built-in' : 'custom';
    if (!expectedLaneBinding.built_in
        && JSON.stringify(reviewContext.review_lane) !== JSON.stringify(expectedLaneBinding)) {
        violations.push(
            `Review context '${normalizedContextPath}' custom review_lane binding does not match ` +
            `the immutable effective review snapshot for '${expectedReviewType}'.`
        );
    }
    const ruleContext = isPlainRecord(reviewContext.rule_context) ? reviewContext.rule_context : null;
    const reviewerHandoff = isPlainRecord(reviewContext.reviewer_handoff)
        ? reviewContext.reviewer_handoff
        : null;
    const rolePrompt = isPlainRecord(reviewerHandoff?.role_prompt)
        ? reviewerHandoff.role_prompt
        : null;
    const ruleSelectedSkill = isPlainRecord(ruleContext?.selected_skill)
        ? ruleContext.selected_skill
        : null;
    const roleSelectedSkill = isPlainRecord(rolePrompt?.selected_skill)
        ? rolePrompt.selected_skill
        : null;
    const selectedSkillId = normalizeOptionalString(ruleSelectedSkill?.skill_id);
    if (!selectedSkillId || !expectedLaneBinding.skill_ids.includes(selectedSkillId)) {
        violations.push(
            `Review context '${normalizedContextPath}' ${laneLabel} selected_skill is not bound to ` +
            `immutable lane skill_ids for '${expectedReviewType}'.`
        );
    }
    if (JSON.stringify(ruleSelectedSkill) !== JSON.stringify(roleSelectedSkill)) {
        violations.push(
            `Review context '${normalizedContextPath}' ${laneLabel} selected_skill differs between ` +
            `rule_context and reviewer_handoff.role_prompt.`
        );
    }
    if (JSON.stringify(ruleSelectedSkill?.candidate_skill_ids) !== JSON.stringify(expectedLaneBinding.skill_ids)) {
        violations.push(
            `Review context '${normalizedContextPath}' ${laneLabel} selected_skill candidates do not match ` +
            `immutable lane skill_ids for '${expectedReviewType}'.`
        );
    }
    if (ruleSelectedSkill?.skill_entrypoint_exists !== true
        || !normalizeOptionalHash(ruleSelectedSkill?.skill_sha256)) {
        violations.push(
            `Review context '${normalizedContextPath}' ${laneLabel} selected_skill artifact is missing ` +
            `an authenticated entrypoint hash for '${expectedReviewType}'.`
        );
    }
    if (!options.repoRoot) {
        violations.push(
            `Review context '${normalizedContextPath}' ${laneLabel} selected_skill cannot be authenticated ` +
            `without the current repo root for '${expectedReviewType}'.`
        );
        return violations;
    }
    try {
        const expectedSelectedSkill = resolveCatalogReviewSkillBinding(
            expectedLaneBinding.skill_ids,
            options.repoRoot,
            expectedLaneBinding
        );
        if (JSON.stringify(ruleSelectedSkill) !== JSON.stringify(expectedSelectedSkill)
            && !(expectedLaneBinding.built_in === true && builtInReviewSkillMatches(ruleSelectedSkill, expectedSelectedSkill))) {
            violations.push(
                `Review context '${normalizedContextPath}' ${laneLabel} selected_skill path or content hash does not match ` +
                `the current catalog skill entrypoint for '${expectedReviewType}'.`
            );
        }
    } catch (error) {
        violations.push(
            `Review context '${normalizedContextPath}' ${laneLabel} selected_skill cannot be authenticated ` +
            `for '${expectedReviewType}': ${String(error)}`
        );
    }
    return violations;
}
