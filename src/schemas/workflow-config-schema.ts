import { REVIEW_EXECUTION_POLICY_MODES } from '../core/review-execution-policy';
import {
    DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
    DEFAULT_OPTIONAL_QUALITY_CHECK_RULES,
    FULL_SUITE_TIMEOUT_RETRY_COUNT_MAX,
    FULL_SUITE_VALIDATION_PLACEMENTS,
    MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
    PROJECT_MEMORY_MAINTENANCE_MODES,
    PROJECT_MEMORY_READ_STRATEGIES
} from '../core/workflow-config';
import { COMPACT_SETTING_REGISTRY, compactSettingMaximum, compactSettingMinimum } from '../core/compact/setting-definitions';
import { OUT_OF_SCOPE_FAILURE_POLICIES } from '../core/full-suite-validation-config';

const OPTIONAL_QUALITY_CHECK_BASELINE_RULE_IDS = DEFAULT_OPTIONAL_QUALITY_CHECK_RULES.map((rule) => rule.id);

function escapeRegexLiteral(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function buildCaseInsensitiveLiteralPattern(value: string): string {
    return [...value]
        .map((char) => {
            const lower = char.toLowerCase();
            const upper = char.toUpperCase();
            return lower !== upper
                ? `[${escapeRegexLiteral(lower)}${escapeRegexLiteral(upper)}]`
                : escapeRegexLiteral(char);
        })
        .join('');
}

const OPTIONAL_QUALITY_CHECK_BASELINE_RULE_ID_PATTERN = `^(?:${OPTIONAL_QUALITY_CHECK_BASELINE_RULE_IDS
    .map(buildCaseInsensitiveLiteralPattern)
    .join('|')})$`;

const OPTIONAL_QUALITY_CHECK_EXCLUDED_SCOPE_CATEGORIES_SCHEMA: Record<string, unknown> = Object.freeze({
    type: 'array',
    items: {
        type: 'string',
        minLength: 1
    },
    uniqueItems: true,
    description: 'Preflight scope categories where this advisory rule is skipped. Use ["test-only"] to omit a rule from pure test changes without disabling it globally.'
});

const OPTIONAL_QUALITY_CHECK_INCLUDED_SCOPE_CATEGORIES_SCHEMA: Record<string, unknown> = Object.freeze({
    type: 'array',
    items: {
        type: 'string',
        minLength: 1
    },
    uniqueItems: true,
    description: 'Preflight scope categories where this advisory rule is active. Leave empty to keep the rule broadly active unless changed-file regexes constrain it.'
});

const OPTIONAL_QUALITY_CHECK_INCLUDED_CHANGED_FILE_REGEXES_SCHEMA: Record<string, unknown> = Object.freeze({
    type: 'array',
    items: {
        type: 'string',
        minLength: 1
    },
    uniqueItems: true,
    description: 'Case-insensitive changed-file regexes where this advisory rule is active. Use this for scope-specific rule packs such as shell and ops scripts.'
});

function buildBaselineOptionalQualityCheckRuleSchema(rule: typeof DEFAULT_OPTIONAL_QUALITY_CHECK_RULES[number]): Record<string, unknown> {
    return {
        type: 'object',
        properties: {
            id: {
                const: rule.id,
                description: 'Shipped baseline quality-check rule id.'
            },
            title: {
                const: rule.title,
                description: 'Managed shipped baseline quality-check rule title.'
            },
            prompt: {
                const: rule.prompt,
                description: 'Managed shipped baseline quality-check rule prompt.'
            },
            enabled: {
                type: 'boolean',
                description: 'Enable this shipped baseline rule.'
            },
            included_scope_categories: {
                ...OPTIONAL_QUALITY_CHECK_INCLUDED_SCOPE_CATEGORIES_SCHEMA,
                description: 'User-editable preflight scope categories where this shipped baseline advisory rule is active.'
            },
            included_changed_file_regexes: {
                ...OPTIONAL_QUALITY_CHECK_INCLUDED_CHANGED_FILE_REGEXES_SCHEMA,
                description: 'User-editable changed-file regexes where this shipped baseline advisory rule is active.'
            },
            excluded_scope_categories: {
                ...OPTIONAL_QUALITY_CHECK_EXCLUDED_SCOPE_CATEGORIES_SCHEMA,
                description: 'User-editable preflight scope categories where this shipped baseline advisory rule is skipped.'
            }
        },
        required: ['id', 'title', 'prompt'],
        additionalProperties: true
    };
}

const BASELINE_OPTIONAL_QUALITY_CHECK_RULE_SCHEMAS = DEFAULT_OPTIONAL_QUALITY_CHECK_RULES.map(
    buildBaselineOptionalQualityCheckRuleSchema
);

const CUSTOM_OPTIONAL_QUALITY_CHECK_RULE_SCHEMA: Record<string, unknown> = Object.freeze({
    type: 'object',
    properties: {
        id: {
            type: 'string',
            minLength: 1,
            not: { pattern: OPTIONAL_QUALITY_CHECK_BASELINE_RULE_ID_PATTERN },
            description: 'Stable machine id for a custom checklist rule. It must not reuse a shipped baseline rule id.'
        },
        title: {
            type: 'string',
            minLength: 1,
            description: 'Human-readable custom checklist rule title.'
        },
        prompt: {
            type: 'string',
            minLength: 1,
            description: 'Instruction the agent should evaluate for this custom advisory rule.'
        },
        enabled: {
            type: 'boolean',
            description: 'Enable this custom advisory rule.'
        },
        included_scope_categories: {
            ...OPTIONAL_QUALITY_CHECK_INCLUDED_SCOPE_CATEGORIES_SCHEMA,
            description: 'Preflight scope categories where this custom advisory rule is active.'
        },
        included_changed_file_regexes: {
            ...OPTIONAL_QUALITY_CHECK_INCLUDED_CHANGED_FILE_REGEXES_SCHEMA,
            description: 'Changed-file regexes where this custom advisory rule is active.'
        },
        excluded_scope_categories: {
            ...OPTIONAL_QUALITY_CHECK_EXCLUDED_SCOPE_CATEGORIES_SCHEMA,
            description: 'Preflight scope categories where this custom advisory rule is skipped.'
        }
    },
    required: ['id', 'title', 'prompt'],
    additionalProperties: true
});

const OPTIONAL_QUALITY_CHECK_RULES_SCHEMA: Record<string, unknown> = Object.freeze({
    type: 'array',
    minItems: DEFAULT_OPTIONAL_QUALITY_CHECK_RULES.length,
    'x-case-insensitive-unique-item-properties': ['id'],
    description: 'Checklist rules shown to the agent before mandatory review and task-test validation. Every shipped baseline rule must be present with managed id, title, and prompt; only enabled state is user-editable for baseline rules. Custom rules may define their own title, prompt, enabled state, and metadata.',
    allOf: DEFAULT_OPTIONAL_QUALITY_CHECK_RULES.map((rule) => ({
        type: 'array',
        contains: buildBaselineOptionalQualityCheckRuleSchema(rule)
    })),
    items: {
        anyOf: [
            ...BASELINE_OPTIONAL_QUALITY_CHECK_RULE_SCHEMAS,
            CUSTOM_OPTIONAL_QUALITY_CHECK_RULE_SCHEMA
        ]
    }
});

export const workflowConfigSchema: Record<string, unknown> = Object.freeze({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'garda-agent-orchestrator/workflow-config.schema.json',
    title: 'Workflow Configuration',
    description: 'Optional workflow settings including compile-gate command selection, task test validation, project-memory maintenance, and guarded task reset.',
    type: 'object',
    properties: {
        parent_audit: {
            type: 'object',
            description: 'Parent task audit settings.',
            properties: {
                enabled: { type: 'boolean', description: 'Enable the parent task audit.' }
            },
            required: ['enabled'],
            additionalProperties: false
        },
        task_test_selection: {
            type: 'object',
            description: 'Audited task-scoped test selection settings.',
            properties: {
                require_operator_confirmation: { type: 'boolean', description: 'Require operator confirmation for each task-scoped test selection.' }
            },
            additionalProperties: false
        },
        compact: {
            type: 'object',
            description: 'Compact inspection output settings. Byte limits also require run_bytes <= task_bytes <= workspace_bytes.',
            properties: Object.fromEntries(COMPACT_SETTING_REGISTRY.entries.map((entry) => [
                entry.key.split('.')[1],
                entry.value_type === 'boolean'
                    ? { type: 'boolean', description: entry.ui.description }
                    : { type: 'integer', minimum: compactSettingMinimum(entry.id), maximum: compactSettingMaximum(entry.id), description: entry.ui.description }
            ])),
            additionalProperties: false
        },
        compile_gate: {
            type: 'object',
            description: 'Compile-gate validation command. When command is omitted or equals __COMPILE_GATE_COMMAND_UNCONFIGURED__, compile-gate fails closed instead of falling back to 40-commands.md.',
            properties: {
                command: { type: 'string', minLength: 1, description: 'Command to run for compile-gate validation.' }
            },
            required: ['command'],
            additionalProperties: false
        },
        task_test_validation: { $ref: '#/properties/full_suite_validation', description: 'Task test validation. full_suite_validation remains a compatible alias; use one section.' },
        full_suite_validation: {
            type: 'object',
            description: 'Task test validation (selected task tests and required regressions). Legacy configuration key retained for compatibility.',
            properties: {
                enabled:                    { type: 'boolean', description: 'Enable task-test validation.' },
                command:                    { type: 'string', minLength: 1, description: 'Command to run for task-test validation.' },
                timeout_ms:                 { type: 'integer', minimum: 1000, description: 'Timeout in milliseconds.' },
                timeout_blocker:            { type: 'boolean', description: 'Block task progress after repeated task-test timeout evidence instead of continuing with warning-only evidence.' },
                timeout_retry_count:        { type: 'integer', minimum: 0, maximum: FULL_SUITE_TIMEOUT_RETRY_COUNT_MAX, description: 'Number of same-scope task-test timeout retries allowed before blocker handling applies.' },
                green_summary_max_lines:    { type: 'integer', minimum: 1, description: 'Max lines for pass summary.' },
                red_failure_chunk_lines:    { type: 'integer', minimum: 10, description: 'Chunk size for failure output.' },
                out_of_scope_failure_policy: { type: 'string', enum: [...OUT_OF_SCOPE_FAILURE_POLICIES], description: 'Policy for handling out-of-scope failures.' },
                placement: { type: 'string', enum: [...FULL_SUITE_VALIDATION_PLACEMENTS], description: 'Lifecycle point where enabled task-test validation should run.' },
                out_of_scope_failure_policies: { type: 'array', items: { type: 'string', enum: [...OUT_OF_SCOPE_FAILURE_POLICIES] }, uniqueItems: true, description: 'Available failure policies.' }
            },
            required: ['enabled', 'command', 'timeout_ms', 'green_summary_max_lines', 'red_failure_chunk_lines', 'out_of_scope_failure_policy']
        },
        review_execution_policy: {
            type: 'object',
            description: 'Repo-local launch ordering policy for current-cycle review preparation and downstream dependency invalidation.',
            properties: {
                mode: {
                    type: 'string',
                    enum: [...REVIEW_EXECUTION_POLICY_MODES],
                    description: 'Review execution policy mode.'
                }
            },
            required: ['mode'],
            additionalProperties: false
        },
        review_delegation: {
            type: 'object',
            description: 'Fail-closed controls for delegated reviewer subagent launch availability.',
            properties: {
                no_delegate: {
                    type: 'boolean',
                    description: 'When true, mandatory reviewer delegation is disabled and task/review gates fail closed.'
                }
            },
            required: ['no_delegate'],
            additionalProperties: false
        },
        scope_budget_guard: {
            type: 'object',
            description: 'Configurable guard that blocks oversized task scopes before compile/review loops.',
            properties: {
                enabled: { type: 'boolean', description: 'Enable scope budget checks.' },
                profiles: {
                    type: 'array',
                    items: { type: 'string', minLength: 1 },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'Profiles where the guard applies.'
                },
                action: {
                    type: 'string',
                    enum: ['BLOCK_FOR_SPLIT', 'WARN_ONLY'],
                    description: 'Action when any configured budget is exceeded.'
                },
                max_files: { type: 'integer', minimum: 1, description: 'Legacy changed-file threshold. WARN_ONLY maps it to warn_files; BLOCK_FOR_SPLIT maps it to block_files.' },
                max_changed_lines: { type: 'integer', minimum: 1, description: 'Legacy changed-line threshold. WARN_ONLY maps it to warn_changed_lines; BLOCK_FOR_SPLIT maps it to block_changed_lines.' },
                max_required_reviews: { type: 'integer', minimum: 1, description: 'Legacy required-review threshold. WARN_ONLY maps it to warn_required_reviews; BLOCK_FOR_SPLIT maps it to block_required_reviews.' },
                max_review_tokens: { type: 'integer', minimum: 1, description: 'Legacy review-token threshold. WARN_ONLY maps it to warn_review_tokens; BLOCK_FOR_SPLIT maps it to block_review_tokens.' },
                warn_files: { type: 'integer', minimum: 1, description: 'Changed-file warning threshold; must be lower than block_files.' },
                block_files: { type: 'integer', minimum: 1, description: 'Changed-file blocking threshold.' },
                warn_changed_lines: { type: 'integer', minimum: 1, description: 'Changed-line warning threshold; must be lower than block_changed_lines.' },
                block_changed_lines: { type: 'integer', minimum: 1, description: 'Changed-line blocking threshold.' },
                warn_required_reviews: { type: 'integer', minimum: 1, description: 'Required review type warning threshold; must be lower than block_required_reviews.' },
                block_required_reviews: { type: 'integer', minimum: 1, description: 'Required review type blocking threshold.' },
                warn_review_tokens: { type: 'integer', minimum: 1, description: 'Estimated review-token warning threshold; must be lower than block_review_tokens.' },
                block_review_tokens: { type: 'integer', minimum: 1, description: 'Estimated review-token blocking threshold.' }
            },
            required: [
                'enabled',
                'profiles',
                'action'
            ],
            additionalProperties: false
        },
        review_cycle_guard: {
            type: 'object',
            description: 'Configurable guard that blocks runaway non-test review cycles.',
            properties: {
                enabled: { type: 'boolean', description: 'Enable review-cycle checks.' },
                action: {
                    type: 'string',
                    enum: ['BLOCK_FOR_OPERATOR_DECISION', 'WARN_ONLY'],
                    description: 'Action when any configured review-cycle limit is exceeded.'
                },
                max_failed_non_test_reviews: { type: 'integer', minimum: 1, description: 'Maximum failed non-test review attempts before guard action.' },
                max_total_non_test_reviews: { type: 'integer', minimum: 1, description: 'Maximum total non-test review attempts before guard action.' },
                excluded_review_types: {
                    type: 'array',
                    items: { type: 'string', minLength: 1 },
                    minItems: 1,
                    uniqueItems: true,
                    description: 'Review types excluded from review-cycle counting.'
                },
                auto_split_enabled: {
                    type: 'boolean',
                    description: 'When true, next-step emits an auto-split instruction artifact instead of waiting for operator input after a review-cycle block.'
                }
            },
            required: ['enabled', 'action', 'max_failed_non_test_reviews', 'max_total_non_test_reviews', 'excluded_review_types'],
            additionalProperties: false
        },
        project_memory_maintenance: {
            type: 'object',
            description: 'Repo-local project-memory maintenance settings. Fresh workspaces default to update mode while explicit existing choices are preserved.',
            properties: {
                enabled: {
                    type: 'boolean',
                    description: 'Enable project-memory maintenance checks.'
                },
                mode: {
                    type: 'string',
                    enum: [...PROJECT_MEMORY_MAINTENANCE_MODES],
                    description: 'Maintenance mode: off, check, update, or strict.'
                },
                run_before_final_closeout: {
                    type: 'boolean',
                    description: 'Run memory impact checks before final closeout when supported by task flow.'
                },
                require_user_approval_for_writes: {
                    type: 'boolean',
                    description: 'Require explicit operator approval before agent writes user-owned memory files.'
                },
                max_compact_summary_chars: {
                    type: 'integer',
                    minimum: 2000,
                    description: 'Maximum allowed characters in project-memory/compact.md.'
                },
                read_strategy: {
                    type: 'string',
                    enum: [...PROJECT_MEMORY_READ_STRATEGIES],
                    description: 'Project-memory read strategy. The current strategy requires README.md, then compact.md, then focused files.'
                },
                impact_artifact_retention_days: {
                    type: 'integer',
                    minimum: 1,
                    description: 'Days to retain future project-memory impact artifacts.'
                }
            },
            required: [
                'enabled',
                'mode',
                'run_before_final_closeout',
                'require_user_approval_for_writes',
                'max_compact_summary_chars',
                'read_strategy',
                'impact_artifact_retention_days'
            ],
            additionalProperties: false
        },
        local_commit: {
            type: 'object',
            description: 'Workspace-bound local commit permission. False or omitted denies native commits; an explicit audited enablement is required for authority.',
            properties: {
                enabled: { type: 'boolean', description: 'Allow native local commits of completed and audited task scope.' }
            },
            required: ['enabled'],
            additionalProperties: false
        },
        task_reset: {
            type: 'object',
            description: 'Guarded task-reset availability. Real reset mutations are disabled by default and require audited repo-local opt-in.',
            properties: {
                enabled: {
                    type: 'boolean',
                    description: 'Enable confirmed task-reset mutations for this repository.'
                }
            },
            required: ['enabled'],
            additionalProperties: false
        },
        auto_backup: {
            type: 'object',
            description: 'Scheduled backup maintenance settings. Disabled by default and executed only through the daily maintenance trigger.',
            properties: {
                enabled: {
                    type: 'boolean',
                    description: 'Enable scheduled auto-backups.'
                },
                interval_days: {
                    type: 'integer',
                    minimum: 1,
                    description: 'Minimum number of days between successful scheduled backups.'
                },
                keep_latest: {
                    type: 'integer',
                    minimum: 1,
                    description: 'Number of latest backups to retain after scheduled backup creation.'
                }
            },
            required: ['enabled', 'interval_days', 'keep_latest'],
            additionalProperties: false
        },
        optional_quality_checks: {
            type: 'object',
            description: 'Advisory pre-review quality checklist settings. The mode is default-enabled but does not replace compile, review, or task-test validation.',
            properties: {
                enabled: {
                    type: 'boolean',
                    description: 'Enable advisory optional quality checks.'
                },
                baseline_version: {
                    type: 'string',
                    minLength: 1,
                    description: 'Version id for the shipped baseline quality-check rule pack used by this config.'
                },
                review_failure_cadence_interval: {
                    type: 'integer',
                    minimum: 1,
                    maximum: MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
                    default: DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
                    description: 'Number of recorded review-failure attempts between required quality-checklist answer runs. Omit to use 3.'
                },
                rules: {
                    ...OPTIONAL_QUALITY_CHECK_RULES_SCHEMA
                }
            },
            required: ['enabled'],
            additionalProperties: true
        },
        orchestrator_work_policy: {
            type: 'object',
            description: 'Workspace self-guard policy for agent-entered protected orchestrator work.',
            properties: {
                mode: {
                    type: 'string',
                    enum: ['deny_agent_entry', 'require_operator_confirmation'],
                    description: 'deny_agent_entry blocks agent self-escalation into --orchestrator-work; require_operator_confirmation preserves source-checkout confirmation behavior.'
                }
            },
            required: ['mode'],
            additionalProperties: false
        }
    },
    additionalProperties: true
});
