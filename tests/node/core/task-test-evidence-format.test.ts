import test from 'node:test';
import assert from 'node:assert/strict';

import {
    OLD_FORMAT_TASK_TEST_LABEL,
    buildTaskTestEvidenceFormatSummary,
    classifyLatestTaskTestSelectionFormat,
    classifyTaskTestArtifactFormat
} from '../../../src/core/task-test-evidence-format';

const CURRENT_ARTIFACT = Object.freeze({
    status: 'PASSED', enabled: true, exit_code: 0, timed_out: false,
    task_test_validation_plan: { targets: [] },
    task_test_process_evidence: { schema_version: 1, invocations: [] }
});
const OLD_ARTIFACT = Object.freeze({ status: 'PASSED', enabled: true, exit_code: 0, timed_out: false });

function selection(validationPlan?: unknown): Record<string, unknown> {
    return {
        event_type: 'TASK_TEST_SELECTION_RECORDED', outcome: 'PASS',
        details: { task_test_selection_authority: { origin: 'task_scoped_test_selection',
            ...(validationPlan === undefined ? {} : { validation_plan: validationPlan }) } }
    };
}

test('classifyTaskTestArtifactFormat separates current, old-format, not-executed and unrecognized artifacts', () => {
    assert.equal(classifyTaskTestArtifactFormat(CURRENT_ARTIFACT), 'CURRENT');
    assert.equal(classifyTaskTestArtifactFormat(OLD_ARTIFACT), 'OLD_FORMAT');
    assert.equal(classifyTaskTestArtifactFormat({ ...OLD_ARTIFACT, exit_code: 1, status: 'FAILED' }), 'OLD_FORMAT');
    assert.equal(classifyTaskTestArtifactFormat({ status: 'FAILED', exit_code: null, timed_out: true }), 'OLD_FORMAT');
    assert.equal(classifyTaskTestArtifactFormat({ status: 'SKIPPED', enabled: true, exit_code: null, timed_out: false }), 'NOT_EXECUTED');
    assert.equal(classifyTaskTestArtifactFormat({ ...OLD_ARTIFACT, status: 'FAILED', command_executed: false }), 'NOT_EXECUTED');
    assert.equal(classifyTaskTestArtifactFormat({ status: 'PASSED', enabled: false, exit_code: 0 }), 'NOT_EXECUTED');
    assert.equal(classifyTaskTestArtifactFormat({ ...OLD_ARTIFACT, task_test_validation_plan: { targets: [] } }), 'UNRECOGNIZED');
    assert.equal(classifyTaskTestArtifactFormat({ ...OLD_ARTIFACT, task_test_process_evidence: 'damaged' }), 'UNRECOGNIZED');
    assert.equal(classifyTaskTestArtifactFormat(null), 'UNRECOGNIZED');
    assert.equal(classifyTaskTestArtifactFormat([]), 'UNRECOGNIZED');
});

test('classifyLatestTaskTestSelectionFormat uses the latest selection and honors reset', () => {
    assert.equal(classifyLatestTaskTestSelectionFormat([]), null);
    assert.equal(classifyLatestTaskTestSelectionFormat([selection()]), 'OLD_FORMAT');
    assert.equal(classifyLatestTaskTestSelectionFormat([selection({ targets: [] })]), 'CURRENT');
    assert.equal(classifyLatestTaskTestSelectionFormat([selection(), selection({ targets: [] })]), 'CURRENT');
    assert.equal(classifyLatestTaskTestSelectionFormat([selection({ targets: [] }), selection()]), 'OLD_FORMAT');
    assert.equal(classifyLatestTaskTestSelectionFormat([selection(), { event_type: 'TASK_RESET', outcome: 'PASS' }]), null);
    assert.equal(classifyLatestTaskTestSelectionFormat([{ ...selection(), outcome: 'FAIL' }]), null);
    assert.equal(classifyLatestTaskTestSelectionFormat([{ event_type: 'TASK_TEST_SELECTION_RECORDED', outcome: 'PASS' }]), null);
});

test('buildTaskTestEvidenceFormatSummary labels old records without blocking', () => {
    const old = buildTaskTestEvidenceFormatSummary({ artifactPresent: true, artifact: OLD_ARTIFACT });
    assert.equal(old.format, 'OLD_FORMAT');
    assert.equal(old.label, OLD_FORMAT_TASK_TEST_LABEL);
    assert.equal(old.label, 'old format, not checked');
    assert.equal(old.blocking, false);
    assert.ok(old.visible_summary_line.includes('old format, not checked'));
    assert.ok(old.visible_summary_line.includes('does not block other tasks'));

    const current = buildTaskTestEvidenceFormatSummary({ artifactPresent: true, artifact: CURRENT_ARTIFACT, events: [selection()] });
    assert.equal(current.format, 'CURRENT', 'a current artifact is not relabeled by an earlier old selection');
    assert.equal(current.blocking, false);
    assert.equal(current.visible_summary_line, 'Task-test evidence: current format.');

    const missing = buildTaskTestEvidenceFormatSummary({ artifactPresent: false, artifact: null });
    assert.equal(missing.format, 'MISSING');
    assert.equal(missing.visible_summary_line, 'Task-test evidence: no task-test record.');

    const missingWithCurrentSelection = buildTaskTestEvidenceFormatSummary({
        artifactPresent: false, artifact: null, events: [selection({ targets: [] })]
    });
    assert.equal(missingWithCurrentSelection.format, 'MISSING');

    const oldSelectionOnly = buildTaskTestEvidenceFormatSummary({ artifactPresent: false, artifact: null, events: [selection()] });
    assert.equal(oldSelectionOnly.format, 'OLD_FORMAT');

    const unreadable = buildTaskTestEvidenceFormatSummary({ artifactPresent: true, artifact: null });
    assert.equal(unreadable.format, 'UNRECOGNIZED');
    assert.equal(unreadable.blocking, false);
});

test('buildTaskTestEvidenceFormatSummary does not modify its inputs', () => {
    const artifact = structuredClone(OLD_ARTIFACT) as Record<string, unknown>;
    const events = [selection()];
    const before = JSON.stringify({ artifact, events });
    buildTaskTestEvidenceFormatSummary({ artifactPresent: true, artifact, events });
    assert.equal(JSON.stringify({ artifact, events }), before);
});
