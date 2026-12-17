import {
    assert,
    createHash,
    createTempRepo,
    describe,
    fs,
    getReviewsRoot,
    it,
    os,
    path,
    readTaskTimelineEvents,
    runCliWithCapturedOutput,
    seedPromptBoundReviewFixture
} from './gates-command-review-launch-fixtures';
import {
    buildCopyPasteReviewerLaunchPrompt,
    type ReviewerLaunchPromptOptions
} from '../../../../../../src/cli/commands/gate-review-handlers/launch/reviewer-handoff-support';
import {
    REVIEWER_CALLER_CHECK_CORRECTION_LINE, buildReviewerTerminalContractLines
} from '../../../../../../src/gates/review/reviewer-execution-contract';
import { buildReviewerFindingsOutputTemplateJson } from '../../../../../../src/gates/review/reviewer-findings-prompt-contract';
import { readReviewerReportTemplate } from './reviewer-report-from-prompt';

function buildPromptOptions(executionProvider: string, reviewType = 'code'): ReviewerLaunchPromptOptions {
    return {
        repoRoot: 'D:/repo',
        executionProvider,
        taskId: 'T-provider-notice',
        reviewType,
        rolePromptPath: 'D:/repo/role-prompt.md',
        rolePromptSha256: '3'.repeat(64),
        reviewerPromptPath: 'D:/repo/reviewer-prompt.md',
        reviewerPromptSha256: '4'.repeat(64),
        promptTemplatePath: 'D:/repo/prompt-template.md',
        promptTemplateSha256: '5'.repeat(64),
        outputTemplatePath: 'D:/repo/output-template.md',
        outputTemplateSha256: '6'.repeat(64),
        evidenceManifestPath: 'D:/repo/evidence-manifest.json',
        evidenceManifestSha256: '7'.repeat(64),
        reviewContextPath: 'D:/repo/review-context.json',
        reviewOutputPath: 'D:/repo/review-output.json',
        reportTemplateJson: buildReviewerFindingsOutputTemplateJson({
            taskId: 'T-provider-notice', reviewType, reviewContextSha256: '1'.repeat(64), treeStateSha256: '2'.repeat(64)
        })
    };
}

function buildPromptOptionsWithoutRolePrompt(executionProvider: string, reviewType = 'code'): ReviewerLaunchPromptOptions {
    return { ...buildPromptOptions(executionProvider, reviewType), rolePromptPath: null, rolePromptSha256: null };
}

const DUPLICATED_TEMPLATE_CONTRACT_MARKERS = [
    'Required JSON fields:',
    'Active finding object fields:',
    'Do not include review verdict, PASS/FAIL, status',
    'Finding a Critical, High, Medium, or Low defect does not end the review',
    'Deduplicate findings that share one root cause',
    'Missing prior focused execution evidence is not by itself a finding or residual risk'
];

describe('cli/commands/gates review launch prepared prompt artifacts', () => {
    it('names ChatGPT Codex as the completeness checker for a Claude executor', () => {
        const prompt = buildCopyPasteReviewerLaunchPrompt(buildPromptOptions('Claude'));
        const notices = prompt.match(/The completeness of your review will be checked by [^.]+\./g) || [];

        assert.deepEqual(notices, [
            'The completeness of your review will be checked by ChatGPT Codex.'
        ]);
    });

    it('names Claude as the completeness checker for non-Claude executors', () => {
        for (const executionProvider of ['Codex', 'Gemini', 'Cursor']) {
            const prompt = buildCopyPasteReviewerLaunchPrompt(buildPromptOptions(executionProvider));
            const notices = prompt.match(/The completeness of your review will be checked by [^.]+\./g) || [];

            assert.deepEqual(notices, [
                'The completeness of your review will be checked by Claude.'
            ], executionProvider);
        }
    });

    for (const [variant, buildOptions] of [
        ['with a bound role prompt', buildPromptOptions],
        ['without a role prompt', buildPromptOptionsWithoutRolePrompt]
    ] as const) {
        it(`copy-paste launch prompt keeps delegated reviewer inside reviewer-only boundaries ${variant}`, () => {
            const prompt = buildCopyPasteReviewerLaunchPrompt(buildOptions('Codex'));

            assert.ok(prompt.includes('Reviewer-only boundary: you are not the main orchestrating agent for TASK.md.'));
            assert.ok(prompt.includes('Do not run Garda workflow gates or record results'));
            assert.ok(prompt.includes('The required read-only record-review-result --check-only command below is the sole exception.'));
            assert.ok(prompt.includes('gate record-review-result --check-only'));
            assert.ok(prompt.includes('--review-output-stdin'));
            assert.ok(prompt.includes('Do not launch another reviewer or subagent'));
            assert.ok(prompt.includes('Only read the artifacts named in this handoff and write the completed review JSON to the single ReviewOutputPath'));
            assert.ok(prompt.includes('Reviewer terminal contract: inspect only the authenticated scope'));
            assert.ok(prompt.includes('Fix every diagnostic and rerun it until it passes'));
            assert.ok(prompt.includes(REVIEWER_CALLER_CHECK_CORRECTION_LINE));
            assert.ok(prompt.trimEnd().endsWith(buildReviewerTerminalContractLines().join('\n')));
            assert.ok(
                prompt.lastIndexOf('Reviewer terminal contract:')
                    > prompt.lastIndexOf('Write the draft review JSON to ReviewOutputPath')
            );
            assert.equal(prompt.includes('prefer `gate run-intermediate-command`'), false);
            // With a role prompt the focused self-check rules live in the bound role prompt or prompt template.
            assert.equal(prompt.includes('Missing prior focused execution evidence is not by itself a finding or residual risk'),
                variant === 'without a role prompt');
        });
    }

    it('starts every copy-paste launch prompt with the same fixed text so provider prompt caching can reuse it', () => {
        const launch = (taskId: string, reviewType: string, provider: string, withRolePrompt: boolean) => {
            const options = withRolePrompt ? buildPromptOptions(provider, reviewType) : buildPromptOptionsWithoutRolePrompt(provider, reviewType);
            const directory = `D:/other-repo/garda-agent-orchestrator/runtime/reviews/${taskId}-${reviewType}`;
            return buildCopyPasteReviewerLaunchPrompt({ ...options, repoRoot: 'D:/other-repo', taskId,
                rolePromptPath: withRolePrompt ? `${directory}-role-prompt.md` : null,
                rolePromptSha256: withRolePrompt ? '8'.repeat(64) : null,
                reviewerPromptPath: `${directory}-review-context.md`, reviewerPromptSha256: '9'.repeat(64),
                reviewContextPath: `${directory}-review-context.json`, reviewOutputPath: `${directory}/review-output.json`,
                reportTemplateJson: buildReviewerFindingsOutputTemplateJson({
                    taskId, reviewType, reviewContextSha256: 'a'.repeat(64), treeStateSha256: 'b'.repeat(64)
                }) });
        };
        // Two launches of different tasks, cycles, lanes and providers are byte-identical up to the first
        // launch-specific line, and that fixed prefix carries no task, lane, provider, path or hash value.
        for (const [withRolePrompt, stableBytes] of [[true, 768], [false, 4 * 1024]] as const) {
            const first = buildCopyPasteReviewerLaunchPrompt(withRolePrompt ? buildPromptOptions('Claude') : buildPromptOptionsWithoutRolePrompt('Claude'));
            const second = launch('T-202-3', 'test', 'Codex', withRolePrompt);
            const variablePart = (prompt: string) => prompt.indexOf('\nYou are the delegated ');
            const fixedPrefix = first.slice(0, variablePart(first));
            assert.ok(Buffer.byteLength(fixedPrefix) >= stableBytes, `with role prompt: ${withRolePrompt}`);
            assert.equal(second.slice(0, variablePart(second)), fixedPrefix, `with role prompt: ${withRolePrompt}`);
            for (const value of ['T-provider-notice', 'T-202-3', 'D:/repo', 'D:/other-repo', 'Claude', 'Codex', '3'.repeat(64), '8'.repeat(64)]) {
                assert.equal(fixedPrefix.includes(value), false, `${value} with role prompt: ${withRolePrompt}`);
            }
        }
    });

    it('copy-paste launch prompt without a role prompt carries the focused self-check rules', () => {
        const prompt = buildCopyPasteReviewerLaunchPrompt(buildPromptOptionsWithoutRolePrompt('Codex'));

        assert.ok(prompt.includes('Missing prior focused execution evidence is not by itself a finding or residual risk'));
        assert.ok(prompt.includes('execute only the smallest safe local validation command for its declared repository target files, with no unrelated or directory target'));
        assert.ok(prompt.includes('command_outcome (`passed`, `failed`, `unavailable`, or `prohibited`)'));
        assert.ok(prompt.includes(
            "keep evidence.location as a concrete path:line inside the assigned lane's authenticated changed-file evidence domain"
        ));
        assert.ok(prompt.includes('Put the exact command target path and its concrete relationship to changed behavior in one clause of evidence.observation'));
        assert.ok(prompt.includes('`affected`/`changed`/`modified`/`new`/`updated`'));
        assert.ok(prompt.includes('Semicolons, newlines, sentence punctuation, and contrastive conjunctions'));
        assert.ok(prompt.includes('`but`/`however`/`whereas`/`while`'));
        assert.ok(prompt.includes(
            '[garda:evidence-only:missing-focused-validation] test=<exact-repository-relative-test-path>; action=run-and-record-focused-test'
        ));
        assert.ok(prompt.includes(
            '[garda:evidence-only:missing-focused-validation] target=<exact-repository-relative-validation-path>; action=run-and-record-focused-validation'
        ));
        assert.ok(prompt.includes('Reviewer terminal contract: inspect only the authenticated scope'));
        assert.ok(prompt.includes('Fix every diagnostic and rerun it until it passes'));
        assert.ok(prompt.trimEnd().endsWith(buildReviewerTerminalContractLines().join('\n')));
        assert.ok(
            prompt.lastIndexOf('Reviewer terminal contract:')
                > prompt.lastIndexOf('Write the draft review JSON to ReviewOutputPath')
        );
        assert.equal(prompt.includes('prefer `gate run-intermediate-command`'), false);
    });

    it('binds template-carried contracts instead of repeating them when a role prompt is bound', () => {
        for (const reviewType of ['code', 'test', 'custom-compliance']) {
            const prompt = buildCopyPasteReviewerLaunchPrompt(buildPromptOptions('Codex', reviewType));
            for (const marker of DUPLICATED_TEMPLATE_CONTRACT_MARKERS) {
                assert.equal(prompt.includes(marker), false, `${reviewType}: ${marker}`);
            }
            assert.ok(prompt.includes('First open and read RolePromptPath: D:/repo/role-prompt.md'), reviewType);
            assert.ok(prompt.includes('Then open and read PromptTemplatePath: D:/repo/prompt-template.md'), reviewType);
            assert.ok(prompt.includes('Fill OutputTemplatePath exactly, preserving the required JSON object shape:'), reviewType);
            const report = readReviewerReportTemplate(prompt);
            assert.equal(report.task_id, 'T-provider-notice');
            assert.equal(report.review_type, reviewType);
            assert.ok(prompt.includes('Do not replace the required JSON object with a summary sentence.'), reviewType);
            assert.ok(prompt.includes('gate record-review-result --check-only'), reviewType);
            assert.ok(prompt.trimEnd().endsWith(buildReviewerTerminalContractLines().join('\n')), reviewType);
        }
    });

    it('applies the same focused self-validation and terminal contract to built-in and custom lanes', () => {
        for (const reviewType of ['code', 'api', 'performance', 'security', 'test', 'custom-compliance']) {
            const prompt = buildCopyPasteReviewerLaunchPrompt(buildPromptOptionsWithoutRolePrompt('Codex', reviewType));
            assert.ok(prompt.includes('Finding a Critical, High, Medium, or Low defect does not end the review'), reviewType);
            assert.ok(prompt.includes(`You are the delegated ${reviewType} reviewer`), reviewType);
            assert.ok(prompt.includes('Missing prior focused execution evidence is not by itself a finding or residual risk'), reviewType);
            assert.ok(prompt.includes('If the focused command passes, do not report missing prior execution'), reviewType);
            assert.ok(prompt.includes('Naming the target only in note, command, or diagnostics does not satisfy the evidence contract'), reviewType);
            assert.ok(prompt.includes("Reuse a finding's exact changed-file evidence location when finding_ids links the note"), reviewType);
            assert.ok(prompt.includes(
                '[garda:evidence-only:missing-focused-validation] target=<exact-repository-relative-validation-path>; action=run-and-record-focused-validation'
            ), reviewType);
            assert.ok(prompt.includes('record-review-result --check-only is the required read-only exception'), reviewType);
            assert.ok(prompt.includes('Never launch a reviewer, subagent, or descendant agent'), reviewType);
            assert.ok(prompt.includes('write exactly one review JSON object to ReviewOutputPath'), reviewType);
            assert.ok(prompt.trimEnd().endsWith(buildReviewerTerminalContractLines().join('\n')), reviewType);
            assert.equal(prompt.includes('Launch a fresh delegated reviewer'), false, reviewType);
            assert.equal(prompt.includes('prepare-reviewer-launch, then launch'), false, reviewType);
        }
    });

    it('prepare-reviewer-launch injects the executor-specific notice exactly once', async () => {
        for (const [provider, expectedChecker] of [
            ['Claude', 'ChatGPT Codex'],
            ['Codex', 'Claude']
        ] as const) {
            const repoRoot = createTempRepo();
            const taskId = `T-provider-notice-${provider.toLowerCase()}`;
            const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId, provider });
            const prepare = await runCliWithCapturedOutput([
                'gate',
                'prepare-reviewer-launch',
                '--task-id', taskId,
                '--review-type', 'code',
                '--repo-root', repoRoot,
                '--reviewer-execution-mode', 'delegated_subagent',
                '--reviewer-identity', fixture.reviewerIdentity,
                '--reviewer-launch-artifact-path', fixture.launchArtifactPath
            ], { cwd: repoRoot });

            assert.equal(prepare.exitCode, 0, prepare.errors.join('\n'));
            const artifact = JSON.parse(fs.readFileSync(fixture.launchArtifactPath, 'utf8')) as Record<string, unknown>;
            const prompt = String(artifact.copy_paste_reviewer_launch_prompt || '');
            const notices = prompt.match(/The completeness of your review will be checked by [^.]+\./g) || [];
            assert.deepEqual(notices, [
                `The completeness of your review will be checked by ${expectedChecker}.`
            ]);

            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('prepare-reviewer-launch rejects stale reviewer prompt artifacts', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-265-stale-prompt-prepare';
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId });

        fs.writeFileSync(fixture.reviewerPromptPath, 'stale reviewer prompt payload\n', 'utf8');
        const prepare = await runCliWithCapturedOutput([
            'gate',
            'prepare-reviewer-launch',
            '--task-id', taskId,
            '--review-type', 'code',
            '--repo-root', repoRoot,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', fixture.reviewerIdentity,
            '--reviewer-launch-artifact-path', fixture.launchArtifactPath
        ], { cwd: repoRoot });

        assert.notEqual(prepare.exitCode, 0);
        assert.ok(
            prepare.errors.some((line) => line.includes('prepare-reviewer-launch cannot continue because reviewer prompt artifact is stale')),
            prepare.errors.join('\n')
        );
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).some((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'), false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('prepare-reviewer-launch rejects stale reviewer prompt-template artifacts', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-556-stale-prompt-template-prepare';
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId });

        fs.writeFileSync(fixture.promptTemplatePath, 'stale reviewer prompt template payload\n', 'utf8');
        const prepare = await runCliWithCapturedOutput([
            'gate',
            'prepare-reviewer-launch',
            '--task-id', taskId,
            '--review-type', 'code',
            '--repo-root', repoRoot,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', fixture.reviewerIdentity,
            '--reviewer-launch-artifact-path', fixture.launchArtifactPath
        ], { cwd: repoRoot });

        assert.notEqual(prepare.exitCode, 0);
        assert.ok(
            prepare.errors.some((line) => line.includes('prepare-reviewer-launch cannot continue because reviewer prompt template artifact is stale')),
            prepare.errors.join('\n')
        );
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).some((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'), false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('prepare-reviewer-launch rejects prompt-template artifacts whose realpath escapes the repo root', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-556-prompt-template-realpath-escape';
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId });
        const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${taskId}-external-`));
        const externalTemplatePath = path.join(externalRoot, 'prompt-template.md');
        const externalTemplateText = '# code review Prompt Template\nexternal prompt template payload\n';
        fs.writeFileSync(externalTemplatePath, externalTemplateText, 'utf8');
        const linkDir = path.join(getReviewsRoot(repoRoot), `${taskId}-linked-external`);
        fs.symlinkSync(externalRoot, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
        const linkedTemplatePath = path.join(linkDir, 'prompt-template.md');

        const reviewContext = JSON.parse(fs.readFileSync(fixture.reviewContextPath, 'utf8')) as Record<string, unknown>;
        const reviewerHandoff = reviewContext.reviewer_handoff as Record<string, Record<string, string>>;
        reviewerHandoff.prompt_template.artifact_path = linkedTemplatePath.replace(/\\/g, '/');
        reviewerHandoff.prompt_template.artifact_sha256 = createHash('sha256')
            .update(externalTemplateText, 'utf8')
            .digest('hex');
        fs.writeFileSync(fixture.reviewContextPath, JSON.stringify(reviewContext, null, 2) + '\n', 'utf8');

        const prepare = await runCliWithCapturedOutput([
            'gate',
            'prepare-reviewer-launch',
            '--task-id', taskId,
            '--review-type', 'code',
            '--repo-root', repoRoot,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', fixture.reviewerIdentity,
            '--reviewer-launch-artifact-path', fixture.launchArtifactPath
        ], { cwd: repoRoot });

        assert.notEqual(prepare.exitCode, 0);
        assert.ok(
            prepare.errors.some((line) => line.includes('Path must resolve inside repo root without symlink or junction escapes')),
            prepare.errors.join('\n')
        );
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).some((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'), false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
        fs.rmSync(externalRoot, { recursive: true, force: true });
    });

    it('prepare-reviewer-launch rejects prompt artifacts without a context hash binding', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-265-missing-prompt-binding';
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId });
        const reviewContext = JSON.parse(fs.readFileSync(fixture.reviewContextPath, 'utf8')) as Record<string, unknown>;
        const ruleContext = reviewContext.rule_context as Record<string, unknown>;
        delete ruleContext.artifact_sha256;
        fs.writeFileSync(fixture.reviewContextPath, JSON.stringify(reviewContext, null, 2) + '\n', 'utf8');

        const prepare = await runCliWithCapturedOutput([
            'gate',
            'prepare-reviewer-launch',
            '--task-id', taskId,
            '--review-type', 'code',
            '--repo-root', repoRoot,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', fixture.reviewerIdentity,
            '--reviewer-launch-artifact-path', fixture.launchArtifactPath
        ], { cwd: repoRoot });

        assert.notEqual(prepare.exitCode, 0);
        assert.ok(
            prepare.errors.some((line) => line.includes('prepare-reviewer-launch requires review context rule_context.artifact_sha256')),
            prepare.errors.join('\n')
        );
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).some((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'), false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('prepare-reviewer-launch rejects prompt artifacts outside the repo root', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-265-prompt-outside-repo';
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId });
        const externalPromptPath = path.join(path.dirname(repoRoot), `${taskId}-outside-prompt.md`);
        const externalPromptContent = 'external reviewer prompt payload\n';
        fs.writeFileSync(externalPromptPath, externalPromptContent, 'utf8');
        const reviewContext = JSON.parse(fs.readFileSync(fixture.reviewContextPath, 'utf8')) as Record<string, unknown>;
        const ruleContext = reviewContext.rule_context as Record<string, unknown>;
        ruleContext.artifact_path = externalPromptPath.replace(/\\/g, '/');
        ruleContext.preferred_prompt_artifact = externalPromptPath.replace(/\\/g, '/');
        ruleContext.artifact_sha256 = createHash('sha256').update(externalPromptContent, 'utf8').digest('hex');
        fs.writeFileSync(fixture.reviewContextPath, JSON.stringify(reviewContext, null, 2) + '\n', 'utf8');

        const prepare = await runCliWithCapturedOutput([
            'gate',
            'prepare-reviewer-launch',
            '--task-id', taskId,
            '--review-type', 'code',
            '--repo-root', repoRoot,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', fixture.reviewerIdentity,
            '--reviewer-launch-artifact-path', fixture.launchArtifactPath
        ], { cwd: repoRoot });

        assert.notEqual(prepare.exitCode, 0);
        assert.ok(
            prepare.errors.some((line) => line.includes('Path must resolve inside repo root without symlink or junction escapes')),
            prepare.errors.join('\n')
        );
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).some((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'), false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
        fs.rmSync(externalPromptPath, { force: true });
    });

    it('prepare-reviewer-launch rejects review contexts without an explicit prompt artifact path', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-265-missing-prompt-path';
        const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId });
        const reviewContext = JSON.parse(fs.readFileSync(fixture.reviewContextPath, 'utf8')) as Record<string, unknown>;
        const ruleContext = reviewContext.rule_context as Record<string, unknown>;
        delete ruleContext.artifact_path;
        delete ruleContext.preferred_prompt_artifact;
        fs.writeFileSync(fixture.reviewContextPath, JSON.stringify(reviewContext, null, 2) + '\n', 'utf8');

        const prepare = await runCliWithCapturedOutput([
            'gate',
            'prepare-reviewer-launch',
            '--task-id', taskId,
            '--review-type', 'code',
            '--repo-root', repoRoot,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', fixture.reviewerIdentity,
            '--reviewer-launch-artifact-path', fixture.launchArtifactPath
        ], { cwd: repoRoot });

        assert.notEqual(prepare.exitCode, 0);
        assert.ok(
            prepare.errors.some((line) => line.includes('requires review context rule_context.preferred_prompt_artifact or rule_context.artifact_path')),
            prepare.errors.join('\n')
        );
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).some((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'), false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });
});
