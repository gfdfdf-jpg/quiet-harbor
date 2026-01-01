import { prepareEmptyWalkWindowsAcl } from './walk-windows-acl-fixture';
import { NODE_WALK_FIXTURE, seedWalkFixture, type WalkFixtureDescriptor } from './walk-fixture';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { walkWorkspaceFingerprint, walkNonGitWorkspaceFingerprint } from './walk-progress';
import { captureWalkOutput as hideConsole } from './walk-output';
import { DEFAULT_BUNDLE_NAME } from '../../../../src/core/constants';
import { PROJECT_MEMORY_REQUIRED_FILE_NAMES } from '../../../../src/core/project-memory';
import { handleSetup } from '../../../../src/cli/commands/setup';
import { runAgentInit } from '../../../../src/lifecycle/agent-init';
import { initializeGitRepo, runGit } from '../../cli/commands/gate-test-helpers';
import { WALK_TASK_ID, type WalkEdit, type WalkScenario } from './walk-types';

const OPTIONAL_REVIEW_SKILLS = ['testing-strategy', 'architecture-review', 'refactor-playbook'];

export function writeTextFile(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
}

function configureBundle(bundleRoot: string, sourceRoot: string, fixture: WalkFixtureDescriptor): void {
    const configPath = path.join(bundleRoot, 'live', 'config', 'workflow-config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, Record<string, unknown>>;
    Object.assign(config.full_suite_validation, { enabled: true, command: fixture.projectTestCommand, timeout_ms: 120_000 });
    config.compile_gate.command = fixture.configuredCompileCommand ?? fixture.compileCommand;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    writeTextFile(path.join(bundleRoot, 'live', 'config', 'review-capabilities.json'), `${JSON.stringify({
        code: true, db: true, security: true, refactor: true, api: true, test: true, performance: true, infra: true, dependency: true
    }, null, 2)}\n`);
    for (const skill of OPTIONAL_REVIEW_SKILLS) {
        writeTextFile(path.join(bundleRoot, 'live', 'skills', skill, 'SKILL.md'), fs.readFileSync(
            path.join(sourceRoot, 'template', 'skill-packs', 'quality-architecture', 'skills', skill, 'SKILL.md'), 'utf8'));
    }
    writeTextFile(path.join(bundleRoot, 'live/skills/devops-k8s/SKILL.md'), fs.readFileSync(
        path.join(sourceRoot, 'template/skill-packs/devops-k8s/skills/devops-k8s/SKILL.md'), 'utf8'));
    const profilesPath = path.join(bundleRoot, 'live', 'config', 'profiles.json');
    const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8')) as {
        built_in_profiles: Record<string, { task_decomposition?: { enabled?: boolean } }>;
    };
    profiles.built_in_profiles.balanced.task_decomposition = { enabled: false };
    fs.writeFileSync(profilesPath, `${JSON.stringify(profiles, null, 2)}\n`, 'utf8');
    const commandsPath = path.join(bundleRoot, 'live', 'docs', 'agent-rules', '40-commands.md');
    fs.writeFileSync(commandsPath, fs.readFileSync(commandsPath, 'utf8').replace(/<[a-z][a-z -]* command>/gu, fixture.compileCommand), 'utf8');
    for (const fileName of PROJECT_MEMORY_REQUIRED_FILE_NAMES) {
        writeTextFile(path.join(bundleRoot, 'live', 'docs', 'project-memory', fileName),
            `# ${fileName}\n\nSynthetic walk fixture memory for ${fileName}.\n`);
    }
}

export async function createWalkTemplate(sourceRoot: string, fixture = NODE_WALK_FIXTURE): Promise<string> {
    const packageJson = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8')) as { name: string; version: string };
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-walk-template-'));
    const bundleRoot = path.join(workspaceRoot, DEFAULT_BUNDLE_NAME);
    runGit(workspaceRoot, ['init']);
    writeTextFile(path.join(bundleRoot, 'runtime', 'init-answers.json'), `${JSON.stringify({
        AssistantLanguage: 'English', AssistantBrevity: 'concise', SourceOfTruth: 'Codex', EnforceNoAutoCommit: 'false',
        ClaudeOrchestratorFullAccess: 'false', TokenEconomyEnabled: 'true', ProviderMinimalism: 'false',
        CollectedVia: 'CLI_NONINTERACTIVE', ActiveAgentFiles: 'AGENTS.md'
    }, null, 2)}\n`);
    if (fixture.id !== NODE_WALK_FIXTURE.id) seedWalkFixture(workspaceRoot, fixture);
    await hideConsole([], () => handleSetup(
        ['--target-root', workspaceRoot, '--no-prompt', '--skip-verify', '--skip-manifest-validation', '--source-of-truth', 'Codex'],
        packageJson, sourceRoot));
    if (fixture.id === NODE_WALK_FIXTURE.id) seedWalkFixture(workspaceRoot, fixture);
    configureBundle(bundleRoot, sourceRoot, fixture);
    runAgentInit({
        targetRoot: workspaceRoot, activeAgentFiles: 'AGENTS.md', projectRulesUpdated: 'yes', skillsPrompted: 'yes',
        ordinaryDocPaths: 'CHANGELOG.md', verifyRunner: () => ({ passed: true }), manifestRunner: () => ({ passed: true })
    });
    fs.writeFileSync(path.join(workspaceRoot, 'TASK.md'), [
        '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
        '|---|---|---|---|---|---|---|---|---|',
        `| ${WALK_TASK_ID} | 🟦 TODO | P1 | testing/synthetic-walk | ${fixture.taskTitle} | fixture | 2026-10-30 | balanced | Synthetic navigator walk. |`,
        ''
    ].join('\n'), 'utf8');
    initializeGitRepo(workspaceRoot);
    return workspaceRoot;
}

export function hashWorkspace(repoRoot: string): string {
    if (!fs.existsSync(path.join(repoRoot, '.git'))) return walkNonGitWorkspaceFingerprint(repoRoot);
    return walkWorkspaceFingerprint(repoRoot,
        runGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).stdout,
        runGit(repoRoot, ['diff']).stdout);
}

/** Workspace plus every runtime artifact and event: what a refusal that claims "Nothing was changed" must leave intact. */
export function hashWalkState(repoRoot: string): string {
    const hash = createHash('sha256').update(hashWorkspace(repoRoot));
    const visit = (directory: string): void => {
        if (!fs.existsSync(directory)) return;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const file = path.join(directory, entry.name);
            hash.update(JSON.stringify([path.relative(repoRoot, file), entry.isDirectory() ? 'directory' : 'file']));
            if (entry.isDirectory()) visit(file);
            else if (entry.isFile()) hash.update(fs.readFileSync(file));
        }
    };
    visit(path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime'));
    return hash.digest('hex');
}

export function applyEdits(repoRoot: string, edits: readonly WalkEdit[]): void {
    for (const edit of edits) {
        const filePath = path.join(repoRoot, edit.path);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        if (edit.replace) {
            const content = fs.readFileSync(filePath, 'utf8');
            if (!content.includes(edit.replace.before)) throw new Error('Missing task edit input: ' + edit.path);
            fs.writeFileSync(filePath, content.replace(edit.replace.before, edit.replace.after), 'utf8');
        }
        fs.appendFileSync(filePath, edit.append, 'utf8');
    }
}

/** HEAD without a subprocess per step: the ref file or packed-refs line, or the detached commit. */
export function readWalkHead(repoRoot: string): string {
    try {
        const gitDir = path.join(repoRoot, '.git');
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (!head.startsWith('ref: ')) return head;
        const ref = head.slice(5);
        const refFile = path.join(gitDir, ref);
        if (fs.existsSync(refFile)) return ref + '@' + fs.readFileSync(refFile, 'utf8').trim();
        const packed = path.join(gitDir, 'packed-refs');
        const line = fs.existsSync(packed) ? fs.readFileSync(packed, 'utf8').split(/\r?\n/u).find(entry => entry.endsWith(' ' + ref)) : undefined;
        return ref + '@' + (line?.split(' ')[0] ?? '');
    } catch {
        return '';
    }
}

// A replay may resolve a different digest than the original schedule. Only the current copy counts.
export function targetsCurrentEntryPair(root: string, targets: readonly (string | null)[]): boolean {
    const file = path.resolve(root, DEFAULT_BUNDLE_NAME, 'runtime/reviews', WALK_TASK_ID + '-task-mode.json');
    if (!targets.includes(file)) return false;
    const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    return targets.includes(file.replace(/\.json$/u, '-' + digest + '.json'));
}

export function prepareWalkRepository(templateRoot: string, scenario: WalkScenario): string {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-walk-'));
    if (scenario.windowsAclInput === 'inherited-trusted') prepareEmptyWalkWindowsAcl(repoRoot);
    fs.cpSync(templateRoot, repoRoot, { recursive: true });
    if (scenario.customLane) {
        writeTextFile(path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'live/config/review-catalog.json'), JSON.stringify({
            version: 1, custom_review_types: [{ id: 'custom-quality', display_label: 'Custom quality', enabled_by_default: false,
                skill_id: 'code-review', trigger: { mode: 'signals', signal_ids: ['path:app'] },
                coverage_category_ids: ['maintainability'], reviewer_role: { role_id: 'quality-reviewer', focus_tags: ['maintainability'] } }]
        }) + '\n');
        const pathsConfigPath = path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'live/config/paths.json');
        const pathsConfig = JSON.parse(fs.readFileSync(pathsConfigPath, 'utf8')) as { triggers: Record<string, string[]> };
        pathsConfig.triggers['custom-quality'] = ['^' + (scenario.fixture ?? NODE_WALK_FIXTURE).primarySource.replaceAll('.', '[.]') + '$'];
        writeTextFile(pathsConfigPath, JSON.stringify(pathsConfig) + '\n');
        const capabilitiesPath = path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'live/config/review-capabilities.json');
        const capabilities = JSON.parse(fs.readFileSync(capabilitiesPath, 'utf8'));
        capabilities['custom-quality'] = true;
        writeTextFile(capabilitiesPath, JSON.stringify(capabilities) + '\n');
    }
    if (scenario.mode || scenario.fullSuitePlacement) {
        const configPath = path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'live/config/workflow-config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { review_execution_policy: { mode: string }; full_suite_validation: { placement: string } };
        if (scenario.mode) config.review_execution_policy.mode = scenario.mode;
        if (scenario.fullSuitePlacement) config.full_suite_validation.placement = scenario.fullSuitePlacement;
        writeTextFile(configPath, JSON.stringify(config, null, 2) + '\n');
    }
    if (scenario.requiredLanes || scenario.reviewOrder || scenario.dependencyGraph || scenario.tryFollowUpDelta !== undefined) {
        const profilesPath = path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'live/config/profiles.json');
        const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8')) as { built_in_profiles: { balanced: {
            review_policy: Record<string, unknown>;
            review_finding_policy: { try_follow_up_delta?: boolean };
            review_remediation_mode_policy: { delta_eligible_review_types: string[] };
            review_dependency_graph?: { preparation_order: string[]; dependencies: Record<string, string[]> };
        } } };
        for (const lane of scenario.requiredLanes ?? []) profiles.built_in_profiles.balanced.review_policy[lane] = true;
        if (scenario.tryFollowUpDelta !== undefined)
            profiles.built_in_profiles.balanced.review_finding_policy.try_follow_up_delta = scenario.tryFollowUpDelta;
        if (scenario.customLane) {
            profiles.built_in_profiles.balanced.review_remediation_mode_policy.delta_eligible_review_types.push('custom-quality');
            profiles.built_in_profiles.balanced.review_remediation_mode_policy.delta_eligible_review_types.sort();
        }
        if (scenario.reviewOrder) profiles.built_in_profiles.balanced.review_dependency_graph = {
            preparation_order: scenario.reviewOrder,
            dependencies: Object.fromEntries(scenario.reviewOrder.map((lane) => [lane, []]))
        };
        if (scenario.dependencyGraph) profiles.built_in_profiles.balanced.review_dependency_graph = scenario.dependencyGraph;
        writeTextFile(profilesPath, JSON.stringify(profiles, null, 2) + '\n');
    }
    if (scenario.profile) {
        const queuePath = path.join(repoRoot, 'TASK.md');
        writeTextFile(queuePath, fs.readFileSync(queuePath, 'utf8').replace('| balanced |', '| ' + scenario.profile + ' |'));
    }
    if (scenario.trackedFiles !== undefined) {
        const scaffold = runGit(repoRoot, ['ls-files']).stdout.trim().split(/\r?\n/u).filter(file => ![(scenario.fixture ?? NODE_WALK_FIXTURE).primarySource, (scenario.fixture ?? NODE_WALK_FIXTURE).primaryTest].includes(file));
        fs.appendFileSync(path.join(repoRoot, '.git/info/exclude'), '\n' + scaffold.map(file => '/' + file).join('\n') + '\n');
        runGit(repoRoot, ['rm', '--cached', '--', ...scaffold]);
        for (let index = 2; index < scenario.trackedFiles; index++) writeTextFile(path.join(repoRoot, 'size-fixture', String(index) + '.ts'), 'export {};\n');
        if (scenario.trackedFiles > 2) runGit(repoRoot, ['add', 'size-fixture']);
        runGit(repoRoot, ['commit', '-qm', 'Seed project size fixture']);
        if (runGit(repoRoot, ['ls-files']).stdout.trim().split(/\r?\n/u).length !== scenario.trackedFiles) throw new Error('Project-size fixture tracked-file count is wrong');
    }
    if (scenario.taskTitle || scenario.taskNotes) {
        const file = path.join(repoRoot, 'TASK.md');
        writeTextFile(file, fs.readFileSync(file, 'utf8')
            .replace((scenario.fixture ?? NODE_WALK_FIXTURE).taskTitle, scenario.taskTitle ?? (scenario.fixture ?? NODE_WALK_FIXTURE).taskTitle)
            .replace('Synthetic navigator walk.', scenario.taskNotes ?? 'Synthetic navigator walk.'));
    }
    scenario.configure?.(repoRoot);
    if (scenario.configure || scenario.mode || scenario.requiredLanes || scenario.reviewOrder || scenario.dependencyGraph || scenario.fullSuitePlacement || scenario.profile || scenario.tryFollowUpDelta !== undefined) {
        const taskQueue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        runAgentInit({
            targetRoot: repoRoot, activeAgentFiles: 'AGENTS.md', projectRulesUpdated: 'yes', skillsPrompted: 'yes',
            ordinaryDocPaths: 'CHANGELOG.md', verifyRunner: () => ({ passed: true }), manifestRunner: () => ({ passed: true })
        });
        writeTextFile(path.join(repoRoot, 'TASK.md'), taskQueue);
    }
    scenario.setup?.(repoRoot);
    return repoRoot;
}
