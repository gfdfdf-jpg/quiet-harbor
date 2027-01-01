import { WALK_CLOCK_OFFSET } from './walk-clock';
import { nativeWalkCommand, nativeWalkNavigation } from './walk-native';
import { resolveWalkReviewFix } from './walk-remediation-script';
import { NODE_WALK_FIXTURE, fillQualityAnswers, type WalkFixtureDescriptor } from './walk-fixture';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { captureArtifactReads } from './walk-sweep';
import { captureWalkOutput as hideConsole } from './walk-output';
import { walkFixtureByteNormalizer } from './walk-byte-normalization';
import { sampleTimingCheckpoint } from './step-timing-session';
import { DEFAULT_BUNDLE_NAME } from '../../../../src/core/constants';
import { handleGate } from '../../../../src/cli/commands/gate-command';
import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { buildReviewerSelfCheckCommand } from '../../../../src/core/command-quoting';
import { splitCommandLine } from '../../../../src/core/command-line';
import { inspectValidationCommand } from '../../../../src/core/validation-command-contract';
import { withNextStepMeasurement, type NextStepMeasurement } from '../../../../src/core/next-step-measurement';
import { executeNextStepEffects, resolveNextStep } from '../../../../src/gates/next-step';
import type { DiagnosticRecord } from '../../../../scripts/node-foundation/diagnose-next-step';
import { retainedNativeCaseOutput, type NativeCaseResolution } from '../../../../src/gates/review/native-case-semantics';
import type { ReviewCoverageContract } from '../../../../src/gates/review/review-coverage-ledger';
import type { ReviewFinding, ReviewFindingsReport } from '../../../../src/gates/review/review-findings-schema';
import { readReviewerReportTemplate } from '../../cli/commands/gates/review-launch/reviewer-report-from-prompt';
import {
    WALK_TASK_ID, type WalkDisturbance, type WalkFindingShape, type WalkScenario, type WalkStep, type WalkReview,
    type WalkContext
} from './walk-types';
import { writeTextFile, hashWalkState, applyEdits } from './walk-environment';

const REVIEWER_WORK_MS = 11_000;

const WALK_PACKAGE_JSON = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));

// The reviewer timing guard needs a real work window; the stand moves the clock instead of sleeping.
export const walkClock = { offsetMs: 0 };

const RealDate = Date;

class ShiftedDate extends RealDate {
    static get [WALK_CLOCK_OFFSET](): number { return walkClock.offsetMs; }
    constructor(...values: unknown[]) {
        if (values.length === 0) super(RealDate.now() + walkClock.offsetMs);
        else super(...values as [number]);
    }
    static override now(): number {
        return RealDate.now() + walkClock.offsetMs;
    }
}

export function withShiftedClock<T>(action: () => Promise<T>): Promise<T> {
    globalThis.Date = ShiftedDate as unknown as DateConstructor;
    return action().finally(() => {
        globalThis.Date = RealDate;
        walkClock.offsetMs = 0;
    });
}

export async function runCommand(command: string): Promise<{ exitCode: number; output: string; threw?: boolean }> {
    const argv = splitCommandLine(command);
    if (process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS) {
        const index = argv.findIndex(value => ['workflow', 'gate', 'next-step'].includes(value));
        if (index < 0) throw new Error('The stand cannot execute this native command: ' + command);
        return nativeWalkCommand(argv.slice(index));
    }
    if (argv.includes('workflow')) {
        const output: string[] = [];
        try {
            await hideConsole(output, async () => handleWorkflow(argv.slice(argv.indexOf('workflow') + 1), WALK_PACKAGE_JSON));
            return { exitCode: 0, output: output.join('\n') };
        } catch (error) { return { exitCode: 1, threw: true, output: String(error) }; }
    }
    const gateIndex = argv.indexOf('gate');
    if (gateIndex >= 0) return runGate(argv.slice(gateIndex + 1));
    if (argv.includes('next-step') && argumentValue(command, '--effect-plan-sha256')) {
        try {
            const result = executeNextStepEffects({ taskId: argv[argv.indexOf('next-step') + 1],
                repoRoot: argumentValue(command, '--repo-root') || '.' }, argumentValue(command, '--effect-plan-sha256'));
            return { exitCode: 0, output: JSON.stringify(result) };
        } catch (error) {
            return { exitCode: 1, threw: true, output: error instanceof Error ? error.stack || error.message : String(error) };
        }
    }
    throw new Error('The stand cannot execute this command: ' + command);
}

export async function runGate(gateArgv: string[]): Promise<{ exitCode: number; output: string; threw?: boolean }> {
    if (process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS) return nativeWalkCommand(['gate', ...gateArgv]);
    const output: string[] = [];
    const previousExitCode = process.exitCode;
    try {
        process.exitCode = 0;
        await hideConsole(output, () => handleGate(gateArgv));
        return { exitCode: Number(process.exitCode ?? 0), output: output.join('\n') };
    } catch (error: unknown) {
        return { exitCode: 1, threw: true, output: [...output, error instanceof Error ? error.stack || error.message : String(error)].join('\n') };
    } finally {
        process.exitCode = previousExitCode;
    }
}

/** The source file the modeled agent says its regression test covers: the project's own one unless the task changed another. */
export function changedSourceFile(repoRoot: string, taskId: string,
    { primarySource, primaryTest }: Pick<WalkFixtureDescriptor, 'primarySource' | 'primaryTest'>): string {
    const preflight = JSON.parse(fs.readFileSync(path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime', 'reviews',
        taskId + '-preflight.json'), 'utf8')) as { changed_files?: string[] };
    const changed = preflight.changed_files ?? [];
    // Some stacks keep tests beside the source, so the file name counts as well as the test folder.
    const testFolder = path.posix.dirname(primaryTest) + '/';
    const isTestFile = (file: string) => !primarySource.startsWith(testFolder) && file.startsWith(testFolder)
        || /(?:^|[._-])(?:test|spec)(?:[._-]|$)|Tests?\.\w+$/u.test(path.posix.basename(file));
    return changed.includes(primarySource) ? primarySource : changed.find(file =>
        !isTestFile(file) && path.posix.extname(file) === path.posix.extname(primarySource)) ?? primarySource;
}

/** Bind each target to the corresponding selected invocation, including a deliberate broad attempt. */
export function walkTaskSelectionPlan(selected: string, targets: readonly string[], fixture: WalkFixtureDescriptor, taskId: string) {
    const descriptor = inspectValidationCommand(selected, 'test', { allowConjunction: true }).descriptor;
    if (!descriptor) throw new Error('Agent selected an invalid task command: ' + selected);
    return { targets: targets.map(target => {
        const own = fixture.taskTestInvocations?.findIndex(run => run.targets.includes(target)) ?? 0;
        const invocation = own >= 0 && own < descriptor.invocations.length ? own : 0;
        return { path: target, invocation, entrypoint: descriptor.invocations[invocation].executable,
            reason: `${taskId}: this entrypoint verifies the declared task behavior for ${target}.` };
    }), ...(fixture.taskTestSupport ? { support: fixture.taskTestSupport } : {}) };
}

/** Follow only the navigator's structured inspection retry, once, keeping both measured steps. */
export function retryWalkNavigation(result: Pick<ReturnType<typeof resolveNextStep>,
    'status' | 'next_gate' | 'retryable' | 'commands' | 'navigator_command' | 'reason'>, previousGate?: string | null): boolean {
    if (result.status !== 'READY' || result.next_gate !== 'git-observation' || result.retryable !== true) return false;
    if (result.commands.length !== 1 || result.commands[0].command !== result.navigator_command
        || splitCommandLine(result.navigator_command).includes('--execute-effects'))
        throw new Error('Invalid retryable navigator instruction: ' + result.reason);
    if (previousGate === 'git-observation') throw new Error('Retryable navigator refusal repeated: ' + result.reason);
    return true;
}

export function navigate(repoRoot: string, scenarioId: string, taskId = WALK_TASK_ID, prior: WalkStep[] = []): { result: ReturnType<typeof resolveNextStep>; ms: number; measurement: NextStepMeasurement | null; diagnostic?: DiagnosticRecord } {
    const outputDir = process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS;
    if (outputDir) {
        const run = nativeWalkNavigation(repoRoot, taskId, scenarioId);
        const diagnostic = run.records[0];
        if (run.exitCode || diagnostic.issues.length) throw new Error('Navigator diagnostics failed: ' + JSON.stringify(diagnostic.issues));
        return {
            result: JSON.parse(fs.readFileSync(diagnostic.stdout_file, 'utf8')) as ReturnType<typeof resolveNextStep>,
            ms: diagnostic.wall_ms, measurement: diagnostic.timing as unknown as NextStepMeasurement, diagnostic
        };
    }
    let measurement: NextStepMeasurement | null = null;
    const started = performance.now();
    const result = withNextStepMeasurement(() => resolveNextStep({ taskId, repoRoot }), (value) => { measurement = value; },
        { normalizeTimelineBytes: walkFixtureByteNormalizer(repoRoot) });
    const elapsed = performance.now() - started;
    // Counters above are a separate pass. Each direct call below creates its own native read observation.
    if (process.env.GARDA_SYNTHETIC_STEP_TIMING === '1') sampleTimingCheckpoint(repoRoot, scenarioId, result,
        () => resolveNextStep({ taskId, repoRoot }), measurement, taskId, () => {
            let measured: NextStepMeasurement | null = null;
            const observed = withNextStepMeasurement(() => resolveNextStep({ taskId, repoRoot }), value => { measured = value; },
                { normalizeTimelineBytes: walkFixtureByteNormalizer(repoRoot) });
            return { result: observed, measurement: measured };
        }, prior);
    return { result, ms: elapsed, measurement };
}

export function argumentValue(command: string, name: string): string {
    const argv = splitCommandLine(command);
    const index = argv.indexOf(name);
    return index >= 0 ? String(argv[index + 1] || '') : '';
}

/** The selected provider is also installed as the runtime detection marker by the stand. */
export const WALK_PROVIDER = process.env.GARDA_SYNTHETIC_WALK_PROVIDER || 'Codex';

/**
 * An entry command asks the agent to name itself with `--provider "<provider>"`; the stand fills it.
 */
export function fillProviderValues(command: string, reviewer: string): string {
    return command
        .replace(/--can-launch-subagents "<yes\|no>"/gu, '--can-launch-subagents yes')
        .replace(/--provider "<provider>"/gu, `--provider "${WALK_PROVIDER}"`)
        .replace(/--reviewer-provider "<client that runs the reviewer>"/gu, `--reviewer-provider "${WALK_PROVIDER}"`)
        .replace(/<agent:resolved-provider-reviewer-id-from-delegated-agent>/gu, 'agent:' + reviewer)
        .replace(/<provider-owned invocation id from delegated reviewer launch result>/gu, 'provider-' + reviewer)
        .replace(/<provider-owned attestation source from delegated reviewer launch result>/gu, 'test_provider_invocation')
        .replace(/<explain why the listed skipped candidates[^>]*>/gu, 'The fixture change leaves the listed files accurate.');
}

/**
 * A reviewer cites only its evidence location domain, the context's FILE obligations, as its prompt contract
 * says. A DELTA domain holds only the fix's files of that lane, so a citation of another task file moves to the
 * first domain file (a non-document one first). Citations already in the domain stay as they are.
 */
function citeEvidenceDomain(report: Record<string, unknown>, contextPath: string): void {
    const context = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as { coverage_contract: { obligations: Array<{ kind: string; target: string }> } };
    const domain = context.coverage_contract.obligations.filter(obligation => obligation.kind === 'file').map(obligation => obligation.target);
    const cited = domain.find(target => !/\.md$/u.test(target)) ?? domain[0];
    if (!cited) return;
    const findings = report.findings as Record<string, Array<{ evidence?: Array<{ location: string }> }>>;
    const notes = report.validation_notes as Array<{ evidence: Array<{ location: string }> }>;
    const ledger = report.coverage_ledger as { entries: Array<{ evidence: Array<{ location: string }> }> };
    for (const evidence of [...notes, ...ledger.entries, ...Object.values(findings).flat()].flatMap(item => item.evidence ?? [])) {
        if (!domain.includes(evidence.location.replace(/:\d+$/u, ''))) evidence.location = cited + ':1';
    }
}

/** A reviewer confirms the focused test run itself: the ledger entry cites the test and quotes its output. */
function resolveValidationCases(repoRoot: string, report: ReviewFindingsReport, coverage: ReviewCoverageContract, fixture: WalkFixtureDescriptor): void {
    for (const obligation of coverage.obligations) {
        const binding = obligation.validation_binding;
        if (!binding) continue;
        const execution = binding.case_execution;
        const entry = report.coverage_ledger.entries.find(item => item.obligation_id === obligation.id);
        if (!entry) throw new Error('Reviewer prompt omitted the validation obligation ' + obligation.id);
        entry.evidence[0].location = binding.source_identity.path + ':1';
        if (binding.execution === 'OBSERVED' && binding.result_status === 'PASSED' && !execution) continue;
        if (binding.execution !== 'OBSERVED' || !execution) throw new Error('No genuine current execution for ' + obligation.id);
        // Native task commands retain UTF-8; recipes retain authenticated base64 stream envelopes.
        // Both must quote their actual selected case, never infer PASS from process exit alone.
        const output = retainedNativeCaseOutput(repoRoot, execution).text;
        const quote = (execution.expected_failure ? fixture.failedCaseQuote : fixture.passedCaseQuote)?.(
            repoRoot, binding.source_identity.path, binding.selector, output);
        if (!quote) throw new Error('No retained assertion quotation for ' + binding.selector);
        if (!entry.case_resolution) throw new Error('Reviewer prompt omitted the case resolution for ' + obligation.id);
        const resolution: Partial<NativeCaseResolution> = execution.expected_failure
            ? { outcome: 'FAILED', failure_kind: 'ASSERTION' } : { outcome: 'PASSED' };
        Object.assign(entry.case_resolution, resolution, {
            evidence_quote: quote,
            reasoning: fixture.caseReasoning ?? 'The fixture source and retained execution establish the selected case result: ' + fixture.id + '.'
        });
    }
}

export function writeReviewerReport(repoRoot: string, command: string, lane: string, content: 'failed' | 'clean' | 'broken', scenario?: WalkScenario,
    shape?: WalkFindingShape): string | undefined {
    const launchPath = path.resolve(repoRoot, argumentValue(command, '--reviewer-launch-artifact-path'));
    const { prompt, launch } = readReviewerLaunch(launchPath);
    const taskId = argumentValue(command, '--task-id') || WALK_TASK_ID;
    const contextPath = reviewContextPath(repoRoot, lane, taskId);
    const context = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as {
        coverage_contract: ReviewCoverageContract;
        task_scope: { changed_files: string[] };
    };
    const fixtureObservations = scenario?.fixture?.inspectReviewEvidence?.(repoRoot, taskId, lane,
        scenario.injection?.disturbances.some(entry => 'artifact' in entry && entry.artifact.path.endsWith('-full-suite-output.log'))) ?? [];
    const template = readReviewerReportTemplate(prompt);
    const report = template as unknown as ReviewFindingsReport;
    const defaultFile = context.task_scope.changed_files[0] || 'src/app.ts';
    const note = report.validation_notes[0];
    note.note = `Reviewed the complete assigned ${lane} scope and generated coverage obligations for verdict-free findings JSON ingestion.`;
    if (fixtureObservations.length) note.note += ' ' + fixtureObservations.join('; ');
    for (const evidence of note.evidence) {
        evidence.location = defaultFile + ':1';
        evidence.observation = 'Validated concrete source behavior and receipt materialization for the assigned review contract.';
    }
    for (const entry of report.coverage_ledger.entries) {
        const obligation = context.coverage_contract.obligations.find(item => item.id === entry.obligation_id);
        if (!obligation) throw new Error('Reviewer prompt named an unknown obligation: ' + entry.obligation_id);
        entry.evidence[0].location = (obligation.kind === 'file' ? obligation.target : defaultFile) + ':1';
        entry.evidence[0].observation = `Verified concrete ${obligation.kind} behavior for ${obligation.target} against the assigned review contract.`;
    }
    if (content === 'failed') {
        // The launch draft contains no examples. Read the bound field reference just as the reviewer does.
        if (!prompt.includes(`(OutputTemplatePath): ${launch.output_template_path}`)
            || !prompt.includes(`OutputTemplateSha256: ${launch.output_template_sha256}`))
            throw new Error('Reviewer prompt omitted the bound field reference.');
        const reference = fs.readFileSync(path.resolve(repoRoot, launch.output_template_path));
        if (createHash('sha256').update(reference).digest('hex') !== launch.output_template_sha256)
            throw new Error('Reviewer field reference changed after launch.');
        const text = reference.toString('utf8');
        const form = JSON.parse(text.slice(text.indexOf('\n{') + 1)) as ReviewFindingsReport;
        const example = form.reviewer_notes.map(line => /^Active finding object shape: (\{.+\})\./u.exec(line)?.[1]).find(Boolean);
        if (!example) throw new Error('Reviewer field reference omitted the active finding shape.');
        const finding = JSON.parse(example) as ReviewFinding;
        const obligation = report.coverage_ledger.entries[0];
        finding.title = scenario?.findingDescription ?? 'Fixture active finding';
        finding.description = scenario?.findingDescription ?? 'The fixture intentionally records a failed verdict-free JSON review result.';
        finding.evidence[0].location = defaultFile + ':1';
        finding.evidence[0].observation = scenario?.findingDescription ?? 'Active finding evidence is bound to the changed source file.';
        finding.coverage_obligation_ids[0] = obligation.obligation_id;
        obligation.finding_ids.push(finding.id);
        if (shape === 'medium-and-low') {
            report.findings.medium.push(finding);
            const low = { ...finding, id: 'F-002', evidence: finding.evidence.map(entry => ({ ...entry })),
                coverage_obligation_ids: [...finding.coverage_obligation_ids] };
            obligation.finding_ids.push(low.id);
            report.findings.low.push(low);
        } else {
            report.findings[shape ?? scenario?.findingSeverityByLane?.[lane] ?? scenario?.findingSeverity ?? 'high'].push(finding);
        }
    }
    report.reviewer_notes.splice(0, report.reviewer_notes.length, 'No legacy verdict token is present in this JSON output.');
    citeEvidenceDomain(template, contextPath);
    resolveValidationCases(repoRoot, report, context.coverage_contract, scenario?.fixture ?? NODE_WALK_FIXTURE);
    scenario?.reviewEvidence?.(report, contextPath);
    const outputPath = launch.review_output_path;
    if (!outputPath) throw new Error('Reviewer launch omitted review_output_path.');
    // Preserve the context's file obligations, including document targets in a mixed review domain.
    const reply = content === 'broken' ? 'not a review report\n' : JSON.stringify(report, null, 2) + '\n';
    if (scenario?.returnReviewOnStdin) return reply;
    writeTextFile(outputPath, reply);
    // The file is written on the stand's clock, not on the machine's.
    const now = new Date();
    fs.utimesSync(outputPath, now, now);
}

function reviewContextPath(repoRoot: string, lane: string, taskId = WALK_TASK_ID): string {
    return path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime', 'reviews', taskId + '-' + lane + '-review-context.json');
}

export function takeDisturbance<K extends WalkDisturbance['kind']>(
    context: WalkContext, kind: K, key: string
): Extract<WalkDisturbance, { kind: K }> | null {
    const index = context.disturbances.findIndex((entry) => entry.kind === kind
        && (('gate' in entry && entry.gate === key) || ('lane' in entry && entry.lane === key) || (!('gate' in entry) && !('lane' in entry))));
    return index < 0 ? null : context.disturbances.splice(index, 1)[0] as Extract<WalkDisturbance, { kind: K }>;
}

/** Capture the review mode at delegation start, even if the reviewer never returns. */
export function observeReviewerLaunch(repoRoot: string, taskId: string, lane: string, step: number): WalkReview {
    let mode = 'unknown';
    try {
        const reviewContext = JSON.parse(fs.readFileSync(reviewContextPath(repoRoot, lane, taskId), 'utf8')) as {
            review_execution?: { mode?: unknown };
        };
        if (typeof reviewContext.review_execution?.mode === 'string') mode = reviewContext.review_execution.mode;
    } catch { /* Missing or unreadable context leaves the launch mode unknown. */ }
    return { lane, mode, step, completed: null };
}

export function beginReviewer(context: WalkContext, command: string, lane: string, step: number): void {
    const taskId = argumentValue(command, '--task-id') || WALK_TASK_ID;
    context.reviewsByLane[lane] = (context.reviewsByLane[lane] ?? 0) + 1;
    const review = observeReviewerLaunch(context.repoRoot, taskId, lane, step);
    if (context.scenario.expectedTaskReviews) review.taskId = taskId;
    context.reviews.push(review);
}

export async function completeReviewer(context: WalkContext, command: string, lane: string): Promise<string | undefined> {
    context.reviewerLaunchCommands[lane] = command;
    const review = [...context.reviews].reverse().find(entry => entry.lane === lane && entry.completed === null);
    if (!review) throw new Error('Reviewer completed without a recorded launch: ' + lane);
    const attempt = context.reviews.filter(entry => entry.lane === lane && entry.completed !== null).length + 1;
    const shape = context.scenario.findingShapes?.[lane]?.[attempt];
    const failed = shape !== undefined || (context.scenario.failureAttempts?.[lane]?.includes(attempt)
        ?? attempt <= (context.scenario.failures?.[lane] ?? 0));
    if (!takeDisturbance(context, 'fast-reviewer', lane)) {
        if (context.scenario.wallClockReports) await new Promise<void>(resolve => setTimeout(resolve, REVIEWER_WORK_MS));
        else walkClock.offsetMs += REVIEWER_WORK_MS;
    }
    const reply = writeReviewerReport(context.repoRoot, command, lane,
        takeDisturbance(context, 'broken-report', lane) ? 'broken' : failed ? 'failed' : 'clean', context.scenario, shape);
    const invalidShape = takeDisturbance(context, 'invalid-report-shape', lane);
    const missingSemantics = takeDisturbance(context, 'missing-report-semantics', lane);
    const missingCategory = takeDisturbance(context, 'missing-report-category', lane);
    if (invalidShape || missingSemantics || missingCategory) {
        const launchPath = path.resolve(context.repoRoot, argumentValue(command, '--reviewer-launch-artifact-path'));
        const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as { review_output_path: string };
        const report = JSON.parse(fs.readFileSync(launch.review_output_path, 'utf8')) as Record<string, unknown>;
        if (missingSemantics) report.findings = null;
        else if (missingCategory) {
            const ledger = report.coverage_ledger as { entries: Array<{ obligation_id: string }> };
            ledger.entries = ledger.entries.filter(entry => entry.obligation_id !== missingCategory.category);
        }
        else report.unexpected = true;
        fs.writeFileSync(launch.review_output_path, JSON.stringify(report, null, 2) + '\n');
        const now = new Date(); fs.utimesSync(launch.review_output_path, now, now);
    }
    review.completed = context.steps.at(-1)?.index ?? null;
    const severity = context.scenario.findingSeverityByLane?.[lane] ?? context.scenario.findingSeverity ?? 'high';
    // A shaped result belongs to a review follow-up task, where a medium finding is fixed at once.
    context.fixPending = failed && (shape !== undefined ? shape !== 'low' : severity === 'high');
    context.pendingReviewFailure = context.fixPending ? { reviewType: lane, attempt } : undefined;
    return reply;
}

function readReviewerLaunch(launchPath: string) {
    const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as {
        review_context_path: string; reviewer_launch_attempt_id: string; review_output_path: string; reviewer_launch_input_artifact_path: string; output_template_path: string; output_template_sha256: string
    };
    const handoffPath = path.resolve(path.dirname(launchPath), launch.reviewer_launch_input_artifact_path);
    const handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8')) as { copy_paste_reviewer_launch_prompt: unknown };
    if (typeof handoff.copy_paste_reviewer_launch_prompt !== 'string') throw new Error('Missing reviewer launch prompt: ' + handoffPath);
    return { prompt: handoff.copy_paste_reviewer_launch_prompt, launch };
}

// History scenarios exercise the read-only fallback before their separate completion and receipt steps.
export function reviewerSelfCheckCommand(launchPath: string): string | null {
    const { launch, prompt } = readReviewerLaunch(launchPath);
    const submit = prompt.split('\n').find(line => line.includes(' gate record-review-result --submit-attempt '));
    if (!submit || argumentValue(submit, '--submit-attempt') !== launch.reviewer_launch_attempt_id
        || !splitCommandLine(submit).includes('--review-output-stdin')) return null;
    return buildReviewerSelfCheckCommand(submit.slice(0, submit.indexOf(' gate ')), argumentValue(submit, '--task-id'),
        argumentValue(submit, '--review-type'), launch.review_context_path) + ' --review-output-stdin --repo-root "."';
}

export async function runReviewerSelfCheck(context: WalkContext, command: string, lane: string, reply?: string): Promise<NonNullable<WalkStep['reviewerSelfCheck']>> {
    const selfCheck = reviewerSelfCheckCommand(path.resolve(context.repoRoot, argumentValue(command, '--reviewer-launch-artifact-path')));
    if (!selfCheck) throw new Error('The ' + lane + ' reviewer handoff has no bound submission command.');
    if (!splitCommandLine(selfCheck).includes('--check-only')) throw new Error('The required reviewer self-check is not read-only: ' + selfCheck);
    const before = hashWalkState(context.repoRoot);
    const input = reply ?? fs.readFileSync(readReviewerLaunch(path.resolve(context.repoRoot,
        argumentValue(command, '--reviewer-launch-artifact-path'))).launch.review_output_path, 'utf8');
    const run = await pipeReview(selfCheck, input);
    const record = { lane, command: selfCheck, exitCode: run.exitCode, stateUnchanged: hashWalkState(context.repoRoot) === before,
        output: run.output.length > 4000 ? run.output.slice(0, 2000) + '\n[...truncated...]\n' + run.output.slice(-1500) : run.output };
    if (run.exitCode || !record.stateUnchanged) throw new Error('The required ' + lane + ' reviewer self-check '
        + (run.exitCode ? 'refused a contract-valid report' : 'changed runtime state') + ': ' + record.output);
    return record;
}

export async function continueReviewer(context: WalkContext, command: string, lane: string, reason: string): Promise<string | null> {
    const taskId = argumentValue(command, '--task-id') || WALK_TASK_ID;
    const artifactPath = path.join(context.repoRoot, DEFAULT_BUNDLE_NAME, 'runtime/reviews', taskId + '-' + lane + '-output-correction.json');
    if (!fs.existsSync(artifactPath)) return null;
    const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as {
        binding: { reviewer_identity: string; reviewer_invocation_event_sha256: string };
        recovery: { selected_transport: string };
        transport_binding: { provider_invocation_id: string };
    };
    if (!['live_reviewer_continuation', 'api_conversation_continuation'].includes(artifact.recovery.selected_transport)) return null;
    const launchCommand = context.reviewerLaunchCommands[lane];
    if (!launchCommand) throw new Error('Correction lost the original open reviewer.');
    const reply = writeReviewerReport(context.repoRoot, launchCommand, lane, 'clean', {
        ...context.scenario, returnReviewOnStdin: true
    });
    if (!reply) throw new Error('Correction reviewer returned no JSON.');
    const responseCommand = /First record the corrected response using: (.*?)\. If your reviewer cannot be reached/su.exec(reason)?.[1];
    if (!responseCommand) throw new Error('Navigator did not provide the correction response command.');
    if (responseCommand.includes('<paste exact delegated reviewer output here>')) throw new Error('Correction response command contains a placeholder.');
    const response = await pipeReview(responseCommand, reply);
    if (response.exitCode) throw new Error(response.output);
    // The correction written from stdin needs the same simulated clock as the original file.
    if (!context.scenario.wallClockReports) {
        const { launch } = readReviewerLaunch(path.resolve(context.repoRoot, argumentValue(launchCommand, '--reviewer-launch-artifact-path')));
        if (fs.readFileSync(launch.review_output_path, 'utf8') !== reply) throw new Error('Correction delivery changed the reviewer reply.');
        const now = new Date();
        fs.utimesSync(launch.review_output_path, now, now);
    }
    return command;
}

/** Does what a real agent does for a step without a gate command; false when it has nothing left to do. */
export async function actWithoutGate(context: WalkContext, result: ReturnType<typeof resolveNextStep>): Promise<boolean> {
    const taskId = result.task_id || WALK_TASK_ID;
    if (await context.scenario.act?.(context.repoRoot, result.next_gate, context.steps, async (argv, expectedExitCode = 0) => {
        const response = await runGate(argv);
        (context.steps.at(-1)!.preparation ??= []).push({ command: argv.join(' '), output: response.output });
        if (response.exitCode !== expectedExitCode) throw new Error(
            'Agent action returned ' + response.exitCode + ', expected ' + expectedExitCode + ': ' + argv.join(' ') + '\n' + response.output);
    })) return true;
    if (!context.implemented && ['implementation', 'materialize-planned-scope'].includes(String(result.next_gate))) {
        if (!context.preservedImplementation) applyEdits(context.repoRoot, context.scenario.edits);
        context.preservedImplementation = false;
        context.implemented = true;
        return true;
    }
    const pendingFix = context.fixPending && context.pendingReviewFailure
        ? resolveWalkReviewFix(context.scenario, context.pendingReviewFailure.reviewType, context.pendingReviewFailure.attempt)
        : context.scenario.fix;
    if (context.fixPending && pendingFix) {
        applyEdits(context.repoRoot, pendingFix);
        context.fixPending = false;
        context.pendingReviewFailure = undefined;
        if (context.scenario.qualityRework && context.qualityReworkApplied) {
            const answers = path.join(context.repoRoot, DEFAULT_BUNDLE_NAME, 'runtime/tmp', taskId + '-quality-checklist-answers.json');
            fillQualityAnswers(answers, context.scenario.edits.map(edit => edit.path), context.scenario.fixture);
            const template = JSON.parse(fs.readFileSync(answers, 'utf8')) as { answers: Array<Record<string, unknown>> };
            template.answers[0].actions_taken = ['Documented the focused status change in ' + (context.scenario.fixture ?? NODE_WALK_FIXTURE).primarySource + '.'];
            fs.writeFileSync(answers, JSON.stringify(template, null, 2) + '\n');
        }
        return true;
    }
    if (result.next_gate === 'run-intermediate-command' || result.next_gate === 'project-validation-evidence') {
        const fixture = context.scenario.fixture ?? NODE_WALK_FIXTURE;
        const runs = fixture.taskTestInvocations ?? [{ command: fixture.caseCommand, targets: fixture.cases.map(item => item.source) }];
        for (const invocation of runs) {
            const argv = ['run-intermediate-command', '--task-id', taskId, '--command-source', 'targeted-test',
                '--command', invocation.command,
                ...fixture.cases.filter(item => invocation.targets.includes(item.source))
                    .flatMap(item => ['--selected-case', JSON.stringify(item)]),
                '--preflight-path', DEFAULT_BUNDLE_NAME + '/runtime/reviews/' + taskId + '-preflight.json', '--repo-root', '.'];
            const executed = await runGate(argv);
            (context.steps.at(-1)!.preparation ??= []).push({ command: argv.map(arg => JSON.stringify(arg)).join(' '), output: executed.output });
            if (executed.exitCode !== 0) { context.steps.at(-1)!.output = executed.output; return false; }
        }
        return true;
    }
    const answersPath = result.quality_checklist?.answers_template_path;
    if (result.next_gate === 'quality-checklist' && answersPath) {
        fillQualityAnswers(path.resolve(context.repoRoot, answersPath), context.scenario.edits.map((edit) => edit.path), context.scenario.fixture);
        if (context.scenario.qualityRework && !context.qualityReworkApplied) {
            const file = path.resolve(context.repoRoot, answersPath);
            const template = JSON.parse(fs.readFileSync(file, 'utf8')) as { answers: Array<Record<string, unknown>> };
            template.answers[0].status = 'ACTION_REQUIRED';
            template.answers[0].actions_required = ['Document why the focused status change needs no broader refactor before validation.'];
            fs.writeFileSync(file, JSON.stringify(template, null, 2) + '\n');
            context.qualityReworkApplied = true; context.fixPending = true;
        }
        return true;
    }
    return false;
}

export async function pipeReview(command: string, input: string) {
    const args = splitCommandLine(command);
    if (process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS) return nativeWalkCommand(args.slice(args.indexOf('gate')), input);
    const handlers = require('../../../../src/cli/commands/gate-review-handlers') as { readReviewOutputFromStdin: () => Promise<string> };
    const previous = handlers.readReviewOutputFromStdin;
    try {
        handlers.readReviewOutputFromStdin = async () => input;
        return await runCommand(command);
    } finally { handlers.readReviewOutputFromStdin = previous; }
}

export async function runStep(context: WalkContext, step: WalkStep, command: string, beforeStep: ReadonlySet<string>, reply?: string): Promise<void> {
    const started = performance.now();
    const { value: run, reads } = await captureArtifactReads(context.repoRoot,
        () => reply === undefined ? runCommand(command) : pipeReview(command, reply), beforeStep);
    step.reads = reads;
    step.commandMs = performance.now() - started;
    step.exitCode = run.exitCode;
    step.threw = run.threw;
    step.output = run.output.length > 8000 ? run.output.slice(0, 4000) + '\n[...truncated...]\n' + run.output.slice(-2000) : run.output;
    if (!context.scenario.wallClockReports) walkClock.offsetMs += 1;
    if (run.exitCode === 0 && takeDisturbance(context, 'repeat-command', String(step.gate))) {
        await runCommand(command);
        if (!context.scenario.wallClockReports) walkClock.offsetMs += 1;
    }
}
