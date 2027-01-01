import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { it, type TestContext } from 'node:test';
import { splitCommandLine } from '../../../../../../src/core/command-line';
import {
    createTempRepo, prepareReviewerLaunchForTest, reviewerLaunchInputArtifactForTest,
    runCliWithCapturedOutput, seedPromptBoundReviewFixture
} from './gates-command-review-launch-fixtures';
import { readReviewerReportTemplate } from './reviewer-report-from-prompt';
import { buildCopyPasteReviewerLaunchPrompt } from '../../../../../../src/cli/commands/gate-review-handlers/launch/reviewer-handoff-support';
import { buildReviewCoverageContract } from '../../../../../../src/gates/review/review-coverage-ledger';
import { validateReviewFindingsReport } from '../../../../../../src/gates/review/review-findings-schema';
import { buildReviewerFindingsOutputTemplateJson } from '../../../../../../src/gates/review/reviewer-findings-prompt-contract';
import {
    buildReviewRemediationReviewContract, type ReviewRemediationReviewContract
} from '../../../../../../src/gates/review-remediation/review-remediation-review-contract';

/** Fills the bound JSON template the way a reviewer working only from the launch prompt would. */
function fillReportFromTemplate(report: Record<string, unknown>, includeFindings: boolean, findingId = 'F-001'): void {
    const notes = report.validation_notes as Array<{ note: string; evidence: Array<{ location: string; observation: string }> }>;
    const { entries } = report.coverage_ledger as { entries: Array<{
        obligation_id: string; evidence: typeof notes[0]['evidence']; finding_ids: string[];
    }> };
    notes[0].note = 'Inspected the changed constant and verified its new value is two.';
    for (const evidence of [
        ...notes[0].evidence,
        ...entries.flatMap(entry => entry.evidence)
    ]) {
        evidence.location = evidence.location.replace('<changed-file>', 'src/app.ts').replace('<line>', '1');
        evidence.observation = 'The changed source declares promptBoundValue with the value two.';
    }
    (report.reviewer_notes as string[]).length = 0;
    if (includeFindings) {
        const entry = entries[0];
        const findings = report.findings as { medium: unknown[] };
        findings.medium.push({
            id: findingId,
            title: 'Changing the default breaks version-one callers',
            description: 'Existing callers expect the exported default to retain its original value.',
            evidence: [{ location: 'src/app.ts:1', observation: 'The current change replaces the previous constant value.' }],
            coverage_obligation_ids: [entry.obligation_id]
        });
        entry.finding_ids.push(findingId);
        (report.residual_risks as unknown[]).push({
            id: 'R-001',
            description: 'Persisted values from version-one clients can coexist with the new default.',
            evidence: [{ location: 'src/app.ts:1', observation: 'The default is used directly without a version marker.' }]
        });
    }
}

async function checkReportFromPreparedPrompt(
    t: TestContext,
    taskCriterion?: string,
    reviewContextFileName?: string,
    includeFindings = false
): Promise<void> {
    const repoRoot = createTempRepo(t);
    const taskId = 'T-PROMPT-REPORT';
    const { launchArtifactPath, reviewerIdentity, reviewContextPath, reviewsRoot, outputTemplatePath } = await seedPromptBoundReviewFixture({
        repoRoot, taskId, taskCriterion, reviewContextFileName
    });
    await prepareReviewerLaunchForTest({
        repoRoot, taskId, reviewerIdentity, launchArtifactPath,
        ...(reviewContextFileName ? { reviewContextPath } : {})
    });
    if (reviewContextFileName) {
        // The launch is bound to the custom context; no default context may satisfy the self-check.
        assert.equal(fs.existsSync(path.join(reviewsRoot, `${taskId}-code-review-context.json`)), false);
        assert.equal(fs.existsSync(path.join(reviewsRoot, `${taskId}-code-context.json`)), false);
    }
    const handoff = reviewerLaunchInputArtifactForTest(launchArtifactPath);
    const { copy_paste_reviewer_launch_prompt: prompt, copy_paste_reviewer_launch_prompt_sha256: promptSha256,
        reviewer_only_instructions: instructions }
        = JSON.parse(fs.readFileSync(handoff.path, 'utf8')) as {
        copy_paste_reviewer_launch_prompt: string;
        copy_paste_reviewer_launch_prompt_sha256: string;
        reviewer_only_instructions: string[];
    };
    const outputTemplate = fs.readFileSync(outputTemplatePath, 'utf8');
    const artifactInstructions = instructions.join('\n');
    for (const text of [prompt, outputTemplate]) {
        assert.match(text, /Submit the final JSON directly/u);
        assert.match(text, /REVIEW_SUBMISSION_UNAVAILABLE.*complete original JSON/u);
        assert.match(text, /keep your findings and resubmit to the same attempt until accepted/u);
        assert.doesNotMatch(text, /--check-only/u);
    }
    assert.match(artifactInstructions, /Submit directly/u);
    assert.match(prompt, /On REVIEW_SUBMITTED reply only with that acknowledgment/u);
    const encoding = prompt.match(/\$OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/u)?.[0];
    assert.ok(encoding);
    if (process.platform === 'win32') {
        const sample = JSON.stringify({ note: 'Проверено' });
        const read = 'process.stdout.write(require(\'fs\').readFileSync(0).toString(\'hex\'))';
        const bytes = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            `${encoding}; '${sample}' | node -e "${read}"`], { encoding: 'utf8' });
        assert.ifError(bytes.error);
        assert.equal(bytes.status, 0, bytes.stderr);
        assert.equal(bytes.stdout.trim(), Buffer.from(sample + '\r\n').toString('hex'));
    }
    assert.doesNotMatch(prompt, /--review-output-path|Write the draft review JSON/u);
    assert.match(artifactInstructions, /Follow copy_paste_reviewer_launch_prompt for scope, checks and the final reply/u);
    assert.doesNotMatch(artifactInstructions, /Reviewer terminal contract:|EVIDENCE_REQUEST|Compact:/u);
    assert.equal(prompt.match(/Reviewer terminal contract:/gu)?.length, 1);
    const terminal = prompt.slice(prompt.lastIndexOf('Reviewer terminal contract:'));
    assert.match(terminal, /only permitted workflow gate/u);
    assert.match(prompt, /Never write a report file/u);
    const report = readReviewerReportTemplate(prompt);
    assert.deepEqual(report.reviewer_notes, []);
    assert.ok(prompt.includes(JSON.stringify(report)));
    assert.match(outputTemplate, /Active finding object shape:.*minimum_fix_profile/u);
    assert.doesNotMatch(prompt, /Active finding object shape:|Focused self-validation note shape for a failed check:/u);
    const { entries } = report.coverage_ledger as { entries: Array<{ obligation_id: string }> };
    if (taskCriterion) {
        assert.doesNotMatch(prompt, /Authorization: Bearer/u);
        assert.ok(entries.some(entry => entry.obligation_id === 'ACCEPTANCE-001'));
        assert.equal(promptSha256, createHash('sha256').update(prompt, 'utf8').digest('hex'));
    }
    fillReportFromTemplate(report, includeFindings);

    const outputPath = JSON.parse(fs.readFileSync(handoff.path, 'utf8')).review_output_path as string;
    assert.ok(outputPath);
    const stdinCommand = prompt.split('\n').find(line => line.includes('gate record-review-result --submit-attempt'));
    assert.ok(stdinCommand);
    const submission = splitCommandLine(stdinCommand).slice(2);
    assert.equal(submission[submission.indexOf('--submit-attempt') + 1], JSON.parse(fs.readFileSync(handoff.path, 'utf8')).reviewer_launch_attempt_id);
    assert.ok(submission.includes('--review-output-stdin'));
    // The dry-run remains available for transport fallback, including custom contexts.
    const stdinArgs = ['gate', 'record-review-result', '--check-only', '--task-id', taskId, '--review-type', 'code',
        '--review-context-path', reviewContextPath, '--review-output-stdin', '--repo-root', '.'];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-self-check-home-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const stdin = spawnSync(process.execPath, [require.resolve('../../../../../../src/bin/garda'), ...stdinArgs], {
        cwd: repoRoot, input: JSON.stringify(report), encoding: 'utf8', env
    });
    assert.ifError(stdin.error);
    assert.equal(stdin.status, 0, stdin.stderr);
    assert.match(stdin.stdout, /REVIEW_OUTPUT_SELF_CHECK_PASSED/u);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.equal(fs.existsSync(outputPath), false);
    // Existing file-based launches remain readable.
    fs.writeFileSync(outputPath, JSON.stringify(report));
    const args = stdinArgs.flatMap(arg => arg === '--review-output-stdin' ? ['--review-output-path', outputPath] : [arg]);
    const result = await runCliWithCapturedOutput(args, { cwd: repoRoot });
    assert.equal(result.exitCode, 0, result.errors.join('\n'));
    assert.match(result.logs.join('\n'), /REVIEW_OUTPUT_SELF_CHECK_PASSED/u);
    fs.unlinkSync(outputPath);
}

it('accepts a report authored solely from the prepared launch prompt template', async (t) => {
    await checkReportFromPreparedPrompt(t);
});

it('accepts active findings and residual risks in a report authored from the launch prompt', async t => {
    await checkReportFromPreparedPrompt(t, undefined, undefined, true);
});

it('prepares a launch and accepts its report when a task criterion resembles a secret', async (t) => {
    await checkReportFromPreparedPrompt(t, 'Verify the example Authorization: Bearer test-fixture-value is handled.');
});

it('keeps legacy checks available for a non-default review context path in both output modes', async (t) => {
    await checkReportFromPreparedPrompt(t, undefined, 'T-PROMPT-REPORT-code-custom-review-context.json');
});

it('accepts a DELTA report authored from the launch prompt that carries the prior finding ids', () => {
    const [hashA, hashB] = ['a'.repeat(64), 'b'.repeat(64)];
    const taskId = 'T-PROMPT-REPORT';
    const coverageContract = buildReviewCoverageContract({ reviewType: 'code', changedFiles: ['src/app.ts'] });
    const fullContract = buildReviewRemediationReviewContract({
        taskId, reviewType: 'code', preflightSha256: hashA, fullReviewScope: ['src/app.ts']
    });
    // A remediation DELTA: the fixed file is the delta target and F-001 of the failed review is resolvable in it.
    const reviewExecutionContract: ReviewRemediationReviewContract = {
        ...fullContract,
        mode: 'DELTA',
        source: 'remediation_delta',
        contract_sha256: 'd'.repeat(64),
        delta: {
            origin_review_type: 'code', classification_sha256: hashA, current_snapshot_sha256: hashB,
            required_delta_targets: ['src/app.ts'], required_delta_targets_sha256: hashA,
            context_files: [], context_files_sha256: hashB
        },
        finding_reconciliation: {
            ...fullContract.finding_reconciliation,
            baseline_finding_ids: ['F-001', 'F-002'],
            resolvable_finding_ids: ['F-001', 'F-002'],
            resolvable_finding_ids_sha256: hashA
        }
    };
    const prompt = buildCopyPasteReviewerLaunchPrompt({
        repoRoot: process.cwd(), taskId, reviewType: 'code',
        rolePromptPath: null, rolePromptSha256: null,
        reviewerLaunchAttemptId: 'attempt-1',
        reviewerPromptPath: 'reviewer-prompt.md', reviewerPromptSha256: hashA,
        promptTemplatePath: 'prompt-template.md', promptTemplateSha256: hashA,
        outputTemplatePath: 'output-template.json', outputTemplateSha256: hashB,
        evidenceManifestPath: 'evidence-manifest.json', evidenceManifestSha256: hashB,
        reviewContextPath: 'context.json', reviewOutputPath: 'review.json',
        reportTemplateJson: buildReviewerFindingsOutputTemplateJson({
            taskId, reviewType: 'code', reviewContextSha256: hashA, treeStateSha256: hashB,
            coverageContract, reviewExecutionContract
        })
    });
    const report = readReviewerReportTemplate(prompt);
    // The prior finding ids reach the reviewer through the template alone; one of them is still active.
    assert.deepEqual(report.review_execution, {
        mode: 'DELTA', contract_sha256: 'd'.repeat(64),
        covered_delta_targets: ['src/app.ts'], inspected_prior_finding_ids: ['F-001', 'F-002']
    });
    fillReportFromTemplate(report, true, 'F-002');
    const result = validateReviewFindingsReport(report, {
        expectedTaskId: taskId, expectedReviewType: 'code', expectedCoverageContract: coverageContract,
        expectedCoverageObligationIds: coverageContract.obligations.map(entry => entry.id),
        expectedChangedFilePaths: ['src/app.ts'], expectedReviewContextSha256: hashA, expectedTreeStateSha256: hashB,
        expectedReviewExecutionContract: reviewExecutionContract
    });
    assert.equal(result.valid, true, result.violations.join('\n'));
    assert.equal(result.review_execution_authentication, 'authenticated');
    assert.deepEqual(result.report?.review_execution.inspected_prior_finding_ids, ['F-001', 'F-002']);
    assert.deepEqual(result.report?.findings.medium.map(finding => finding.id), ['F-002']);
    assert.deepEqual(result.report?.residual_risks.map(risk => risk.id), ['R-001']);

    // Dropping a prior finding id the contract made resolvable is refused, not silently accepted.
    const partial = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
    (partial.review_execution as { inspected_prior_finding_ids: string[] }).inspected_prior_finding_ids = ['F-001'];
    const refused = validateReviewFindingsReport(partial, {
        expectedTaskId: taskId, expectedReviewType: 'code', expectedCoverageContract: coverageContract,
        expectedCoverageObligationIds: coverageContract.obligations.map(entry => entry.id),
        expectedChangedFilePaths: ['src/app.ts'], expectedReviewContextSha256: hashA, expectedTreeStateSha256: hashB,
        expectedReviewExecutionContract: reviewExecutionContract
    });
    assert.equal(refused.valid, false);
    assert.match(refused.violations.join('\n'), /must exhaust, prior findings covered by the current delta/u);
});
