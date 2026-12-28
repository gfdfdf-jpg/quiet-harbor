import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBooleanText, parseGardaSelfGuardMode } from '../../../../src/cli/commands/workflow/workflow-command-parsing';
import {
    WORKFLOW_BOOLEAN_SPELLINGS,
    WORKFLOW_SET_DEFINITIONS,
    WORKFLOW_SHARED_DEFINITIONS
} from '../../../../src/cli/commands/workflow/workflow-command-types';
import { buildDefaultWorkflowConfig } from '../../../../src/core/workflow-config';
import { WORKFLOW_SETTING_REGISTRY } from '../../../../src/core/workflow-settings/registry';
import {
    buildUiOptionalCheckRuleAction,
    buildUiSettingAction,
    parseUiOptionalCheckRuleValue,
    parseUiSettingValue
} from '../../../../src/reports/ui/actions/workflow-setting-actions';
import type { UiSettingDefinition } from '../../../../src/reports/ui/actions/types';
import { WORKFLOW_SETTING_DEFINITIONS, type WorkflowSettingDefinition } from '../../../../src/reports/workflow-setting-metadata';
import { DEFAULT_POLICY_CONFIG, normalizeOptionalSkillSelectionPolicyMode } from '../../../../src/runtime/optional-skill-selection';
import { validateManagedConfigByName } from '../../../../src/schemas/config-artifacts';
import { CONFIG_SCHEMAS } from '../../../../src/schemas/config-schemas';

// Parity of workflow settings across three surfaces, all derived from code:
//   CLI       - WORKFLOW_SET_DEFINITIONS (`workflow set` flags, parsed keys and help `values`);
//   UI        - WORKFLOW_SETTING_DEFINITIONS plus the flags the local UI actions emit;
//   validator - CONFIG_SCHEMAS JSON schema, validateManagedConfigByName runtime validator and the
//               default config each validator starts from.

type CliDefinition = { key: string; type: string; values?: readonly string[] };
const CLI = WORKFLOW_SET_DEFINITIONS as Record<string, CliDefinition>;
const UI = WORKFLOW_SETTING_DEFINITIONS;
const UI_KEYS = new Set(UI.map(definition => definition.key));
const ACTION_ROOT = process.cwd();
const ACTION_TIMESTAMP = '2026-01-01T00:00:00.000Z';

// CLI flags that intentionally have no UI control.
const CLI_ONLY_FLAGS: Readonly<Record<string, string>> = {
    '--baseline-checks': 'baseline_checks.commands is a JSON array of literal commands, not a single UI value.',
    '--full-suite-report-files': 'full_suite_validation.report_files is a JSON array of report paths, not a single UI value.',
    '--project-validation-contract': 'project_validation holds an approved validation contract document, not a setting.',
    '--task-id': 'Per-task audited test-selection input, not a stored setting.',
    '--reason': 'Per-task audited test-selection input, not a stored setting.',
    '--focused-required-test-path': 'Per-task audited test-selection input, not a stored setting.',
    '--task-test-plan': 'Per-task audited test-selection input, not a stored setting.'
};

// Workflow-config schema leaves that are not UI settings.
const SCHEMA_ONLY_KEYS: Readonly<Record<string, string>> = {
    'full_suite_validation.out_of_scope_failure_policies': 'Informational list of the available policies, not a setting.',
    'optional_quality_checks.baseline_version': 'Garda-managed baseline marker written by migrations.',
    'optional_quality_checks.rules': 'Edited through the --optional-check-rule-* rule editor, not a single UI value.'
};

// UI minimum 2 is stricter than the schema minimum 1 on purpose: the UI always writes warn >= 1 and
// the runtime requires warn < block, but a hand-written config with block 1 and no warn key is valid.
const UI_MINIMUM_ABOVE_SCHEMA = new Set([
    'scope_budget_guard.block_files',
    'scope_budget_guard.block_changed_lines',
    'scope_budget_guard.block_required_reviews',
    'scope_budget_guard.block_review_tokens'
]);

// CLI spellings that a parser maps onto UI option values.
const CLI_VALUE_MAPPERS: Readonly<Record<string, (value: string) => string>> = {
    '--garda-self-guard': parseGardaSelfGuardMode
};
// UI options that show a legacy stored value and save it as the canonical value help lists.
const UI_VALUE_MAPPERS: Readonly<Record<string, (value: string) => string>> = {
    '--optional-skill-selection-mode': normalizeOptionalSkillSelectionPolicyMode
};

const SCHEMA_TYPE_BY_VALUE_TYPE = {
    boolean: 'boolean',
    enum: 'string',
    enum_list: 'array',
    integer: 'integer',
    string: 'string',
    string_list: 'array'
} as const;

// The managed config file each setting section lives in; default config the validator starts from.
const DEFAULT_CONFIG_BY_NAME: Readonly<Record<string, () => Record<string, unknown>>> = {
    'workflow-config': () => buildDefaultWorkflowConfig() as unknown as Record<string, unknown>,
    'optional-skill-selection-policy': () => ({ ...DEFAULT_POLICY_CONFIG })
};

interface ValidatorSurface {
    configName: string;
    path: string[];
    leaf: Record<string, unknown> | undefined;
}

function schemaProperties(schema: unknown): Record<string, Record<string, unknown>> {
    const properties = (schema as { properties?: unknown } | undefined)?.properties;
    return properties && typeof properties === 'object' ? properties as Record<string, Record<string, unknown>> : {};
}

function validatorSurface(key: string): ValidatorSurface {
    const [section, field] = key.split('.');
    const ownConfig = CONFIG_SCHEMAS.find(entry => entry.name === section.replace(/_/gu, '-'));
    if (ownConfig) {
        return { configName: ownConfig.name, path: [field], leaf: schemaProperties(ownConfig.schema)[field] };
    }
    const workflow = CONFIG_SCHEMAS.find(entry => entry.name === 'workflow-config')!;
    return {
        configName: workflow.name,
        path: [section, field],
        leaf: schemaProperties(schemaProperties(workflow.schema)[section])[field]
    };
}

function defaultConfig(surface: ValidatorSurface): Record<string, unknown> {
    const build = DEFAULT_CONFIG_BY_NAME[surface.configName];
    assert.ok(build, `No default config known for ${surface.configName}.`);
    return build();
}

function readPath(config: unknown, path: readonly string[]): unknown {
    return path.reduce<unknown>((current, part) => (current as Record<string, unknown> | undefined)?.[part], config);
}

function withPath(surface: ValidatorSurface, value: unknown, remove = false): Record<string, unknown> {
    const config = defaultConfig(surface);
    const parent = surface.path.slice(0, -1).reduce<Record<string, unknown>>((current, part) => {
        current[part] = { ...(current[part] as Record<string, unknown>) };
        return current[part] as Record<string, unknown>;
    }, config);
    const field = surface.path[surface.path.length - 1];
    if (remove) delete parent[field];
    else parent[field] = value;
    return config;
}

function runtimeAccepts(surface: ValidatorSurface, value: unknown): boolean {
    try {
        validateManagedConfigByName(surface.configName, withPath(surface, value));
        return true;
    } catch {
        return false;
    }
}

function asUiSetting(definition: WorkflowSettingDefinition): UiSettingDefinition {
    return { ...definition, current_value: undefined, confirmation_phrase: 'confirm' };
}

function flagsIn(args: readonly string[]): string[] {
    return args.filter(argument => argument.startsWith('--'));
}

function uiEmittedFlags(): Set<string> {
    const flags = new Set<string>();
    for (const definition of UI.filter(entry => entry.editable !== false)) {
        const action = buildUiSettingAction(ACTION_ROOT, asUiSetting(definition), 'value', ACTION_TIMESTAMP);
        flagsIn(action.command.args).forEach(flag => flags.add(flag));
    }
    const ruleEdits = [
        parseUiOptionalCheckRuleValue({ rule_id: 'parity_rule', title: 'Title', prompt: 'Prompt', enabled: true, exclude_test_only: true }),
        parseUiOptionalCheckRuleValue({ optional_rule_action: 'delete', rule_id: 'parity_rule' })
    ];
    for (const ruleEdit of ruleEdits) {
        flagsIn(buildUiOptionalCheckRuleAction(ACTION_ROOT, ruleEdit, ACTION_TIMESTAMP).command.args).forEach(flag => flags.add(flag));
    }
    return flags;
}

function sorted(values: Iterable<string>): string[] {
    return [...values].sort();
}

test('every workflow setting is present on the CLI, UI and validator surfaces', () => {
    const uiFlags = uiEmittedFlags();
    for (const definition of UI) uiFlags.add(definition.flag);
    for (const flag of uiFlags) {
        assert.ok(CLI[flag], `UI uses ${flag}, which workflow set does not define.`);
    }

    const canonicalFlags = [...uiFlags, ...Object.keys(CLI_ONLY_FLAGS)];
    for (const [flag, definition] of Object.entries(CLI)) {
        if (uiFlags.has(flag) || flag in WORKFLOW_SHARED_DEFINITIONS) continue;
        const isAlias = definition.key.endsWith('Alias')
            || canonicalFlags.some(other => other !== flag && CLI[other]?.key === definition.key);
        assert.ok(isAlias || CLI_ONLY_FLAGS[flag], `workflow set ${flag} has no UI control and no CLI-only reason.`);
        assert.ok(!(isAlias && CLI_ONLY_FLAGS[flag]), `${flag} is an alias; drop it from CLI_ONLY_FLAGS.`);
    }
    for (const flag of Object.keys(CLI_ONLY_FLAGS)) {
        assert.ok(CLI[flag] && !uiFlags.has(flag), `CLI_ONLY_FLAGS entry ${flag} is stale.`);
    }

    for (const definition of UI) {
        const surface = validatorSurface(definition.key);
        assert.ok(surface.leaf, `${definition.key} is missing from the ${surface.configName} JSON schema.`);
        const config = validateManagedConfigByName(surface.configName, defaultConfig(surface));
        assert.notEqual(readPath(config, surface.path), undefined, `Runtime validator drops ${definition.key}.`);
    }

    const workflowSchema = CONFIG_SCHEMAS.find(entry => entry.name === 'workflow-config')!.schema;
    for (const [section, sectionSchema] of Object.entries(schemaProperties(workflowSchema))) {
        for (const field of Object.keys(schemaProperties(sectionSchema))) {
            const key = `${section}.${field}`;
            assert.ok(UI_KEYS.has(key) !== Boolean(SCHEMA_ONLY_KEYS[key]),
                `${key}: JSON schema leaf must be a UI setting or listed in SCHEMA_ONLY_KEYS, not both.`);
        }
    }
    for (const key of Object.keys(SCHEMA_ONLY_KEYS)) {
        assert.ok(validatorSurface(key).leaf, `SCHEMA_ONLY_KEYS entry ${key} is stale.`);
    }
});

test('workflow setting types and accepted values agree across CLI, UI and validator', () => {
    const firstFlagByParsedKey = new Map<string, string>();
    for (const [flag, definition] of Object.entries(CLI)) {
        const sameKeyFlag = firstFlagByParsedKey.get(definition.key);
        if (sameKeyFlag) {
            assert.deepEqual(definition.values, CLI[sameKeyFlag].values, `${flag} must accept what ${sameKeyFlag} accepts.`);
        } else {
            firstFlagByParsedKey.set(definition.key, flag);
        }
        if (definition.key.endsWith('Alias')) {
            assert.ok(WORKFLOW_BOOLEAN_SPELLINGS.some(pair => String(pair) === String(definition.values)),
                `${flag} is a boolean shorthand; its values must be one boolean spelling pair.`);
        }
    }

    const sampleBoolean = asUiSetting(UI.find(definition => definition.value_type === 'boolean')!);
    for (const spelling of [...WORKFLOW_BOOLEAN_SPELLINGS.flat(), 'maybe']) {
        let cli: unknown;
        let ui: unknown;
        try { cli = parseBooleanText(spelling, sampleBoolean.flag); } catch { cli = 'rejected'; }
        try { ui = parseUiSettingValue(sampleBoolean, spelling).proposed_value; } catch { ui = 'rejected'; }
        assert.equal(ui, cli, `UI and CLI disagree on boolean spelling '${spelling}'.`);
    }

    for (const definition of UI) {
        const label = `${definition.key} (${definition.flag})`;
        const cli = CLI[definition.flag];
        const uiValues = definition.options.map(option => option.value);
        const surface = validatorSurface(definition.key);
        const leaf = surface.leaf;

        if (definition.value_type === 'boolean' || definition.value_type === 'enum') {
            const mapper = CLI_VALUE_MAPPERS[definition.flag];
            const uiMapper = UI_VALUE_MAPPERS[definition.flag];
            assert.ok(cli.values, `${label}: workflow set help must list the accepted values.`);
            assert.deepEqual(sorted(new Set(cli.values.map(value => mapper ? mapper(value) : value))),
                sorted(new Set(uiValues.map(value => uiMapper ? uiMapper(value) : value))),
                `${label}: CLI values differ from UI options.`);
        } else {
            assert.equal(cli.values, undefined, `${label}: free-form CLI value must not list fixed values.`);
        }

        if (leaf) {
            assert.equal(leaf.type, SCHEMA_TYPE_BY_VALUE_TYPE[definition.value_type], `${label}: JSON schema type differs.`);
            if (definition.value_type === 'enum') {
                assert.deepEqual(sorted(leaf.enum as string[]), sorted(uiValues), `${label}: JSON schema enum differs from UI options.`);
            }
            if (UI_MINIMUM_ABOVE_SCHEMA.has(definition.key)) {
                assert.ok(definition.min !== undefined && leaf.minimum === 1 && definition.min > 1, `${label}: expected schema minimum 1 below the UI minimum.`);
            } else if (leaf.minimum !== undefined && definition.min !== undefined) {
                assert.equal(definition.min, leaf.minimum, `${label}: UI minimum differs from JSON schema.`);
            }
            if (leaf.maximum !== undefined && definition.max !== undefined) {
                assert.equal(definition.max, leaf.maximum, `${label}: UI maximum differs from JSON schema.`);
            }
        }

        for (const value of uiValues) {
            const typed = definition.value_type === 'boolean' ? value === 'true' : value;
            assert.ok(runtimeAccepts(surface, typed), `${label}: runtime validator rejects UI option ${value}.`);
        }
        if (definition.value_type === 'integer' && definition.min !== undefined) {
            assert.ok(!runtimeAccepts(surface, definition.min - 1), `${label}: runtime validator accepts a value below the UI minimum.`);
        }
    }
});

test('workflow setting defaults agree wherever a surface states one', () => {
    for (const definition of UI) {
        const label = definition.key;
        const surface = validatorSurface(definition.key);
        const expected = readPath(defaultConfig(surface), surface.path);
        assert.notEqual(expected, undefined, `${label}: validator default config has no value.`);

        const registryEntry = WORKFLOW_SETTING_REGISTRY.get(definition.id);
        if (registryEntry) {
            assert.deepEqual(registryEntry.default_value, expected, `${label}: registry default differs from validator default.`);
        }
        if (surface.leaf?.default !== undefined) {
            assert.deepEqual(surface.leaf.default, expected, `${label}: JSON schema default differs.`);
        }
        let filled: unknown;
        try {
            filled = readPath(validateManagedConfigByName(surface.configName, withPath(surface, undefined, true)), surface.path);
        } catch {
            filled = undefined; // The validator requires the field and states no default of its own.
        }
        if (filled !== undefined) {
            assert.deepEqual(filled, expected, `${label}: runtime validator fills a different default.`);
        }
        if (definition.options.length > 0 && definition.value_type !== 'enum_list') {
            assert.ok(definition.options.some(option => option.value === String(expected)), `${label}: default is not a UI option.`);
        }
        assert.ok(runtimeAccepts(surface, expected), `${label}: runtime validator rejects its own default.`);
    }
});
