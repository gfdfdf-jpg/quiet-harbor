import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { normalizeReviewCatalog } from '../../../../src/core/review-catalog';
import type { ReviewCapabilitiesConfigMap } from '../../../../src/core/review-capabilities';
import type { EffectiveReviewExecutionPolicyMode } from '../../../../src/core/review-execution-policy';
import { buildEffectiveReviewSnapshot } from '../../../../src/policy/effective-review-snapshot';
import { resolveProfileReviewCatalogPolicy } from '../../../../src/policy/profile-review-catalog-policy';
import {
    buildTaskProfilePolicySnapshot,
    type TaskProfilePolicySnapshot
} from '../../../../src/policy/task-profile-policy-snapshot';
import {
    buildDefaultWorkflowConfig,
    buildDomainScopeFingerprints,
    buildEventIntegrityHash,
    buildRulePackArtifact,
    buildTaskModeArtifact,
    getWorkspaceSnapshot
} from './next-step-test-support';
import { initGitRepo } from '../git-fixtures';
import { readRulePackStageSha256 } from '../rule-pack/rule-pack-stage-digest';

const TASK_ID = 'T-NEXT-1';
const DEFAULT_APP_SOURCE = 'export const value = 1;\n';
const PREFLIGHT_CHANGED_APP_SOURCE = 'export const value = 1;\n// Review routing fixture change.\n';

let tempRoots: string[] = [];
let sharedRepoTemplateRoot: string | null = null;

function populateTempRepo(repoRoot: string): void {
    fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'agent-rules'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'template', 'docs', 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'bin', 'garda.js'), '#!/usr/bin/env node\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
        '# TASK.md',
        '',
        '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
        '|---|---|---|---|---|---|---|---|---|',
        `| ${TASK_ID} | TODO | P1 | ux/test | Make next-step output executable in tests | gpt-5.4 | 2026-04-25 | balanced | Test queue entry. |`,
        ''
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), DEFAULT_APP_SOURCE, 'utf8');
    writeJson(path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'init-answers.json'), {
        SourceOfTruth: 'Codex'
    });
    for (const ruleFile of [
        '00-core.md',
        '15-project-memory.md',
        '30-code-style.md',
        '35-strict-coding-rules.md',
        '40-commands.md',
        '50-structure-and-docs.md',
        '70-security.md',
        '80-task-workflow.md',
        '90-skill-catalog.md'
    ]) {
        fs.writeFileSync(
            path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'docs', 'agent-rules', ruleFile),
            `# ${ruleFile}\n`,
            'utf8'
        );
    }
    const workflowConfig = buildDefaultWorkflowConfig();
    workflowConfig.full_suite_validation.enabled = false;
    workflowConfig.full_suite_validation.command = 'npm test';
    workflowConfig.review_execution_policy = { mode: 'code_first_optional' };
    workflowConfig.project_memory_maintenance.enabled = false;
    workflowConfig.project_memory_maintenance.mode = 'check';
    writeJson(path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config', 'workflow-config.json'), workflowConfig);
    writeJson(path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config', 'profiles.json'), {
        version: 1,
        active_profile: 'balanced',
        built_in_profiles: {
            balanced: {
                description: 'Balanced test profile',
                depth: 2,
                task_decomposition: { enabled: false },
                review_policy: { code: 'auto', test: 'auto' },
                token_economy: {
                    enabled: true,
                    strip_examples: true,
                    strip_code_blocks: true,
                    scoped_diffs: true,
                    compact_reviewer_output: true
                },
                skills: { auto_suggest: true }
            }
        },
        user_profiles: {}
    });
    fs.writeFileSync(
        path.join(repoRoot, 'template', 'docs', 'prompts', 'review-cycle-auto-split.md'),
        [
            '# Review Cycle Auto-Split Prompt for {{TASK_ID}}',
            '',
            'GuardReason: {{GUARD_REASON}}',
            'Counts: total_non_test_reviews={{TOTAL_NON_TEST_REVIEWS}}; failed_non_test_reviews={{FAILED_NON_TEST_REVIEWS}}; excluded_review_types={{EXCLUDED_REVIEW_TYPES}}',
            'LatestFailedReview: {{LATEST_FAILED_REVIEW}}',
            'SuggestedChildTaskIds: {{SUGGESTED_CHILD_TASK_IDS}}',
            'SuggestedReviewerFollowUpTaskId: {{SUGGESTED_FOLLOWUP_TASK_ID}}',
            '',
            '## Instructions',
            '1. Treat the parent as SPLIT_REQUIRED, create linked parent-derived suffix task IDs, then rerun next-step so the gate moves it to DECOMPOSED.',
            '2. Allocate child ids from {{SUGGESTED_CHILD_TASK_IDS}}.',
            '',
            '## Constraints',
            '- Do not mark the parent DONE merely because child tasks were created.',
            '- Do not hand-edit the parent status to bypass SPLIT_REQUIRED.',
            '- Reviewer follow-ups use {{SUGGESTED_FOLLOWUP_TASK_ID}} style ids.',
            ''
        ].join('\n'),
        'utf8'
    );
}

function getSharedRepoTemplateRoot(): string {
    if (sharedRepoTemplateRoot) {
        return sharedRepoTemplateRoot;
    }
    const templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-next-step-template-'));
    try {
        populateTempRepo(templateRoot);
        seedRunnableFocusedIntermediateCommand(templateRoot, { markTestChanged: false });
        initGitRepo(templateRoot, {
            gitignoreContent: 'TASK.md\ngarda-agent-orchestrator/runtime/\n'
        });
        sharedRepoTemplateRoot = templateRoot;
        return templateRoot;
    } catch (error) {
        fs.rmSync(templateRoot, { recursive: true, force: true });
        throw error;
    }
}

function makeTempRepo(options: { currentSkillBinding?: boolean; currentSkillIds?: readonly string[] } = {}): string {
    const templateRoot = getSharedRepoTemplateRoot();
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-next-step-'));
    try {
        fs.cpSync(templateRoot, repoRoot, { recursive: true });
        if (options.currentSkillBinding) {
            for (const skillId of options.currentSkillIds ?? ['code-review']) {
                const skillPath = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'skills', skillId, 'SKILL.md');
                fs.mkdirSync(path.dirname(skillPath), { recursive: true });
                fs.writeFileSync(skillPath, `# ${skillId} fixture\n`, 'utf8');
            }
            initGitRepo(repoRoot, { gitignoreContent: null, initialCommitMessage: 'current reviewer skill fixture baseline' });
        }
        tempRoots.push(repoRoot);
        return repoRoot;
    } catch (error) {
        fs.rmSync(repoRoot, { recursive: true, force: true });
        throw error;
    }
}

function markTaskInProgress(repoRoot: string, taskId: string): void {
    const taskPath = path.join(repoRoot, 'TASK.md');
    const content = fs.readFileSync(taskPath, 'utf8');
    fs.writeFileSync(
        taskPath,
        content.replace(`| ${taskId} | TODO |`, `| ${taskId} | IN_PROGRESS |`),
        'utf8'
    );
}

function reviewsRoot(repoRoot: string): string {
    return path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
}

function eventsRoot(repoRoot: string): string {
    return path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events');
}

function writeJson(filePath: string, payload: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function sha256Text(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Json(value: unknown): string {
    return sha256Text(`${JSON.stringify(value, null, 2)}\n`);
}

function fileSha256(filePath: string): string {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function appendEvent(
    repoRoot: string,
    taskId: string,
    eventType: string,
    outcome = 'PASS',
    details: Record<string, unknown> = {},
    timestampUtc?: string,
    actor = 'gate'
): { task_sequence: number; prev_event_sha256: string | null; event_sha256: string } {
    const timelinePath = path.join(eventsRoot(repoRoot), `${taskId}.jsonl`);
    const existingLines = fs.existsSync(timelinePath)
        ? fs.readFileSync(timelinePath, 'utf8').split('\n').filter((line) => line.trim())
        : [];
    const taskSequence = existingLines.length + 1;
    const previousEvent = taskSequence > 1
        ? JSON.parse(existingLines[existingLines.length - 1]) as Record<string, unknown>
        : null;
    const previousIntegrity = previousEvent?.integrity && typeof previousEvent.integrity === 'object'
        ? previousEvent.integrity as Record<string, unknown>
        : null;
    const previousEventSha256 = typeof previousIntegrity?.event_sha256 === 'string'
        ? previousIntegrity.event_sha256
        : null;
    const line: Record<string, unknown> = {
        task_id: taskId,
        event_type: eventType,
        outcome,
        actor,
        message: eventType,
        timestamp_utc: timestampUtc || new Date().toISOString(),
        details,
        integrity: {
            schema_version: 2,
            task_sequence: taskSequence,
            prev_event_sha256: previousEventSha256,
            event_sha256: null
        }
    };
    const integrity = line.integrity as Record<string, unknown>;
    integrity.event_sha256 = buildEventIntegrityHash(line);
    const eventSha256 = String(integrity.event_sha256 || '');
    fs.appendFileSync(timelinePath, `${JSON.stringify(line)}\n`, 'utf8');
    return {
        task_sequence: taskSequence,
        prev_event_sha256: previousEventSha256,
        event_sha256: eventSha256
    };
}

function seedStartedTask(repoRoot: string, taskId: string): void {
    const taskModePath = path.join(reviewsRoot(repoRoot), `${taskId}-task-mode.json`);
    const profilePolicySnapshot = buildTaskProfilePolicySnapshot(
        path.join(repoRoot, 'garda-agent-orchestrator'),
        'balanced',
        {
            reviewExecutionPolicyMode: 'code_first_optional',
            reviewExecutionPolicyConfigured: true,
            fullSuiteValidationEnabled: false,
            fullSuiteValidationPlacement: 'after_compile_before_reviews',
            lockTimestampUtc: '2026-04-25T00:00:00.000Z'
        }
    );
    writeJson(taskModePath, buildTaskModeArtifact({
        taskId,
        entryMode: 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: 2,
        effectiveDepth: 2,
        taskSummary: 'Seeded next-step task',
        startBanner: 'Garda captures my mind',
        provider: 'Codex',
        canonicalSourceOfTruth: 'Codex',
        executionProviderSource: 'explicit_provider',
        runtimeIdentityStatus: 'resolved',
        taskProfile: 'balanced',
        profileSelectionSource: 'task_queue',
        activeProfile: 'balanced',
        profileSource: 'built_in',
        runtimeActiveProfile: 'balanced',
        runtimeProfileSource: 'built_in',
        profilePolicySnapshot
    }));
    writeJson(path.join(reviewsRoot(repoRoot), `${taskId}-handshake.json`), { task_id: taskId, status: 'PASS' });
    writeJson(path.join(reviewsRoot(repoRoot), `${taskId}-shell-smoke.json`), { task_id: taskId, status: 'PASS' });
    appendEvent(repoRoot, taskId, 'TASK_MODE_ENTERED', 'PASS', buildTaskModeTimelineDetails(
        taskModePath,
        profilePolicySnapshot
    ));
    seedRulePack(repoRoot, taskId, 'TASK_ENTRY', taskModePath);
    appendEvent(repoRoot, taskId, 'HANDSHAKE_DIAGNOSTICS_RECORDED');
    appendEvent(repoRoot, taskId, 'SHELL_SMOKE_PREFLIGHT_RECORDED');
}

function buildTaskModeTimelineDetails(
    taskModePath: string,
    profilePolicySnapshot: TaskProfilePolicySnapshot
): Record<string, unknown> {
    return {
        artifact_path: normalizeForTimeline(taskModePath),
        start_banner: 'Garda captures my mind',
        canonical_source_of_truth: 'Codex',
        execution_provider_source: 'explicit_provider',
        runtime_identity_status: 'resolved',
        runtime_identity_violations: [],
        profile_policy_snapshot_required: true,
        profile_policy_snapshot_hash: profilePolicySnapshot.snapshot_hash
    };
}

function seedRulePack(repoRoot: string, taskId: string, stage: 'TASK_ENTRY' | 'POST_PREFLIGHT', taskModePath = ''): void {
    const rulePackPath = path.join(reviewsRoot(repoRoot), `${taskId}-rule-pack.json`);
    const artifact = buildRulePackArtifact({
        repoRoot,
        taskId,
        stage,
        taskModePath,
        loadedRuleFiles: [
            '00-core.md',
            '15-project-memory.md',
            '40-commands.md',
            '80-task-workflow.md',
            '90-skill-catalog.md'
        ]
    });
    writeJson(rulePackPath, artifact);
    appendEvent(repoRoot, taskId, 'RULE_PACK_LOADED', 'PASS', {
        stage,
        stage_sha256: readRulePackStageSha256(rulePackPath, stage),
        artifact_path: normalizeForTimeline(rulePackPath)
    });
}

function seedPostPreflightRulePack(repoRoot: string, taskId: string, preflightPath: string, taskModePath = ''): void {
    const rulePackPath = path.join(reviewsRoot(repoRoot), `${taskId}-rule-pack.json`);
    const artifact = buildRulePackArtifact({
        repoRoot,
        taskId,
        stage: 'POST_PREFLIGHT',
        preflightPath,
        taskModePath,
        loadedRuleFiles: [
            '00-core.md',
            '15-project-memory.md',
            '30-code-style.md',
            '35-strict-coding-rules.md',
            '40-commands.md',
            '50-structure-and-docs.md',
            '70-security.md',
            '80-task-workflow.md',
            '90-skill-catalog.md'
        ]
    });
    writeJson(rulePackPath, artifact);
    appendEvent(repoRoot, taskId, 'RULE_PACK_LOADED', 'PASS', {
        stage: 'POST_PREFLIGHT',
        stage_sha256: readRulePackStageSha256(rulePackPath, 'POST_PREFLIGHT'),
        preflight_path: normalizeForTimeline(preflightPath),
        artifact_path: normalizeForTimeline(rulePackPath)
    });
}

function normalizeForTimeline(filePath: string): string {
    return filePath.replace(/\\/g, '/');
}

function writePreflight(
    repoRoot: string,
    taskId: string,
    requiredReviews: Record<string, boolean>,
    options: {
        seedPostPreflight?: boolean;
        reviewPolicyMode?: EffectiveReviewExecutionPolicyMode;
        reviewFindingPolicy?: {
            schema_version: 1;
            policy_id: 'soft' | 'balanced' | 'strict' | 'custom';
            findings: {
                critical: 'fix_now';
                high: 'fix_now' | 'create_follow_up' | 'ignore';
                medium: 'fix_now' | 'create_follow_up' | 'ignore';
                low: 'fix_now' | 'create_follow_up' | 'ignore';
            };
            residual_risk: 'fix_now' | 'create_follow_up' | 'ignore';
        };
        reviewFollowUpPolicy?: {
            schema_version: 1;
            materialization_mode: 'per_finding' | 'grouped_by_parent';
        };
        reviewFollowUpTaskClosurePolicy?: {
            schema_version: 1;
            eligible: boolean;
            configured: boolean;
            valid: boolean;
            provenance: 'per_finding' | 'grouped_by_parent' | null;
            source_notes_sha256: string | null;
            skip_low_findings: boolean;
            forbid_child_tasks: boolean;
            diagnostics: string[];
        };
        changedFiles?: string[];
        includeDomainScopeFingerprints?: boolean;
    } = {}
): string {
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const changedFiles = options.changedFiles || ['src/app.ts'];
    const appPath = path.join(repoRoot, 'src', 'app.ts');
    if (
        changedFiles.includes('src/app.ts')
        && fs.existsSync(appPath)
        && fs.readFileSync(appPath, 'utf8') === DEFAULT_APP_SOURCE
    ) {
        fs.writeFileSync(appPath, PREFLIGHT_CHANGED_APP_SOURCE, 'utf8');
    }
    const snapshot = getWorkspaceSnapshot(repoRoot, 'explicit_changed_files', true, changedFiles);
    const domainScopeFingerprints = options.includeDomainScopeFingerprints
        ? buildDomainScopeFingerprints({
            repoRoot,
            detectionSource: snapshot.detection_source,
            includeUntracked: snapshot.include_untracked,
            changedFiles
        })
        : null;
    const reviewPolicyMode = options.reviewPolicyMode || 'code_first_optional';
    const catalog = normalizeReviewCatalog(
        { version: 1, custom_review_types: [] },
        { knownSkillIds: [] }
    );
    const taskMode = JSON.parse(
        fs.readFileSync(path.join(reviewsRoot(repoRoot), `${taskId}-task-mode.json`), 'utf8')
    ) as Record<string, unknown>;
    const frozenProfileSnapshot = taskMode.profile_policy_snapshot as TaskProfilePolicySnapshot;
    const profilePolicy = resolveProfileReviewCatalogPolicy(
        frozenProfileSnapshot.source.effective_profile,
        frozenProfileSnapshot.review_lane_selection.profile_review_policy,
        frozenProfileSnapshot.review_lane_selection.review_capabilities as ReviewCapabilitiesConfigMap,
        catalog
    );
    const effectiveReviewSnapshot = buildEffectiveReviewSnapshot({
        catalog,
        profilePolicy,
        profileSnapshotSha256: frozenProfileSnapshot.snapshot_hash,
        legacyRequiredReviews: requiredReviews,
        scopeCategory: 'code',
        taskIntent: 'Exercise failed review routing',
        changedFiles,
        taskTriggers: {},
        reviewExecutionPolicyMode: reviewPolicyMode,
        reviewDependencyGraph: null,
        fullSuiteValidation: {
            enabled: false,
            placement: 'after_compile_before_reviews'
        },
        includeDependencyGraph: true
    });
    writeJson(preflightPath, {
        task_id: taskId,
        detection_source: snapshot.detection_source,
        mode: 'FULL_PATH',
        scope_category: 'code',
        metrics: {
            changed_lines_total: snapshot.changed_lines_total,
            changed_files_sha256: snapshot.changed_files_sha256,
            scope_content_sha256: snapshot.scope_content_sha256,
            scope_sha256: snapshot.scope_sha256,
            ...(domainScopeFingerprints ? { domain_scope_fingerprints: domainScopeFingerprints } : {})
        },
        required_reviews: requiredReviews,
        changed_files: changedFiles,
        profile_policy_snapshot: {
            snapshot_hash: frozenProfileSnapshot.snapshot_hash,
            ...(options.reviewFindingPolicy
                ? { review_finding_policy: options.reviewFindingPolicy }
                : {}),
            ...(options.reviewFollowUpPolicy
                ? { review_follow_up_policy: options.reviewFollowUpPolicy }
                : {}),
            ...(options.reviewFollowUpTaskClosurePolicy
                ? { review_follow_up_task_closure_policy: options.reviewFollowUpTaskClosurePolicy }
                : {})
        },
        review_execution_policy: {
            mode: reviewPolicyMode,
            visible_summary_line: `Review execution policy: ${reviewPolicyMode}`,
            dependency_graph: effectiveReviewSnapshot.review_dependency_graph
        },
        effective_review_snapshot: effectiveReviewSnapshot
    });
    appendEvent(repoRoot, taskId, 'PREFLIGHT_CLASSIFIED', 'INFO', {
        output_path: normalizeForTimeline(preflightPath),
        effective_review_snapshot: effectiveReviewSnapshot
    });
    if (options.seedPostPreflight !== false) {
        seedPostPreflightRulePack(
            repoRoot,
            taskId,
            preflightPath,
            path.join(reviewsRoot(repoRoot), `${taskId}-task-mode.json`)
        );
    }
    return preflightPath;
}

function seedCompilePass(
    repoRoot: string,
    taskId: string,
    timestampUtc?: string,
    changedFiles: string[] = ['src/app.ts']
): void {
    const preflightPath = path.join(reviewsRoot(repoRoot), `${taskId}-preflight.json`);
    const snapshot = getWorkspaceSnapshot(repoRoot, 'explicit_changed_files', true, changedFiles);
    writeJson(path.join(reviewsRoot(repoRoot), `${taskId}-compile-gate.json`), {
        timestamp_utc: timestampUtc || new Date().toISOString(),
        task_id: taskId,
        event_source: 'compile-gate',
        status: 'PASSED',
        outcome: 'PASS',
        preflight_path: preflightPath.replace(/\\/g, '/'),
        preflight_hash_sha256: fileSha256(preflightPath),
        scope_detection_source: snapshot.detection_source,
        scope_include_untracked: snapshot.include_untracked,
        scope_changed_files: snapshot.changed_files,
        scope_changed_files_count: snapshot.changed_files_count,
        scope_changed_lines_total: snapshot.changed_lines_total,
        scope_changed_files_sha256: snapshot.changed_files_sha256,
        scope_content_sha256: snapshot.scope_content_sha256,
        scope_sha256: snapshot.scope_sha256
    });
    appendEvent(repoRoot, taskId, 'COMPILE_GATE_PASSED', 'PASS', {}, timestampUtc);
}

function seedRunnableFocusedIntermediateCommand(
    repoRoot: string,
    options: { markTestChanged?: boolean } = {}
): void {
    const scriptPath = path.join(repoRoot, 'scripts', 'node-foundation', 'build-scripts.cjs');
    const npmTestScriptPath = path.join(repoRoot, 'scripts', 'node-foundation', 'npm-focused-test.cjs');
    const testPath = path.join(repoRoot, 'tests', 'node', 'gates', 'focused-evidence.test.ts');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.writeFileSync(
        testPath,
        options.markTestChanged === false
            ? 'export {};\n'
            : 'export {};\n// Focused evidence fixture change.\n',
        'utf8'
    );
    fs.writeFileSync(
        scriptPath,
        [
            "if (process.argv[2] !== 'test.js' || process.argv[3] !== 'tests/node/gates/focused-evidence.test.ts') process.exit(2);",
            "console.log('focused evidence fixture passed');",
            ''
        ].join('\n'),
        'utf8'
    );
    fs.writeFileSync(
        npmTestScriptPath,
        [
            "if (process.argv[2] !== 'tests/node/gates/focused-evidence.test.ts') process.exit(2);",
            "console.log('npm focused evidence fixture passed');",
            ''
        ].join('\n'),
        'utf8'
    );
    writeJson(path.join(repoRoot, 'package.json'), {
        private: true,
        scripts: {
            test: 'node scripts/node-foundation/npm-focused-test.cjs'
        }
    });
}

function cleanupReviewFailureWorkspaces(): void {
    for (const tempRoot of tempRoots) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    tempRoots = [];
    if (sharedRepoTemplateRoot) {
        fs.rmSync(sharedRepoTemplateRoot, { recursive: true, force: true });
        sharedRepoTemplateRoot = null;
    }
}

export {
    TASK_ID,
    appendEvent,
    cleanupReviewFailureWorkspaces,
    eventsRoot,
    fileSha256,
    getSharedRepoTemplateRoot,
    makeTempRepo,
    markTaskInProgress,
    normalizeForTimeline,
    reviewsRoot,
    seedCompilePass,
    seedRulePack,
    seedRunnableFocusedIntermediateCommand,
    seedStartedTask,
    sha256Json,
    sha256Text,
    writeJson,
    writePreflight
};
