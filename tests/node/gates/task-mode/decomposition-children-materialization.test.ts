import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { readTaskQueueEntries } from '../../../../src/core/task-queue-read';
import type { NextStepEffectController } from '../../../../src/gates/next-step/next-step-effects';
import { buildStrictDecompositionDecisionRequirement, resolveStrictDecompositionContinuationRoute } from '../../../../src/gates/next-step/next-step-strict-decomposition-routing';
import { resolveStrictDecompositionSplitRoutingState } from '../../../../src/gates/next-step/next-step-task-queue';
import * as splitLatchEvidence from '../../../../src/gates/next-step/next-step-split-publication-source';
import { materializeDecompositionChildren } from '../../../../src/gates/task-mode/decomposition-children-materialization';
import { buildStrictDecompositionDecisionArtifact } from '../../../../src/gates/task-mode/strict-decomposition-decision';
import * as decompositionPlan from '../../../../src/gates/task-mode/strict-decomposition-plan';
import { resolveTaskQueueTransactionLockPath } from '../../../../src/core/task-queue/task-queue-repository';
import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import * as taskEventsIO from '../../../../src/gate-runtime/timeline/task-events-io';
import { fileSha256 } from '../../../../src/gates/shared/helpers';
import { eventsRoot, makeTempRepo, normalizeForTimeline, reviewsRoot, writeJson } from '../next-step/next-step-completion-fixtures';
import { seedSplitRequiredLatchEvidence } from '../next-step/next-step-review-cycle-fixtures';
import { initGitRepo } from '../git-fixtures';
import * as childProcess from 'node:child_process';
import { captureAndSuspendSplitRequiredWip } from '../../../../src/gates/split-required/split-required-wip';
import { readAutoSplitParentTaskId } from '../../../../src/gates/task-mode/decomposition-children-materialization';

const PARENT = 'T-DEC-1';
const TITLE = 'Split the lifecycle discovery work';
const CHILDREN = [`${PARENT}-1`, `${PARENT}-2`];

function writeQueue(repoRoot: string, extraRows: string[] = [], title = TITLE): void {
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
        '# TASK', '', '## Active Queue',
        '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        `| ${PARENT} | IN_PROGRESS | P1 | lifecycle-state | ${title} | agent | 2026-11-25 | strict | Original parent obligations. |`,
        ...extraRows, ''
    ].join('\n'), 'utf8');
}

/** The split as record-strict-decomposition-decision leaves it: the artifact and its recorded event. */
function seedSplitDecision(repoRoot: string, options: { recordEvent?: boolean } = {}): void {
    const artifactPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
    writeSplitArtifact(artifactPath);
    if (options.recordEvent === false) return;
    appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'STRICT_DECOMPOSITION_DECISION_RECORDED', 'INFO',
        'Strict decomposition decision recorded.', { decision: 'split-required', artifact_sha256: fileSha256(artifactPath) });
}

function writeSplitArtifact(artifactPath: string, contract = workPackageContract()): void {
    writeJson(artifactPath, buildStrictDecompositionDecisionArtifact({
        taskId: PARENT, decision: 'split-required', taskProfile: 'strict', taskSummary: TITLE,
        reason: 'Discovery and its destructive consumers are separate root causes.',
        scopeRisk: 'Each child stays within its own six-file cap.', expectedReviewTypes: ['code', 'test'],
        atomicityConstraints: ['Each package lands with its own regression.'],
        workPackageContract: contract
    }));
}

function workPackageContract() {
    return {
        schema_version: 1,
        finding_obligations: [],
        work_packages: CHILDREN.map((taskId, index) => ({
            task_id: taskId, profile: 'strict', root_cause_area: `discovery-part-${index + 1}`,
            objective: `Reconcile lifecycle discovery part ${index + 1}`,
            scope_obligations: [`Keep part ${index + 1} within its owning files`],
            validation_contract: [`Prove part ${index + 1} with its focused regression`],
            finding_obligation_ids: [], required_review_types: ['code', 'test']
        }))
    };
}

function recordingEffects(): NextStepEffectController {
    return { run: (definition) => definition.preview(), pendingPlan: () => null, executedCount: () => 0 };
}

function splitRoute(repoRoot: string) {
    const taskEntries = readTaskQueueEntries(repoRoot);
    const requiredReviewTypes = ['code', 'test'];
    const requirement = buildStrictDecompositionDecisionRequirement({
        repoRoot, taskId: PARENT, taskEntry: taskEntries.get(PARENT) ?? null,
        taskMode: null, preflight: null, profileSummary: null, requiredReviewTypes
    });
    return resolveStrictDecompositionContinuationRoute({
        repoRoot, eventsRoot: eventsRoot(repoRoot), taskEntries, taskId: PARENT,
        cliPrefix: 'node bin/garda.js',
        requirement: { ...requirement, required: true },
        requiredReviewTypes, baseMissingArtifacts: [], basePresentArtifacts: [], effects: recordingEffects()
    });
}

describe('gates/task-mode materialize-decomposition-children', () => {
    it('materializes a recorded split after the parent title changes', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const translatedTitle = 'Ermittlung des Lebenszyklus aufteilen';
        writeQueue(repoRoot, [], translatedTitle);

        assert.equal(splitRoute(repoRoot)?.nextGate, 'strict-decomposition-split-routing');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'MATERIALIZED', result.outputLines.join('\n'));
        assert.deepEqual(result.childTaskIds, CHILDREN);
        assert.equal(readTaskQueueEntries(repoRoot).get(PARENT)?.title, translatedTitle);
    });

    it('offers the command at the split route and makes the parent route to its first child afterwards', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const before = splitRoute(repoRoot);
        assert.equal(before?.nextGate, 'strict-decomposition-split-routing');
        assert.match(before?.reason ?? '', /Create and link parent-derived/u);
        assert.equal(before?.commands[0]?.command, `node bin/garda.js gate materialize-decomposition-children --task-id "${PARENT}" --repo-root "."`);

        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'MATERIALIZED', result.outputLines.join('\n'));
        assert.deepEqual(result.childTaskIds, CHILDREN);
        const entries = readTaskQueueEntries(repoRoot);
        assert.match(entries.get(PARENT)?.notes ?? '',
            /Original parent obligations\. Decomposition source: orchestrator \(\d{4}-\d{2}-\d{2}\); child range `T-DEC-1-1` through `T-DEC-1-2`; execute sequentially\./u);
        assert.equal(entries.get(CHILDREN[0])?.title, 'Reconcile lifecycle discovery part 1');
        assert.equal(entries.get(CHILDREN[0])?.profile, 'strict');
        assert.match(entries.get(CHILDREN[1])?.notes ?? '', /^Parent: T-DEC-1 \(work package 2 of 2; .*Required reviews: code, test\.$/u);
        assert.equal(resolveStrictDecompositionSplitRoutingState(entries, PARENT, CHILDREN, 'strict').ready, true);
        assert.ok(fs.existsSync(path.join(reviewsRoot(repoRoot), `${PARENT}-decomposition-children.json`)));
        assert.match(fs.readFileSync(path.join(eventsRoot(repoRoot), `${PARENT}.jsonl`), 'utf8'), /DECOMPOSITION_CHILDREN_MATERIALIZED/u);

        const after = splitRoute(repoRoot);
        assert.equal(after?.status, 'DECOMPOSED');
        assert.equal(after?.nextGate, 'child-task');
        assert.match(after?.commands[0]?.command ?? '', /next-step "T-DEC-1-1"/u);

        const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const rerun = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(rerun.status, 'ALREADY_MATERIALIZED');
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
    });

    it('refuses an artifact-only split that the timeline does not record', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        seedSplitDecision(repoRoot, { recordEvent: false });
        const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED');
        assert.match(result.outputLines.join('\n'), /task timeline is not intact|does not record this split-required artifact/u);
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
    });

    it('authenticates the split only by an event of the signed chain, not by an unsigned legacy prefix', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        seedSplitDecision(repoRoot, { recordEvent: false });
        const artifactPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        // An unsigned matching decision event in a legacy prefix, then an unrelated signed event that makes the timeline pass.
        const timeline = path.join(eventsRoot(repoRoot), `${PARENT}.jsonl`);
        fs.mkdirSync(path.dirname(timeline), { recursive: true });
        fs.writeFileSync(timeline, `${JSON.stringify({ task_id: PARENT, event_type: 'STRICT_DECOMPOSITION_DECISION_RECORDED', outcome: 'INFO',
            actor: 'gate', message: 'Strict decomposition decision recorded.', timestamp_utc: new Date().toISOString(),
            details: { decision: 'split-required', artifact_sha256: fileSha256(artifactPath) } })}\n`);
        appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'TASK_MODE_ENTERED', 'INFO', 'Unrelated signed event.', {});
        const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED', result.outputLines.join('\n'));
        assert.match(result.outputLines.join('\n'), /does not record this split-required artifact/u);
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
    });

    it('requires the current review-cycle latch contract after an older strict decision', () => {
        const repoRoot = makeTempRepo();
        const externalRepo = makeTempRepo();
        writeQueue(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8').replace('| IN_PROGRESS |', '| SPLIT_REQUIRED |');
        fs.writeFileSync(queuePath, queue);
        seedSplitDecision(repoRoot);
        seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
        const decisionPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        fs.unlinkSync(decisionPath);
        fs.symlinkSync(reviewsRoot(externalRepo), decisionPath, process.platform === 'win32' ? 'junction' : 'dir');
        const args = { repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' };
        const unsupplied = materializeDecompositionChildren(args);
        assert.equal(unsupplied.status, 'BLOCKED');
        assert.match(unsupplied.outputLines.join('\n'), /pass --work-package-contract-path/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);

        const workPackageContractPath = path.join(reviewsRoot(repoRoot), 'work-packages.json');
        writeJson(workPackageContractPath, workPackageContract());
        const result = materializeDecompositionChildren({ ...args, workPackageContractPath });
        assert.equal(result.status, 'MATERIALIZED', result.outputLines.join('\n'));
        const artifact = JSON.parse(fs.readFileSync(result.artifactPath!, 'utf8'));
        assert.equal(artifact.source, 'split-required-latch');
        assert.equal(materializeDecompositionChildren({ ...args, workPackageContractPath }).status, 'ALREADY_MATERIALIZED');
    });

    for (const headMoved of [false, true]) {
        it(`marks children of a latch ${headMoved ? 'with stale' : 'with current'} parent WIP in their notes`, () => {
            const repoRoot = makeTempRepo();
            writeQueue(repoRoot);
            const queuePath = path.join(repoRoot, 'TASK.md');
            fs.writeFileSync(queuePath, fs.readFileSync(queuePath, 'utf8').replace('| IN_PROGRESS |', '| SPLIT_REQUIRED |'));
            fs.writeFileSync(path.join(repoRoot, 'src', 'discovery.ts'), 'export const discovery = 1;\n');
            initGitRepo(repoRoot);
            const preflightPath = path.join(reviewsRoot(repoRoot), `${PARENT}-preflight.json`);
            writeJson(preflightPath, { task_id: PARENT, changed_files: ['src/discovery.ts'], required_reviews: {},
                metrics: { changed_files_count: 1, changed_lines_total: 1 } });
            seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
            fs.writeFileSync(path.join(repoRoot, 'src', 'discovery.ts'), 'export const discovery = 2;\n');
            const captured = captureAndSuspendSplitRequiredWip({
                repoRoot, taskId: PARENT, preflightPath, guardKind: 'review_cycle', guardReason: 'review-cycle limit'
            });
            assert.equal(captured.status, 'CAPTURED', captured.violations.join('\n'));
            if (headMoved) {
                childProcess.execFileSync('git', ['-C', repoRoot, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty',
                    '-m', 'other task'], { stdio: 'pipe' });
            }
            const workPackageContractPath = path.join(reviewsRoot(repoRoot), 'work-packages.json');
            writeJson(workPackageContractPath, workPackageContract());
            const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js',
                workPackageContractPath });
            assert.equal(result.status, 'MATERIALIZED', result.outputLines.join('\n'));
            const entries = readTaskQueueEntries(repoRoot);
            for (const child of CHILDREN) {
                const notes = entries.get(child)?.notes ?? '';
                assert.equal(/Parent WIP: stale \(HEAD moved after its capture\), not restored; start from the current HEAD\./u
                    .test(notes), headMoved, notes);
                // The latch made these rows, so they count as auto-split children of the parent.
                assert.equal(readAutoSplitParentTaskId(reviewsRoot(repoRoot), child, notes), PARENT);
            }
        });
    }

    it('does not treat strict-decomposition children as auto-split children', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'MATERIALIZED', result.outputLines.join('\n'));
        const notes = readTaskQueueEntries(repoRoot).get(CHILDREN[0])?.notes ?? '';
        assert.match(notes, /^Parent: T-DEC-1 \(work package 1 of 2;/u);
        assert.equal(readAutoSplitParentTaskId(reviewsRoot(repoRoot), CHILDREN[0], notes), null);
    });

    it('requires a signed status event after the current latch when status sync updated the queue', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8').replace('| IN_PROGRESS |', '| SPLIT_REQUIRED |');
        fs.writeFileSync(queuePath, queue);
        seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
        const latchPath = path.join(reviewsRoot(repoRoot), `${PARENT}-split-required.json`);
        const latch = JSON.parse(fs.readFileSync(latchPath, 'utf8'));
        writeJson(latchPath, { ...latch, status_sync: { outcome: 'updated', previous_status: 'IN_PROGRESS', next_status: 'SPLIT_REQUIRED' } });
        const witness = { guard_kind: 'review_cycle', artifact_path: normalizeForTimeline(latchPath), artifact_sha256: fileSha256(latchPath) };
        const status = { ...witness, previous_status: 'IN_PROGRESS', new_status: 'SPLIT_REQUIRED', reason: 'auto_split_guard_latched' };
        const timeline = path.join(eventsRoot(repoRoot), `${PARENT}.jsonl`);
        fs.writeFileSync(timeline, `${JSON.stringify({ task_id: PARENT, event_type: 'STATUS_CHANGED', outcome: 'INFO',
            actor: 'orchestrator', message: 'Legacy queue status.', timestamp_utc: new Date().toISOString(), details: status })}\n`);
        const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
        appendTaskEvent(bundleRoot, PARENT, 'SPLIT_REQUIRED_LATCHED', 'BLOCKED', 'Current latch.', { ...witness, status: 'SPLIT_REQUIRED' });
        const workPackageContractPath = path.join(reviewsRoot(repoRoot), 'work-packages.json');
        writeJson(workPackageContractPath, workPackageContract());
        const args = { repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js', workPackageContractPath };
        const refused = materializeDecompositionChildren(args);
        assert.equal(refused.status, 'BLOCKED');
        assert.match(refused.outputLines.join('\n'), /status transition event is missing/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
        appendTaskEvent(bundleRoot, PARENT, 'STATUS_CHANGED', 'INFO', 'Authenticated queue status.', status, { actor: 'orchestrator' });
        const completed = materializeDecompositionChildren(args);
        assert.equal(completed.status, 'MATERIALIZED', completed.outputLines.join('\n'));
    });

    it('uses the newer strict decision while the older review-cycle latch is still on disk', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        writeJson(path.join(reviewsRoot(repoRoot), `${PARENT}-preflight.json`), { task_id: PARENT, changed_files: ['src/app.ts'] });
        seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
        seedSplitDecision(repoRoot);
        const args = { repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' };
        const result = materializeDecompositionChildren(args);
        assert.equal(result.status, 'MATERIALIZED', result.outputLines.join('\n'));
        const artifact = JSON.parse(fs.readFileSync(result.artifactPath!, 'utf8'));
        assert.equal(artifact.source, 'strict-decomposition-decision');
        assert.equal(materializeDecompositionChildren(args).status, 'ALREADY_MATERIALIZED');
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8');
        const decisionPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        const decisionBytes = fs.readFileSync(decisionPath);
        fs.appendFileSync(decisionPath, '\n');
        const changedDecision = materializeDecompositionChildren(args);
        assert.equal(changedDecision.status, 'BLOCKED');
        assert.match(changedDecision.outputLines.join('\n'), /does not record this split-required artifact/u);
        fs.writeFileSync(decisionPath, decisionBytes);

        const publicationPath = result.artifactPath!;
        const publicationBytes = fs.readFileSync(publicationPath);
        fs.appendFileSync(publicationPath, '\n');
        const changedReceipt = materializeDecompositionChildren(args);
        assert.equal(changedReceipt.status, 'BLOCKED');
        assert.match(changedReceipt.outputLines.join('\n'), /lack publication evidence/u);
        fs.writeFileSync(publicationPath, publicationBytes);
        assert.equal(materializeDecompositionChildren(args).status, 'ALREADY_MATERIALIZED');

        appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'STRICT_DECOMPOSITION_DECISION_RECORDED',
            'INFO', 'Newer signed decision with identical bytes.', { decision: 'split-required', artifact_sha256: fileSha256(decisionPath) });
        const superseded = materializeDecompositionChildren(args);
        assert.equal(superseded.status, 'BLOCKED');
        assert.match(superseded.outputLines.join('\n'), /lack publication evidence for the current authenticated source/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
    });

    it('keeps publication blocked by a current repair latch after an older strict decision', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8').replace('| IN_PROGRESS |', '| SPLIT_REQUIRED |');
        fs.writeFileSync(queuePath, queue);
        seedSplitDecision(repoRoot);
        seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
        const latchPath = path.join(reviewsRoot(repoRoot), `${PARENT}-split-required.json`);
        const latch = JSON.parse(fs.readFileSync(latchPath, 'utf8'));
        const bundleRoot = path.join(repoRoot, 'garda-agent-orchestrator');
        const manifestPath = normalizeForTimeline(path.join(bundleRoot, 'runtime', 'wip', 'manifest.json'));
        const childIds = [CHILDREN[0]];
        writeJson(latchPath, { ...latch, guard_kind: 'full_suite_repair',
            guard_details: { wip_manifest_path: manifestPath, repair_child_task_ids: childIds } });
        appendTaskEvent(bundleRoot, PARENT, 'SPLIT_REQUIRED_LATCHED', 'BLOCKED',
            'Current task-test repair latch.', { status: 'SPLIT_REQUIRED', guard_kind: 'full_suite_repair',
                artifact_path: normalizeForTimeline(latchPath), artifact_sha256: fileSha256(latchPath) });
        const restore = { manifest_path: manifestPath, child_task_ids: childIds,
            parent_status_sync: { task_id: PARENT, next_status: 'IN_PROGRESS', outcome: 'updated' } };
        const repair = { split_required_artifact_path: normalizeForTimeline(latchPath),
            wip_manifest_path: manifestPath, child_task_ids: childIds };
        appendTaskEvent(bundleRoot, PARENT, 'FULL_SUITE_REPAIR_TASK_MATERIALIZED', 'FAIL', 'Repair materialization failed.',
            repair, { actor: 'orchestrator' });
        appendTaskEvent(bundleRoot, PARENT, 'FULL_SUITE_REPAIR_WIP_RESTORED', 'PASS', 'Unbound gate restore.', restore);
        appendTaskEvent(bundleRoot, PARENT, 'FULL_SUITE_REPAIR_WIP_RESTORED', 'PASS', 'Unbound restore.', restore,
            { actor: 'orchestrator' });
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED');
        assert.match(result.outputLines.join('\n'), /guard kind full_suite_repair has its own repair materialization/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
        appendTaskEvent(bundleRoot, PARENT, 'FULL_SUITE_REPAIR_TASK_MATERIALIZED', 'BLOCKED', 'Linked repair child.', repair,
            { actor: 'orchestrator' });
        appendTaskEvent(bundleRoot, PARENT, 'FULL_SUITE_REPAIR_WIP_RESTORED', 'PASS', 'Bound restore.', restore,
            { actor: 'orchestrator' });
        const { source } = splitLatchEvidence.readCurrentSplitPublicationSource(repoRoot, eventsRoot(repoRoot), PARENT);
        assert.equal(source?.kind, 'split-required-latch');
        assert.equal(source.phase, 'resumed');
    });

    it('refuses to publish from a latch cleared by a signed continuation even with a stale queue row', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8').replace('| IN_PROGRESS |', '| SPLIT_REQUIRED |');
        fs.writeFileSync(queuePath, queue);
        seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
        const latchPath = path.join(reviewsRoot(repoRoot), `${PARENT}-split-required.json`);
        const continuationPath = path.join(reviewsRoot(repoRoot), 'continuation.json');
        writeJson(continuationPath, { task_id: PARENT });
        const clearance = {
            previous_status: 'SPLIT_REQUIRED', new_status: 'IN_PROGRESS', reason: 'review_cycle_continuation_approved',
            guard_kind: 'review_cycle', latch_artifact_path: normalizeForTimeline(latchPath), latch_artifact_sha256: fileSha256(latchPath)
        };
        appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'SPLIT_REQUIRED_CLEARED', 'INFO',
            'Incomplete continuation evidence.', clearance, { actor: 'orchestrator' });
        const { source } = splitLatchEvidence.readCurrentSplitPublicationSource(repoRoot, eventsRoot(repoRoot), PARENT);
        assert.equal(source?.kind, 'split-required-latch');
        assert.equal(source.phase, 'open');
        appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'SPLIT_REQUIRED_CLEARED', 'INFO',
            'Recorded review-cycle continuation.', { ...clearance,
                continuation_artifact_path: normalizeForTimeline(continuationPath), continuation_artifact_sha256: fileSha256(continuationPath)
            }, { actor: 'orchestrator' });
        const workPackageContractPath = path.join(reviewsRoot(repoRoot), 'work-packages.json');
        writeJson(workPackageContractPath, workPackageContract());
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js', workPackageContractPath });
        assert.equal(result.status, 'BLOCKED');
        assert.match(result.outputLines.join('\n'), /split latch has already been cleared/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
    });

    it('never restores an older latch when the later strict decision record is incomplete', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8').replace('| IN_PROGRESS |', '| SPLIT_REQUIRED |');
        fs.writeFileSync(queuePath, queue);
        seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
        seedSplitDecision(repoRoot);
        appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'STRICT_DECOMPOSITION_DECISION_RECORDED',
            'INFO', 'Incomplete fixture decision.', {});
        const workPackageContractPath = path.join(reviewsRoot(repoRoot), 'work-packages.json');
        writeJson(workPackageContractPath, workPackageContract());
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js', workPackageContractPath });
        assert.equal(result.status, 'BLOCKED');
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
    });

    it('never restores an older strict decision when the later latch record is incomplete', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        seedSplitDecision(repoRoot);
        appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'SPLIT_REQUIRED_LATCHED',
            'BLOCKED', 'Latch with inconsistent status.', { status: 'IN_PROGRESS' });
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED');
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
    });

    it('refuses a strict decision through a reviews directory outside the repository', () => {
        const repoRoot = makeTempRepo(), externalRepo = makeTempRepo();
        writeQueue(repoRoot);
        seedSplitDecision(repoRoot);
        const localReviews = reviewsRoot(repoRoot), externalReviews = reviewsRoot(externalRepo);
        const decisionFile = `${PARENT}-strict-decomposition-decision.json`;
        fs.copyFileSync(path.join(localReviews, decisionFile), path.join(externalReviews, decisionFile));
        fs.renameSync(localReviews, `${localReviews}.held`);
        fs.symlinkSync(externalReviews, localReviews, process.platform === 'win32' ? 'junction' : 'dir');
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED');
        assert.match(result.outputLines.join('\n'), /strict decision artifact must stay inside the original repository/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
        assert.equal(fs.existsSync(path.join(externalReviews, `${PARENT}-decomposition-children.json`)), false);
    });

    it('refuses a strict decision with task-mode evidence outside the repository', () => {
        const repoRoot = makeTempRepo();
        const externalRepo = makeTempRepo();
        writeQueue(repoRoot);
        seedSplitDecision(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8');
        const publicationFile = `${PARENT}-decomposition-children.json`;
        fs.symlinkSync(reviewsRoot(externalRepo), path.join(reviewsRoot(repoRoot), `${PARENT}-task-mode.json`),
            process.platform === 'win32' ? 'junction' : 'dir');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED');
        assert.match(result.outputLines.join('\n'), /task-mode evidence must be readable inside the original repository/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
        assert.equal(fs.existsSync(path.join(reviewsRoot(repoRoot), publicationFile)), false);
        assert.equal(fs.existsSync(path.join(reviewsRoot(externalRepo), publicationFile)), false);
    });

    it('rejects source evidence beyond the publication size bound', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        seedSplitDecision(repoRoot, { recordEvent: false });
        const decisionPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        fs.appendFileSync(decisionPath, Buffer.alloc(1024 * 1024, 0x20));
        appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'STRICT_DECOMPOSITION_DECISION_RECORDED',
            'INFO', 'Recorded strict split.', { decision: 'split-required', artifact_sha256: fileSha256(decisionPath) });
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED');
        assert.match(result.outputLines.join('\n'), /does not record this split-required artifact/u);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
    });

    it('refuses an older source that changes before the publication transaction writes the queue', (context) => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(queuePath, 'utf8').replace('| IN_PROGRESS |', '| SPLIT_REQUIRED |');
        fs.writeFileSync(queuePath, queue);
        seedSplitRequiredLatchEvidence(repoRoot, PARENT, 'review_cycle');
        const workPackageContractPath = path.join(reviewsRoot(repoRoot), 'work-packages.json');
        writeJson(workPackageContractPath, workPackageContract());
        const append = taskEventsIO.appendMandatoryTaskEvent;
        const latchPath = path.join(reviewsRoot(repoRoot), `${PARENT}-split-required.json`);
        const record = context.mock.method(taskEventsIO, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) => {
            appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'SPLIT_REQUIRED_LATCHED', 'BLOCKED',
                'New latch event with a different guard and the same digest.', { status: 'SPLIT_REQUIRED',
                    guard_kind: 'scope_budget', artifact_path: normalizeForTimeline(latchPath), artifact_sha256: fileSha256(latchPath) });
            return append(...args);
        });
        assert.throws(() => materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js', workPackageContractPath }),
            /authenticated split source changed before publication/u);
        assert.equal(record.mock.callCount(), 1);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
        assert.equal(fs.existsSync(path.join(reviewsRoot(repoRoot), `${PARENT}-decomposition-children.json`)), false);
    });

    it('blocks when the decision bytes change between the signed event check and contract use', (t) => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const artifactPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        const replacement = workPackageContract();
        replacement.work_packages[0].objective = 'Use the replacement contract';
        const read = decompositionPlan.readContainedBoundedBytes;
        let decisionReads = 0;
        t.mock.method(decompositionPlan, 'readContainedBoundedBytes', (...args: Parameters<typeof read>) => {
            if (path.resolve(args[0], args[1]) === artifactPath) {
                decisionReads += 1;
                if (decisionReads === 2) writeSplitArtifact(artifactPath, replacement);
            }
            return read(...args);
        });

        assert.throws(() => materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' }),
            /authenticated split source changed before publication/u);
        assert.equal(decisionReads, 2);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(fs.existsSync(path.join(reviewsRoot(repoRoot), `${PARENT}-decomposition-children.json`)), false);
    });

    it('does not link children while the parent implementation WIP is not suspended', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        seedSplitDecision(repoRoot);
        // A current parent preflight whose workspace cannot be shown clean: the late split still has WIP to suspend.
        writeJson(path.join(reviewsRoot(repoRoot), `${PARENT}-preflight.json`), { task_id: PARENT, changed_files: ['src/discovery.ts'] });
        const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const result = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(result.status, 'BLOCKED');
        assert.match(result.outputLines.join('\n'), /implementation WIP is not suspended yet.*Run next-step/u);
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
    });

    it('rechecks source bytes after writing the queue and artifact and before the signed append', (t) => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const decisionPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        const publicationPath = path.join(reviewsRoot(repoRoot), `${PARENT}-decomposition-children.json`);
        const append = taskEventsIO.appendMandatoryTaskEvent;
        const record = t.mock.method(taskEventsIO, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) =>
            append(args[0], args[1], args[2], args[3], args[4], args[5], { ...args[6],
                validateBeforeCanonicalAppend: event => {
                    assert.equal(fs.existsSync(publicationPath), true);
                    fs.appendFileSync(decisionPath, '\n');
                    args[6]?.validateBeforeCanonicalAppend?.(event);
                }
            }));
        assert.throws(() => materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' }),
            /authenticated split source changed before publication/u);
        assert.equal(record.mock.callCount(), 1);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(fs.existsSync(publicationPath), false);
    });

    it('rejects a retry when a newer signed source arrives during receipt verification', (t) => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const args = { repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' };
        const result = materializeDecompositionChildren(args);
        assert.equal(result.status, 'MATERIALIZED', result.outputLines.join('\n'));
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const decisionPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        const read = decompositionPlan.readContainedBoundedBytes;
        let newerDecisionRecorded = false;
        t.mock.method(decompositionPlan, 'readContainedBoundedBytes', (...readArgs: Parameters<typeof read>) => {
            if (normalizeForTimeline(path.resolve(readArgs[0], readArgs[1])) === result.artifactPath) {
                appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), PARENT, 'STRICT_DECOMPOSITION_DECISION_RECORDED',
                    'INFO', 'Newer signed decision with identical bytes.', { decision: 'split-required', artifact_sha256: fileSha256(decisionPath) });
                newerDecisionRecorded = true;
            }
            return read(...readArgs);
        });
        const retry = materializeDecompositionChildren(args);
        assert.equal(newerDecisionRecorded, true);
        assert.equal(retry.status, 'BLOCKED');
        assert.match(retry.outputLines.join('\n'), /lack publication evidence/u);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
    });

    it('rejects a retry when source bytes change during the signed receipt check', (t) => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const args = { repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' };
        const published = materializeDecompositionChildren(args);
        assert.equal(published.status, 'MATERIALIZED', published.outputLines.join('\n'));
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const decisionPath = path.join(reviewsRoot(repoRoot), `${PARENT}-strict-decomposition-decision.json`);
        const readSource = splitLatchEvidence.readCurrentSplitPublicationSource;
        let sourceReads = 0;
        t.mock.method(splitLatchEvidence, 'readCurrentSplitPublicationSource', (...sourceArgs: Parameters<typeof readSource>) => {
            const current = readSource(...sourceArgs);
            sourceReads += 1;
            if (sourceReads === 2) fs.appendFileSync(decisionPath, '\n');
            return current;
        });
        const retry = materializeDecompositionChildren(args);
        assert.equal(sourceReads, 2);
        assert.equal(retry.status, 'BLOCKED');
        assert.match(retry.outputLines.join('\n'), /lack publication evidence/u);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
    });

    it('checks and writes under one queue lock hold and rolls back only its own change', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const lockPath = resolveTaskQueueTransactionLockPath(taskPath);
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        fs.writeFileSync(lockPath, 'Another writer holds the queue.');
        const locked = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(locked.status, 'BLOCKED');
        assert.match(locked.outputLines.join('\n'), /TASK\.md lock could not be acquired/u);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        fs.rmSync(lockPath, { recursive: true, force: true });
        // The evidence write fails after the rows were written: the command restores exactly the queue it replaced.
        fs.mkdirSync(path.join(reviewsRoot(repoRoot), `${PARENT}-decomposition-children.json`), { recursive: true });
        assert.throws(() => materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' }));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
    });

    it('rolls back the new artifact and queue when canonical append refuses the publication', (t) => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const queuePath = path.join(repoRoot, 'TASK.md');
        const artifactPath = path.join(reviewsRoot(repoRoot), `${PARENT}-decomposition-children.json`);
        const queue = fs.readFileSync(queuePath, 'utf8');
        const append = taskEventsIO.appendMandatoryTaskEvent;
        const record = t.mock.method(taskEventsIO, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) =>
            append(args[0], args[1], args[2], args[3], args[4], args[5], { ...args[6],
                validateBeforeCanonicalAppend: () => {
                    assert.equal(fs.existsSync(artifactPath), true);
                    throw new Error('injected append refusal after artifact write');
                }
            }));
        assert.throws(() => materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' }),
            /injected append refusal after artifact write/u);
        assert.equal(record.mock.callCount(), 1);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
        assert.equal(fs.existsSync(artifactPath), false);

        const retained = '{"retained":true}\n';
        fs.writeFileSync(artifactPath, retained);
        assert.throws(() => materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' }),
            /already exists|EEXIST/u);
        assert.equal(fs.readFileSync(queuePath, 'utf8'), queue);
        assert.equal(fs.readFileSync(artifactPath, 'utf8'), retained);
    });

    it('refuses without an authenticated split and leaves a partial hand edit to the agent', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot);
        const unsplit = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(unsplit.status, 'BLOCKED');
        assert.match(unsplit.outputLines.join('\n'), /No authenticated split decision exists for T-DEC-1/u);
        assert.match(unsplit.outputLines.join('\n'), /NextStep: node bin\/garda\.js next-step "T-DEC-1"/u);

        writeQueue(repoRoot, [`| ${CHILDREN[0]} | TODO | P1 | lifecycle-state | Hand-added child | agent | 2026-11-25 | strict | Parent: ${PARENT}. |`]);
        initGitRepo(repoRoot);
        seedSplitDecision(repoRoot);
        const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const partial = materializeDecompositionChildren({ repoRoot, taskId: PARENT, cliPrefix: 'node bin/garda.js' });
        assert.equal(partial.status, 'BLOCKED');
        assert.match(partial.outputLines.join('\n'), /already holds part of this decomposition \(existing child rows: T-DEC-1-1/u);
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
        assert.equal(splitRoute(repoRoot)?.commands.length, 0, 'a partial queue keeps its listed violations, not the materialize command');
    });
});
