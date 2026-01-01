import { REVIEW_CAPABILITY_KEYS } from '../core/review-capabilities';
import { REVIEW_REMEDIATION_REVIEW_TYPE_ID_PATTERN } from '../policy/review-remediation-mode-policy';

const REVIEW_POLICY_VALUE = {
    description: 'Catalog review state: true = required, false = disabled, "auto" = optional and trigger-based.',
    oneOf: [
        { const: true, description: 'Required whenever the capability is enabled; built-in safety floors still apply.' },
        { const: false, description: 'Disabled by profile unless a mandatory built-in safety floor applies.' },
        { type: 'string', enum: ['auto'], description: 'Optional lane selected only by deterministic triggers.' }
    ]
} as const;

const REVIEW_FINDING_POLICY_ACTION = {
    type: 'string',
    enum: ['fix_now', 'create_follow_up', 'ignore'],
    description: 'Disposition action for a system-validated reviewer finding.'
} as const;

function reviewFindingPolicyPresetVariant(
    policyId: string,
    findings: { critical: string; high: string; medium: string; low: string },
    residualRisk: string
): Record<string, unknown> {
    return {
        type: 'object',
        properties: {
            policy_id: { const: policyId },
            findings: {
                type: 'object',
                properties: {
                    critical: { const: findings.critical },
                    high: { const: findings.high },
                    medium: { const: findings.medium },
                    low: { const: findings.low }
                },
                required: ['critical', 'high', 'medium', 'low']
            },
            residual_risk: { const: residualRisk }
        },
        required: ['policy_id', 'findings', 'residual_risk']
    };
}

const REVIEW_FINDING_POLICY_SCHEMA: Record<string, unknown> = Object.freeze({
    type: 'object',
    description: 'Profile-owned finding disposition policy. Missing legacy fields resolve fail-closed to strict at runtime.',
    properties: {
        schema_version: { type: 'integer', const: 1 },
        policy_id: {
            type: 'string',
            enum: ['soft', 'balanced', 'strict', 'custom'],
            description: 'Named built-in policy or custom policy marker.'
        },
        findings: {
            type: 'object',
            properties: {
                critical: { type: 'string', enum: ['fix_now'], description: 'Immutable critical safety floor.' },
                high: REVIEW_FINDING_POLICY_ACTION,
                medium: REVIEW_FINDING_POLICY_ACTION,
                low: REVIEW_FINDING_POLICY_ACTION
            },
            required: ['critical', 'high', 'medium', 'low'],
            additionalProperties: false
        },
        fix_all_on_blocking: { type: 'boolean' },
        try_follow_up_delta: { type: 'boolean' },
        residual_risk: REVIEW_FINDING_POLICY_ACTION
    },
    required: ['schema_version', 'policy_id', 'findings', 'residual_risk'],
    anyOf: [
        reviewFindingPolicyPresetVariant('soft', {
            critical: 'fix_now',
            high: 'create_follow_up',
            medium: 'ignore',
            low: 'ignore'
        }, 'ignore'),
        reviewFindingPolicyPresetVariant('balanced', {
            critical: 'fix_now',
            high: 'fix_now',
            medium: 'fix_now',
            low: 'create_follow_up'
        }, 'create_follow_up'),
        reviewFindingPolicyPresetVariant('strict', {
            critical: 'fix_now',
            high: 'fix_now',
            medium: 'fix_now',
            low: 'fix_now'
        }, 'fix_now'),
        {
            type: 'object',
            properties: {
                policy_id: { const: 'custom' }
            },
            required: ['policy_id']
        }
    ],
    additionalProperties: false
});

function reviewRemediationModePolicySchemaVariant(
    schemaVersion: 1 | 2,
    eligibleReviewTypes: readonly string[],
    minEligibleReviewTypes: number
): Record<string, unknown> {
    return {
        type: 'object',
        properties: {
            schema_version: { type: 'integer', const: schemaVersion },
            policy_id: { type: 'string', const: 'conservative_review_remediation_mode_v1' },
            initial_review_mode: { type: 'string', const: 'FULL' },
            delta_eligible_review_types: {
                type: 'array',
                minItems: minEligibleReviewTypes,
                uniqueItems: true,
                items: schemaVersion === 1
                    ? { type: 'string', enum: [...eligibleReviewTypes] }
                    : { type: 'string', pattern: REVIEW_REMEDIATION_REVIEW_TYPE_ID_PATTERN }
            },
            force_full_categories: {
                type: 'array',
                minItems: 3,
                maxItems: 3,
                uniqueItems: true,
                items: { type: 'string', enum: ['ambiguous', 'generated_churn', 'global'] }
            },
            max_delta_changed_files: { type: 'integer', minimum: 1, maximum: 5 },
            max_delta_changed_lines: { type: 'integer', minimum: 1, maximum: 400 },
            max_consecutive_delta_reviews: { type: 'integer', minimum: 1, maximum: 3 }
        },
        required: [
            'schema_version',
            'policy_id',
            'initial_review_mode',
            'delta_eligible_review_types',
            'force_full_categories',
            'max_delta_changed_files',
            'max_delta_changed_lines',
            'max_consecutive_delta_reviews'
        ],
        additionalProperties: false
    };
}

const REVIEW_REMEDIATION_MODE_POLICY_SCHEMA: Record<string, unknown> = Object.freeze({
    description: 'Explicit conservative FULL/DELTA remediation policy. A missing policy preserves legacy FULL-only behavior.',
    oneOf: [
        reviewRemediationModePolicySchemaVariant(1, ['code', 'refactor', 'test'], 1),
        reviewRemediationModePolicySchemaVariant(2, [...REVIEW_CAPABILITY_KEYS].sort(), 0)
    ]
});

const PROFILE_ENTRY_SCHEMA: Record<string, unknown> = Object.freeze({
    type: 'object',
    description: 'A single workspace profile defining policy overlays.',
    properties: {
        description: { type: 'string', minLength: 1, description: 'Human-readable profile description.' },
        depth: { type: 'integer', minimum: 1, maximum: 3, description: 'Default task depth (1–3).' },
        task_decomposition: {
            type: 'object',
            description: 'Whether the task-start workflow asks for guarded decomposition before implementation.',
            properties: {
                enabled: { type: 'boolean' }
            },
            required: ['enabled'],
            additionalProperties: false
        },
        review_policy: {
            type: 'object',
            description: 'Catalog review states keyed by canonical review id. Unknown ids are rejected against review-catalog.json by profile validation.',
            properties: {
                code:     REVIEW_POLICY_VALUE,
                db:       REVIEW_POLICY_VALUE,
                security: REVIEW_POLICY_VALUE,
                refactor: REVIEW_POLICY_VALUE
            },
            additionalProperties: REVIEW_POLICY_VALUE
        },
        review_finding_policy: REVIEW_FINDING_POLICY_SCHEMA,
        review_remediation_mode_policy: REVIEW_REMEDIATION_MODE_POLICY_SCHEMA,
        review_follow_up_policy: {
            type: 'object',
            description: 'Deferred finding task materialization and child-profile policy.',
            properties: {
                schema_version: { type: 'integer', const: 1 },
                materialization_mode: { type: 'string', enum: ['per_finding', 'grouped_by_parent'] },
                task_profile: {
                    type: 'object',
                    oneOf: [
                        {
                            type: 'object',
                            properties: {
                                mode: { enum: ['one_level_lighter', 'by_severity'] },
                                fixed_profile: { type: 'null' }
                            },
                            required: ['mode', 'fixed_profile'],
                            additionalProperties: false
                        },
                        {
                            type: 'object',
                            properties: {
                                mode: { const: 'inherit_parent' },
                                fixed_profile: { type: 'null' }
                            },
                            required: ['mode', 'fixed_profile'],
                            additionalProperties: false
                        },
                        {
                            type: 'object',
                            properties: {
                                mode: { const: 'fixed_profile' },
                                fixed_profile: { type: 'string', minLength: 1, maxLength: 64 }
                            },
                            required: ['mode', 'fixed_profile'],
                            additionalProperties: false
                        }
                    ]
                }
            },
            required: ['schema_version', 'materialization_mode'],
            additionalProperties: false
        },
        review_dependency_graph: {
            type: 'object',
            description: 'Optional per-profile review dependency DAG. Every active catalog lane must appear once in preparation_order.',
            properties: {
                preparation_order: {
                    type: 'array',
                    maxItems: 64,
                    uniqueItems: true,
                    items: { type: 'string', pattern: '^(?!full-suite-validation$)[a-z][a-z0-9-]*$' }
                },
                dependencies: {
                    type: 'object',
                    maxProperties: 64,
                    propertyNames: { pattern: '^(?!full-suite-validation$)[a-z][a-z0-9-]*$' },
                    additionalProperties: {
                        type: 'array',
                        maxItems: 64,
                        uniqueItems: true,
                        items: { type: 'string', pattern: '^(?!full-suite-validation$)[a-z][a-z0-9-]*$' }
                    }
                }
            },
            required: ['preparation_order', 'dependencies'],
            additionalProperties: false
        },
        token_economy: {
            type: 'object',
            description: 'Token economy overrides.',
            properties: {
                enabled:                 { type: 'boolean' },
                strip_examples:          { type: 'boolean' },
                strip_code_blocks:       { type: 'boolean' },
                scoped_diffs:            { type: 'boolean' },
                compact_reviewer_output: { type: 'boolean' }
            },
            additionalProperties: false
        },
        skills: {
            type: 'object',
            description: 'Skill behaviour overrides.',
            properties: {
                auto_suggest: { type: 'boolean', description: 'Whether to auto-suggest skill packs for this profile.' }
            },
            additionalProperties: false
        }
    },
    required: ['description', 'depth', 'review_policy', 'token_economy', 'skills'],
    additionalProperties: false
});

export const profilesSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/profiles.schema.json',
    title: 'Workspace Profiles',
    description: 'Built-in and user-defined workspace profiles with an active-profile pointer.',
    type: 'object',
    properties: {
        version:          { type: 'integer', minimum: 1, description: 'Schema version.' },
        active_profile:   { type: 'string', minLength: 1, description: 'Name of the currently active profile.' },
        built_in_profiles: {
            type: 'object',
            description: 'Default built-in profiles shipped with the orchestrator. Protected from deletion by CLI commands.',
            additionalProperties: PROFILE_ENTRY_SCHEMA,
            minProperties: 1
        },
        user_profiles: {
            type: 'object',
            description: 'User-defined custom profiles.',
            additionalProperties: PROFILE_ENTRY_SCHEMA
        }
    },
    required: ['version', 'active_profile', 'built_in_profiles', 'user_profiles'],
    additionalProperties: false
});
