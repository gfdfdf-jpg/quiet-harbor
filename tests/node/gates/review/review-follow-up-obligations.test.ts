import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { buildLegacyReviewFollowUpTaskClosurePolicySnapshot } from '../../../../src/core/review-follow-up-task-closure-policy';
import type { LockedReviewFindingPolicyResolution } from '../../../../src/gates/review/review-finding-disposition';
import {
    buildReviewFindingsDispositionArtifact,
    type ReviewFindingsDispositionArtifact
} from '../../../../src/gates/review/review-findings-disposition-artifact';
import * as followUpTasks from '../../../../src/gates/review/review-findings-follow-up-tasks';
import type {
    NormalizedReviewFindingInventoryEntry,
    NormalizedReviewFindingsInventory,
    NormalizedReviewResidualRiskInventoryEntry,
    ReviewFindingsValidationArtifact
} from '../../../../src/gates/review/review-findings-validation-artifact';
import * as artifactIdentity from '../../../../src/gates/review/review-follow-up-artifact-identity';
import { buildObligations } from '../../../../src/gates/review/review-follow-up-obligations';

const TASK_ID = 'T-100';
const REVIEW_TYPE = 'code';
const VALIDATION_ARTIFACT_SHA256 = 'a'.repeat(64);
const VALIDATION_RESULT_SHA256 = 'b'.repeat(64);
const DISPOSITION_ARTIFACT_SHA256 = 'c'.repeat(64);
const DISPOSITION_RESULT_SHA256 = 'd'.repeat(64);

const POLICY: LockedReviewFindingPolicyResolution['policy'] = {
    schema_version: 1,
    policy_id: 'custom',
    findings: {
        critical: 'fix_now',
        high: 'fix_now',
        medium: 'create_follow_up',
        low: 'ignore'
    },
    residual_risk: 'create_follow_up'
};

const POLICY_RESOLUTION: LockedReviewFindingPolicyResolution = {
    policy: POLICY,
    base_policy: POLICY,
    source: 'preflight_profile_policy_snapshot',
    follow_up_task_closure_policy: buildLegacyReviewFollowUpTaskClosurePolicySnapshot(),
    follow_up_task_closure_policy_source: 'legacy_default',
    diagnostics: []
};

function finding(
    id: string,
    severity: NormalizedReviewFindingInventoryEntry['severity']
): NormalizedReviewFindingInventoryEntry {
    return {
        id,
        severity,
        title: `Title of ${id}`,
        description: `Description of ${id}.`,
        evidence_locations: [`src/${id}.ts:1`, `src/${id}.ts:2`],
        coverage_obligation_ids: ['FILE-001']
    };
}

function residualRisk(id: string, description: string): NormalizedReviewResidualRiskInventoryEntry {
    return { id, description, evidence_locations: [`src/${id}.ts:1`] };
}

function validationArtifact(
    findings: readonly NormalizedReviewFindingInventoryEntry[],
    residualRisks: NormalizedReviewResidualRiskInventoryEntry[]
): ReviewFindingsValidationArtifact {
    const bySeverity = (severity: NormalizedReviewFindingInventoryEntry['severity']) => (
        findings.filter((entry) => entry.severity === severity)
    );
    const inventory: NormalizedReviewFindingsInventory = {
        finding_count: findings.length,
        residual_risk_count: residualRisks.length,
        findings_by_severity: {
            critical: bySeverity('critical'),
            high: bySeverity('high'),
            medium: bySeverity('medium'),
            low: bySeverity('low')
        },
        residual_risks: residualRisks
    };
    return {
        schema_version: 1,
        artifact_type: 'review_findings_validation',
        task_id: TASK_ID,
        review_type: REVIEW_TYPE,
        validation_result_sha256: VALIDATION_RESULT_SHA256,
        validation_result: {
            status: 'accepted',
            accepted: true,
            detected: true,
            violations: [],
            coverage_status: null,
            normalized_inventory: inventory,
            evidence_diagnostics: {
                validation_note_evidence_locations: [],
                coverage_evidence_locations: [],
                finding_evidence_locations: [],
                residual_risk_evidence_locations: [],
                total_evidence_locations: 0
            },
            bindings: {
                input: { review_output_sha256: null },
                output: { review_artifact_path: null, review_artifact_sha256: null },
                context: { review_context_path: null, review_context_sha256: null },
                scope: {
                    preflight_path: null,
                    preflight_sha256: null,
                    scope_sha256: null,
                    review_scope_sha256: null,
                    code_scope_sha256: null
                },
                tree: { review_tree_state_sha256: null },
                coverage_contract_sha256: null
            }
        }
    };
}

function mixedValidation(): ReviewFindingsValidationArtifact {
    return validationArtifact(
        [finding('F-001', 'high'), finding('F-002', 'medium'), finding('F-003', 'low')],
        [residualRisk('R-001', 'Retry timing is untested. A slow disk may expose it.')]
    );
}

function dispositionFor(validation: ReviewFindingsValidationArtifact): ReviewFindingsDispositionArtifact {
    return {
        ...buildReviewFindingsDispositionArtifact({
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            validationArtifact: validation,
            validationArtifactSha256: VALIDATION_ARTIFACT_SHA256,
            policyResolution: POLICY_RESOLUTION
        }),
        disposition_result_sha256: DISPOSITION_RESULT_SHA256
    };
}

function build(
    disposition: ReviewFindingsDispositionArtifact,
    validation: ReviewFindingsValidationArtifact
): ReturnType<typeof buildObligations> {
    return buildObligations({
        taskId: TASK_ID,
        reviewType: REVIEW_TYPE,
        disposition,
        validation,
        dispositionArtifactSha256: DISPOSITION_ARTIFACT_SHA256
    });
}

test('routes create_follow_up items to obligations and other actions to artifact items in disposition order', () => {
    const validation = mixedValidation();
    const result = build(dispositionFor(validation), validation);

    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.obligations.map((entry) => entry.disposition_item.id), ['F-002', 'R-001']);
    assert.deepEqual(
        result.items.map((item) => [item.source_item_id, item.materialization_status, item.blocking]),
        [['F-001', 'requires_fix_now', true], ['F-003', 'not_required', false]]
    );

    const [obligation] = result.obligations;
    assert.equal(obligation.title, 'Title of F-002');
    assert.equal(obligation.description, 'Description of F-002.');
    assert.equal(
        obligation.remediation,
        'Address accepted medium finding F-002 according to review_finding_policy.findings.medium; '
            + 'keep validation and receipt hashes in the follow-up notes.'
    );
    assert.equal(
        result.obligations[1].remediation,
        'Address accepted residual risk R-001 according to review_finding_policy.residual_risk; '
            + 'keep validation and receipt hashes in the follow-up notes.'
    );
});

test('reports items absent from the accepted inventory without creating obligations', () => {
    const result = build(dispositionFor(mixedValidation()), validationArtifact([], []));
    const items: followUpTasks.ReviewFindingsFollowUpTaskMaterializationItem[] = result.items;

    assert.deepEqual(result.obligations, []);
    assert.deepEqual(result.violations, ['F-001', 'F-002', 'F-003', 'R-001'].map((id) => (
        `Review findings disposition item '${id}' is not present in the accepted validation inventory.`
    )));
    assert.deepEqual(items.map((item) => [item.source_item_id, item.materialization_status]), [
        ['F-001', 'requires_fix_now'],
        ['F-002', 'blocked'],
        ['F-003', 'not_required'],
        ['R-001', 'blocked']
    ]);
    for (const item of items) {
        assert.equal(item.fingerprint, null);
        assert.equal(item.task_id, null);
        assert.equal(item.title, null);
        assert.equal(item.description, null);
        assert.deepEqual(item.evidence_locations, []);
        assert.equal(item.remediation, null);
    }
});

test('does not match an inventory finding with the same id at another severity', () => {
    const disposition = dispositionFor(validationArtifact([finding('F-001', 'medium')], []));
    const result = build(disposition, validationArtifact([finding('F-001', 'high')], []));

    assert.deepEqual(result.obligations, []);
    assert.deepEqual(result.items.map((item) => item.materialization_status), ['blocked']);
    assert.equal(result.violations.length, 1);
});

test('derives the residual risk title from the first sentence and keeps the full description', () => {
    const cases = [
        ['Retry timing is untested. A slow disk may expose it.', 'Retry timing is untested'],
        ['Is the retry safe? Not proven.', 'Is the retry safe'],
        ['Only one sentence in src/retry.ts.', 'Only one sentence in src/retry.ts.'],
        ['. Leading delimiter', '. Leading delimiter']
    ];
    for (const [description, title] of cases) {
        const validation = validationArtifact([], [residualRisk('R-001', description)]);
        const [obligation] = build(dispositionFor(validation), validation).obligations;
        assert.equal(obligation.title, title);
        assert.equal(obligation.description, description);
    }
});

test('returns evidence locations detached from the validation inventory', () => {
    const validation = mixedValidation();
    const original = structuredClone(validation);
    const result = build(dispositionFor(validation), validation);

    assert.deepEqual(result.items[0].evidence_locations, ['src/F-001.ts:1', 'src/F-001.ts:2']);
    assert.deepEqual(result.obligations[0].evidence_locations, ['src/F-002.ts:1', 'src/F-002.ts:2']);
    assert.deepEqual(result.obligations[1].evidence_locations, ['src/R-001.ts:1']);
    for (const entry of [...result.items, ...result.obligations]) {
        entry.evidence_locations.push('src/mutated.ts:1');
    }
    assert.deepEqual(validation, original);
});

test('keeps the persisted fingerprint serialization byte for byte', () => {
    const validation = mixedValidation();
    const [obligation] = build(dispositionFor(validation), validation).obligations;
    const serialized = [
        '{',
        '  "schema_version": 1,',
        '  "parent_task_id": "T-100",',
        '  "review_type": "code",',
        '  "item_id": "F-002",',
        '  "item_kind": "finding",',
        '  "severity": "medium",',
        '  "action": "create_follow_up",',
        '  "source_rule": "review_finding_policy.findings.medium",',
        `  "validation_artifact_sha256": "${VALIDATION_ARTIFACT_SHA256}",`,
        `  "validation_result_sha256": "${VALIDATION_RESULT_SHA256}",`,
        `  "disposition_artifact_sha256": "${DISPOSITION_ARTIFACT_SHA256}",`,
        `  "disposition_result_sha256": "${DISPOSITION_RESULT_SHA256}"`,
        '}',
        ''
    ].join('\n');

    assert.equal(obligation.fingerprint, createHash('sha256').update(serialized, 'utf8').digest('hex'));
});

test('keeps the follow-up artifact type, schema version and path derivation', () => {
    const { getReviewFindingsFollowUpTasksArtifactPath: artifactPath } = artifactIdentity;

    assert.equal(artifactIdentity.REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE, 'review_findings_follow_up_tasks');
    assert.equal(artifactIdentity.REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION, 1);
    assert.equal(
        artifactPath(' reviews/T-100-code-findings-disposition.json '),
        'reviews/T-100-code-findings-follow-ups.json'
    );
    assert.equal(artifactPath('reviews/custom.json'), 'reviews/custom-follow-ups.json');
});

test('keeps the extracted values available from the follow-up tasks module', () => {
    assert.equal(followUpTasks.buildObligations, buildObligations);
    assert.equal(
        followUpTasks.getReviewFindingsFollowUpTasksArtifactPath,
        artifactIdentity.getReviewFindingsFollowUpTasksArtifactPath
    );
    assert.equal(
        followUpTasks.REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE,
        artifactIdentity.REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE
    );
    assert.equal(
        followUpTasks.REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION,
        artifactIdentity.REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION
    );
});
