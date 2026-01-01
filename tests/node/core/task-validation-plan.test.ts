import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskValidationPlan, declaredValidationCommandTargets, literalValidationValues, taskValidationProcessViolations,
    taskValidationLiteralAssociation, taskValidationRequiresSemanticReview, taskValidationSemanticReviewViolations,
    reusableTaskValidationPlan, type TaskValidationProcessEvidence } from '../../../src/core/task-validation-plan';
import { validationDigest } from '../../../src/core/project-validation-identity';
import { captureIntermediateSelection, completeIntermediateSelection } from '../../../src/core/intermediate-selected-cases';
import { inspectValidationCommand } from '../../../src/core/validation-command-contract';
import { genericBoundCommandTargets } from '../../../src/core/task-validation-plan';
import { changedTaskTestCandidates, getCurrentIntermediateTestTargets } from '../../../src/cli/commands/gate-flows/command-run/intermediate-command-scope';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const sources = ['a/checks/Boundary.java', 'b/checks/Purchase.case'].map(path => ({ path, sha256: 'a'.repeat(64) }));

for (const [command, target] of [
    ['dotnet test --filter FullyQualifiedName~Acme.Specs.CalculatorTests.Adds', 'checks/CalculatorTests.cs'],
    ['go test -run TestAdd ./pkg/calc', 'pkg/calc/calc_test.go'],
    ['go -C go test -count=1 -v ./ratelimit', 'go/ratelimit/bucket_test.go'],
    ['python -m pytest -q checks/test_calc.py::test_add', 'checks/test_calc.py'],
    ['pnpm jest tests/calc.test.ts -t adds', 'tests/calc.test.ts'],
    ['npx vitest run tests/calc.test.ts', 'tests/calc.test.ts'],
    ['mvn test -Dtest=CalculatorTest#adds', 'checks/CalculatorTest.java'],
    ['./gradlew :core:test --tests CalculatorTest.adds', 'checks/CalculatorTest.java'],
    ['cargo test --test calc adds', 'checks/calc.rs'],
    ['swift test --filter Acme.CalculatorTests/testAdds', 'checks/CalculatorTests.swift'],
    ['mix test checks/calc_test.exs:12', 'checks/calc_test.exs'],
    ['dart test checks/calc_test.dart', 'checks/calc_test.dart'],
    ['flutter test checks/calc_test.dart', 'checks/calc_test.dart'],
    ['bundle exec rspec spec/calc_spec.rb:12', 'spec/calc_spec.rb'],
    ['vendor/bin/phpunit checks/CalculatorTest.php', 'checks/CalculatorTest.php']
]) {
    test(`focuses ${target} with ${command}`, t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-selectors-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const file = path.join(root, target);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'fixture');
        const plan = buildTaskValidationPlan(command, [{ path: target, sha256: 'a'.repeat(64) }]);
        assert.equal(plan.targets[0].association, 'literal');
        assert.deepEqual(declaredValidationCommandTargets(command, [target]), [target]);
        const descriptor = inspectValidationCommand(command, 'test').descriptor!;
        const selected = captureIntermediateSelection(root, descriptor, undefined, [target]);
        const bound = completeIntermediateSelection(root, selected);
        assert.deepEqual(genericBoundCommandTargets(command, bound, [target]), [target]);
    });
}

test('a file literal with route brackets binds exactly that path, including the expected-failure selection', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-selector-route-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const target = 'src/routes/[slug]/page.test.ts';
    fs.mkdirSync(path.join(root, 'src/routes/[slug]'), { recursive: true });
    fs.writeFileSync(path.join(root, target), 'fixture');
    const command = `npx vitest run ${target}`;
    assert.equal(buildTaskValidationPlan(command, [{ path: target, sha256: 'a'.repeat(64) }]).targets[0].association, 'literal');
    assert.deepEqual(declaredValidationCommandTargets(command, [target]), [target]);
    // --expect-failure captures the selection with the changed task tests and binds focused paths from it.
    const descriptor = inspectValidationCommand(command, 'test').descriptor!;
    const selected = captureIntermediateSelection(root, descriptor, undefined, [target]);
    assert.deepEqual(getCurrentIntermediateTestTargets(root, command, [target], selected), [target]);
    assert.deepEqual(genericBoundCommandTargets(command, completeIntermediateSelection(root, selected), [target]), [target]);
    for (const other of ['npx vitest run src/routes/*/page.test.ts', 'npx vitest run [slug]/page.test.ts'])
        assert.deepEqual(declaredValidationCommandTargets(other, [target]), [], other);
});

test('name selectors bind only changed task tests, never production files with the same name', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-selector-production-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const changed = ['src/calc.rs', 'tests/calc.rs', 'src/Acme/Calculator.cs', 'tests/Acme/CalculatorTests.cs'];
    for (const file of changed) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'fixture');
    }
    const candidates = changedTaskTestCandidates(root, {}, changed);
    assert.deepEqual(candidates, ['tests/calc.rs', 'tests/Acme/CalculatorTests.cs']);
    for (const [command, expected] of [
        ['cargo test --test calc', ['tests/calc.rs']],
        ['dotnet test --filter FullyQualifiedName~Acme.Calculator', []]
    ] as const) {
        const descriptor = inspectValidationCommand(command, 'test').descriptor!;
        assert.deepEqual(captureIntermediateSelection(root, descriptor, undefined, candidates).sources.map(item => item.path),
            expected, command);
    }
});

test('a declared run filter must match the argument and the exact package under the working directory', () => {
    const command = 'go -C go test -v -count=1 . -run ^TestNormalizeTag$';
    const plan = (path: string, selector: string, cmd = command) =>
        buildTaskValidationPlan(cmd, [{ path, sha256: 'a'.repeat(64) }], { targets: [{ path, selector }] });
    const selector = '^TestNormalizeTag$';
    assert.equal(plan('go/tag_test.go', selector).targets[0].selector, selector);
    assert.throws(() => plan('go/tag_test.go', 'TestNormalizeTag'), /no exact argv association/u);
    assert.throws(() => plan('go/tag_test.go', selector, 'go -C go test -run ^TestNormalizeTag$'), /no exact argv association/u);
    for (const other of ['tag_test.go', 'other/tag_test.go', 'go/sub/tag_test.go', 'go/tag.go'])
        assert.throws(() => plan(other, selector), /no exact argv association/u);
    assert.deepEqual(declaredValidationCommandTargets('go -C=go test ./pkg', ['go/pkg/a_test.go', 'pkg/a_test.go']), ['go/pkg/a_test.go']);
    assert.deepEqual(declaredValidationCommandTargets('go -C ../go test .', ['go/tag_test.go']), []);
    for (const root of ['/go', 'C:/go'])
        assert.deepEqual(declaredValidationCommandTargets(`go -C ${root} test .`, ['go/tag_test.go', 'tag_test.go']), []);
});

test('name-only filters, glob masks and unrelated options do not associate to changed tests', () => {
    assert.deepEqual(declaredValidationCommandTargets('pytest -k test_calc', ['checks/test_calc.py']), []);
    assert.deepEqual(declaredValidationCommandTargets('jest -t calc', ['tests/calc.js']), []);
    assert.deepEqual(declaredValidationCommandTargets('go test ./pkg/...', ['pkg/calc_test.go']), []);
    assert.deepEqual(declaredValidationCommandTargets('cargo test calc', ['checks/calc.rs']), []);
    assert.deepEqual(declaredValidationCommandTargets('mvn -Dtest=Boundary* test', [sources[0].path]), []);
    assert.deepEqual(declaredValidationCommandTargets('pytest --rootdir checks other.py', ['checks/test_calc.py']), []);
});

test('a file hint records source identity without turning a name filter into a literal association', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-selector-hint-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = 'calc.test.js';
    fs.writeFileSync(path.join(root, source), 'fixture');
    const command = 'jest -t adds';
    const descriptor = inspectValidationCommand(command, 'test').descriptor!;
    const selection = captureIntermediateSelection(root, descriptor, [source], [source]);
    assert.deepEqual(selection.sources.map(item => item.path), [source]);
    assert.deepEqual(selection.cases, []);
    assert.deepEqual(genericBoundCommandTargets(command, completeIntermediateSelection(root, selection), [source]), []);
});

test('a task-test-plan literal selector must link to the declared file', () => {
    for (const selector of ['test', 'OtherTest', '-Dtest=OtherTest']) {
        assert.throws(() => buildTaskValidationPlan('mvn -Dtest=OtherTest test', [sources[0]],
            { targets: [{ path: sources[0].path, selector }] }), /exact argv association/u);
    }
    const plan = buildTaskValidationPlan('mvn -Dtest=OtherTest test', [sources[0]],
        { targets: [{ path: sources[0].path, entrypoint: 'test', reason: 'Custom test dispatch.' }] });
    assert.equal(plan.requires_semantic_review, true);
});

test('a module argument binds through an entrypoint and the refusal prints a mapping that works', () => {
    const kotlin = { path: 'kotlin-gradle/src/test/kotlin/lab/PaginationTest.kt', sha256: 'a'.repeat(64) };
    const scala = { path: 'scala/src/test/scala/lab/MoneySplitTest.scala', sha256: 'b'.repeat(64) };
    const wrapper = (module: string) => `pwsh -NoProfile -File scripts/test-all.ps1 -Only ${module}`;
    const command = `${wrapper('kotlin-gradle')} && ${wrapper('scala')}`;
    const refusal = (declaration: Parameters<typeof buildTaskValidationPlan>[2], text = command, targets = [kotlin, scala]) => {
        try { buildTaskValidationPlan(text, targets, declaration); } catch (error) { return (error as Error).message; }
        throw new Error('The plan must be refused.');
    };
    const mapping = (message: string) => JSON.parse(/--task-test-plan '(.*)'/u.exec(message)![1]);
    const message = refusal({ targets: [{ path: kotlin.path, invocation: 0, selector: 'kotlin-gradle' }, { path: scala.path, invocation: 1, selector: 'scala' }] });
    // Both targets are named at once, and a module name never passes as the identity of a test.
    assert.match(message, /PaginationTest\.kt' \(selector 'kotlin-gradle' does not name this test\).*MoneySplitTest\.scala' \(selector 'scala' does not/u);
    const plan = buildTaskValidationPlan(command, [kotlin, scala], mapping(message));
    assert.deepEqual(plan.targets.map(({ path, invocation, selector, association }) => ({ path, invocation, selector, association })), [
        { path: kotlin.path, invocation: 0, selector: 'kotlin-gradle', association: 'symbolic' },
        { path: scala.path, invocation: 1, selector: 'scala', association: 'symbolic' }]);
    assert.equal(plan.requires_semantic_review, true);
    const listed = mapping(refusal({}, wrapper('kotlin-gradle,scala')));
    assert.deepEqual(listed.targets.map((target: { entrypoint: string }) => target.entrypoint), ['kotlin-gradle,scala', 'kotlin-gradle,scala']);
    const opaque = mapping(refusal({}, 'node scripts/check.mjs test', [{ path: 'test/widget.case', sha256: 'c'.repeat(64) }]));
    assert.equal(opaque.targets[0].entrypoint, 'scripts/check.mjs');
});

test('several possible commands are named instead of guessed, and a printed mapping keeps what was declared', () => {
    const order = { path: 'tests/OrderTest.kt', sha256: 'a'.repeat(64) };
    const cart = { path: 'tests/CartTest.kt', sha256: 'b'.repeat(64) };
    const command = 'pwsh -File orders.ps1 && pwsh -File cart.ps1';
    const refusal = (targets: Parameters<typeof buildTaskValidationPlan>[1], declaration: Parameters<typeof buildTaskValidationPlan>[2]) => {
        try { buildTaskValidationPlan(command, targets, declaration); } catch (error) { return (error as Error).message; }
        throw new Error('The plan must be refused.');
    };
    const orders = { path: order.path, invocation: 0, entrypoint: 'orders.ps1', reason: 'orders.ps1 runs OrderTest.' };
    const open = refusal([order, cart], {});
    assert.match(open, /invocation without one: 0 \(pwsh -File orders\.ps1\), 1 \(pwsh -File cart\.ps1\)\./u);
    assert.doesNotMatch(open, /--task-test-plan '/u);
    assert.match(refusal([order, cart], { targets: [orders] }), /invocation without one: 1 \(pwsh -File cart\.ps1\)\./u);
    assert.match(refusal([order], { targets: [orders] }), /^Every declared command needs its own.*1 \(pwsh -File cart\.ps1\)/u);

    const helper = { path: 'tests/helper.kt', sha256: 'c'.repeat(64) };
    const support = [{ path: helper.path, role: 'helper' as const, targets: [order.path] }];
    const chosen = refusal([order, cart, helper], { support, targets: [orders, { path: cart.path, invocation: 1 }] });
    const mapping = JSON.parse(/--task-test-plan '(.*)'/u.exec(chosen)![1]);
    const plan = buildTaskValidationPlan(command, [order, cart, helper], mapping);
    assert.deepEqual(plan.targets.map(({ path, invocation, selector }) => [path, invocation, selector]),
        [[order.path, 0, 'orders.ps1'], [cart.path, 1, 'cart.ps1']]);
    assert.equal(plan.support.length, 1);
});

test('an unexecuted generic declaration binds exact targets without granting execution evidence', () => {
    const targets = sources.map(source => source.path);
    assert.deepEqual(declaredValidationCommandTargets('opaque-check --cases=Boundary,Purchase', targets), targets);
    assert.deepEqual(declaredValidationCommandTargets('opaque-check --cases=OtherBoundary,PurchaseExtra', targets), []);
    assert.deepEqual(declaredValidationCommandTargets('opaque-check Boundary && unrelated Purchase', targets), []);
});

test('literal association is exact across paths, stems, selectors and comma list members', () => {
    assert.deepEqual(literalValidationValues(['-Dtest=Boundary,Purchase']), ['-Dtest=Boundary,Purchase', 'Boundary,Purchase', 'Boundary', 'Purchase']);
    for (const token of ['a/checks/Boundary.java', 'Boundary', '-Dtest=Boundary,Other'])
        assert.ok(taskValidationLiteralAssociation([token], sources[0].path), token);
    for (const token of ['BoundaryExtra', '-Dtest=OtherBoundary', 'prefix/a/checks/Boundary.java.suffix'])
        assert.equal(taskValidationLiteralAssociation([token], sources[0].path), null, token);
});

test('polyglot plan binds each command and cannot omit one target or introduce an unbound invocation', () => {
    const command = 'jvm-check Boundary && unfamiliar-check Purchase';
    const plan = buildTaskValidationPlan(command, sources);
    assert.deepEqual(plan.targets.map(target => target.invocation), [0, 1]);
    assert.throws(() => buildTaskValidationPlan('jvm-check Boundary', sources), /Purchase.*exact argv association/u);
    assert.throws(() => buildTaskValidationPlan(command + ' && unrelated-check', sources), /Every declared command/u);
    assert.throws(() => buildTaskValidationPlan('echo Boundary | hidden-check', sources), /argument syntax/u);
    const repeated = buildTaskValidationPlan('jvm-check Boundary && isolated-jvm-check Boundary', [sources[0]]);
    assert.deepEqual(repeated.targets.map(target => target.invocation), [0, 1]);
});

test('symbolic entrypoint and helper bindings are explicit review claims', () => {
    const inputs = [...sources, { path: 'data/seed.bin', sha256: 'b'.repeat(64) }];
    const plan = buildTaskValidationPlan('project-check local-behavior', inputs, {
        targets: sources.map(source => ({ path: source.path, entrypoint: 'project-check', reason: 'Runs this task behavior.' })),
        support: [{ path: 'data/seed.bin', role: 'fixture', targets: sources.map(source => source.path) }] });
    assert.equal(plan.requires_semantic_review, true);
    assert.equal(plan.support.length, 1);
    assert.throws(() => buildTaskValidationPlan('other-check', inputs, {
        targets: sources.map(source => ({ path: source.path, entrypoint: 'project-check', reason: 'Runs behavior.' })) }), /exact argv association/u);
});

test('only symbolic mappings or changed test-like support add mandatory test review', () => {
    const paths = ['tests/a.test.js', 'tests/b.test.js', 'qa/seed.blob'];
    const inputs = paths.map(path => ({ path, sha256: 'a'.repeat(64) }));
    const regexes = ['(^|/)tests/'];
    for (const role of ['helper', 'fixture', 'runner', 'config'] as const) {
        const plan = buildTaskValidationPlan('own-runner tests/a.test.js', inputs, { support: [
            { path: paths[1], role, targets: [paths[0]] }, { path: paths[2], role, targets: [paths[0]] }] });
        assert.equal(plan.requires_semantic_review, false);
        assert.equal(taskValidationRequiresSemanticReview(plan, ['src/engine.js', paths[1]], regexes), true, role);
        assert.equal(taskValidationRequiresSemanticReview(plan, [paths[1]], regexes, {
            source: { effective_profile: 'free', effective_profile_source: 'built_in' }
        }), true, role);
        assert.equal(taskValidationRequiresSemanticReview(plan, [paths[2]], regexes), false, role);
        assert.equal(taskValidationRequiresSemanticReview(plan, ['src/engine.js'], regexes), false, role);
        assert.match(taskValidationSemanticReviewViolations(plan, [paths[1]], regexes, { code: true }).join(' '), /mandatory test review/u);
        assert.deepEqual(taskValidationSemanticReviewViolations(plan, [paths[1]], regexes, { test: true }), []);
    }
    const literal = buildTaskValidationPlan('own-runner tests/a.test.js', [inputs[0]]);
    assert.equal(taskValidationRequiresSemanticReview(literal, ['src/engine.js'], regexes), false);
    const symbolic = buildTaskValidationPlan('make check', [inputs[0]], { targets: [{ path: paths[0], entrypoint: 'check', reason: 'Runs task behavior.' }] });
    assert.equal(taskValidationRequiresSemanticReview(symbolic, ['src/engine.js'], regexes), true);
});

test('only built-in free trusts declared test entrypoints across runners', () => {
    const source = { effective_profile: 'free', effective_profile_source: 'built_in' };
    for (const [command, path, entrypoint] of [
        ['mvn -o -f app/pom.xml -Dtest=InvoiceTest test', 'app/test/InvoiceTest.java', '-Dtest=InvoiceTest'],
        ['go -C go test -v ./tag', 'go/tag/tag_test.go', './tag'],
        ['go -C go test -v ./other', 'go/tag/tag_test.go', './other'],
        ['cargo test --lib tests::boundary -- --exact', 'src/lib.rs', 'tests::boundary'],
        ['mix test test/tag_test.exs', 'elixir/test/tag_test.exs', 'test/tag_test.exs'],
        ['php run-tests.php', 'tests/InvoiceTest.php', 'run-tests.php'],
        ['make check', 'test/a.js', 'check']
    ] as const) {
        const plan = buildTaskValidationPlan(command, [{ path, sha256: 'a'.repeat(64) }],
            { targets: [{ path, entrypoint, reason: 'Runs the selected test.' }] });
        assert.equal(plan.requires_semantic_review, true);
        assert.equal(taskValidationRequiresSemanticReview(plan, [], [], { source }), false, command);
        assert.deepEqual(taskValidationSemanticReviewViolations(plan, [], [], {}, { source }), []);
        for (const effective_profile of ['fast', 'balanced', 'strict', 'docs-only']) {
            assert.equal(taskValidationRequiresSemanticReview(plan, [], [], { source: { ...source, effective_profile } }), true);
        }
        assert.equal(taskValidationRequiresSemanticReview(plan, [], []), true);
        assert.equal(taskValidationRequiresSemanticReview(plan, [], [], { source: { ...source, effective_profile_source: 'custom' } }), true);
    }
});

test('a 5000-target plan replays captured declarations with zero filesystem or subprocess observations', t => {
    const nativeFs = require('node:fs') as Record<string, unknown>;
    const nativeProcess = require('node:child_process') as Record<string, unknown>;
    const replaced: Array<{ module: Record<string, unknown>; name: string; value: unknown }> = [];
    let probes = 0;
    const targets = Array.from({ length: 5000 }, (_, index) => ({ path: `opaque/check-${index}.case`, sha256: 'a'.repeat(64) }));
    for (const [module, names] of [[nativeFs, ['readFileSync', 'existsSync', 'statSync', 'lstatSync', 'realpathSync']],
        [nativeProcess, ['spawnSync', 'execFileSync']]] as Array<[Record<string, unknown>, string[]]>) {
        for (const name of names) {
            replaced.push({ module, name, value: module[name] });
            module[name] = () => { probes++; throw new Error('Plan projection must use captured facts.'); };
        }
    }
    try {
        const started = performance.now();
        const plan = buildTaskValidationPlan('opaque-runner task-behavior', targets, { targets: targets.map(target => ({
            path: target.path, entrypoint: 'opaque-runner', reason: 'Runs this declared task behavior.' })) });
        assert.equal(plan.targets.length, targets.length);
        assert.equal(probes, 0);
        t.diagnostic(`5000 target declarations: ${(performance.now() - started).toFixed(1)} ms; filesystem/subprocess observations=${probes}`);
    } finally { for (const { module, name, value } of replaced) module[name] = value; }
});

test('process contract rejects partial execution, altered bindings, scope mutations and reversed chronology', () => {
    const plan = buildTaskValidationPlan('jvm-check Boundary && unfamiliar-check Purchase', sources);
    const evidence: TaskValidationProcessEvidence = { schema_version: 1, selection_sha256: validationDigest(plan),
        invocations: plan.descriptor.invocations.map((invocation, index) => ({ ...invocation, invocation: index,
            execution_id: `native-${index}`, cwd: '/workspace', started_at: `2026-11-06T10:00:0${index * 2}.000Z`,
            completed_at: `2026-11-06T10:00:0${index * 2 + 1}.000Z`, exit_code: 0, timed_out: false, cancelled: false,
            output_sha256: 'c'.repeat(64), scope_before: 'd'.repeat(64), scope_after: 'd'.repeat(64) })) };
    assert.deepEqual(taskValidationProcessViolations(plan, evidence), []);
    assert.match(taskValidationProcessViolations(plan, evidence, 'failure').join(' '), /expected RED/u);
    const red = structuredClone(evidence); red.invocations[0].exit_code = 1;
    assert.deepEqual(taskValidationProcessViolations(plan, red, 'failure'), []);
    const malformed = structuredClone(evidence) as unknown as { invocations: Array<{ argv?: unknown }> };
    delete malformed.invocations[0].argv;
    assert.match(taskValidationProcessViolations(plan, malformed).join(' '), /integrity/u);
    for (const mutate of [
        (value: TaskValidationProcessEvidence) => { value.invocations.pop(); },
        (value: TaskValidationProcessEvidence) => { value.selection_sha256 = 'e'.repeat(64); },
        (value: TaskValidationProcessEvidence) => { value.invocations[0].argv.push('other'); },
        (value: TaskValidationProcessEvidence) => { value.invocations[0].scope_after = 'e'.repeat(64); },
        (value: TaskValidationProcessEvidence) => { value.invocations[0].completed_at = '1970-01-01T00:00:00.000Z'; },
        (value: TaskValidationProcessEvidence) => { value.invocations[1].started_at = value.invocations[0].started_at; },
        (value: TaskValidationProcessEvidence) => { value.invocations[1].exit_code = 1; }
    ]) {
        const broken = structuredClone(evidence); mutate(broken);
        assert.match(taskValidationProcessViolations(plan, broken).join(' '), /process integrity/u);
    }
});

test('equivalent reselection retains the original execution chronology but rejects changed inputs and scope', () => {
    const retained = buildTaskValidationPlan('opaque-check Boundary', [sources[0]]);
    retained.binding = { task_id: 'T-1', workspace_root: '/workspace', task_mode_entry_sha256: 'a'.repeat(64),
        preflight_sha256: 'b'.repeat(64), scope_sha256: 'c'.repeat(64), scope_content_sha256: 'd'.repeat(64),
        selected_at: '2026-11-06T10:00:00.000Z' };
    const current = structuredClone(retained);
    current.binding!.selected_at = '2026-11-06T11:00:00.000Z';
    current.binding!.preflight_sha256 = 'e'.repeat(64);
    assert.equal(reusableTaskValidationPlan(current, retained), retained);
    const rebound = structuredClone(current);
    rebound.binding!.task_mode_entry_sha256 = 'f'.repeat(64);
    assert.equal(reusableTaskValidationPlan(rebound, retained), undefined);

    for (const mutate of [
        (value: typeof current) => { value.binding!.scope_content_sha256 = 'f'.repeat(64); },
        (value: typeof current) => { value.binding!.task_mode_entry_sha256 = 'f'.repeat(64); },
        (value: typeof current) => { value.binding!.workspace_root = '/other'; },
        (value: typeof current) => { value.targets[0].sha256 = 'f'.repeat(64); },
        (value: typeof current) => { value.descriptor.invocations[0].argv.push('other'); },
        (value: typeof current) => { value.inputs.push({ path: 'runner', sha256: 'f'.repeat(64) }); }
    ]) {
        const changed = structuredClone(current); mutate(changed);
        assert.equal(reusableTaskValidationPlan(changed, retained), undefined);
    }
});
