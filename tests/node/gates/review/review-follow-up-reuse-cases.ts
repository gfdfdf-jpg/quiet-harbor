import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    getReviewFindingsFollowUpTasksArtifactPath, materializeReviewFindingsFollowUpTasks
} from '../../../../src/gates/review/review-findings-follow-up-tasks';
import { resolveAuthenticatedGroupedReviewFollowUpScope } from '../../../../src/gates/next-step/next-step-review-artifact-readers';
import { readTaskTimelineEventWindow } from '../../../../src/gates/next-step/next-step-review-timeline-evidence';
import {
    TASK_ID, REVIEW_TYPE, tempRoots, normalizeForArtifact, sha256JsonPayload, fileSha256, textSha256, writeJson,
    readJson, makeRepo, seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import {
    taskRows, rowFor, persistFollowUpReceiptEvent, restartGroupedCycleWithAcceptedReuse,
    acceptGroupedReuseInCurrentCycle, seedPendingGroupedFollowUpForReuse, readGroupedFollowUpState
} from './review-follow-up-grouped-fixtures';

export function registerGroupedLaneTests(): void {
    it('rebinds a pending grouped follow-up after authenticated unchanged parent-cycle reuse', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const originalValidation = fs.readFileSync(artifacts.validationArtifactPath);
        const originalDisposition = fs.readFileSync(artifacts.dispositionArtifactPath);
        const originalChild = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(originalChild);
        assert.equal(readGroupedFollowUpState(repoRoot).reviewFindingsFollowUpSatisfied, true,
            JSON.stringify(readGroupedFollowUpState(repoRoot)));
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        assert.equal(readGroupedFollowUpState(repoRoot).reviewFindingsFollowUpSatisfied, false);
        const restored = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(restored.status, 'ALREADY_MATERIALIZED', restored.output_lines.join('\n'));
        assert.deepEqual(restored.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.deepEqual(restored.created_task_ids, []);
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        assert.notEqual(child.notes, originalChild.notes);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.deepEqual(scope.files, ['src/gates/review/example.ts', 'tests/node/gates/review/example.test.ts']);
        assert.deepEqual(fs.readFileSync(artifacts.validationArtifactPath), originalValidation);
        assert.deepEqual(fs.readFileSync(artifacts.dispositionArtifactPath), originalDisposition);
        assert.equal(readGroupedFollowUpState(repoRoot).reviewFindingsFollowUpSatisfied, true);
        const repeat = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(repeat.status, 'ALREADY_MATERIALIZED', repeat.output_lines.join('\n'));
        assert.deepEqual(repeat.reused_task_ids, [`${TASK_ID}-F1`]);
    });

    it('rebinds grouped authenticated reuse after the current tree changes', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const sourceReceipt = readJson(artifacts.receiptPath);
        const originalValidation = fs.readFileSync(artifacts.validationArtifactPath);
        const originalDisposition = fs.readFileSync(artifacts.dispositionArtifactPath);
        const eventsRoot = path.join(repoRoot, 'garda-agent-orchestrator/runtime/task-events');
        const invocationEvents = readTaskTimelineEventWindow(eventsRoot, TASK_ID).events
            .filter((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED');
        const currentTree = textSha256('current cycle with unchanged reviewed source domain');
        assert.notEqual(currentTree, sourceReceipt.review_tree_state_sha256);
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts, currentTree);
        const receipt = readJson(artifacts.receiptPath);
        assert.equal(receipt.review_tree_state_sha256, currentTree);
        assert.equal(receipt.reused_from_review_tree_state_sha256, sourceReceipt.review_tree_state_sha256);
        const restored = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(restored.status, 'ALREADY_MATERIALIZED', restored.output_lines.join('\n'));
        assert.deepEqual(restored.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.deepEqual(restored.created_task_ids, []);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`));
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        assert.deepEqual(fs.readFileSync(artifacts.validationArtifactPath), originalValidation);
        assert.deepEqual(fs.readFileSync(artifacts.dispositionArtifactPath), originalDisposition);
        assert.deepEqual(readTaskTimelineEventWindow(eventsRoot, TASK_ID).events
            .filter((event) => event.event_type === 'REVIEWER_INVOCATION_ATTESTED'), invocationEvents);
    });

    it('routes a changed-tree test follow-up with authenticated empty code, api and security lanes', () => {
        const repoRoot = makeRepo();
        const testArtifacts = seedPendingGroupedFollowUpForReuse(repoRoot, 'test');
        const emptyLanes = ['code', 'api', 'security'].map((reviewType) => {
            const artifacts = seedReviewArtifacts(repoRoot, { reviewType, includeReuseScopeBindings: true, emptyFindings: true });
            persistFollowUpReceiptEvent(repoRoot, artifacts, readJson(artifacts.receiptPath));
            assert.equal(materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType, dispositionArtifactPath: artifacts.dispositionArtifactPath
            }).status, 'NOT_REQUIRED');
            return artifacts;
        });
        restartGroupedCycleWithAcceptedReuse(repoRoot, [testArtifacts, ...emptyLanes], textSha256('new grouped test-only cycle'));
        const restored = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });
        assert.equal(restored.status, 'ALREADY_MATERIALIZED', restored.output_lines.join('\n'));
        assert.deepEqual(restored.created_task_ids, []);
        assert.deepEqual(restored.reused_task_ids, [`${TASK_ID}-F1`]);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`));
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        for (const artifacts of emptyLanes) {
            assert.equal((readJson(artifacts.dispositionArtifactPath).summary as Record<string, unknown>).item_count, 0);
        }
    });

    for (const corruption of ['missing-source-tree', 'source-tree', 'identity', 'sequence', 'fresh-tree'] as const) {
    it(`rejects ${corruption} evidence without mutating a grouped child`, () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        if (corruption !== 'fresh-tree') {
            restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts, textSha256('changed current tree for negative reuse'));
        }
        const receipt = readJson(artifacts.receiptPath);
        if (corruption === 'missing-source-tree') delete receipt.reused_from_review_tree_state_sha256;
        else if (corruption === 'source-tree') receipt.reused_from_review_tree_state_sha256 = 'f'.repeat(64);
        else if (corruption === 'identity') receipt.reviewer_identity = 'agent:another-reviewer';
        else if (corruption === 'sequence') (receipt.reviewer_provenance as Record<string, unknown>).task_sequence = 99999;
        else receipt.review_tree_state_sha256 = textSha256('fresh receipt with an unattested tree');
        persistFollowUpReceiptEvent(repoRoot, artifacts, receipt);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath);
        const artifactPath = getReviewFindingsFollowUpTasksArtifactPath(artifacts.dispositionArtifactPath);
        const canonicalBytes = fs.readFileSync(artifactPath);
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.deepEqual(fs.readFileSync(taskPath), queue);
        assert.deepEqual(fs.readFileSync(artifactPath), canonicalBytes);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`)).status, 'invalid');
    });
    }

    it('does not rebind an active grouped child after authenticated parent-cycle reuse', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const activeQueue = fs.readFileSync(taskPath, 'utf8').replace(
            new RegExp(`(\\| ${TASK_ID}-F1 \\| )[^|]+(\\|)`), '$1IN_PROGRESS $2'
        );
        fs.writeFileSync(taskPath, activeQueue, 'utf8');
        assert.match(rowFor(repoRoot, `${TASK_ID}-F1`)?.status || '', /IN_PROGRESS/u);
        const restored = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(restored.status, 'BLOCKED');
        assert.equal(fs.readFileSync(taskPath, 'utf8'), activeQueue);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });


    it('rebinds all grouped lanes to the same child after authenticated parent-cycle reuse', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        const secondLane = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test',
            dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });
        assert.equal(secondLane.status, 'ALREADY_MATERIALIZED', secondLane.output_lines.join('\n'));
        restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
        for (const [reviewType, lane] of [['code', artifacts], ['test', testArtifacts]] as const) {
            const restored = materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType, dispositionArtifactPath: lane.dispositionArtifactPath
            });
            assert.equal(restored.status, 'ALREADY_MATERIALIZED', restored.output_lines.join('\n'));
            assert.deepEqual(restored.reused_task_ids, [`${TASK_ID}-F1`]);
            assert.deepEqual(restored.created_task_ids, []);
        }
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        assert.equal((child.notes.match(/review_follow_up_lane_binding=/gu) || []).length, 2);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('rejects ambiguous current grouped children without mutating either owner', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        const taskPath = path.join(repoRoot, 'TASK.md');
        const initialQueue = fs.readFileSync(taskPath, 'utf8');
        const childLine = initialQueue.split('\n').find((line) => line.startsWith(`| ${TASK_ID}-F1 |`));
        assert.ok(childLine);
        const aliasLine = childLine.replace(`| ${TASK_ID}-F1 |`, `| ${TASK_ID}-F2 |`);
        const artifactPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const queue = initialQueue.replace(childLine, aliasLine + '\n' + childLine)
            .replace('Parent notes.', 'Parent notes. Review follow-up tasks materialized: `' + TASK_ID
                + '-F2`; artifact `' + normalizeForArtifact(artifactPath) + '`.');
        fs.writeFileSync(taskPath, queue);
        const canonicalBytes = fs.readFileSync(artifactPath);
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(fs.readFileSync(artifactPath), canonicalBytes);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 2);
    });

    it('rejects a foreign candidate child whose historical artifacts bind another child', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const originalQueue = fs.readFileSync(taskPath, 'utf8');
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        const oldChildLine = originalQueue.split('\n').find((line) => line.startsWith(`| ${TASK_ID}-F1 |`));
        assert.ok(oldChildLine);
        // F1 still satisfies its artifact's queue fingerprint, but its removed
        // snapshot claim makes only the copied F2 row a recovery candidate.
        const incompleteOwner = oldChildLine.replace(/review_follow_up_snapshot_sha256=[0-9a-f]{64}\.\s*/u, '');
        const aliasLine = oldChildLine.replace(`| ${TASK_ID}-F1 |`, `| ${TASK_ID}-F2 |`);
        const artifactPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const queue = originalQueue.replace(oldChildLine, aliasLine + '\n' + incompleteOwner)
            .replace('Parent notes.', 'Parent notes. Review follow-up tasks materialized: `' + TASK_ID
                + '-F2`; artifact `' + normalizeForArtifact(artifactPath) + '`.');
        fs.writeFileSync(taskPath, queue);
        const canonicalBytes = fs.readFileSync(artifactPath);
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(fs.readFileSync(artifactPath), canonicalBytes);
    });

    it('blocks incomplete grouped-lane reuse without creating a duplicate child', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        const secondLane = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test',
            dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });
        assert.equal(secondLane.status, 'ALREADY_MATERIALIZED', secondLane.output_lines.join('\n'));
        const originalArtifactPath = artifacts.dispositionArtifactPath.replace(
            /-findings-disposition\.json$/u, '-findings-follow-ups.json'
        );
        const originalArtifact = fs.readFileSync(originalArtifactPath);
        const compileTaskSequence = restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const restored = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(restored.status, 'BLOCKED', restored.output_lines.join('\n'));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        assert.deepEqual(fs.readFileSync(originalArtifactPath), originalArtifact);
        assert.notEqual(restored.artifact_path, normalizeForArtifact(originalArtifactPath));
        assert.equal(readJson(restored.artifact_path).status, 'BLOCKED');
        assert.equal(readGroupedFollowUpState(repoRoot).reviewFindingsFollowUpSatisfied, false);
        acceptGroupedReuseInCurrentCycle(repoRoot, testArtifacts, compileTaskSequence);
        for (const [reviewType, lane] of [['code', artifacts], ['test', testArtifacts]] as const) {
            const retried = materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType, dispositionArtifactPath: lane.dispositionArtifactPath
            });
            assert.equal(retried.status, 'ALREADY_MATERIALIZED', retried.output_lines.join('\n'));
            assert.deepEqual(retried.reused_task_ids, [`${TASK_ID}-F1`]);
        }
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('blocks narrowed grouped lane registries before recovery or current-cycle retry', () => {
        const outcomes: string[] = [];
        for (const currentCycle of [false, true]) {
            const repoRoot = makeRepo();
            const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
            const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
            persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
            assert.equal(materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
            }).status, 'ALREADY_MATERIALIZED');
            restartGroupedCycleWithAcceptedReuse(repoRoot, currentCycle ? [artifacts, testArtifacts] : artifacts);
            if (currentCycle) {
                for (const [reviewType, lane] of [['code', artifacts], ['test', testArtifacts]] as const) {
                    assert.equal(materializeReviewFindingsFollowUpTasks({
                        repoRoot, taskId: TASK_ID, reviewType, dispositionArtifactPath: lane.dispositionArtifactPath
                    }).status, 'ALREADY_MATERIALIZED');
                }
            }
            const taskPath = path.join(repoRoot, 'TASK.md');
            const queue = fs.readFileSync(taskPath, 'utf8')
                .replace(/review_follow_up_lane_binding=test:[^|]+?\.\s*/u, '')
                .replace(new RegExp('review_follow_up_lane_artifact=test:`[^`]+`\\.\\s*', 'u'), '');
            fs.writeFileSync(taskPath, queue);
            const result = materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
            });
            assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
            outcomes.push(result.status);
            assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
            assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        }
        assert.deepEqual(outcomes, ['BLOCKED', 'BLOCKED']);
    });

    it('blocks an omitted historical lane after partial grouped recovery', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        const testArtifactPath = testArtifacts.dispositionArtifactPath.replace(
            /-findings-disposition\.json$/u, '-findings-follow-ups.json'
        );
        const historicalTestArtifact = fs.readFileSync(testArtifactPath);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8')
            .replace(/review_follow_up_lane_binding=test:[^|]+?\.\s*/u, '')
            .replace(new RegExp('review_follow_up_lane_artifact=test:`[^`]+`\\.\\s*', 'u'), '')
            .replace('Review follow-up tasks materialized: `' + TASK_ID + '-F1`; artifact `'
                + normalizeForArtifact(testArtifactPath) + '`.', '');
        fs.writeFileSync(taskPath, queue);
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(scope.status, 'invalid', scope.diagnostics.join('\n'));
        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(fs.readFileSync(testArtifactPath), historicalTestArtifact);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('preserves the remaining lane provenance when partial recovery blocks and retries', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        const testArtifactPath = testArtifacts.dispositionArtifactPath.replace(
            /-findings-disposition\.json$/u, '-findings-follow-ups.json'
        );
        const originalTestArtifact = fs.readFileSync(testArtifactPath);
        const originalReceipt = fs.readFileSync(testArtifacts.receiptPath);
        const substitutedReceipt = readJson(testArtifacts.receiptPath);
        substitutedReceipt.reused_from_receipt_sha256 = 'f'.repeat(64);
        writeJson(testArtifacts.receiptPath, substitutedReceipt);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const blocked = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });
        assert.equal(blocked.status, 'BLOCKED');
        assert.deepEqual(fs.readFileSync(testArtifactPath), originalTestArtifact);
        assert.notEqual(blocked.artifact_path, normalizeForArtifact(testArtifactPath));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        fs.writeFileSync(testArtifacts.receiptPath, originalReceipt);
        const retried = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });
        assert.equal(retried.status, 'ALREADY_MATERIALIZED', retried.output_lines.join('\n'));
        assert.deepEqual(retried.reused_task_ids, [`${TASK_ID}-F1`]);
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    for (const linkKind of ['symbolic', 'hard'] as const) {
    describe(`diagnostic ${linkKind} link`, () => {
    it('blocks linked diagnostics without overwriting an outside file', (context) => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        const artifactPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const originalArtifact = fs.readFileSync(artifactPath);
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-follow-up-outside-'));
        tempRoots.push(outsideRoot);
        const outsidePath = path.join(outsideRoot, 'preserved.txt');
        fs.writeFileSync(outsidePath, 'preserved outside data');
        const diagnosticPath = artifactPath.replace(/\.json$/u, '-blocked.json');
        try {
            if (linkKind === 'symbolic') fs.symlinkSync(outsidePath, diagnosticPath, 'file');
            else fs.linkSync(outsidePath, diagnosticPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EPERM') {
                context.skip('File symlinks require privileges unavailable on this Windows host.');
                return;
            }
            throw error;
        }
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8').replace(
            new RegExp(`(\\| ${TASK_ID}-F1 \\| )[^|]+(\\|)`), '$1IN_PROGRESS $2'
        );
        fs.writeFileSync(taskPath, queue);
        assert.match(rowFor(repoRoot, `${TASK_ID}-F1`)?.status || '', /IN_PROGRESS/u);
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'preserved outside data');
        assert.deepEqual(fs.readFileSync(artifactPath), originalArtifact);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.match(result.violations.join(' '), /symbolic|link|outside|unsafe/iu);
    });
    });
    }

    it('rejects a substituted current reuse receipt without mutating the grouped child', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        const receipt = readJson(artifacts.receiptPath);
        receipt.reused_from_receipt_sha256 = 'f'.repeat(64);
        writeJson(artifacts.receiptPath, receipt);
        const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const restored = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(restored.status, 'BLOCKED', restored.output_lines.join('\n'));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('rejects a forged grouped source digest during authenticated reuse recovery', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const originalQueue = fs.readFileSync(taskPath, 'utf8');
        const artifactPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const originalArtifact = fs.readFileSync(artifactPath);
        const queue = originalQueue.replace(
            /(review_follow_up_lane_binding=code:1:[0-9a-f]{64}:)[0-9a-f]{64}/u,
            `$1${'f'.repeat(64)}`
        );
        fs.writeFileSync(taskPath, queue, 'utf8');
        const restored = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(restored.status, 'BLOCKED', restored.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(fs.readFileSync(artifactPath), originalArtifact);
        fs.writeFileSync(taskPath, originalQueue);
        const retried = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(retried.status, 'ALREADY_MATERIALIZED', retried.output_lines.join('\n'));
        assert.deepEqual(retried.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`)).status, 'valid');
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('preserves historical provenance while disposition evidence is unavailable', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const artifactPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const originalArtifact = fs.readFileSync(artifactPath);
        const originalDisposition = fs.readFileSync(artifacts.dispositionArtifactPath);
        restartGroupedCycleWithAcceptedReuse(repoRoot, artifacts);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        fs.unlinkSync(artifacts.dispositionArtifactPath);
        const blocked = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(blocked.status, 'BLOCKED');
        assert.deepEqual(fs.readFileSync(artifactPath), originalArtifact);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        fs.writeFileSync(artifacts.dispositionArtifactPath, originalDisposition);
        const retried = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(retried.status, 'ALREADY_MATERIALIZED', retried.output_lines.join('\n'));
        assert.deepEqual(retried.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`)).status, 'valid');
    });

    for (const sourceKind of ['validation', 'disposition'] as const) {
    describe(`historical ${sourceKind} source`, () => {
    it('rejects coordinated historical source and queue digest substitution', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
        const testArtifactPath = testArtifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const artifact = readJson(testArtifactPath);
        if (sourceKind === 'validation') {
            (artifact.source_validation as Record<string, unknown>).artifact_sha256 = 'f'.repeat(64);
        } else {
            const disposition = readJson(testArtifacts.dispositionArtifactPath);
            disposition.timestamp_utc = '2026-07-14T00:00:00.000Z';
            writeJson(testArtifacts.dispositionArtifactPath, disposition);
            (artifact.source_disposition as Record<string, unknown>).artifact_sha256 = fileSha256(testArtifacts.dispositionArtifactPath);
        }
        writeJson(testArtifactPath, artifact);
        const validation = artifact.source_validation as Record<string, unknown>;
        const disposition = artifact.source_disposition as Record<string, unknown>;
        const receipt = artifact.source_receipt as Record<string, unknown>;
        const sourceDigest = sha256JsonPayload({
            schema_version: 1, review_type: 'test',
            validation_artifact_sha256: validation.artifact_sha256,
            validation_result_sha256: validation.validation_result_sha256,
            receipt_sha256: receipt.receipt_sha256,
            disposition_artifact_sha256: disposition.artifact_sha256,
            disposition_result_sha256: disposition.disposition_result_sha256
        });
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8').replace(
            /(review_follow_up_lane_binding=test:1:[0-9a-f]{64}:)[0-9a-f]{64}/u, `$1${sourceDigest}`
        );
        fs.writeFileSync(taskPath, queue);
        const canonicalPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const canonicalBytes = fs.readFileSync(canonicalPath);
        const blocked = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(blocked.status, 'BLOCKED', blocked.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(fs.readFileSync(canonicalPath), canonicalBytes);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });
    });
    }

    it('rejects missing native artifacts after registry references are removed and recovers on restore', () => {
        const outcomes: string[] = [];
        for (const removal of ['delete', 'rename'] as const) {
            const repoRoot = makeRepo();
            const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
            const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
            persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
            assert.equal(materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
            }).status, 'ALREADY_MATERIALIZED');
            restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
            assert.equal(materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
            }).status, 'ALREADY_MATERIALIZED');
            const missingPath = testArtifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
            const missingBytes = fs.readFileSync(missingPath);
            if (removal === 'delete') fs.unlinkSync(missingPath);
            else fs.renameSync(missingPath, missingPath + '.removed');
            const taskPath = path.join(repoRoot, 'TASK.md');
            const originalQueue = fs.readFileSync(taskPath, 'utf8');
            const queue = originalQueue
                .replace(/review_follow_up_lane_binding=test:[^|]+?\.\s*/u, '')
                .replace(/review_follow_up_lane_artifact=test:`[^`]+`\.\s*/u, '')
                .replace('Review follow-up tasks materialized: `' + TASK_ID + '-F1`; artifact `'
                    + normalizeForArtifact(missingPath) + '`.', '');
            fs.writeFileSync(taskPath, queue);
            const canonicalPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
            const canonicalBytes = fs.readFileSync(canonicalPath);
            const child = rowFor(repoRoot, `${TASK_ID}-F1`);
            assert.ok(child);
            const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
            const blocked = materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
            });
            assert.equal(scope.status, 'invalid', scope.diagnostics.join('\n'));
            assert.equal(blocked.status, 'BLOCKED', blocked.output_lines.join('\n'));
            assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
            assert.deepEqual(fs.readFileSync(canonicalPath), canonicalBytes);
            assert.equal(fs.existsSync(missingPath), false);
            outcomes.push(scope.status, blocked.status);
            fs.writeFileSync(missingPath, missingBytes);
            fs.writeFileSync(taskPath, originalQueue);
            const restored = materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
            });
            assert.equal(restored.status, 'ALREADY_MATERIALIZED', restored.output_lines.join('\n'));
            assert.deepEqual(restored.reused_task_ids, [`${TASK_ID}-F1`]);
            const restoredChild = rowFor(repoRoot, `${TASK_ID}-F1`);
            assert.ok(restoredChild);
            assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, restoredChild).status, 'valid');
            assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        }
        assert.deepEqual(outcomes, ['invalid', 'BLOCKED', 'invalid', 'BLOCKED']);
    });

    it('keeps fresh deferred lane publication possible before all lane artifacts exist', () => {
        const repoRoot = makeRepo();
        seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child).status, 'invalid');
        const published = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });
        assert.equal(published.status, 'ALREADY_MATERIALIZED', published.output_lines.join('\n'));
        const completeChild = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(completeChild);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, completeChild);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('materializes three authenticated fresh deferred lanes without circular admission', () => {
        const laneOrders = [
            ['security', 'refactor', 'test'], ['security', 'test', 'refactor'],
            ['refactor', 'security', 'test'], ['refactor', 'test', 'security'],
            ['test', 'security', 'refactor'], ['test', 'refactor', 'security']
        ];
        for (const [first, second, third] of laneOrders) {
            const repoRoot = makeRepo();
            seedPendingGroupedFollowUpForReuse(repoRoot, first, [second, third]);
            const childBefore = rowFor(repoRoot, `${TASK_ID}-F1`);
            assert.ok(childBefore);
            assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childBefore).status, 'invalid');
            for (const [index, lane] of [second, third].entries()) {
                const published = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: lane });
                assert.equal(published.status, 'ALREADY_MATERIALIZED', published.output_lines.join('\n'));
                assert.deepEqual(published.reused_task_ids, [`${TASK_ID}-F1`]);
                const child = rowFor(repoRoot, `${TASK_ID}-F1`);
                assert.ok(child);
                const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
                assert.equal(scope.status, index === 0 ? 'invalid' : 'valid', scope.diagnostics.join('\n'));
                assert.equal(taskRows(repoRoot).filter(row => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
            }
            for (const lane of [first, second, third]) {
                assert.equal(readGroupedFollowUpState(repoRoot, lane).reviewFindingsFollowUpSatisfied, true);
            }
        }
    });

    it('rejects a missing registered fresh lane while another fresh lane is pending', () => {
        const repoRoot = makeRepo();
        const first = seedPendingGroupedFollowUpForReuse(repoRoot, 'security', ['refactor', 'test']);
        const originalPath = first.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const originalBytes = fs.readFileSync(originalPath);
        fs.unlinkSync(originalPath);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath);
        const blocked = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'refactor' });
        assert.equal(blocked.status, 'BLOCKED', blocked.output_lines.join('\n'));
        assert.deepEqual(fs.readFileSync(taskPath), queue);
        assert.equal(fs.existsSync(originalPath), false);
        fs.writeFileSync(originalPath, originalBytes);
        const resumed = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'refactor' });
        assert.equal(resumed.status, 'ALREADY_MATERIALIZED', resumed.output_lines.join('\n'));
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`)).status, 'invalid');
    });

    it('rejects forged pending lane receipt provenance before extending the group', () => {
        const repoRoot = makeRepo();
        seedPendingGroupedFollowUpForReuse(repoRoot, 'security', ['refactor', 'test']);
        const receiptPath = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews', `${TASK_ID}-test-receipt.json`);
        const originalBytes = fs.readFileSync(receiptPath);
        const receipt = readJson(receiptPath);
        receipt.review_output_sha256 = 'f'.repeat(64);
        writeJson(receiptPath, receipt);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath);
        const blocked = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'refactor' });
        assert.equal(blocked.status, 'BLOCKED', blocked.output_lines.join('\n'));
        assert.deepEqual(fs.readFileSync(taskPath), queue);
        fs.writeFileSync(receiptPath, originalBytes);
        const resumed = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'refactor' });
        assert.equal(resumed.status, 'ALREADY_MATERIALIZED', resumed.output_lines.join('\n'));
    });

    it('blocks a fresh high-severity lane relabeled as a deferred obligation', () => {
        const repoRoot = makeRepo();
        seedPendingGroupedFollowUpForReuse(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', followUpSeverity: 'high' });
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('rejects hidden native lane obligations after both registry references are removed', () => {
        for (const corruption of ['empty-items', 'unreadable', 'forged-metadata'] as const) {
            const repoRoot = makeRepo();
            const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
            const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
            persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
            assert.equal(materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
            }).status, 'ALREADY_MATERIALIZED');
            restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
            assert.equal(materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
            }).status, 'ALREADY_MATERIALIZED');
            const hiddenPath = testArtifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
            const hidden = readJson(hiddenPath);
            if (corruption === 'unreadable') fs.writeFileSync(hiddenPath, '{invalid');
            else {
                hidden.items = [];
                hidden.status = 'NOT_REQUIRED';
                (hidden.summary as Record<string, unknown>).follow_up_obligation_count = 0;
                if (corruption === 'forged-metadata') {
                    hidden.task_id = 'T-OTHER';
                    (hidden.materialization_policy as Record<string, unknown>).mode = 'per_finding';
                    (hidden.materialization_policy as Record<string, unknown>).snapshot_hash = 'f'.repeat(64);
                }
                writeJson(hiddenPath, hidden);
            }
            const taskPath = path.join(repoRoot, 'TASK.md');
            const queue = fs.readFileSync(taskPath, 'utf8')
                .replace(/review_follow_up_lane_binding=test:[^|]+?\.\s*/u, '')
                .replace(/review_follow_up_lane_artifact=test:`[^`]+`\.\s*/u, '')
                .replace('Review follow-up tasks materialized: `' + TASK_ID + '-F1`; artifact `'
                    + normalizeForArtifact(hiddenPath) + '`.', '');
            fs.writeFileSync(taskPath, queue);
            const canonicalPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
            const canonicalBytes = fs.readFileSync(canonicalPath);
            const hiddenBytes = fs.readFileSync(hiddenPath);
            const child = rowFor(repoRoot, `${TASK_ID}-F1`);
            assert.ok(child);
            const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
            const result = materializeReviewFindingsFollowUpTasks({
                repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
            });
            assert.equal(scope.status, 'invalid', corruption + ': ' + scope.diagnostics.join('\n'));
            assert.equal(result.status, 'BLOCKED', corruption + ': ' + result.output_lines.join('\n'));
            assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
            assert.deepEqual(fs.readFileSync(canonicalPath), canonicalBytes);
            assert.deepEqual(fs.readFileSync(hiddenPath), hiddenBytes);
            assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        }
    });

    it('rejects a zero-obligation lane that has authenticated deferred findings', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
        const testArtifactPath = testArtifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const artifact = readJson(testArtifactPath);
        artifact.status = 'NOT_REQUIRED';
        artifact.items = [];
        (artifact.summary as Record<string, unknown>).follow_up_obligation_count = 0;
        writeJson(testArtifactPath, artifact);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8').replace('review_follow_up_lane_binding=test:1:', 'review_follow_up_lane_binding=test:0:');
        fs.writeFileSync(taskPath, queue);
        const blocked = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(blocked.status, 'BLOCKED', blocked.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    for (const linkKind of ['symbolic', 'hard'] as const) {
    describe(`canonical ${linkKind} link`, () => {
    it('preserves outside data when a blocked canonical destination is linked', (context) => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const artifactPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        fs.unlinkSync(artifactPath);
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-follow-up-outside-'));
        tempRoots.push(outsideRoot);
        const outsidePath = path.join(outsideRoot, 'preserved.txt');
        fs.writeFileSync(outsidePath, 'preserved outside data');
        try {
            if (linkKind === 'symbolic') fs.symlinkSync(outsidePath, artifactPath, 'file');
            else fs.linkSync(outsidePath, artifactPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EPERM') {
                context.skip('File symlinks require privileges unavailable on this Windows host.');
                return;
            }
            throw error;
        }
        fs.unlinkSync(artifacts.dispositionArtifactPath);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const blocked = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(blocked.status, 'BLOCKED');
        assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'preserved outside data');
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
    });
    });
    }
}
