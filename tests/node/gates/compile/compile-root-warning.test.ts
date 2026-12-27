import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { uncoveredCompileRoots } from '../../../../src/gates/compile/compile-gate';
import type { GitChangeKind } from '../../../../src/core/git-change-classification';
import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../../../../src/core/constants';
import { buildDefaultWorkflowConfig } from '../../../../src/core/workflow-config';
import { runCompileGateCommand } from '../../../../src/cli/commands/gates';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import {
    createTempRepo, getOrchestratorRoot, initializeGitRepo, loadPostPreflightRulePack, loadTaskEntryRulePack,
    runEnterTaskMode, runExplicitPreflight, runHandshakeForTask, runShellSmokeForTask, seedInitAnswers, seedTaskQueue
} from '../../cli/commands/gate-test-helpers';
import { runFullSuiteValidationWithSelection } from '../../task-test-selection-fixtures';

test('multi-root compile warns about omitted modules without claiming coverage of opaque builds', () => {
    const command = 'npm --prefix node-ts run build && mvn -f java-maven/pom.xml compile';
    const swift = 'swift-lib/Package.swift';
    assert.match(uncoveredCompileRoots(command, [swift], '.') ?? '', /Swift .*swift-lib.*workflow set .*--compile-gate-command/u);
    assert.equal(uncoveredCompileRoots(command, ['node-ts/src/app.ts', 'java-maven/App.java'], '.'), null);
    assert.equal(uncoveredCompileRoots(command + ' && swift build --package-path swift-lib', [swift], '.'), null);
    assert.match(uncoveredCompileRoots('node scripts/build.js', [swift], '.') ?? '', /unconfirmed.*swift-lib/u);
    const display = uncoveredCompileRoots(null, ['notes/line\nbreak/Package.swift'], '.') ?? '';
    assert.match(display, /line\\u\{a\}break/u);
    assert.doesNotMatch(display, /\n/u);
});

test('a nested build root does not imply coverage of its siblings', () => {
    const command = 'npm --prefix apps/web run build';
    const swift = 'apps/ios/Package.swift';
    assert.match(uncoveredCompileRoots(command, [swift], '.') ?? '', /Swift .*apps\/ios/u);
    assert.equal(uncoveredCompileRoots(command + ' && swift build --package-path apps/ios', [swift], '.'), null);
});

function workspace(t: TestContext) {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'build-coverage-'));
    const repo = path.join(fixture, 'repo');
    fs.mkdirSync(repo);
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    const pkg = (dir: string, value: Record<string, unknown>) => {
        fs.mkdirSync(path.join(repo, dir), { recursive: true });
        fs.writeFileSync(path.join(repo, dir, 'package.json'), JSON.stringify(value));
    };
    const ts = (dir: string, config: Record<string, unknown> = { files: ['app.ts'] }) => {
        fs.writeFileSync(path.join(repo, dir, 'tsconfig.json'), JSON.stringify(config));
        fs.writeFileSync(path.join(repo, dir, 'app.ts'), 'export {};\n');
    };
    return { repo, pkg, ts };
}

test('only independent roots generate an advisory; named siblings do not cover a new manifest', t => {
    const { repo, pkg, ts } = workspace(t);
    pkg('apps/desktop', { main: './app.ts', scripts: { build: 'tsc' } });
    ts('apps/desktop');
    pkg('notes', { type: 'module', scripts: { lint: 'markdownlint README.md' }, dependencies: { 'markdownlint-cli': '1.0.0' } });
    const command = 'npm --prefix apps/web run build';
    const files = ['apps/desktop/package.json', 'notes/package.json', 'notes/example.js'];
    const warning = uncoveredCompileRoots(command, files, repo) ?? '';
    assert.match(warning, /apps\/desktop.*update.*--compile-gate-command/u);
    assert.doesNotMatch(warning, /notes/u);
    assert.equal(uncoveredCompileRoots(command + ' && npm --prefix apps/desktop run build', files, repo), null);
    assert.equal(uncoveredCompileRoots(command, ['notes/package.json', 'notes/example.js'], repo), null);
    assert.match(uncoveredCompileRoots('node scripts/build.js', files, repo) ?? '', /unconfirmed.*apps\/desktop/u);
    assert.match(uncoveredCompileRoots('node scripts/build.js', files, repo) ?? '', /Automatic matching is inconclusive/u);
    for (const unset of [null, UNCONFIGURED_COMPILE_GATE_COMMAND]) {
        const advisory = uncoveredCompileRoots(unset, files, repo) ?? '';
        assert.match(advisory, /No build command is configured/u);
        assert.doesNotMatch(advisory, /runs the configured build again/u);
    }
    pkg('apps/exports', { name: 'exports', exports: ['./server.js'] });
    fs.writeFileSync(path.join(repo, 'apps/exports/server.js'), 'module.exports = {};\n');
    pkg('apps/default-entry', { name: 'default-entry' });
    fs.writeFileSync(path.join(repo, 'apps/default-entry/index.js'), 'module.exports = {};\n');
    pkg('apps/start-entry', { scripts: { start: 'node src/app.js' } });
    fs.mkdirSync(path.join(repo, 'apps/start-entry/src'));
    fs.writeFileSync(path.join(repo, 'apps/start-entry/src/app.js'), 'module.exports = {};\n');
    pkg('apps/start-dispatcher', { scripts: { start: 'node ../start-entry/src/app.js' } });
    pkg('apps/start-noext', { scripts: { start: 'node ./bin/www' } });
    fs.mkdirSync(path.join(repo, 'apps/start-noext/bin'));
    fs.writeFileSync(path.join(repo, 'apps/start-noext/bin/www'), 'module.exports = {};\n');
    const entries = uncoveredCompileRoots(null, ['apps/exports/package.json', 'apps/default-entry/package.json',
        'apps/start-entry/package.json', 'apps/start-entry/src/app.js', 'apps/start-dispatcher/package.json',
        'apps/start-noext/package.json', 'apps/start-noext/bin/www'], repo) ?? '';
    assert.match(entries, /apps\/exports/u);
    assert.match(entries, /apps\/default-entry/u);
    assert.match(entries, /apps\/start-entry/u);
    assert.match(entries, /apps\/start-noext/u);
    assert.doesNotMatch(entries, /apps\/start-dispatcher/u);
    pkg('apps/large', { main: 'entry.js', description: 'x'.repeat(1024 * 1024) });
    fs.writeFileSync(path.join(repo, 'apps/large/entry.js'), 'module.exports = {};\n');
    assert.match(uncoveredCompileRoots(null, ['apps/large/package.json'], repo) ?? '', /unconfirmed.*apps\/large/u);
});

test('a configured workspace build and pretest cover members, not the aggregator or outside packages', t => {
    const { repo, pkg, ts } = workspace(t);
    pkg('.', { workspaces: ['apps/*'], scripts: { build: 'npm run compile --workspaces', pretest: 'npm run compile --workspaces', test: 'node --test' } });
    pkg('apps/desktop', { name: 'desktop', main: './app.ts', scripts: { compile: 'tsc' } });
    ts('apps/desktop');
    pkg('others/plugin', { name: 'plugin', main: 'app.ts', scripts: { compile: 'tsc' } });
    ts('others/plugin');
    pkg('apps/empty', { name: 'empty', main: 'index.js', scripts: { test: 'node --test' } });
    fs.writeFileSync(path.join(repo, 'apps/empty/index.js'), 'module.exports = {};\n');
    const files = ['apps/desktop/package.json'];
    assert.equal(uncoveredCompileRoots('npm run build', ['package.json', ...files], repo), null);
    assert.match(uncoveredCompileRoots('npm run build', ['others/plugin/package.json'], repo) ?? '', /others\/plugin/u);
    assert.match(uncoveredCompileRoots('npm run compile --workspaces --if-present', ['apps/empty/package.json'], repo) ?? '', /apps\/empty/u);
    assert.equal(uncoveredCompileRoots('npm --ignore-scripts=false test', files, repo), null);
    for (const command of ['npm --ignore-scripts test', 'npm test']) {
        assert.match(uncoveredCompileRoots(command, files, repo) ?? '', /unconfirmed.*apps\/desktop/u);
    }
    assert.match(uncoveredCompileRoots('npm --prefix apps/empty run build --if-present', ['apps/empty/package.json'], repo) ?? '', /apps\/empty/u);
    pkg('.', { scripts: { build: 'npm --prefix apps/desktop run compile' } });
    assert.equal(uncoveredCompileRoots('npm run build', ['package.json', ...files], repo), null);
    pkg('.', { workspaces: ['apps/*'], scripts: { test: 'npm run compile --workspaces && node --test' } });
    assert.equal(uncoveredCompileRoots('npm test', files, repo), null);
    pkg('.', { workspaces: ['x'.repeat(65537)], scripts: { build: 'npm run compile --workspaces' } });
    assert.match(uncoveredCompileRoots('npm run build', files, repo) ?? '', /unconfirmed.*apps\/desktop/u);
    pkg('.', { main: 'app.ts', scripts: { pretest: 'tsc', test: 'node --test' } });
    ts('.');
    assert.equal(uncoveredCompileRoots('npm --ignore-scripts=false test', ['package.json'], repo), null);
    assert.equal(uncoveredCompileRoots('tsc --noEmit', ['package.json'], repo), null);
    assert.match(uncoveredCompileRoots('tsc "--noEmit --noEmit"', ['package.json'], repo) ?? '', /unconfirmed/u);
    pkg('.', { main: 'app.ts', scripts: { prebuild: 'tsc' } });
    for (const command of ['npm --ignore-scripts=false run build --if-present', 'npm --ignore-scripts=false run build']) {
        assert.match(uncoveredCompileRoots(command, ['package.json'], repo) ?? '', /unconfirmed/u);
    }
});

test('matches the actual manifest and excludes skipped or descendant builds', t => {
    const { repo, pkg, ts } = workspace(t);
    pkg('apps/desktop', { name: 'desktop', main: 'app.ts', scripts: { build: 'tsc', './build': 'node --version' } });
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    ts('apps/desktop');
    assert.match(uncoveredCompileRoots('./npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run ./build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build -- --version', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build ../web/app.ts', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/Package.swift'], repo) ?? '', /Swift/u);
    assert.match(uncoveredCompileRoots('gradle :apps:desktop:tools:build', ['apps/desktop/build.gradle'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('gradle :apps:desktop:build --dry-run', ['apps/desktop/build.gradle'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('gradle help -x :apps:desktop:build', ['apps/desktop/build.gradle'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('gradle -p other :apps:desktop:build', ['apps/desktop/build.gradle'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots('swift package --package-path build describe', ['build/Package.swift'], repo) ?? '', /Swift/u);
    assert.match(uncoveredCompileRoots('swift build --package-path apps/desktop --show-bin-path', ['apps/desktop/Package.swift'], repo) ?? '', /Swift/u);
    fs.mkdirSync(path.join(repo, 'apps/api/src/bin'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const cargoWorkspace = '[workspace]\nmembers = ["apps/api"]\ndefault-members = ["apps/api"]\n'
        + '[workspace.metadata]\npackage = { name = "release-tools" }\nnote = """\n[package]\n"""\n';
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), cargoWorkspace);
    fs.writeFileSync(path.join(repo, 'src/main.rs'), 'fn main() {}\n'); // Unused by the virtual workspace.
    fs.writeFileSync(path.join(repo, 'apps/api/Cargo.toml'),
        '# Example delimiter: """\n[ package ]\nname = "api"\nversion = "1.0.0"\nworkspace = "../.."\n'
        + '[package.metadata]\nworkspace = { name = "tool-label" }\n');
    fs.writeFileSync(path.join(repo, 'apps/api/src/bin/cli.rs'), 'fn main() {}\n');
    const rust = ['Cargo.toml', 'apps/api/Cargo.toml'];
    assert.equal(uncoveredCompileRoots(null, ['Cargo.toml'], repo), null);
    assert.equal(uncoveredCompileRoots('cargo build --manifest-path apps/api/Cargo.toml', rust, repo), null);
    assert.match(uncoveredCompileRoots('cargo build --manifest-path apps/api/Cargo.toml --help', rust, repo) ?? '', /apps\/api/u);
    // At a nested path the exact build covers a standalone package, unlike a combined package/workspace.
    fs.unlinkSync(path.join(repo, 'Cargo.toml'));
    const apiPackage = '[package]\nname = "api"\nversion = "1.0.0"\n';
    for (const workspace of [cargoWorkspace.replaceAll('"apps/api"', '"."'), 'workspace = { members = ["."], default-members = ["."] }\n']) {
        fs.writeFileSync(path.join(repo, 'apps/api/Cargo.toml'), workspace + apiPackage);
        for (const command of ['cargo build', 'cargo build --manifest-path apps/api/Cargo.toml']) {
            assert.match(uncoveredCompileRoots(command, ['apps/api/Cargo.toml'], repo) ?? '', /unconfirmed.*Rust \(apps\/api\)/u);
        }
    }
    for (const manifest of [
        'package.name = "api"\npackage.version = "1.0.0"\n',
        'package = { name = "api", version = "1.0.0" }\n',
        '["work\\u0073pace"]\n[package]\nname = "api"\nversion = "1.0.0"\n'
    ]) {
        fs.writeFileSync(path.join(repo, 'apps/api/Cargo.toml'), manifest);
        assert.match(uncoveredCompileRoots('cargo build --manifest-path apps/api/Cargo.toml', ['apps/api/Cargo.toml'], repo) ?? '', /unconfirmed.*apps\/api/u);
    }
    for (const build of ['echo compiled', 'npm --prefix ../web run build', 'cd ../web && tsc']) {
        pkg('apps/desktop', { main: 'app.ts', scripts: { build } });
        assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    }
    assert.match(uncoveredCompileRoots('gradle :apps:desktop:build', ['apps/desktop/build.gradle'], repo) ?? '', /apps\/desktop/u);
    assert.equal(uncoveredCompileRoots('gradle -p apps/desktop build', ['apps/desktop/build.gradle'], repo), null);
    ts('apps/desktop', { files: ['ambient.d.ts'] });
    fs.writeFileSync(path.join(repo, 'apps/desktop/ambient.d.ts'), 'export {};\n');
    pkg('apps/desktop', { main: 'app.ts', scripts: { build: 'tsc' } });
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    ts('apps/desktop', { files: ['ambient.d.ts'], include: ['app.ts'], exclude: ['app.ts'] });
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    fs.mkdirSync(path.join(repo, 'apps/desktop/tools'));
    fs.writeFileSync(path.join(repo, 'apps/desktop/tools/version.ts'), 'export {};\n');
    ts('apps/desktop', { files: ['tools/version.ts'] });
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    ts('apps/desktop', { files: ['app.ts'], compilerOptions: { noCheck: true } });
    pkg('apps/desktop', { main: 'app.ts', scripts: { build: 'tsc --noEmit' } });
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    ts('apps/desktop', { files: ['app.ts'], note: 'x'.repeat(1024 * 1024) });
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    const localConfig = path.join(repo, 'apps/desktop/tsconfig.json');
    const sharedConfig = path.join(repo, 'tsconfig.shared.json');
    fs.writeFileSync(sharedConfig, JSON.stringify({ files: ['app.ts'] }));
    fs.unlinkSync(localConfig);
    fs.linkSync(sharedConfig, localConfig);
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    fs.unlinkSync(localConfig);
    const externalConfig = path.join(path.dirname(repo), 'tsconfig.external.json');
    fs.writeFileSync(externalConfig, JSON.stringify({ files: ['app.ts'] }));
    try {
        fs.symlinkSync(externalConfig, localConfig, 'file');
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error;
        t.diagnostic('File symlinks are unavailable; checking the identity of an alias to the same external fixture.');
        fs.linkSync(externalConfig, localConfig);
    }
    if (fs.lstatSync(localConfig).isSymbolicLink()) {
        assert.equal(fs.realpathSync(localConfig), fs.realpathSync(externalConfig));
    } else {
        const externalIdentity = fs.statSync(externalConfig, { bigint: true });
        const localIdentity = fs.statSync(localConfig, { bigint: true });
        assert.equal(localIdentity.ino, externalIdentity.ino);
        assert.equal(localIdentity.dev, externalIdentity.dev);
    }
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    fs.unlinkSync(localConfig);
    ts('apps/desktop', { files: [], references: [{ path: '../web' }] });
    pkg('apps/desktop', { main: 'app.ts', scripts: { build: 'tsc -b' } });
    assert.match(uncoveredCompileRoots('npm --prefix apps/desktop run build', ['apps/desktop/package.json'], repo) ?? '', /apps\/desktop/u);
    assert.match(uncoveredCompileRoots(null, ['Package.swift'], repo) ?? '', /Swift \(.\)/u);
    assert.equal(uncoveredCompileRoots('swift build', ['Package.swift'], repo), null);
});

test('passed task commands annotate the configured gap without erasing it', t => {
    const { repo, pkg, ts } = workspace(t);
    pkg('.', { scripts: { test: 'npm --prefix apps/desktop run build && node --test' } });
    pkg('apps/desktop', { main: 'app.ts', scripts: { build: 'tsc' } });
    ts('apps/desktop');
    const files = ['apps/desktop/package.json', 'apps/ios/Package.swift', 'apps/other/Package.swift'];
    const configured = 'swift build --package-path apps/other';
    const passed = ['swift build --package-path apps/ios', 'npm test'];
    const configuredGap = 'Configured build coverage is unconfirmed for Node.js or JavaScript (apps/desktop), Swift (apps/ios). ';
    const configuredOnly = uncoveredCompileRoots(configured, files, repo) ?? '';
    assert.ok(configuredOnly.startsWith(configuredGap));
    assert.match(configuredOnly, /compile-gate --compile-command/u);
    const opaque = uncoveredCompileRoots(configured, files, repo, [], ['node scripts/build-extra.mjs']) ?? '';
    assert.ok(opaque.startsWith(configuredGap));
    assert.match(opaque, /Check the successful task commands/u);
    assert.doesNotMatch(opaque, /--compile-command|Successful build coverage for this task only/u);
    const advisory = uncoveredCompileRoots(configured, files, repo, [], passed) ?? '';
    assert.ok(advisory.startsWith(configuredGap
        + 'Successful build coverage for this task only: Node.js or JavaScript (apps/desktop), Swift (apps/ios). '));
    assert.match(advisory, /do not repeat an already completed build/u);
    assert.doesNotMatch(advisory, /apps\/other/u);
    assert.match(uncoveredCompileRoots(configured, files, repo, [], [passed[0]]) ?? '', /for this task only: Swift \(apps\/ios\)\./u);
    assert.equal(uncoveredCompileRoots([configured, ...passed].join(' && '), files, repo, [], passed), null);
});

test('Swift, Dart, Flutter and Elixir projects are confirmed by their exact native commands only', () => {
    const covered: Array<[string, string]> = [
        ['swift build --package-path swift', 'swift/Package.swift'],
        ['dart analyze dart', 'dart/pubspec.yaml'],
        ['flutter.bat analyze', 'pubspec.yaml'],
        ['mix compile', 'mix.exs'],
        ['mix.bat compile --warnings-as-errors', 'mix.exs'],
        ['mix test', 'mix.exs']
    ];
    for (const [command, manifest] of covered) assert.equal(uncoveredCompileRoots(command, [manifest], '.'), null, command);
    for (const [command, manifest] of [
        ['dart pub get --directory dart', 'dart/pubspec.yaml'],
        ['dart analyze other', 'dart/pubspec.yaml'],
        ['dart analyze dart/lib/text.dart', 'dart/pubspec.yaml'],
        ['mix compile', 'elixir/mix.exs'],
        ['mix deps.get', 'mix.exs'],
        ['node scripts/stack-run.mjs elixir compile', 'elixir/mix.exs'],
        ['node scripts/stack-run.mjs swift build', 'swift/Package.swift']
    ]) assert.match(uncoveredCompileRoots(command, [manifest], '.') ?? '', /unconfirmed/u, command);
});

test('a compile result names its unconfirmed builds once and the navigator does not repeat them', async t => {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-build-evidence';
    const bundle = getOrchestratorRoot(repoRoot);
    const countPath = path.join(bundle, 'runtime/fixture-builds.log');
    const config = buildDefaultWorkflowConfig();
    config.compile_gate.command = UNCONFIGURED_COMPILE_GATE_COMMAND;
    config.full_suite_validation.enabled = true;
    config.full_suite_validation.command = 'npm test';
    config.optional_quality_checks.enabled = false;
    fs.writeFileSync(path.join(bundle, 'live/config/workflow-config.json'), JSON.stringify(config));
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'node_modules/\ngarda-agent-orchestrator/runtime/\nTASK.md\n');
    fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({
        scripts: { test: 'npm --prefix apps/test-built run build && node --test tests/fixture-task-validation.test.cjs' }
    }));
    seedTaskQueue(repoRoot, taskId);
    seedInitAnswers(repoRoot);
    const projects = ['apps/compile-built', 'apps/test-built'];
    for (const project of projects) {
        const dir = path.join(repoRoot, project);
        const binaries = path.join(dir, 'node_modules/.bin');
        fs.mkdirSync(binaries, { recursive: true });
        fs.writeFileSync(path.join(binaries, 'tsc.cmd'), '@echo off\r\nnode "%~dp0../../fixture-build.cjs" %*\r\n');
        fs.writeFileSync(path.join(binaries, 'tsc'), '#!/bin/sh\nexec node "$(dirname "$0")/../../fixture-build.cjs" "$@"\n', { mode: 0o755 });
        fs.writeFileSync(path.join(dir, 'fixture-build.cjs'),
            "require('node:fs').appendFileSync(" + JSON.stringify(countPath) + ', ' + JSON.stringify(project + '\n') + ');\n');
        fs.writeFileSync(path.join(dir, 'app.ts'), 'export {};\n');
        fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ files: ['app.ts'] }));
    }
    initializeGitRepo(repoRoot);
    const manifests = projects.map(project => project + '/package.json');
    const intent = 'Report evidence of successful application builds separately from configured coverage';
    const entered = runEnterTaskMode({ repoRoot, taskId, taskSummary: intent, plannedChangedFiles: manifests });
    assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
    assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
    runHandshakeForTask(repoRoot, taskId);
    runShellSmokeForTask(repoRoot, taskId);
    for (const manifest of manifests) {
        fs.writeFileSync(path.join(repoRoot, manifest), JSON.stringify({ main: 'app.ts', scripts: { build: 'tsc --noEmit' } }));
    }
    const preflightPath = runExplicitPreflight(repoRoot, taskId, intent, manifests);
    assert.equal(loadPostPreflightRulePack(repoRoot, taskId, preflightPath).exitCode, 0);
    const gap = 'Configured build coverage is unconfirmed for Node.js or JavaScript (apps/compile-built), Node.js or JavaScript (apps/test-built). ';
    const navigatorWarns = () => resolveNextStep({ repoRoot, taskId }).warnings.some(line => line.startsWith(gap));
    assert.ok(navigatorWarns(), 'the gap must be known while the compile command is still chosen');
    const compile = await runCompileGateCommand({
        repoRoot, taskId, preflightPath, emitMetrics: false, compileCommand: 'npm --prefix apps/compile-built run build'
    });
    assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
    const compileOnly = gap + 'Successful build coverage for this task only: Node.js or JavaScript (apps/compile-built). ';
    assert.ok(compile.outputLines.some(line => line.startsWith('WARNING: ' + compileOnly)), compile.outputLines.join('\n'));
    assert.equal(navigatorWarns(), false);
    assert.equal(fs.readFileSync(countPath, 'utf8'), 'apps/compile-built\n');

    const tests = await runFullSuiteValidationWithSelection({ repoRoot, taskId, preflightPath });
    assert.equal(tests.exitCode, 0, tests.outputText);
    assert.equal(navigatorWarns(), false);
    assert.equal(fs.readFileSync(countPath, 'utf8'), 'apps/compile-built\napps/test-built\n');
});

test('Git change evidence distinguishes new application manifests from edits', t => {
    const { repo, pkg } = workspace(t);
    pkg('apps/web', { main: 'app.ts', scripts: { build: 'tsc' } });
    const files = ['apps/web/package.json'];
    const evidence = (change_kind: GitChangeKind) => [{ path: files[0], change_kind }];
    assert.equal(uncoveredCompileRoots(null, files, repo, evidence('modified')), null);
    assert.equal(uncoveredCompileRoots(null, files, repo, evidence('deleted')), null);
    assert.match(uncoveredCompileRoots(null, files, repo, evidence('added')) ?? '', /apps\/web/u);
});
