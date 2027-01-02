import * as fs from 'node:fs';
import * as path from 'node:path';
import type { StandFinding } from '../../../../scripts/node-foundation/synthetic/model';
import { fileDigest } from './stand-baselines';
import { buildStandSummary, renderStandSummary, type SummaryInput } from './stand-summary';
import { atomicWalkJson, atomicWalkText, assertWalkResumeIdentity, readWalkResultIndex, walkResultIndex, walkHash, WalkRunStore, type WalkResultIndex } from './walk-run-store';
import { compactWalkResult } from './walk-merge-records';
import { batchSweepFamilies, shardPlan, sweepWork, SWEEP_BASELINES, workIds, type StandShard, type WalkWork } from './walk-sharding';
import { walkRunPlan } from './walk-plan';
import { WALK_SCENARIOS } from './walk-scenarios';
import type { WalkResult } from './navigator-walk';
import { judgeWalk } from './walk-verdict';
import { collectFieldDecisions, readFieldDecisions } from './walk-field-decisions';
import { renderWalkReport, retainWalkEvidence } from './walk-report';
import { verdictResult } from './walk-metrics';
import { platformCounterBaseline } from './walk-platform-baselines';
import { propertyTrace, readStandProperties } from './stand-properties';
import { standCheckPlan } from './stand-check-plan';

export interface ShardIdentity {
    source: unknown; level: string; seed: string; provider: string; reviewStacks: string; only: string | null; ci: boolean; quiet?: boolean;
    /** Present only for a release stage of the full stand; absent means every stack. */
    stage?: string;
}
interface ShardArtifact {
    schema: 1; kind: 'partial'; identity: ShardIdentity; shard: StandShard;
    scenarioSetHash: string; scenarioIds: string[]; assigned: string[];
    files: Record<string, string>; summaryInput: SummaryInput; digest: string;
}
function read<T>(file: string): T { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
function evidenceFiles(root: string, directory = root): string[] {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(directory, entry.name), relative = path.relative(root, file).replace(/\\/gu, '/');
        if (entry.isSymbolicLink()) throw new Error('Shard evidence cannot contain a symlink: ' + relative);
        // Source bytes are already bound by run-inputs.json; worker copies are diagnostic, not acceptance evidence.
        if (relative === 'walk/run-inputs' || /^(?:walk\/)?(?:full|ordinary|sweep|baselines)-job-\d+$/u.test(relative)) return [];
        if (entry.isDirectory()) return evidenceFiles(root, file);
        return entry.isFile() && !['summary.md', 'summary.json', 'shard-result.json'].includes(relative) ? [relative] : [];
    }).sort();
}
export function sealReferenceShard(output: string, identity: ShardIdentity, shard: StandShard, input: SummaryInput): void {
    const plan = read<ReturnType<typeof shardPlan>>(path.join(output, 'walk/shard-plan.json'));
    const files = Object.fromEntries(evidenceFiles(output).map(file => [file, fileDigest(path.join(output, file))]));
    const { shard: _shard, ...commonIdentity } = identity as ShardIdentity & { shard?: StandShard | null };
    const value = { schema: 1 as const, kind: 'partial' as const, identity: commonIdentity, shard, ...plan, files,
        summaryInput: { ...input, walk: undefined, traceability: undefined, progress: undefined } };
    atomicWalkJson(path.join(output, 'shard-result.json'), { ...value, digest: walkHash(value) });
}
function readEnvelope(file: string): ShardArtifact {
    const artifact = read<ShardArtifact>(file), { digest, ...body } = artifact;
    if (artifact.schema !== 1 || artifact.kind !== 'partial' || digest !== walkHash(body)) throw new Error('Tampered shard envelope: ' + file);
    return artifact;
}
function validateEvidence(root: string, artifact: ShardArtifact): void {
    for (const [name, sha] of Object.entries(artifact.files)) {
        const target = path.resolve(root, name), relative = path.relative(root, target);
        if (relative.startsWith('..') || path.isAbsolute(relative) || fs.lstatSync(target).isSymbolicLink()
            || fileDigest(target) !== sha) throw new Error('Tampered shard evidence: ' + name);
    }
    if (walkHash(evidenceFiles(root)) !== walkHash(Object.keys(artifact.files).sort())) throw new Error('Shard evidence file set differs');
}

type FetchScenarios = (shard: number, directory: string) => void;

/** Only the directory created here is temporary. Keep the envelopes and the remote raw archives intact. */
function* verifiedInputs(files: string[], artifacts: ShardArtifact[], families: Set<string>, fetch?: FetchScenarios) {
    for (const [index, artifact] of artifacts.entries()) {
        const root = path.dirname(files[index]);
        const directory = path.join(root, 'walk/scenarios');
        const download = fetch && Object.keys(artifact.files).some(name => name.startsWith('walk/scenarios/'));
        if (download) fs.mkdirSync(directory);
        try {
            if (download) {
                try { fetch(artifact.shard.index, directory); }
                catch (error) {
                    // Retry transport once in an empty directory. Never retry a failed integrity check.
                    progress('retrying download of shard ' + artifact.shard.index + ': ' + String(error));
                    fs.rmSync(directory, { recursive: true, force: true });
                    fs.mkdirSync(directory);
                    fetch(artifact.shard.index, directory);
                }
            }
            validateEvidence(root, artifact);
            if (download) {
                const store = new WalkRunStore(path.join(root, 'walk'), walkHash(read(path.join(root, 'walk/run-manifest.json'))));
                for (const name of Object.keys(artifact.files).filter(file => file.startsWith('walk/families/'))) {
                    const { ids } = read<{ ids: string[] }>(path.join(root, name));
                    if (!Array.isArray(ids) || name !== 'walk/families/' + walkHash(ids) + '.json') throw new Error('Invalid family marker');
                    store.verifyFamily(ids);
                    families.add(artifact.shard.index + ':' + walkHash(ids));
                }
            }
            yield { artifact, root };
        } finally {
            if (download) fs.rmSync(directory, { recursive: true, force: true });
        }
    }
}

function discover(directory: string): string[] {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('Shard input cannot be a symlink');
        return entry.isDirectory() ? discover(file) : entry.name === 'shard-result.json' ? [file] : [];
    });
}
function progress(text: string): void { console.log('[merge] ' + text); }
/** Missing/duplicate/mixed/tampered inputs throw before a verdict can be produced. */
export function mergeReferenceShards(inputs: string, output: string, source: unknown, fetch?: FetchScenarios) {
    const started = Date.now(), files = discover(path.resolve(inputs)), artifacts = files.map(readEnvelope);
    progress('verified ' + artifacts.length + ' shard envelopes in ' + Math.round((Date.now() - started) / 1000) + ' s');
    if (!artifacts.length) throw new Error('No shard results found');
    const first = artifacts[0], identity = first.identity, shards = first.shard.total;
    if (!Number.isSafeInteger(shards) || shards < 1 || shards > 256 || artifacts.length !== shards) throw new Error('Missing or duplicated shards');
    const indexes = new Set<number>();
    for (const artifact of artifacts) {
        assertWalkResumeIdentity(identity, artifact.identity);
        assertWalkResumeIdentity(first.summaryInput.policyFindings ?? [], artifact.summaryInput.policyFindings ?? []);
        assertWalkResumeIdentity(first.summaryInput.policyProblems ?? [], artifact.summaryInput.policyProblems ?? []);
        if (artifact.shard.total !== shards || !Number.isSafeInteger(artifact.shard.index) || artifact.shard.index < 1
            || artifact.shard.index > shards || indexes.has(artifact.shard.index)) throw new Error('Missing, duplicated or mixed shards');
        indexes.add(artifact.shard.index);
        assertWalkResumeIdentity(first.scenarioIds, artifact.scenarioIds);
        if (artifact.scenarioSetHash !== walkHash(artifact.scenarioIds)) throw new Error('Scenario set hash differs');
    }
    assertWalkResumeIdentity(identity.source, source);
    process.env.GARDA_SYNTHETIC_SEED = identity.seed;
    process.env.GARDA_SYNTHETIC_REVIEW_STACKS = identity.reviewStacks;
    process.env.GARDA_SYNTHETIC_WALK_QUIET = !identity.ci && identity.quiet ? '1' : '0';
    const plan = walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: identity.level, GARDA_SYNTHETIC_SEED: identity.seed,
        GARDA_SYNTHETIC_REVIEW_STACKS: identity.reviewStacks, GARDA_SYNTHETIC_WALK_ONLY: identity.only ?? undefined,
        GARDA_SYNTHETIC_WALK_STAGE: identity.stage }, WALK_SCENARIOS.map(item => item.id));
    // A stage verdict is complete for its stacks; union-only obligations (route coverage) belong to the whole stand.
    const selection = !!identity.only || plan.stage !== 'all';
    const records = new Map<string, WalkResult>(), digests = new Map<string, string>(), findings: StandFinding[] = [];
    const baseline = platformCounterBaseline(path.resolve('.')), total = artifacts.reduce((sum, artifact) => sum + artifact.assigned.length, 0);
    const checks: SummaryInput['checks'] = [];
    const baselineProblems = new Set<string>(), traceProblems = new Set<string>();
    let ownerInput: SummaryInput | undefined;
    let fieldDecisions: ReturnType<typeof readFieldDecisions> = [];
    const expectedChecks = [...standCheckPlan(identity.level, fs.readFileSync(path.resolve('tests/node/policy/stack-universal-gates-contract.test.ts'), 'utf8'))
        .filter(check => check.phase !== 'timing').map(check => check.id), 'contract'].sort();
    const verifiedFamilies = new Set<string>();
    for (const { artifact, root } of verifiedInputs(files, artifacts, verifiedFamilies, fetch)) {
        assertWalkResumeIdentity(artifact.summaryInput.checks.map(check => check.id).sort(), artifact.shard.index === 1 ? expectedChecks : ['walk']);
        if (artifact.summaryInput.checks.some(check => check.status === 'running')) throw new Error('Shard checks did not finish');
        const manifest = read<{ shard: StandShard; runInputsHash: string }>(path.join(root, 'walk/run-manifest.json'));
        assertWalkResumeIdentity(manifest.shard, artifact.shard);
        if (walkHash(read(path.join(root, 'walk/run-inputs.json'))) !== manifest.runInputsHash) throw new Error('Tampered walk inputs');
        const store = new WalkRunStore(path.join(root, 'walk'), walkHash(manifest));
        // The index names each record and its content digest. Each record is read and checksummed once, its raw
        // measurements are reduced by the verdict's own per-record reducers, and only the compact record is kept.
        const check = artifact.summaryInput.checks.find(item => item.id === 'walk');
        if (!check || check.status === 'running') throw new Error('Shard walk did not finish');
        // An older failed worker could exit after sealing every scenario but before writing
        // the index. Rebuild only a missing index from verified records and retain FAIL.
        const raw = check.status === 'FAIL' && !Object.hasOwn(artifact.files, 'walk/results.json')
            ? walkResultIndex(store, artifact.assigned, [], [])
            : readWalkResultIndex(path.join(root, 'walk/results.json'));
        if (!raw.executionFindings) throw new Error('Shard result index lacks execution findings');
        // A nonzero process exit is authoritative even when its TAP looks complete.
        const fieldFailure = raw.executionFindings.find(finding => finding.id === 'walk:field-decisions');
        if (fieldFailure) findings.push(fieldFailure);
        else if (artifact.shard.index === 1 && !selection && ['full', 'sweep'].includes(identity.level)) {
            fieldDecisions = collectFieldDecisions(() => readFieldDecisions(path.join(root, 'walk')), findings);
        }
        assertWalkResumeIdentity(raw.records.map(item => item.id).sort(), artifact.assigned);
        for (const entry of raw.records) {
            const sealed = store.readSealed(entry.id);
            if (!sealed || sealed.digest !== entry.digest || records.has(entry.id)) throw new Error('Duplicated or tampered scenario: ' + entry.id);
            const result = verdictResult(sealed.record.result), reduced = compactWalkResult(result, SWEEP_BASELINES.includes(entry.id));
            retainWalkEvidence(reduced, result, baseline);
            records.set(entry.id, reduced); digests.set(entry.id, entry.digest); findings.push(...sealed.record.findings);
            if (records.size % 100 === 0 || records.size === total) progress('read ' + records.size + '/' + total + ' records in '
                + Math.round((Date.now() - started) / 1000) + ' s, heap ' + Math.round(process.memoryUsage().heapUsed / 2 ** 20) + ' MiB');
        }
        findings.push(...raw.executionFindings.filter(finding => finding.id.startsWith('walk:worker:')));
        for (const problem of artifact.summaryInput.baselineProblems) baselineProblems.add(problem);
        for (const problem of artifact.summaryInput.traceProblems ?? []) traceProblems.add(problem);
        if (artifact.shard.index === 1) { ownerInput = artifact.summaryInput; checks.push(...ownerInput.checks.filter(check => check.id !== 'walk')); }
        // Failure is retained even if a child crashed after publishing its last scenario.
        if (check.status === 'FAIL' && !raw.executionFindings.length) baselineProblems.add('Shard walk process failed: ' + artifact.shard.index);
    }
    const allItems: WalkWork[] = plan.scenarioIds.map(baseline => ({ baseline }));
    if (plan.runSweep) {
        const baselineIds = identity.level === 'sweep' && !plan.only || plan.only?.some(id => id.startsWith('sweep-stack-'))
            ? SWEEP_BASELINES : SWEEP_BASELINES.slice(0, 3);
        const baselines = baselineIds.map(id => {
            const result = records.get(id), scenario = WALK_SCENARIOS.find(item => item.id === id)!;
            if (!result || result.outcome !== 'done') throw new Error('Missing native sweep planning baseline: ' + id);
            return { scenario, result };
        });
        allItems.push(...baselineIds.filter(id => !plan.scenarioIds.includes(id)).map(baseline => ({ baseline })),
            ...batchSweepFamilies(sweepWork(baselines, Number(identity.seed)).map(item => ({ ...item,
                variants: item.variants!.filter(variant => !plan.only || plan.only.includes(variant.id)) })).filter(item => item.variants.length)));
    }
    for (const artifact of artifacts) {
        const expected = shardPlan(allItems, artifact.shard);
        assertWalkResumeIdentity(expected.scenarioIds, artifact.scenarioIds);
        assertWalkResumeIdentity(expected.assigned, artifact.assigned);
    }
    assertWalkResumeIdentity(allItems.flatMap(workIds).sort(), [...records.keys()].sort());
    // A checkpoint family's completion marker is required as well as its individual records.
    const familyErrors: string[] = [];
    for (const item of allItems.filter(item => item.variants)) {
        const ids = workIds(item);
        const artifactIndex = artifacts.findIndex(artifact => artifact.assigned.includes(ids[0]));
        if (verifiedFamilies.has(artifacts[artifactIndex].shard.index + ':' + walkHash(ids))) continue;
        const root = path.join(path.dirname(files[artifactIndex]), 'walk');
        const store = new WalkRunStore(root, walkHash(read(path.join(root, 'run-manifest.json'))));
        try { store.verifyFamily(ids); }
        catch (error) {
            const reason = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing completion marker' : String(error);
            familyErrors.push('shard ' + artifacts[artifactIndex].shard.index + ', ' + ids[0] + ': ' + reason);
        }
    }
    if (familyErrors.length) throw new Error('Incomplete or tampered checkpoint family:\n' + familyErrors.join('\n'));
    const oracleFile = path.join(output, 'merge-oracles.jsonl');
    atomicWalkText(oracleFile, '');
    const previousOracleFile = process.env.GARDA_STAND_CHECK_EVIDENCE;
    process.env.GARDA_STAND_CHECK_EVIDENCE = oracleFile;
    let walk: ReturnType<typeof judgeWalk>;
    progress('judging ' + records.size + ' records');
    try { walk = judgeWalk([...records.values()], findings, identity.level, selection, true, fieldDecisions); }
    finally {
        if (previousOracleFile === undefined) delete process.env.GARDA_STAND_CHECK_EVIDENCE;
        else process.env.GARDA_STAND_CHECK_EVIDENCE = previousOracleFile;
    }
    const mergeOracles = fs.readFileSync(oracleFile, 'utf8').split('\n').filter(Boolean)
        .map(line => (JSON.parse(line) as { id: string }).id);
    // Per-shard budget/coverage verdicts are deliberately ignored; recompute on the complete raw union.
    const walkChecks = artifacts.map(artifact => artifact.summaryInput.checks.find(item => item.id === 'walk')!);
    checks.push({ id: 'walk', log: 'walk.log', status: walk.findings.length || walkChecks.some(check => check.status === 'FAIL') ? 'FAIL' : 'PASS',
        executed_tests: [...new Set(walkChecks.flatMap(check => check.executed_tests ?? []))],
        oracles_executed: [...new Set([...walkChecks.flatMap(check => check.oracles_executed ?? []), ...mergeOracles])] });
    const properties = readStandProperties(path.resolve('.'));
    const input: SummaryInput = { ...ownerInput!, shard: undefined, final: true, partial: selection, ci: identity.ci, stage: identity.stage,
        checks, walk, selection: first.scenarioIds, baselineProblems: [...baselineProblems], traceProblems: [...traceProblems], source: source as SummaryInput['source'] };
    input.traceability = propertyTrace(properties, { ...input, only: plan.only ?? (plan.stage !== 'all' ? plan.scenarioIds : undefined) });
    const summary = buildStandSummary(input), navigator = summary.pillars.navigator_correctness;
    // The raw records stay in each shard's artifact, which walk.log names; the verdict has no walk/scenarios/ copy.
    navigator.details = navigator.details.map(file => file === 'walk/scenarios/' ? 'walk.log' : file);
    progress('judged in ' + Math.round((Date.now() - started) / 1000) + ' s; writing the verdict');
    fs.mkdirSync(path.join(output, 'walk'), { recursive: true });
    atomicWalkJson(path.join(output, 'walk/navigator-walk.json'), walk);
    atomicWalkText(path.join(output, 'walk/navigator-walk.md'), renderWalkReport(walk));
    atomicWalkJson(path.join(output, 'reference-identity.json'), { ...identity, scenarioSetHash: first.scenarioSetHash, total: shards });
    // The verified content digest of every judged record. The records themselves are not copied: each shard's own
    // artifact keeps its checksummed records and logs (walk.log names them); a copy made the verdict tens of GB.
    const resultIndex: WalkResultIndex = { schema: 2, records: [...records.keys()].map(id => ({ id, digest: digests.get(id)! })), findings: walk.findings };
    atomicWalkJson(path.join(output, 'walk/results.json'), resultIndex);
    // Preserve relative links to the shared check evidence.
    for (let index = 0; index < artifacts.length; index++) {
        const root = path.dirname(files[index]), artifact = artifacts[index];
        if (artifact.shard.index === 1) for (const name of Object.keys(artifact.files).filter(name =>
            name === 'walk/field-decisions.tap' || (!name.startsWith('walk/') && name !== 'reference-identity.json'))) {
            fs.copyFileSync(path.join(root, name), path.join(output, name));
        }
    }
    const inputRoot = path.resolve(inputs);
    atomicWalkText(path.join(output, 'walk.log'), artifacts.map((artifact, index) => 'Raw shard evidence: shard ' + artifact.shard.index
        + ' artifact input ' + path.relative(inputRoot, path.join(path.dirname(files[index]), 'walk.log')).replace(/\\/gu, '/')).join('\n')
        + '\nMerge oracle evidence: merge-oracles.jsonl\n');
    atomicWalkJson(path.join(output, 'summary.json'), summary);
    atomicWalkText(path.join(output, 'summary.md'), renderStandSummary(summary));
    progress('verdict ' + summary.verdict + ' in ' + Math.round((Date.now() - started) / 1000) + ' s');
    return summary;
}
