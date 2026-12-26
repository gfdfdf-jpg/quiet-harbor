import { REVIEW_CONTRACTS } from './required-reviews-check-contracts';

export const REVIEW_AUTHORSHIP_ATTESTATION_PROMPT = [
    'Answer true only if this review output and receipt came from a real delegated subagent.',
    'Answer false if the reviewer was not launched, the main agent authored/substituted/fabricated the review output or receipt, or authorship is uncertain.',
    'False is allowed and protects the user; true after self-authored or fabricated review evidence is a critical workflow violation.',
    'Answer only booleans keyed by required review type; do not include explanations or unknown review types.'
] as const;

export interface ReviewAuthorshipAttestation {
    schema_version: 1;
    status: 'NOT_REQUIRED' | 'MISSING' | 'PASSED' | 'FAILED';
    required_review_types: string[];
    attested_review_types: string[];
    attestations: Record<string, boolean>;
    false_review_types: string[];
    missing_review_types: string[];
    unknown_review_types: string[];
    non_boolean_review_types: string[];
    violations: string[];
    honesty_prompt: readonly string[];
    visible_summary_line: string;
}

export function getRequiredReviewTypesForAuthorshipAttestation(
    requiredReviews: Record<string, boolean>,
    reviewContracts: readonly (readonly [string, string])[] = REVIEW_CONTRACTS
): string[] {
    return reviewContracts
        .map(([reviewType]) => reviewType)
        .filter((reviewType) => requiredReviews[reviewType] === true);
}

function parseReviewAuthorshipAttestationJson(
    value: unknown,
    violations: string[]
): Record<string, unknown> | null {
    if (value == null || (typeof value === 'string' && !value.trim())) {
        return null;
    }
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            violations.push('Review authorship attestation JSON is invalid; provide an object like {"code":true}.');
            return {};
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        violations.push('Review authorship attestation must be a strict JSON object keyed by required review type.');
        return {};
    }
    return parsed as Record<string, unknown>;
}

function classifyAuthorshipAnswers(answers: Record<string, unknown>, requiredTypes: string[]) {
    const attestations: Record<string, boolean> = {};
    const unknownTypes: string[] = [];
    const nonBooleanTypes: string[] = [];
    for (const [rawReviewType, rawAttestation] of Object.entries(answers)) {
        const reviewType = rawReviewType.trim().toLowerCase();
        if (!requiredTypes.includes(reviewType)) {
            unknownTypes.push(rawReviewType);
        } else if (typeof rawAttestation !== 'boolean') {
            nonBooleanTypes.push(reviewType);
        } else {
            attestations[reviewType] = rawAttestation;
        }
    }
    return {
        attestations,
        unknownTypes: unknownTypes.sort(),
        nonBooleanTypes: nonBooleanTypes.sort(),
        missingTypes: requiredTypes.filter((reviewType) => !(reviewType in attestations)),
        falseTypes: requiredTypes.filter((reviewType) => attestations[reviewType] === false)
    };
}

export function buildReviewAuthorshipAttestation(
    requiredReviews: Record<string, boolean>,
    value: unknown
): ReviewAuthorshipAttestation {
    const requiredTypes = getRequiredReviewTypesForAuthorshipAttestation(requiredReviews);
    const base = {
        schema_version: 1 as const,
        required_review_types: requiredTypes,
        honesty_prompt: REVIEW_AUTHORSHIP_ATTESTATION_PROMPT
    };
    if (requiredTypes.length === 0) {
        return {
            ...base,
            status: 'NOT_REQUIRED',
            attested_review_types: [],
            attestations: {},
            false_review_types: [],
            missing_review_types: [],
            unknown_review_types: [],
            non_boolean_review_types: [],
            violations: [],
            visible_summary_line: 'Review authorship attestation: not required.'
        };
    }

    const violations: string[] = [];
    const parsed = parseReviewAuthorshipAttestationJson(value, violations);
    if (parsed == null) {
        violations.push(
            `Review authorship attestation is missing for required review types: ${requiredTypes.join(', ')}.`
        );
        return {
            ...base,
            status: 'MISSING',
            attested_review_types: [],
            attestations: {},
            false_review_types: [],
            missing_review_types: requiredTypes,
            unknown_review_types: [],
            non_boolean_review_types: [],
            violations,
            visible_summary_line:
                `Review authorship attestation: missing for required review types ${requiredTypes.join(', ')}.`
        };
    }

    const { attestations, unknownTypes, nonBooleanTypes, missingTypes, falseTypes } = classifyAuthorshipAnswers(parsed, requiredTypes);
    if (unknownTypes.length > 0) {
        violations.push(`Review authorship attestation contains unknown review types: ${unknownTypes.join(', ')}.`);
    }
    if (nonBooleanTypes.length > 0) {
        violations.push(`Review authorship attestation values must be booleans for: ${nonBooleanTypes.join(', ')}.`);
    }
    if (missingTypes.length > 0) {
        violations.push(`Review authorship attestation is missing required review types: ${missingTypes.join(', ')}.`);
    }
    if (falseTypes.length > 0) {
        violations.push(
            `Review authorship attestation is false for mandatory review types: ${falseTypes.join(', ')}. ` +
            'Fresh delegated reviewer output/receipt is not honestly attested for those lanes.'
        );
    }

    const status = violations.length > 0 ? 'FAILED' : 'PASSED';
    return {
        ...base,
        status,
        attested_review_types: Object.keys(attestations).sort(),
        attestations,
        false_review_types: falseTypes,
        missing_review_types: missingTypes,
        unknown_review_types: unknownTypes,
        non_boolean_review_types: nonBooleanTypes,
        violations,
        visible_summary_line: status === 'PASSED'
            ? `Review authorship attestation: passed for ${requiredTypes.join(', ')}.`
            : `Review authorship attestation: failed for ${requiredTypes.join(', ')}.`
    };
}
