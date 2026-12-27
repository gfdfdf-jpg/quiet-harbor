/**
 * Portable JSON Schema definitions for all managed config files.
 *
 * Each schema is a plain object following the JSON Schema draft-07 spec.
 * Schemas can be serialized to `.json` for external tooling or used in-process
 * for programmatic validation via {@link validateAgainstSchema}.
 */

import { REVIEW_CAPABILITY_KEYS } from '../core/review-capabilities';
import { profilesSchema } from './profiles-schema';
import { workflowConfigSchema } from './workflow-config-schema';

export { OUT_OF_SCOPE_FAILURE_POLICIES, type OutOfScopeFailurePolicy } from '../core/full-suite-validation-config';
export { profilesSchema, workflowConfigSchema };

export const reviewCapabilitiesSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/review-capabilities.schema.json',
    title: 'Review Capabilities',
    description: 'Toggles for mandatory and optional review types.',
    type: 'object',
    properties: Object.fromEntries(
        REVIEW_CAPABILITY_KEYS.map((key) => [key, { type: 'boolean', description: `Enable ${key} review.` }])
    ),
    required: [...REVIEW_CAPABILITY_KEYS],
    additionalProperties: {
        type: 'boolean',
        description: 'Catalog-backed custom review lanes remain disabled until explicitly set true.'
    }
});

export const tokenEconomySchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/token-economy.schema.json',
    title: 'Token Economy',
    description: 'Reviewer-context compaction and token-saving settings.',
    type: 'object',
    properties: {
        enabled:                 { type: 'boolean', description: 'Enable token economy.' },
        enabled_depths:          { type: 'array', items: { type: 'integer', minimum: 0 }, description: 'Depths at which compaction is active.' },
        strip_examples:          { type: 'boolean', description: 'Strip examples from reviewer context.' },
        strip_code_blocks:       { type: 'boolean', description: 'Strip code blocks from reviewer context.' },
        scoped_diffs:            { type: 'boolean', description: 'Generate scoped diffs for specialist reviewers.' },
        compact_reviewer_output: { type: 'boolean', description: 'Compact reviewer output.' },
        fail_tail_lines:         { type: 'integer', minimum: 1, description: 'Lines of failure tail to include.' }
    },
    required: [
        'enabled', 'enabled_depths', 'strip_examples', 'strip_code_blocks',
        'scoped_diffs', 'compact_reviewer_output', 'fail_tail_lines'
    ],
    additionalProperties: true
});

export const pathsSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/paths.schema.json',
    title: 'Paths Configuration',
    description: 'Classification roots, trigger regexes, and runtime paths.',
    type: 'object',
    properties: {
        metrics_path:                { type: 'string', minLength: 1, description: 'Relative path for runtime metrics.' },
        untracked_build_output_regexes: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Regexes excluding only untracked build output from task scope; an empty array disables these exclusions.' },
        ordinary_doc_paths:          { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Relative file paths or globs for ordinary documents that may skip code/test review while still remaining auditable.' },
        runtime_roots:               { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Root directories for runtime code.' },
        fast_path_roots:             { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Root directories eligible for fast path.' },
        fast_path_allowed_regexes:   { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Allowed file patterns for fast path.' },
        fast_path_sensitive_regexes: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Sensitive file patterns that block fast path.' },
        sql_or_migration_regexes:    { type: 'array', items: { type: 'string', minLength: 1 }, description: 'SQL/migration file patterns.' },
        test_refactor_changed_lines_threshold: { type: 'integer', minimum: 1, description: 'Changed-line threshold where test-only failed-review remediation also invalidates test-scoped refactor review.' },
        triggers: {
            type: 'object',
            description: 'Regex trigger patterns per review type.',
            additionalProperties: { type: 'array', items: { type: 'string', minLength: 1 } },
            minProperties: 1
        },
        trigger_name_tokens: {
            type: 'object',
            description: 'Whole file-name words per review type (for example security, db) that trigger the review for code files regardless of folder layout; names are split on camelCase, snake_case, kebab-case and dots.',
            additionalProperties: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9]+$' } }
        },
        code_like_regexes: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Patterns matching code-like file extensions.' }
    },
    required: ['metrics_path', 'runtime_roots', 'fast_path_roots', 'triggers'],
    additionalProperties: true
});

export const outputFiltersSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/output-filters.schema.json',
    title: 'Output Filters',
    description: 'Gate output compression profiles, passthrough ceiling, and budget-adaptive tiers.',
    type: 'object',
    properties: {
        version: { type: 'integer', minimum: 1 },
        passthrough_ceiling: {
            type: 'object',
            properties: {
                max_lines: { type: 'integer', minimum: 1 },
                strategy:  { type: 'string', minLength: 1 }
            },
            required: ['max_lines', 'strategy']
        },
        budget_profiles: {
            type: 'object',
            description: 'Token-budget-based adaptive filtering tiers.',
            properties: {
                enabled: { type: 'boolean', description: 'Enable budget-adaptive filtering.' },
                tiers: {
                    type: 'array',
                    description: 'Ordered tiers; first tier whose max_tokens >= budget wins.',
                    items: {
                        type: 'object',
                        properties: {
                            label:                          { type: 'string', minLength: 1, description: 'Tier name (e.g. tight, moderate, generous).' },
                            max_tokens:                     { description: 'Upper token bound (positive integer); null = catch-all.' },
                            passthrough_ceiling_max_lines:  { type: 'integer', minimum: 1, description: 'Passthrough ceiling override.' },
                            fail_tail_lines:                { type: 'integer', minimum: 1, description: 'Failure tail lines override.' },
                            max_matches:                    { type: 'integer', minimum: 1, description: 'Parser max_matches override.' },
                            max_parser_lines:               { type: 'integer', minimum: 1, description: 'Parser max_lines override.' },
                            truncate_line_max_chars:         { type: 'integer', minimum: 1, description: 'Line truncation max_chars override.' }
                        },
                        required: ['label', 'max_tokens']
                    },
                    minItems: 1
                }
            },
            required: ['enabled', 'tiers']
        },
        profiles: {
            type: 'object',
            description: 'Named filter profiles.',
            additionalProperties: {
                type: 'object',
                properties: {
                    description:     { type: 'string', minLength: 1 },
                    emit_when_empty: { type: 'string' },
                    operations: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                type:        { type: 'string', minLength: 1 },
                                pattern:     { type: 'string' },
                                replacement: { type: 'string' },
                                suffix:      { type: 'string' },
                                max_chars:   { type: 'integer', minimum: 1 }
                            },
                            required: ['type']
                        }
                    },
                    parser: {
                        type: 'object',
                        properties: {
                            type:        { type: 'string', minLength: 1 },
                            max_matches: { type: 'integer', minimum: 1 },
                            max_lines:   { type: 'integer', minimum: 1 }
                        },
                        required: ['type']
                    }
                },
                required: ['description']
            },
            minProperties: 1
        }
    },
    required: ['version', 'profiles'],
    additionalProperties: true
});

export const skillPacksSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/skill-packs.schema.json',
    title: 'Skill Packs',
    description: 'Installed optional specialist skill packs.',
    type: 'object',
    properties: {
        version:          { type: 'integer', minimum: 1 },
        installed_packs:  { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true }
    },
    required: ['version', 'installed_packs'],
    additionalProperties: false
});

export const optionalSkillSelectionPolicySchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/optional-skill-selection-policy.schema.json',
    title: 'Optional Skill Selection Policy',
    description: 'Repo-local policy controlling preprompt-time optional skill selection. Canonical modes are off, optional, and mandatory; legacy advisory/required/strict aliases remain read-compatible. Unknown local extension fields are preserved.',
    type: 'object',
    properties: {
        version: { type: 'integer', minimum: 1 },
        mode: {
            type: 'string',
            description: 'Canonical values are off, optional, and mandatory. Legacy advisory maps to optional; legacy required and strict map to mandatory.',
            enum: ['off', 'optional', 'mandatory', 'advisory', 'required', 'strict']
        }
    },
    required: ['version', 'mode'],
    additionalProperties: true
});

export const isolationModeSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/isolation-mode.schema.json',
    title: 'Isolation Mode',
    description: 'Control-plane isolation and sandbox settings.',
    type: 'object',
    properties: {
        enabled:                             { type: 'boolean' },
        enforcement:                         { type: 'string', enum: ['STRICT', 'LOG_ONLY'] },
        require_manifest_match_before_task:  { type: 'boolean' },
        refuse_on_preflight_drift:           { type: 'boolean' },
        use_sandbox:                         { type: 'boolean' },
        same_user_limitation_notice:         { type: 'string' }
    },
    required: ['enabled', 'enforcement', 'require_manifest_match_before_task', 'refuse_on_preflight_drift', 'use_sandbox'],
    additionalProperties: false
});

export const REVIEW_ARTIFACT_RETENTION_MODES = ['none', 'summary', 'full'] as const;
export type ReviewArtifactRetentionMode = typeof REVIEW_ARTIFACT_RETENTION_MODES[number];

export const REVIEW_ARTIFACT_COMPRESSION_FORMATS = ['gzip'] as const;

export const reviewArtifactStorageSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/review-artifact-storage.schema.json',
    title: 'Review Artifact Storage',
    description: 'Retention modes and compression policy for review artifacts. Mode "none" reduces forensic reproducibility; mode "summary" keeps gate receipts only; mode "full" preserves everything subject to age/count retention.',
    type: 'object',
    properties: {
        version:               { type: 'integer', minimum: 1 },
        retention_mode:        { type: 'string', enum: [...REVIEW_ARTIFACT_RETENTION_MODES], description: 'Artifact retention: none = delete non-receipt artifacts, summary = keep gate receipts only, full = keep all.' },
        compress_after_days:   { type: 'integer', minimum: 0, description: 'Compress artifacts older than N days. 0 disables compression.' },
        compression_format:    { type: 'string', enum: [...REVIEW_ARTIFACT_COMPRESSION_FORMATS], description: 'Compression format for old artifacts.' },
        preserve_gate_receipts: { type: 'boolean', description: 'When true, gate receipt artifacts are never deleted regardless of retention_mode.' },
        gate_receipt_suffixes: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'File suffixes that identify gate receipt artifacts.' },
        privacy_notice:        { type: 'string', description: 'Operator-facing notice explaining privacy/disk tradeoffs.' }
    },
    required: ['version', 'retention_mode', 'compress_after_days', 'compression_format', 'preserve_gate_receipts', 'gate_receipt_suffixes'],
    additionalProperties: false
});

export const runtimeRetentionSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/runtime-retention.schema.json',
    title: 'Runtime Retention Policy',
    description: 'Tiered retention defaults for active evidence, healthy DONE compaction, problem-task compression, purge safety, and future daily maintenance.',
    type: 'object',
    properties: {
        version: { type: 'integer', minimum: 1 },
        active_tasks: {
            type: 'object',
            properties: {
                protect_runtime_grace_days: { type: 'integer', minimum: 0 },
                protect_current_cycle_artifacts: { type: 'boolean' }
            },
            required: ['protect_runtime_grace_days'],
            additionalProperties: false
        },
        healthy_done: {
            type: 'object',
            properties: {
                compact_after_days: { type: 'integer', minimum: 0 },
                require_ledger: { type: 'boolean' },
                retain_task_events_until_ledger_verified: { type: 'boolean' }
            },
            required: ['compact_after_days', 'require_ledger'],
            additionalProperties: false
        },
        problem_tasks: {
            type: 'object',
            properties: {
                compress_after_days: { type: 'integer', minimum: 0 },
                preserve_detailed_evidence: { type: 'boolean' }
            },
            required: ['compress_after_days', 'preserve_detailed_evidence'],
            additionalProperties: false
        },
        purge: {
            type: 'object',
            properties: {
                require_confirm: { type: 'boolean' }
            },
            required: ['require_confirm'],
            additionalProperties: false
        },
        daily_maintenance: {
            type: 'object',
            properties: {
                enabled: { type: 'boolean' },
                max_tasks_per_run: { type: 'integer', minimum: 1 },
                eligible_older_than_days: { type: 'integer', minimum: 0 },
                keep_latest_tasks: { type: 'integer', minimum: 0 },
                dry_run: { type: 'boolean' }
            },
            required: ['enabled', 'max_tasks_per_run'],
            additionalProperties: false
        }
    },
    required: ['version', 'active_tasks', 'healthy_done', 'problem_tasks', 'purge', 'daily_maintenance'],
    additionalProperties: false
});

export const gardaConfigSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/garda.config.schema.json',
    title: 'Garda Agent Orchestrator Configuration',
    description: 'Root configuration manifest referencing individual config files.',
    type: 'object',
    properties: {
        $schema: { type: 'string' },
        version: { type: 'integer', minimum: 1, description: 'Config schema version.' },
        configs: {
            type: 'object',
            description: 'Map from config name to relative path within the bundle config directory.',
            properties: {
                'review-capabilities': { type: 'string', minLength: 1 },
                'token-economy':       { type: 'string', minLength: 1 },
                paths:                 { type: 'string', minLength: 1 },
                'output-filters':      { type: 'string', minLength: 1 },
                'skill-packs':         { type: 'string', minLength: 1 },
                'optional-skill-selection-policy': { type: 'string', minLength: 1 },
                'isolation-mode':      { type: 'string', minLength: 1 },
                profiles:              { type: 'string', minLength: 1 },
                'review-artifact-storage': { type: 'string', minLength: 1 },
                'runtime-retention':   { type: 'string', minLength: 1 },
                'workflow-config':     { type: 'string', minLength: 1 }
            },
            required: [
                'review-capabilities', 'token-economy', 'paths',
                'output-filters', 'skill-packs', 'isolation-mode', 'profiles',
                'review-artifact-storage', 'runtime-retention'
            ],
            additionalProperties: false
        }
    },
    required: ['version', 'configs'],
    additionalProperties: true
});

export interface ConfigSchemaEntry {
    name: string;
    schema: Record<string, unknown>;
    fileName: string;
}

export const CONFIG_SCHEMAS: readonly ConfigSchemaEntry[] = Object.freeze([
    { name: 'review-capabilities', schema: reviewCapabilitiesSchema, fileName: 'review-capabilities.json' },
    { name: 'token-economy',       schema: tokenEconomySchema,       fileName: 'token-economy.json' },
    { name: 'paths',               schema: pathsSchema,              fileName: 'paths.json' },
    { name: 'output-filters',      schema: outputFiltersSchema,      fileName: 'output-filters.json' },
    { name: 'skill-packs',         schema: skillPacksSchema,         fileName: 'skill-packs.json' },
    { name: 'optional-skill-selection-policy', schema: optionalSkillSelectionPolicySchema, fileName: 'optional-skill-selection-policy.json' },
    { name: 'isolation-mode',      schema: isolationModeSchema,      fileName: 'isolation-mode.json' },
    { name: 'profiles',            schema: profilesSchema,           fileName: 'profiles.json' },
    { name: 'review-artifact-storage', schema: reviewArtifactStorageSchema, fileName: 'review-artifact-storage.json' },
    { name: 'runtime-retention',   schema: runtimeRetentionSchema,   fileName: 'runtime-retention.json' },
    { name: 'workflow-config',     schema: workflowConfigSchema,     fileName: 'workflow-config.json' }
]);

export const OPTIONAL_ROOT_CONFIG_NAMES = new Set<string>([
    'optional-skill-selection-policy',
    'workflow-config'
]);
