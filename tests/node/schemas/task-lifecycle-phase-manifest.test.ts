import test from 'node:test';
import assert from 'node:assert/strict';

import {
    TASK_LIFECYCLE_PHASE_IDS,
    TASK_LIFECYCLE_PHASE_MANIFEST,
    validateTaskLifecyclePhaseManifest
} from '../../../src/schemas/task-lifecycle-phase-manifest';

function mutableManifest(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(TASK_LIFECYCLE_PHASE_MANIFEST)) as Record<string, unknown>;
}

test('canonical lifecycle manifest is valid, ordered, and deeply immutable at its owned boundaries', () => {
    assert.deepEqual(validateTaskLifecyclePhaseManifest(mutableManifest()), TASK_LIFECYCLE_PHASE_MANIFEST);
    assert.deepEqual(TASK_LIFECYCLE_PHASE_MANIFEST.stages.map((stage) => stage.id), TASK_LIFECYCLE_PHASE_IDS);
    assert.ok(Object.isFrozen(TASK_LIFECYCLE_PHASE_MANIFEST));
    assert.ok(Object.isFrozen(TASK_LIFECYCLE_PHASE_MANIFEST.stages));
    assert.ok(TASK_LIFECYCLE_PHASE_MANIFEST.stages.every((stage) => Object.isFrozen(stage.mandatory_gates)));
});

test('canonical lifecycle manifest declares every phase and mandatory gate predicate', () => {
    assert.deepEqual(TASK_LIFECYCLE_PHASE_MANIFEST.stages, [
        {
            id: 'startup',
            condition: { kind: 'always' },
            mandatory_gates: [
                { gate_id: 'enter-task-mode', condition: { kind: 'always' } },
                { gate_id: 'load-rule-pack:task-entry', condition: { kind: 'always' } },
                { gate_id: 'handshake-diagnostics', condition: { kind: 'always' } },
                { gate_id: 'shell-smoke-preflight', condition: { kind: 'always' } }
            ]
        },
        {
            id: 'preflight',
            condition: { kind: 'always' },
            mandatory_gates: [
                { gate_id: 'classify-change', condition: { kind: 'always' } },
                { gate_id: 'load-rule-pack:post-preflight', condition: { kind: 'always' } }
            ]
        },
        {
            id: 'implementation',
            condition: { kind: 'predicate', predicate_id: 'changes_exist' },
            mandatory_gates: []
        },
        {
            id: 'validation',
            condition: { kind: 'predicate', predicate_id: 'changes_exist' },
            mandatory_gates: [
                {
                    gate_id: 'optional-quality-checklist',
                    condition: { kind: 'predicate', predicate_id: 'optional_quality_checks_enabled' }
                },
                { gate_id: 'compile-gate', condition: { kind: 'always' } },
                {
                    gate_id: 'full-suite-validation',
                    condition: { kind: 'predicate', predicate_id: 'full_suite_after_compile_before_reviews' }
                }
            ]
        },
        {
            id: 'review',
            condition: { kind: 'predicate', predicate_id: 'reviews_required' },
            mandatory_gates: [
                {
                    gate_id: 'full-suite-validation',
                    condition: { kind: 'predicate', predicate_id: 'full_suite_before_review_checkpoint' }
                }
            ],
            extension: {
                kind: 'opaque',
                owner: 'review-subsystem',
                contract_id: 'task-review-phase'
            }
        },
        {
            id: 'closeout',
            condition: { kind: 'always' },
            mandatory_gates: [
                {
                    gate_id: 'required-reviews-check',
                    condition: { kind: 'predicate', predicate_id: 'review_gate_required' }
                },
                {
                    gate_id: 'full-suite-validation',
                    condition: { kind: 'predicate', predicate_id: 'full_suite_before_completion' }
                },
                {
                    gate_id: 'project-memory-impact',
                    condition: { kind: 'predicate', predicate_id: 'project_memory_impact_required' }
                },
                { gate_id: 'doc-impact-gate', condition: { kind: 'always' } }
            ]
        },
        {
            id: 'terminal',
            condition: { kind: 'always' },
            mandatory_gates: [
                { gate_id: 'completion-gate', condition: { kind: 'always' } },
                { gate_id: 'materialize-review-follow-up-tasks', condition: { kind: 'predicate', predicate_id: 'grouped_follow_up_pending' } }
            ]
        }
    ]);
    assert.doesNotMatch(JSON.stringify(TASK_LIFECYCLE_PHASE_MANIFEST), /(?:node |npm |\.js\b|--repo-root)/u);
});

test('review lifecycle boundary is opaque and does not encode review planning details', () => {
    const review = TASK_LIFECYCLE_PHASE_MANIFEST.stages.find((stage) => stage.id === 'review');
    assert.deepEqual(review?.extension, {
        kind: 'opaque',
        owner: 'review-subsystem',
        contract_id: 'task-review-phase'
    });
    const serialized = JSON.stringify(TASK_LIFECYCLE_PHASE_MANIFEST);
    assert.doesNotMatch(serialized, /review_lane_ids|preparation_order|dependencies|transport/u);

    const candidate = mutableManifest();
    const stages = candidate.stages as Array<Record<string, unknown>>;
    const reviewStage = stages.find((stage) => stage.id === 'review');
    assert.ok(reviewStage);
    reviewStage.extension = {
        kind: 'opaque',
        owner: 'review-subsystem',
        contract_id: 'task-review-phase',
        payload: { subsystem_owned_revision: 2 }
    };
    const normalized = validateTaskLifecyclePhaseManifest(candidate);
    assert.deepEqual(normalized.stages.find((stage) => stage.id === 'review')?.extension?.payload, {
        subsystem_owned_revision: 2
    });
});

test('validator rejects reordered stages and extensions outside the review boundary', () => {
    const reordered = mutableManifest();
    const reorderedStages = reordered.stages as unknown[];
    [reorderedStages[0], reorderedStages[1]] = [reorderedStages[1], reorderedStages[0]];
    assert.throws(
        () => validateTaskLifecyclePhaseManifest(reordered),
        /preserve canonical lifecycle order/u
    );

    const misplaced = mutableManifest();
    const misplacedStages = misplaced.stages as Array<Record<string, unknown>>;
    misplacedStages[0].extension = {
        kind: 'opaque',
        owner: 'review-subsystem',
        contract_id: 'task-review-phase'
    };
    assert.throws(
        () => validateTaskLifecyclePhaseManifest(misplaced),
        /only supported for the review phase/u
    );
});

test('validator rejects duplicate phases, a missing review extension and extra stages', () => {
    const duplicated = mutableManifest();
    const duplicatedStages = duplicated.stages as unknown[];
    duplicatedStages[1] = JSON.parse(JSON.stringify(duplicatedStages[0]));
    assert.throws(() => validateTaskLifecyclePhaseManifest(duplicated), /preserve canonical lifecycle order/u);

    const withoutExtension = mutableManifest();
    delete (withoutExtension.stages as Array<Record<string, unknown>>)[4].extension;
    assert.throws(
        () => validateTaskLifecyclePhaseManifest(withoutExtension),
        /extension is required for the review phase/u
    );

    const overflow = mutableManifest();
    const overflowStages = overflow.stages as unknown[];
    overflowStages.push(JSON.parse(JSON.stringify(overflowStages[0])));
    assert.throws(() => validateTaskLifecyclePhaseManifest(overflow), /stages must contain exactly/u);
});

test('validator rejects unknown lifecycle properties and duplicate semantic ids', () => {
    const unknownProperty = mutableManifest();
    unknownProperty.command = 'node bin/garda.js';
    assert.throws(
        () => validateTaskLifecyclePhaseManifest(unknownProperty),
        /command is not supported/u
    );

    const duplicateCommand = mutableManifest();
    const commands = duplicateCommand.recommended_post_closeout_commands as unknown[];
    commands.push(JSON.parse(JSON.stringify(commands[0])));
    assert.throws(
        () => validateTaskLifecyclePhaseManifest(duplicateCommand),
        /must not contain duplicate command ids/u
    );
});

test('post-closeout recommendations remain semantic and conditional', () => {
    assert.deepEqual(TASK_LIFECYCLE_PHASE_MANIFEST.recommended_post_closeout_commands, [
        {
            command_id: 'task-audit-summary',
            condition: { kind: 'predicate', predicate_id: 'completion_passed' }
        },
        {
            command_id: 'human-commit',
            condition: { kind: 'predicate', predicate_id: 'committable_changes_exist' }
        }
    ]);
});
