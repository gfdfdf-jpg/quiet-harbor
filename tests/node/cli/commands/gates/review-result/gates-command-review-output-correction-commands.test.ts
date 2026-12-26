import { it } from 'node:test';
import {
    assert, fs, path, attestReviewerInvocationForTest, buildNoFindingsJsonReviewReport, createTempRepo, fileSha256,
    readTaskTimelineEvents, runCliWithCapturedOutput, seedPromptBoundReviewFixture
} from './gates-command-review-result-fixtures';
import {
    buildReviewOutputCorrectionArtifact,
    persistReviewOutputCorrection,
    readReviewOutputCorrectionArtifact
} from '../../../../../../src/gates/review/review-output-correction';

const ORIGINAL_INVOCATION = 'original-invocation-1';

async function seedCorrectionPackage(repoRoot: string, taskId: string) {
    const fixture = await seedPromptBoundReviewFixture({ repoRoot, taskId });
    attestReviewerInvocationForTest({
        repoRoot,
        taskId,
        reviewType: 'code',
        reviewContextPath: fixture.reviewContextPath,
        reviewerIdentity: fixture.reviewerIdentity
    });
    const original = [...readTaskTimelineEvents(repoRoot, taskId)].reverse()
        .find((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED');
    const originalEventSha256 = String((original?.integrity as Record<string, unknown> | undefined)?.event_sha256);
    const context = JSON.parse(fs.readFileSync(fixture.reviewContextPath, 'utf8')) as {
        tree_state: { tree_state_sha256: string };
    };
    const rawOutput = `${JSON.stringify({
        ...buildNoFindingsJsonReviewReport(fixture.reviewContextPath, taskId), unexpected: true
    })}\n`;
    const rejectedOutputPath = path.join(fixture.reviewsRoot, `${taskId}-code-rejected-source.md`);
    fs.writeFileSync(rejectedOutputPath, rawOutput, 'utf8');
    const validationArtifactPath = path.join(fixture.reviewsRoot, `${taskId}-code-findings-validation.json`);
    fs.writeFileSync(validationArtifactPath, '{}\n', 'utf8');
    const artifact = buildReviewOutputCorrectionArtifact({
        taskId,
        reviewType: 'code',
        rejectedOutputPath,
        rejectedOutputSha256: fileSha256(rejectedOutputPath),
        reviewContextPath: fixture.reviewContextPath,
        reviewContextSha256: fileSha256(fixture.reviewContextPath),
        reviewTreeStateSha256: context.tree_state.tree_state_sha256,
        reviewerIdentity: fixture.reviewerIdentity,
        reviewerAttemptId: 'original-attempt',
        reviewerInvocationEventSha256: originalEventSha256,
        validationArtifactPath,
        validationArtifactSha256: fileSha256(validationArtifactPath),
        violations: ['unexpected is not allowed.'],
        providerInvocationId: ORIGINAL_INVOCATION,
        sessionAvailability: 'pending'
    });
    const persisted = persistReviewOutputCorrection({
        repoRoot,
        reviewArtifactPath: path.join(fixture.reviewsRoot, `${taskId}-code.md`),
        rawOutput,
        artifact
    });
    assert.deepEqual(readReviewOutputCorrectionArtifact(persisted.artifactPath).violations, []);
    return { reviewerIdentity: fixture.reviewerIdentity, correctionArtifactPath: persisted.artifactPath };
}

it('record-review-output-correction-transport does not redefine a frozen selection', async () => {
    const repoRoot = createTempRepo();
    const taskId = 'T-CORRECTION-TRANSPORT-FROZEN';
    try {
        const correction = await seedCorrectionPackage(repoRoot, taskId);
        const select = (sessionAvailability: string, reviewerIdentity: string, providerInvocationId: string) =>
            runCliWithCapturedOutput([
                'gate', 'record-review-output-correction-transport', '--task-id', taskId, '--review-type', 'code',
                '--correction-artifact-path', correction.correctionArtifactPath,
                '--session-availability', sessionAvailability, '--reviewer-identity', reviewerIdentity,
                '--provider-invocation-id', providerInvocationId, '--repo-root', repoRoot
            ], { cwd: repoRoot });
        const recorded = await select('closed', correction.reviewerIdentity, ORIGINAL_INVOCATION);
        assert.equal(recorded.exitCode, 0, recorded.errors.join('\n'));
        const packageSha256 = fileSha256(correction.correctionArtifactPath);
        const recordedEvents = readTaskTimelineEvents(repoRoot, taskId).length;

        for (const [sessionAvailability, reviewerIdentity, providerInvocationId] of [
            ['stateless', correction.reviewerIdentity, ORIGINAL_INVOCATION],
            ['closed', 'agent:another-reviewer', ORIGINAL_INVOCATION],
            ['closed', correction.reviewerIdentity, 'another-invocation-1']
        ]) {
            const refused = await select(sessionAvailability, reviewerIdentity, providerInvocationId);
            assert.notEqual(refused.exitCode, 0);
            assert.match(refused.errors.join('\n'), /already frozen and cannot be redefined/u);
        }
        const repeated = await select('closed', correction.reviewerIdentity, ORIGINAL_INVOCATION);
        assert.equal(repeated.exitCode, 0, repeated.errors.join('\n'));
        assert.match(repeated.logs.join('\n'), /REVIEW_OUTPUT_CORRECTION_TRANSPORT_ALREADY_RECORDED: code/u);
        assert.equal(fileSha256(correction.correctionArtifactPath), packageSha256);
        assert.equal(readTaskTimelineEvents(repoRoot, taskId).length, recordedEvents);
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});
