import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { computeReviewLaunchPlan } from '../../../src/core/review-execution-policy';
import { compileReviewDependencyGraph } from '../../../src/core/review-dependency-graph';

const REVIEW_FLAGS = Object.freeze({
    code: false,
    db: false,
    security: false,
    refactor: false,
    api: false,
    test: false,
    performance: false,
    infra: false,
    dependency: false
});

describe('review execution launch plan', () => {
    it('uses the compiled profile graph as the authoritative launch dependency source', () => {
        const dependencyGraph = compileReviewDependencyGraph({
            catalogLaneIds: ['code', 'security', 'api', 'test'],
            activeLaneIds: ['code', 'security', 'api', 'test'],
            requiredReviewIds: ['code', 'security', 'api', 'test'],
            mode: 'parallel_all',
            declaration: {
                preparation_order: ['security', 'code', 'api', 'test'],
                dependencies: {
                    security: [],
                    code: ['security'],
                    api: ['code'],
                    test: ['api']
                }
            }
        });
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'security', 'api', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, security: true, api: true, test: true },
            policyMode: 'parallel_all',
            dependencyGraph,
            reviewStates: [
                { review_type: 'code', satisfied: false },
                { review_type: 'security', satisfied: false },
                { review_type: 'api', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['security']);
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'code', blocked_by: ['security'] },
            { review_type: 'api', blocked_by: ['code'] },
            { review_type: 'test', blocked_by: ['api'] }
        ]);
        assert.equal(plan.next_review_type, 'security');
    });

    it('orders an independent launchable batch by the compiled graph preparation order', () => {
        const dependencyGraph = compileReviewDependencyGraph({
            catalogLaneIds: ['code', 'security', 'api'],
            activeLaneIds: ['code', 'security', 'api'],
            requiredReviewIds: ['code', 'security', 'api'],
            mode: 'parallel_all',
            declaration: {
                preparation_order: ['security', 'code', 'api'],
                dependencies: {
                    security: [],
                    code: [],
                    api: ['code']
                }
            }
        });
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['api', 'code', 'security'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, security: true, api: true },
            policyMode: 'parallel_all',
            dependencyGraph,
            reviewStates: [
                { review_type: 'api', satisfied: false },
                { review_type: 'code', satisfied: false },
                { review_type: 'security', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['security', 'code']);
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'api', blocked_by: ['code'] }
        ]);
        assert.equal(plan.next_review_type, 'security');
    });

    it('launches all pending lanes under parallel_all', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'security', 'refactor', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, security: true, refactor: true, test: true },
            policyMode: 'parallel_all',
            reviewStates: [
                { review_type: 'code', satisfied: false },
                { review_type: 'security', satisfied: false },
                { review_type: 'refactor', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['code', 'security', 'refactor', 'test']);
        assert.deepEqual(plan.blocked_review_lanes, []);
        assert.equal(plan.next_review_type, 'code');
    });

    it('runs code alone first under code_first_optional and keeps every specialist lane behind code', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'db', 'security', 'api', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, db: true, security: true, api: true, test: true },
            policyMode: 'code_first_optional',
            reviewStates: [
                { review_type: 'code', satisfied: false },
                { review_type: 'db', satisfied: false },
                { review_type: 'security', satisfied: false },
                { review_type: 'api', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['code']);
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'db', blocked_by: ['code'] },
            { review_type: 'security', blocked_by: ['code'] },
            { review_type: 'api', blocked_by: ['code'] },
            { review_type: 'test', blocked_by: ['code', 'db', 'security', 'api'] }
        ]);
        assert.equal(plan.next_review_type, 'code');
    });

    it('launches every specialist lane together after code PASS under code_first_optional and keeps test last', () => {
        const input = {
            requiredReviewTypes: ['code', 'db', 'security', 'api', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, db: true, security: true, api: true, test: true },
            policyMode: 'code_first_optional' as const
        };
        const afterCode = computeReviewLaunchPlan({
            ...input,
            reviewStates: [
                { review_type: 'code', satisfied: true },
                { review_type: 'db', satisfied: false },
                { review_type: 'security', satisfied: false },
                { review_type: 'api', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });
        assert.deepEqual(afterCode.launchable_review_types, ['db', 'security', 'api']);
        assert.deepEqual(afterCode.blocked_review_lanes, [
            { review_type: 'test', blocked_by: ['db', 'security', 'api'] }
        ]);

        const oneSpecialistPending = computeReviewLaunchPlan({
            ...input,
            reviewStates: [
                { review_type: 'code', satisfied: true },
                { review_type: 'db', satisfied: true },
                { review_type: 'security', satisfied: false },
                { review_type: 'api', satisfied: true },
                { review_type: 'test', satisfied: false }
            ]
        });
        assert.deepEqual(oneSpecialistPending.launchable_review_types, ['security']);
        assert.deepEqual(oneSpecialistPending.blocked_review_lanes, [
            { review_type: 'test', blocked_by: ['security'] }
        ]);
    });

    it('keeps the specialist batch unlaunched after a code FAIL under code_first_optional', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'db', 'security', 'api', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, db: true, security: true, api: true, test: true },
            policyMode: 'code_first_optional',
            reviewStates: [
                { review_type: 'code', satisfied: false, failed_current: true },
                { review_type: 'db', satisfied: false },
                { review_type: 'security', satisfied: false },
                { review_type: 'api', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, []);
        assert.equal(plan.failed_review_type, 'code');
        assert.equal(plan.next_review_type, 'code');
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'db', blocked_by: ['code'] },
            { review_type: 'security', blocked_by: ['code'] },
            { review_type: 'api', blocked_by: ['code'] },
            { review_type: 'test', blocked_by: ['code', 'db', 'security', 'api'] }
        ]);
    });

    it('keeps specialist lanes parallel under code_first_optional when no code review is required', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['db', 'security', 'api', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, db: true, security: true, api: true, test: true },
            policyMode: 'code_first_optional',
            reviewStates: [
                { review_type: 'db', satisfied: false },
                { review_type: 'security', satisfied: false },
                { review_type: 'api', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['db', 'security', 'api']);
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'test', blocked_by: ['db', 'security', 'api'] }
        ]);
        assert.equal(plan.next_review_type, 'db');
    });

    it('keeps a required custom lane behind code and test behind the custom lane under code_first_optional', () => {
        const input = {
            requiredReviewTypes: ['code', 'custom-quality', 'security', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, security: true, test: true, 'custom-quality': true },
            policyMode: 'code_first_optional' as const
        };
        const first = computeReviewLaunchPlan({ ...input, reviewStates: [
            { review_type: 'code', satisfied: false },
            { review_type: 'custom-quality', satisfied: false },
            { review_type: 'security', satisfied: false },
            { review_type: 'test', satisfied: false }
        ] });
        assert.deepEqual(first.launchable_review_types, ['code']);
        assert.deepEqual(first.blocked_review_lanes, [
            { review_type: 'custom-quality', blocked_by: ['code'] },
            { review_type: 'security', blocked_by: ['code'] },
            { review_type: 'test', blocked_by: ['code', 'security', 'custom-quality'] }
        ]);

        const afterCode = computeReviewLaunchPlan({ ...input, reviewStates: [
            { review_type: 'code', satisfied: true },
            { review_type: 'custom-quality', satisfied: false },
            { review_type: 'security', satisfied: true },
            { review_type: 'test', satisfied: false }
        ] });
        assert.deepEqual(afterCode.launchable_review_types, ['custom-quality']);
        assert.deepEqual(afterCode.blocked_review_lanes, [
            { review_type: 'test', blocked_by: ['custom-quality'] }
        ]);
    });

    it('blocks only test behind code under test_after_code', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'db', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, db: true, test: true },
            policyMode: 'test_after_code',
            reviewStates: [
                { review_type: 'code', satisfied: false },
                { review_type: 'db', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['code', 'db']);
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'test', blocked_by: ['code'] }
        ]);
        assert.equal(plan.next_review_type, 'code');
    });

    it('models strict_sequential as one launchable lane and downstream blockers', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'db', 'api', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, db: true, api: true, test: true },
            policyMode: 'strict_sequential',
            reviewStates: [
                { review_type: 'code', satisfied: true },
                { review_type: 'db', satisfied: false },
                { review_type: 'api', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['db']);
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'api', blocked_by: ['db'] },
            { review_type: 'test', blocked_by: ['db', 'api'] }
        ]);
        assert.equal(plan.next_review_type, 'db');
    });

    it('keeps legacy compatibility mode test review downstream of every required upstream review', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'db', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, db: true, test: true },
            policyMode: 'legacy_test_downstream',
            reviewStates: [
                { review_type: 'code', satisfied: false },
                { review_type: 'db', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['code', 'db']);
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'test', blocked_by: ['code', 'db'] }
        ]);
        assert.equal(plan.next_review_type, 'code');
    });

    it('prioritizes current failed-review remediation over otherwise launchable lanes', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'security', 'refactor', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, security: true, refactor: true, test: true },
            policyMode: 'code_first_optional',
            reviewStates: [
                { review_type: 'code', satisfied: true },
                { review_type: 'security', satisfied: false, failed_current: true },
                { review_type: 'refactor', satisfied: false },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, []);
        assert.equal(plan.failed_review_type, 'security');
        assert.equal(plan.next_review_type, 'security');
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'test', blocked_by: ['security', 'refactor'] }
        ]);
    });

    it('routes stale upstream lanes before blocked failed downstream review remediation', () => {
        const plan = computeReviewLaunchPlan({
            requiredReviewTypes: ['code', 'security', 'refactor', 'test'],
            requiredReviews: { ...REVIEW_FLAGS, code: true, security: true, refactor: true, test: true },
            policyMode: 'strict_sequential',
            reviewStates: [
                { review_type: 'code', satisfied: false },
                { review_type: 'security', satisfied: false },
                { review_type: 'refactor', satisfied: false, failed_current: true },
                { review_type: 'test', satisfied: false }
            ]
        });

        assert.deepEqual(plan.launchable_review_types, ['code']);
        assert.equal(plan.failed_review_type, null);
        assert.equal(plan.next_review_type, 'code');
        assert.deepEqual(plan.blocked_review_lanes, [
            { review_type: 'security', blocked_by: ['code'] },
            { review_type: 'refactor', blocked_by: ['code', 'security'] },
            { review_type: 'test', blocked_by: ['code', 'security', 'refactor'] }
        ]);
    });
});
