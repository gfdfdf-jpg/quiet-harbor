import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND } from '../../../../src/core/constants';
import * as facade from '../../../../src/gates/workflow-config/workflow-config-work';
import { getAuditedWorkflowConfigChangeProvenance } from '../../../../src/gates/workflow-config/workflow-config-work-audit';
import { getWorkflowConfigPreTaskBaselineState } from '../../../../src/gates/workflow-config/workflow-config-work-baseline';
import {
    hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline
} from '../../../../src/gates/workflow-config/workflow-config-work-compatibility';
import {
    hasCompatibleOptionalQualityRuleScopeFilters,
    SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE
} from '../../../../src/gates/workflow-config/workflow-config-work-compatibility-primitives';
import {
    getCurrentWorkflowConfigChanges,
    getWorkflowConfigWorkViolations
} from '../../../../src/gates/workflow-config/workflow-config-work-changes';
import {
    getCurrentWorkflowConfigFileHashes,
    getWorkflowConfigChangedFiles,
    getWorkflowConfigControlPlanePaths,
    normalizeWorkflowConfigFileHashes
} from '../../../../src/gates/workflow-config/workflow-config-work-paths';

const LIVE_CONFIG_PATH = 'garda-agent-orchestrator/live/config/workflow-config.json';

function createTempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'garda-workflow-config-work-'));
}

function removeTempRoot(repoRoot: string): void {
    fs.rmSync(repoRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100
    });
}

describe('workflow config work module boundaries', () => {
    it('refuses missing baseline authority with navigation/reset guidance instead of self-refusing re-entry', () => {
        const violations = getWorkflowConfigWorkViolations({
            changedFiles: [], taskModeEvidence: { task_id: 'T-lost-policy' }, phaseLabel: 'task-test validation',
            baselineFileHashes: {}, currentFileHashes: { [LIVE_CONFIG_PATH]: 'a'.repeat(64) }
        });
        assert.equal(violations.length, 1);
        assert.match(violations[0], /baseline hashes are missing before task-test validation/u);
        assert.match(violations[0], /Run next-step to resolve task-mode policy/u);
        assert.match(violations[0], /reset the task with task-reset and enter it again/u);
        assert.match(violations[0], /do not regenerate its baseline hashes in place/u);
    });

    it('keeps the compatibility facade bound to the extracted operations', () => {
        assert.equal(facade.getWorkflowConfigControlPlanePaths, getWorkflowConfigControlPlanePaths);
        assert.equal(facade.getCurrentWorkflowConfigFileHashes, getCurrentWorkflowConfigFileHashes);
        assert.equal(facade.normalizeWorkflowConfigFileHashes, normalizeWorkflowConfigFileHashes);
        assert.equal(facade.getWorkflowConfigChangedFiles, getWorkflowConfigChangedFiles);
        assert.equal(facade.getWorkflowConfigPreTaskBaselineState, getWorkflowConfigPreTaskBaselineState);
        assert.equal(facade.getAuditedWorkflowConfigChangeProvenance, getAuditedWorkflowConfigChangeProvenance);
        assert.equal(facade.getCurrentWorkflowConfigChanges, getCurrentWorkflowConfigChanges);
        assert.equal(facade.getWorkflowConfigWorkViolations, getWorkflowConfigWorkViolations);
    });

    it('normalizes only workflow-config control-plane hash evidence', () => {
        const templatePath = 'template/config/workflow-config.json';
        assert.deepEqual(normalizeWorkflowConfigFileHashes({
            [LIVE_CONFIG_PATH]: 'A'.repeat(64),
            [templatePath]: 'not-a-hash',
            'README.md': 'B'.repeat(64)
        }), {
            [LIVE_CONFIG_PATH]: 'a'.repeat(64),
            [templatePath]: null
        });
    });

    it('filters, normalizes, de-duplicates, and sorts changed workflow-config paths', () => {
        const templatePath = 'template/config/workflow-config.json';
        assert.deepEqual(getWorkflowConfigChangedFiles([
            templatePath,
            LIVE_CONFIG_PATH.replaceAll('/', '\\'),
            LIVE_CONFIG_PATH,
            'README.md'
        ], [LIVE_CONFIG_PATH, templatePath]), [LIVE_CONFIG_PATH, templatePath]);
    });

    it('reconstructs missing baseline state and current changes without inventing config edits', (t) => {
        const repoRoot = createTempRoot();
        t.after(() => removeTempRoot(repoRoot));
        const currentHashes = { [LIVE_CONFIG_PATH]: null };

        assert.deepEqual(getWorkflowConfigPreTaskBaselineState(repoRoot, currentHashes), {
            changed_files: [],
            compatibility_baseline_files: [],
            git_changed_files: [],
            protected_manifest_changed_files: [],
            protected_manifest_status: 'missing'
        });

        const changes = getCurrentWorkflowConfigChanges(repoRoot, currentHashes, {
            allowProtectedManifestFallback: false
        });
        assert.deepEqual(changes.changed_files, []);
        assert.deepEqual(changes.baseline_file_hashes, currentHashes);
        assert.equal(changes.baseline_source, 'task_mode');
    });

    it('requires guarded task-mode flags unless changed config has accepted provenance', (t) => {
        const repoRoot = createTempRoot();
        t.after(() => removeTempRoot(repoRoot));
        const currentHashes = { [LIVE_CONFIG_PATH]: 'b'.repeat(64) };
        const baselineHashes = { [LIVE_CONFIG_PATH]: 'a'.repeat(64) };

        const provenance = getAuditedWorkflowConfigChangeProvenance({
            repoRoot,
            changedFiles: [LIVE_CONFIG_PATH],
            currentFileHashes: currentHashes,
            taskId: 'T-930-3'
        });
        assert.equal(provenance.accepted, false);
        assert.deepEqual(provenance.unaudited_files, [LIVE_CONFIG_PATH]);

        const blocked = getWorkflowConfigWorkViolations({
            repoRoot,
            changedFiles: [LIVE_CONFIG_PATH],
            taskModeEvidence: { task_id: 'T-930-3' },
            phaseLabel: 'focused validation',
            baselineFileHashes: baselineHashes,
            currentFileHashes: currentHashes
        });
        assert.match(blocked.join('\n'), /without task-mode --orchestrator-work --workflow-config-work/);

        const authorized = getWorkflowConfigWorkViolations({
            changedFiles: [LIVE_CONFIG_PATH],
            taskModeEvidence: {
                task_id: 'T-930-3',
                orchestrator_work: true,
                workflow_config_work: true
            },
            phaseLabel: 'focused validation',
            baselineFileHashes: baselineHashes,
            currentFileHashes: currentHashes
        });
        assert.deepEqual(authorized, []);
    });

    it('accepts the safe compatibility baseline and rejects weakened config', (t) => {
        const repoRoot = createTempRoot();
        t.after(() => removeTempRoot(repoRoot));
        const configPath = path.join(repoRoot, ...LIVE_CONFIG_PATH.split('/'));
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(
            configPath,
            `${JSON.stringify(SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE, null, 2)}\n`,
            'utf8'
        );
        assert.equal(
            hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(repoRoot, LIVE_CONFIG_PATH),
            false
        );

        for (const [command, enabled, unsafe] of [
            [UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND, true, false], ['npm test', false, false], ['npm test', true, false],
            [[UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND], true, true], ['node other.js', true, true], ['node other.js', false, true]
        ] as const) {
            const baseline = SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE;
            fs.writeFileSync(configPath, JSON.stringify({
                ...baseline, full_suite_validation: { ...baseline.full_suite_validation, command, enabled }
            }));
            assert.equal(hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(repoRoot, LIVE_CONFIG_PATH), unsafe, `${command} ${enabled}`);
        }

        for (const approval of [true, false, 'false']) {
            const baseline = SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE;
            fs.writeFileSync(configPath, JSON.stringify({
                ...baseline,
                project_memory_maintenance: {
                    ...baseline.project_memory_maintenance,
                    require_user_approval_for_writes: approval
                }
            }));
            assert.equal(hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(repoRoot, LIVE_CONFIG_PATH),
                typeof approval !== 'boolean');
        }

        fs.writeFileSync(
            configPath,
            `${JSON.stringify({
                ...SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE,
                compact: {
                    ...(SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE.compact as Record<string, unknown>),
                    run_bytes: Number.MAX_SAFE_INTEGER
                }
            }, null, 2)}\n`,
            'utf8'
        );
        assert.equal(
            hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(repoRoot, LIVE_CONFIG_PATH),
            true
        );

        fs.writeFileSync(configPath, '{}\n', 'utf8');
        assert.equal(
            hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(repoRoot, LIVE_CONFIG_PATH),
            true
        );
    });

    it('accepts absent or boolean initial parent-audit settings and detects later edits', (t) => {
        const repoRoot = createTempRoot();
        t.after(() => removeTempRoot(repoRoot));
        const configPath = path.join(repoRoot, ...LIVE_CONFIG_PATH.split('/'));
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        for (const parentAudit of [undefined, { enabled: false }, { enabled: true }]) {
            const config = { ...SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE, parent_audit: parentAudit };
            fs.writeFileSync(configPath, JSON.stringify(config));
            assert.equal(hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(repoRoot, LIVE_CONFIG_PATH), false);
            const hashes = getCurrentWorkflowConfigFileHashes(repoRoot);
            config.parent_audit = { enabled: parentAudit?.enabled !== true };
            fs.writeFileSync(configPath, JSON.stringify(config));
            assert.deepEqual(getCurrentWorkflowConfigChanges(repoRoot, hashes, {
                allowProtectedManifestFallback: false
            }).changed_files, [LIVE_CONFIG_PATH]);
        }
    });

    it('rejects malformed or unknown initial parent-audit settings', (t) => {
        const repoRoot = createTempRoot();
        t.after(() => removeTempRoot(repoRoot));
        const configPath = path.join(repoRoot, ...LIVE_CONFIG_PATH.split('/'));
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        for (const parentAudit of [null, false, 0, [], {}, { enabled: 'false' },
            { enabled: null }, { enabled: false, unknown: true }]) {
            fs.writeFileSync(configPath, JSON.stringify({
                ...SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE, parent_audit: parentAudit
            }));
            assert.equal(hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(repoRoot, LIVE_CONFIG_PATH), true);
        }
    });

    it('keeps optional quality-rule scope filters fail-closed', () => {
        const defaultRule = {
            excluded_scope_categories: ['docs'],
            included_scope_categories: ['mixed'],
            included_changed_file_regexes: ['^src/']
        };
        assert.equal(hasCompatibleOptionalQualityRuleScopeFilters({
            included_scope_categories: ['mixed'],
            included_changed_file_regexes: ['^src/']
        }, defaultRule), true);
        assert.equal(hasCompatibleOptionalQualityRuleScopeFilters({
            included_scope_categories: ['tests'],
            included_changed_file_regexes: ['^src/']
        }, defaultRule), false);
    });

    it('reads the HEAD baseline relative to a project inside a larger Git repository', (context) => {
        const top = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-config-subdir-'));
        context.after(() => fs.rmSync(top, { recursive: true, force: true }));
        const repoRoot = path.join(top, 'project');
        const relativePath = 'config/workflow.json';
        fs.mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, relativePath), '{}\n');
        const git = (...args: string[]) => execFileSync('git', ['-C', top, '-c', 'user.name=Test',
            '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
        git('init');
        git('add', '.');
        git('commit', '-m', 'seed');
        const hash = createHash('sha256').update('{}\n').digest('hex');
        const state = getWorkflowConfigPreTaskBaselineState(repoRoot, { [relativePath]: hash });
        assert.equal(state.changed_files.includes(relativePath), false);
        fs.writeFileSync(path.join(repoRoot, relativePath), '{"changed":true}\n');
        assert.equal(getWorkflowConfigPreTaskBaselineState(repoRoot, { [relativePath]: 'f'.repeat(64) })
            .git_changed_files.includes(relativePath), true);
    });
});
