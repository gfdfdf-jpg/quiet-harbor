import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const { referenceStandMatrix, STAGES } = require(path.resolve('scripts/ci/reference-stand-matrix.cjs')) as {
    STAGES: string[];
    referenceStandMatrix: (env: NodeJS.ProcessEnv) => {
        shards: { include: Array<{ os: string; runner: string; shard: number; total: number; review_stacks: string }> };
        systems: { include: Array<{ os: string; runner: string }> } };
};
const env = { STAND_LEVEL: 'full', STAND_LINUX_SHARDS: '10', STAND_WINDOWS_SHARDS: '16', STAND_SEED: '1785881697', STAND_OS: 'both',
    STAND_LINUX_REVIEW_STACKS: 'all', STAND_WINDOWS_REVIEW_STACKS: 'seeded', STAND_PROVIDER: 'Codex' };
test('reference stand dispatch validates and bounds the OS/shard matrix and permits one exact failed shard', () => {
    const matrix = referenceStandMatrix(env);
    assert.equal(matrix.shards.include.length, 26); assert.equal(matrix.systems.include.length, 2);
    for (const [os, total, stacks] of [['linux', 10, 'all'], ['windows', 16, 'seeded']] as const) {
        const rows = matrix.shards.include.filter(row => row.os === os);
        assert.deepEqual(rows.map(row => row.shard), Array.from({ length: total }, (_, index) => index + 1));
        assert.ok(rows.every(row => row.total === total && row.review_stacks === stacks), os);
    }
    // Release defaults run every deep family on every stack on both operating systems.
    const defaults = referenceStandMatrix({ STAND_LEVEL: 'full', STAND_SEED: '1785881697', STAND_OS: 'both', STAND_PROVIDER: 'Codex' });
    assert.deepEqual(defaults.shards.include.filter(row => row.shard === 1).map(row => [row.os, row.total, row.review_stacks]),
        [['linux', 10, 'all'], ['windows', 16, 'all']]);
    assert.deepEqual(referenceStandMatrix({ ...env, STAND_OS: 'windows', STAND_ONLY_SHARD: '13' }).shards.include,
        [{ os: 'windows', runner: 'windows-latest', shard: 13, total: 16, review_stacks: 'seeded' }]);
    assert.deepEqual(referenceStandMatrix({ ...env, STAND_OS: 'linux', STAND_ONLY_SHARD: '7' }).shards.include,
        [{ os: 'linux', runner: 'ubuntu-latest', shard: 7, total: 10, review_stacks: 'all' }]);
    assert.doesNotThrow(() => referenceStandMatrix({ ...env, STAND_SUITE: 'review-matrix', STAND_OS: 'windows', STAND_ONLY_SHARD: '13' }));
    for (const invalid of [{ STAND_LINUX_SHARDS: '129' }, { STAND_WINDOWS_SHARDS: '0' }, { STAND_WINDOWS_SHARDS: '1.5' }, { STAND_OS: 'macos' },
        { STAND_SEED: '-1' }, { STAND_SEED: '4294967296' }, { STAND_PROVIDER: 'injected' }, { STAND_LINUX_REVIEW_STACKS: 'none' },
        { STAND_WINDOWS_REVIEW_STACKS: 'none' }, { STAND_ONLY_SHARD: '11' }, { STAND_ONLY_SHARD: '17' }, { STAND_ONLY_SHARD: '0' }, { STAND_SUITE: 'unknown' },
        { STAND_STAGE: 'unknown' }, { STAND_STAGE: 'JVM' }, { STAND_STAGE: 'jvm', STAND_LEVEL: 'sweep' }])
        assert.throws(() => referenceStandMatrix({ ...env, ...invalid }), JSON.stringify(invalid));
});
test('reference stand stage defaults to the whole stand and each stage keeps the same OS/shard matrix', () => {
    assert.deepEqual(STAGES, ['all', 'jvm', 'js-ts', 'python-go-rust', 'dotnet-php-ruby']);
    const whole = referenceStandMatrix(env);
    assert.deepEqual(referenceStandMatrix({ ...env, STAND_STAGE: 'all' }), whole);
    for (const stage of STAGES) assert.deepEqual(referenceStandMatrix({ ...env, STAND_STAGE: stage }), whole, stage);
    assert.deepEqual(referenceStandMatrix({ ...env, STAND_STAGE: 'python-go-rust', STAND_OS: 'windows', STAND_WINDOWS_SHARDS: '48' }).shards.include.length, 48);
    const workflow = fs.readFileSync(path.resolve('.github/workflows/reference-stand.yml'), 'utf8');
    const input = workflow.slice(workflow.indexOf('      stage:'), workflow.indexOf('\npermissions:'));
    assert.match(input, /type: choice/u);
    assert.match(input, /default: all/u);
    assert.equal(input.match(/options: \[(.+)\]/u)?.[1], STAGES.join(', '));
    assert.match(workflow, /^ {2}STAND_STAGE: \$\{\{ inputs\.stage \}\}$/mu);
    // The stand walk, both matrix workers and the matrix merge judge the same stage.
    assert.equal((workflow.match(/--stage "\$STAND_STAGE"/gu) ?? []).length, 4);
    assert.match(workflow, /Stand stage: %s only/u);
});
test('reference stand is manual only, immutable, bounded, least privilege and uploads partial and merged evidence on failure', () => {
    const workflow = fs.readFileSync(path.resolve('.github/workflows/reference-stand.yml'), 'utf8');
    assert.match(workflow, /^ {2}workflow_dispatch:/mu);
    assert.doesNotMatch(workflow, /^ {2}(?:push|pull_request|schedule|workflow_call|release):/mu);
    assert.match(workflow, /^ {2}contents: read$/mu);
    assert.doesNotMatch(workflow, /(?:contents|actions|id-token): write|secrets: inherit/u);
    assert.ok(workflow.includes('group: ${{ github.workflow }}-${{ github.ref }}'));
    assert.equal((workflow.match(/fail-fast: false/gu) ?? []).length, 2);
    assert.equal((workflow.match(/ref: \$\{\{ github.sha \}\}/gu) ?? []).length, 3);
    assert.equal((workflow.match(/cache: npm/gu) ?? []).length, 2);
    const plan = workflow.slice(workflow.indexOf('  plan:'), workflow.indexOf('  shard:'));
    assert.match(plan, /fetch-depth: 0/u);
    assert.ok(plan.indexOf('Verify pinned native field producer') < plan.indexOf('Validate manual selection'));
    assert.match(plan, /run: node scripts\/ci\/reference-stand-source-fixtures[.]cjs/u);
    // The merged source identity binds process.version: plan resolves one exact Node, every shard and verdict installs it.
    assert.match(plan, /node: \$\{\{ steps\.node\.outputs\.version \}\}/u);
    assert.match(plan, /id: node\n {8}(?:#.*\n {8})*run: echo "version=\$\(node -p process\.versions\.node\)" >> "\$GITHUB_OUTPUT"/u);
    assert.equal((workflow.match(/node-version: \$\{\{ needs\.plan\.outputs\.node \}\}/gu) ?? []).length, 2);
    assert.equal((workflow.match(/node-version:/gu) ?? []).length, 3);
    assert.match(workflow, /shell: bash/u); assert.match(workflow, /command -v icacls/u);
    for (const timeout of workflow.matchAll(/timeout-minutes: (\d+)/gu)) assert.ok(Number(timeout[1]) < 360);
    assert.match(workflow, /name: Upload partial evidence even on failure\n {8}if: always\(\)/u);
    assert.match(workflow, /name: Upload combined verdict and evidence\n {8}if: always\(\)/u);
    assert.match(workflow, /GITHUB_STEP_SUMMARY/u);
    assert.ok(workflow.includes('name: scenarios-${{ matrix.os }}-${{ matrix.shard }}'));
    assert.ok(workflow.includes('!${{ runner.temp }}/reference-shard/walk/scenarios/**'));
    assert.ok(workflow.includes('GARDA_SCENARIO_ARCHIVES: ${{ matrix.os }}'));
    assert.doesNotMatch(workflow, /cat .*summary[.]md.*GITHUB_STEP_SUMMARY/u);
    assert.match(workflow, /steps[.]evidence[.]outputs[.]artifact-url/u);
    assert.match(workflow, /reference-merged\/summary[.]json/u);
    assert.ok(workflow.indexOf('Upload combined verdict and evidence') < workflow.indexOf('Write verdict to job summary'));
    assert.match(workflow, /review-matrix[.]cjs run --shard/u);
    assert.match(workflow, /review-matrix[.]cjs merge --inputs/u);
    assert.match(workflow, /inputs\.suite != 'review-matrix'/u);
    assert.match(workflow, /inputs\.suite != 'stand'/u);
    assert.match(workflow, /does not certify the combined release stand/u);
    assert.match(workflow, /matrix_verdict="\$RUNNER_TEMP\/reference-merged\/review-matrix\/review-matrix-verdict[.]json"/u,
        'A successful matrix-only diagnostic must report its own verdict instead of falsely requiring the skipped stand summary');
    assert.match(workflow, /--report "\$RUNNER_TEMP\/review-matrix-shard\/worker-1"/u);
    assert.match(workflow, /--report "\$RUNNER_TEMP\/review-matrix-shard\/worker-2"/u);
    assert.doesNotMatch(workflow, /--report "\$RUNNER_TEMP\/reference-shard\/review-matrix"/u,
        'New matrix artifacts must not mutate an already sealed reference shard');
    assert.doesNotMatch(workflow, /run:.*\$\{\{ inputs\./u);
    // Each shard runs its own OS's review selection; workflow_dispatch accepts at most 25 inputs (10 before 2025-12-04).
    assert.match(workflow, /STAND_REVIEW_STACKS: \$\{\{ matrix\.review_stacks \}\}/u);
    assert.match(workflow, /--review-stacks "\$STAND_REVIEW_STACKS"/u);
    const inputs = workflow.slice(workflow.indexOf('    inputs:'), workflow.indexOf('\npermissions:'));
    const names = [...inputs.matchAll(/^ {6}([a-z_]+):\r?$/gmu)].map(match => match[1]);
    assert.deepEqual(names, ['level', 'linux_shards', 'windows_shards', 'seed', 'os', 'linux_review_stacks', 'windows_review_stacks', 'provider', 'only_shard', 'suite', 'stage']);
    assert.ok(names.length <= 25);
});
