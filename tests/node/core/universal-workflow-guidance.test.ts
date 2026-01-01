import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { buildDefaultWorkflowConfig } from '../../../src/core/workflow-config';
import {
    formatOptionalQualityChecksRuleSetDiagnostics, mergeOptionalQualityChecksWithBaseline, normalizeOptionalQualityChecksConfig
} from '../../../src/core/optional-quality-checks';
import {
    EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_PROMPTS, TRUST_BOUNDARY_ANALYSIS_RULE_ID, TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT, TRUST_BOUNDARY_ANALYSIS_RULE_TITLE
} from '../../../src/core/trust-boundary-analysis';
import { buildFullSuitePerformanceGuidance } from '../../../src/gates/full-suite/full-suite-validation-config';

const HISTORICAL_BUILT_IN_PROMPT = 'For security, authorization, protected-control-plane, recovery, evidence, or artifact-trust changes, provide a compact trust_boundary_matrix. Name every trust boundary and record its authority source, mutable inputs, immutable or integrity-bound evidence, canonical reconstruction, TOCTOU or replay behavior, and targeted negative paths with test evidence. Every negative-path evidence_files entry must use path#exact test name, scenario must equal that declared test name, and the named test callback must contain a direct assertion statement outside conditional control flow or a nested callback. Happy-path evidence alone is not sufficient.';

function trustRule(config: ReturnType<typeof buildDefaultWorkflowConfig>['optional_quality_checks']) {
    const rule = config.rules.find(item => item.id === TRUST_BOUNDARY_ANALYSIS_RULE_ID);
    assert.ok(rule);
    return rule;
}

test('ordinary trust guidance binds source and case evidence without JS callback requirements', () => {
    const defaults = buildDefaultWorkflowConfig();
    const template = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'template/config/workflow-config.json'), 'utf8'));
    const prompt = trustRule(defaults.optional_quality_checks).prompt;
    assert.equal(prompt, TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT);
    assert.equal(trustRule(template.optional_quality_checks).prompt, prompt);
    assert.doesNotMatch(prompt, /named test callback|direct assertion statement|scenario must equal that declared test name/u);
    assert.match(prompt, /source/u);
    assert.match(prompt, /selector/u);
    assert.match(prompt, /execution/u);
    assert.match(prompt, /Does the code check the data it receives, and what does it do when the data is missing, wrong, repeated, outdated or belongs to someone else\?/u);
    // The wording is plain, but every field and every evidence rule of the earlier text is still there.
    const earlier = EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_PROMPTS[1];
    assert.ok(prompt.endsWith(earlier.slice(earlier.indexOf('Cite each negative-path source'))));
    for (const field of ['trust boundary', 'authority source', 'mutable inputs', 'immutable or integrity-bound evidence', 'canonical reconstruction']) {
        assert.ok(earlier.includes(field) && prompt.includes(field), field);
    }
});

test('normal load and update replace the exact historical built-in prompt while preserving local choices', () => {
    assert.equal(EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_PROMPTS[0], HISTORICAL_BUILT_IN_PROMPT);
    for (const shipped of EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_PROMPTS) assertShippedPromptIsReplaced(shipped);
});

function assertShippedPromptIsReplaced(shipped: string): void {
    const defaults = buildDefaultWorkflowConfig().optional_quality_checks;
    const existing = structuredClone(defaults);
    const original = trustRule(existing);
    original.prompt = shipped;
    // Shipped together with these prompts.
    original.id = 'trust_boundary_adversarial_analysis';
    original.title = 'Trust-boundary and adversarial-path analysis';
    original.enabled = false;
    original.excluded_scope_categories = ['doc-only'];
    original.included_changed_file_regexes = ['(^|/)security/'];
    const preserved = structuredClone(original);
    for (const result of [normalizeOptionalQualityChecksConfig(existing), mergeOptionalQualityChecksWithBaseline(defaults, existing)]) {
        assert.deepEqual(trustRule(result), {...preserved, id: 'wrong_input_handling',
            title: 'Handling of wrong or outdated input and state', prompt: TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT});
        assert.equal(result.rules.length, existing.rules.length, 'The renamed rule is not added a second time');
        assert.equal(formatOptionalQualityChecksRuleSetDiagnostics(existing), null);
        assert.equal(result.enabled, existing.enabled);
        assert.equal(result.review_failure_cadence_interval, existing.review_failure_cadence_interval);
    }
    assert.deepEqual(existing.rules.find(rule => rule.id === preserved.id), preserved);
}

test('ordinary load and older-baseline update retain a custom trust-boundary prompt and title', () => {
    const defaults = buildDefaultWorkflowConfig().optional_quality_checks;
    for (const baseline of [defaults.baseline_version, '2025-custom-install']) {
        const existing = structuredClone(defaults);
        existing.baseline_version = baseline;
        const original = trustRule(existing);
        original.id = 'trust_boundary_adversarial_analysis';
        original.title = 'Project-specific trust boundary';
        original.prompt = 'Verify our explicit source identities and case selectors against authentic execution.';
        original.enabled = false;
        original.excluded_scope_categories = ['doc-only'];
        original.included_changed_file_regexes = ['(^|/)security/'];
        const preserved = structuredClone(original);
        for (const result of [normalizeOptionalQualityChecksConfig(existing), mergeOptionalQualityChecksWithBaseline(defaults, existing)]) {
            assert.deepEqual(trustRule(result), {...preserved, id: 'wrong_input_handling'});
        }
    }
});

test('a project rule that already uses the new built-in id is kept beside the renamed built-in rule', () => {
    const defaults = buildDefaultWorkflowConfig().optional_quality_checks;
    const existing = structuredClone(defaults);
    existing.baseline_version = '2025-custom-install';
    const own = { id: 'wrong_input_handling', title: 'Our input rule', prompt: 'Check our own import formats.', enabled: false };
    Object.assign(trustRule(existing), { id: 'trust_boundary_adversarial_analysis', enabled: true });
    existing.rules.unshift(own);
    const updated = mergeOptionalQualityChecksWithBaseline(defaults, existing);
    for (const result of [normalizeOptionalQualityChecksConfig(existing), updated, mergeOptionalQualityChecksWithBaseline(defaults, updated)]) {
        const ids = result.rules.map(rule => rule.id);
        assert.equal(new Set(ids).size, ids.length);
        assert.equal(trustRule(result).title, TRUST_BOUNDARY_ANALYSIS_RULE_TITLE);
        assert.equal(trustRule(result).enabled, true);
        assert.deepEqual(result.rules.filter(rule => rule.title === own.title), [{ ...own, id: 'project_wrong_input_handling' }]);
    }
});

test('suite guidance retains the configured command without inventing a package-manager fallback', () => {
    for (const command of ['checks verify all', 'mvn -o test', 'npm test', 'npm run test:sharded']) {
        const guidance = buildFullSuitePerformanceGuidance(command);
        assert.equal(guidance.fallback_command, null);
        assert.equal(guidance.mandatory_boundary, 'mandatory task-test evidence; not a smoke, fast, or release-smoke substitute');
        assert.equal(guidance.optimized_command, command === 'npm run test:sharded' ? command : null);
    }
});
