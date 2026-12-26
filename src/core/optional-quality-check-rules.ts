import { cloneJsonValue } from './config-merge';
import {
    normalizeQualityCheckRuleId,
    TRUST_BOUNDARY_ANALYSIS_RULE_ID,
    TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT,
    TRUST_BOUNDARY_ANALYSIS_RULE_TITLE,
    TRUST_BOUNDARY_SENSITIVE_CHANGED_FILE_REGEXES
} from './trust-boundary-analysis';

export interface OptionalQualityCheckRule {
    id: string;
    title: string;
    prompt: string;
    enabled: boolean;
    included_scope_categories?: string[];
    included_changed_file_regexes?: string[];
    excluded_scope_categories?: string[];
    [key: string]: unknown;
}

export const TEST_VERIFICATION_SCOPE_RULE_ID = 'test_verification_scope';

export const OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY = 'test-only';
export const OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_CONFIG_ONLY = 'config-only';

const OPS_SHELL_CHANGED_FILE_REGEXES = Object.freeze([
    '(^|/)[^/]+\\.(?:sh|bash|zsh|ps1|cmd|bat)$',
    '(^|/)(?:ops|operations|bin|tools|ci|deploy|deployment|backup|restore)(?:/|$).+\\.(?:sh|bash|zsh|ps1|cmd|bat|js|mjs|cjs|ts|tsx|py|ya?ml|json|conf)$',
    '(^|/)(?:[^/]*[._-])?(?:deploy|deployment|backup|restore|ops)(?:[._-][^/]*)?\\.(?:sh|bash|zsh|ps1|cmd|bat|js|mjs|cjs|ts|tsx|py|ya?ml|json|conf)$',
    '(^|/)\\.github/workflows/.*(?:deploy|deployment|backup|restore|release|ops).*\\.ya?ml$'
] as const);

const PRIOR_SHIPPED_OPS_SCRIPTS_CHANGED_FILE_REGEX = '(^|/)(?:scripts|ops|operations|bin|tools|ci|deploy|deployment|backup|restore)(?:/|$).+\\.(?:sh|bash|zsh|ps1|cmd|bat|js|mjs|cjs|ts|tsx|py|ya?ml|json|conf)$';

// The ops regexes of the 2026-07-21.t969 shipped default: ordinary scripts/ files were ops before 2026-11-22.t409.
export const PRIOR_SHIPPED_OPS_SHELL_CHANGED_FILE_REGEXES: readonly string[] = Object.freeze(
    OPS_SHELL_CHANGED_FILE_REGEXES.map((entry, index) => index === 1 ? PRIOR_SHIPPED_OPS_SCRIPTS_CHANGED_FILE_REGEX : entry)
);

export const LEGACY_OPTIONAL_QUALITY_CHECK_RULES: readonly OptionalQualityCheckRule[] = Object.freeze([
    Object.freeze({
        id: 'code_simplification',
        title: 'Code simplification',
        prompt: 'Check whether the changed code can be simplified without weakening behavior, validation, or diagnostics.',
        enabled: true,
        excluded_scope_categories: [OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY]
    }),
    Object.freeze({
        id: 'project_style_fit',
        title: 'Project style fit',
        prompt: 'Check whether the change follows the local project style, naming, module boundaries, and existing helper patterns.',
        enabled: true
    }),
    Object.freeze({
        id: 'unnecessary_abstraction',
        title: 'Unnecessary abstraction',
        prompt: 'Check whether the change introduced abstractions that do not remove real duplication, risk, or complexity.',
        enabled: true,
        excluded_scope_categories: [OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY]
    }),
    Object.freeze({
        id: 'size_growth',
        title: 'Class/function/file growth',
        prompt: 'Check whether touched classes, functions, or files grew enough to need local extraction or clearer ownership.',
        enabled: true,
        excluded_scope_categories: [OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY]
    }),
    Object.freeze({
        id: 'hardcoded_values_contracts',
        title: 'Hardcoded values and contracts',
        prompt: 'Check whether new literals, paths, statuses, or messages should be named constants, schema fields, or shared contracts.',
        enabled: true
    }),
    Object.freeze({
        id: 'duplicated_logic_contracts',
        title: 'Duplicated logic and contracts',
        prompt: 'Check whether the change duplicates logic, validation, or contract strings that should stay defined in one place.',
        enabled: true
    }),
    Object.freeze({
        id: TEST_VERIFICATION_SCOPE_RULE_ID,
        title: 'Test and verification scope',
        prompt: 'Check whether the focused tests and mandatory gates cover the behavioral risk without adding unrelated slow coverage.',
        enabled: true
    })
]);

export const OPS_SHELL_OPTIONAL_QUALITY_CHECK_RULES: readonly OptionalQualityCheckRule[] = Object.freeze([
    Object.freeze({
        id: 'ops_shell_strict_error_handling',
        title: 'Ops shell strict error handling',
        prompt: 'For shell or ops-script changes, check strict shell behavior, error propagation, exit-code handling, traps or cleanup paths, and cross-shell or platform portability.',
        enabled: true,
        included_changed_file_regexes: [...OPS_SHELL_CHANGED_FILE_REGEXES]
    }),
    Object.freeze({
        id: 'ops_deploy_backup_idempotency',
        title: 'Ops deploy and backup idempotency',
        prompt: 'For deploy, backup, restore, or operations scripts, check idempotency, safe retries, dry-run or confirmation semantics, rollback or cleanup behavior, and restore verification where backup data is involved.',
        enabled: true,
        included_changed_file_regexes: [...OPS_SHELL_CHANGED_FILE_REGEXES]
    }),
    Object.freeze({
        id: 'ops_secret_env_loading',
        title: 'Ops secrets and environment loading',
        prompt: 'For shell or ops changes, check secret handling, log redaction, env-file loading safety, and whether duplicated environment-loading snippets should reuse or extract a shared helper.',
        enabled: true,
        included_changed_file_regexes: [...OPS_SHELL_CHANGED_FILE_REGEXES]
    })
]);

export const DEFAULT_OPTIONAL_QUALITY_CHECK_RULES: readonly OptionalQualityCheckRule[] = Object.freeze([
    ...LEGACY_OPTIONAL_QUALITY_CHECK_RULES,
    ...OPS_SHELL_OPTIONAL_QUALITY_CHECK_RULES,
    Object.freeze({
        id: TRUST_BOUNDARY_ANALYSIS_RULE_ID,
        title: TRUST_BOUNDARY_ANALYSIS_RULE_TITLE,
        prompt: TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT,
        enabled: true,
        included_changed_file_regexes: [...TRUST_BOUNDARY_SENSITIVE_CHANGED_FILE_REGEXES]
    })
]);

const DEFAULT_OPTIONAL_QUALITY_CHECK_RULE_BY_ID = new Map(
    DEFAULT_OPTIONAL_QUALITY_CHECK_RULES.map((rule) => [rule.id, rule])
);

export const DEPRECATED_OPTIONAL_QUALITY_CHECK_BASELINE_RULE_IDS = new Set([
    'preflight_review_scope_regressions',
    'trust_artifact_identity',
    'doc_impact_closeout_parity',
    'task_queue_parser_state',
    'review_cycle_scope_freshness',
    'zero_diff_noop_preemption',
    'classifier_intent_edge_cases',
    'config_materialization_parity',
    'control_plane_action_safety',
    'artifact_evidence_binding',
    'gate_routing_self_regression'
]);

export const MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULES: readonly Readonly<{
    movedRuleId: string;
    customRule: OptionalQualityCheckRule;
}>[] = Object.freeze([
    Object.freeze({
        movedRuleId: 'classifier_intent_edge_cases',
        customRule: Object.freeze({
            id: 'custom_garda_classifier_intent_edge_cases',
            title: 'Garda classifier intent edge cases',
            prompt: 'For Garda classifier keyword or regex changes, check acceptance wording, hyphen and space variants, standalone forms, and protocol or numeric suffixes such as OAuth2.',
            enabled: true
        })
    }),
    Object.freeze({
        movedRuleId: 'config_materialization_parity',
        customRule: Object.freeze({
            id: 'custom_garda_config_materialization_parity',
            title: 'Garda config materialization parity',
            prompt: 'For Garda config, default, template, materialization, schema, install, and update changes, check parity while preserving explicit local user choices.',
            enabled: true
        })
    }),
    Object.freeze({
        movedRuleId: 'control_plane_action_safety',
        customRule: Object.freeze({
            id: 'custom_garda_control_plane_action_safety',
            title: 'Garda control-plane action safety',
            prompt: 'For Garda UI, CLI, or control-plane mutations, check audited and validated action paths with confirmation, boundary checks, compact success output, and preserved failure diagnostics.',
            enabled: true
        })
    }),
    Object.freeze({
        movedRuleId: 'artifact_evidence_binding',
        customRule: Object.freeze({
            id: 'custom_garda_artifact_evidence_binding',
            title: 'Garda artifact evidence binding',
            prompt: 'For Garda artifact, history, cache, or telemetry evidence, check identity, freshness, scope or worktree binding, path ownership, and how missing, wrong or outdated evidence is refused before trust.',
            enabled: true
        })
    }),
    Object.freeze({
        movedRuleId: 'gate_routing_self_regression',
        customRule: Object.freeze({
            id: 'custom_garda_gate_routing_self_regression',
            title: 'Garda gate routing self-regression',
            prompt: 'For Garda gate, guard, or routing changes, check self-regression fixtures where blocking states preempt expensive work, pass states continue, and warning-only states do not block.',
            enabled: true
        })
    })
]);

export const MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULE_BY_OLD_ID = new Map(
    MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULES.map((entry) => [entry.movedRuleId, entry.customRule])
);

export function getOptionalQualityCheckBaselineRuleById(ruleId: string): OptionalQualityCheckRule | null {
    return DEFAULT_OPTIONAL_QUALITY_CHECK_RULE_BY_ID.get(normalizeQualityCheckRuleId(ruleId)) || null;
}

export function isBaselineOptionalQualityCheckRuleId(ruleId: string): boolean {
    return getOptionalQualityCheckBaselineRuleById(ruleId) !== null;
}

export function getBaselineOptionalQualityCheckRule(ruleId: string): OptionalQualityCheckRule | null {
    const baselineRule = getOptionalQualityCheckBaselineRuleById(ruleId);
    return baselineRule ? cloneJsonValue(baselineRule) as OptionalQualityCheckRule : null;
}
