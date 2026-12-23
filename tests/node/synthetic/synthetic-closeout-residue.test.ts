import './engine/walk-route-observer';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createWalkTemplate, walkTask, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { WALK_SCENARIOS } from './engine/walk-scenarios';

/** Every runtime file below the bundle, repo-relative, with generated hashes, UUIDs and timestamps as placeholders. */
function listRuntimeResidue(root: string): string[] {
    const runtimeRoot = path.join(root, 'garda-agent-orchestrator', 'runtime');
    const files: string[] = [];
    const walk = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const target = path.join(directory, entry.name);
            if (entry.isDirectory()) walk(target);
            else files.push(path.relative(runtimeRoot, target).replace(/\\/gu, '/'));
        }
    };
    if (fs.existsSync(runtimeRoot)) walk(runtimeRoot);
    return [...new Set(files.map(file => file
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '<uuid>')
        .replace(/[0-9a-f]{16,}/giu, '<hash>')
        .replace(/\d{4}-?\d{2}-?\d{2}T\d{2}[-:]?\d{2}[-:]?\d{2}(?:[.-]\d+)?Z?|\d{10,}/gu, '<time>')))].sort();
}

// T-186: what the automatic closeout cleanup leaves behind after a clean task reaches DONE. The list is the
// current contract: a new file here is either required evidence (add it with its reason) or redundant residue.
test('T-186: the automatic closeout cleanup leaves only the listed runtime files after a clean task closes',
    { timeout: 7_200_000, concurrency: false }, async () => {
        const baseline = WALK_SCENARIOS.find(scenario => scenario.id === 'clean-pass');
        assert.ok(baseline);
        let residue: string[] = [];
        const scenario: WalkScenario = {
            ...baseline,
            id: 'closeout-runtime-residue',
            inspectResult: (root, result) => {
                assert.equal(result.outcome, 'done', result.detail);
                residue = listRuntimeResidue(root);
            }
        };
        const template = await createWalkTemplate(path.resolve('.'));
        try {
            const result = await walkTask(template, scenario);
            assert.equal(result.outcome, 'done', `${result.detail}\n${result.steps.map(step => `${step.gate}:${step.exitCode}`).join(' > ')}`);
        } finally {
            removeWalkDirectory(template);
        }
        // Raw validation output and the disposable reviewer copies are gone; the rest is task-owned evidence or shared state.
        assert.deepEqual(residue.filter(file => file.startsWith('validation-output/') || /^tmp\/\.(?:reviewer-input|reviewer-output|review-context)-cache\//u.test(file)), []);
        assert.deepEqual(residue.filter(file => file.includes('T-WALK')), CLOSEOUT_RUNTIME_RESIDUE, JSON.stringify(residue, null, 1));
    });

/** Task-owned runtime files after closeout: lifecycle and review evidence, the ledger and the quality-checklist inputs. */
const CLOSEOUT_RUNTIME_RESIDUE: string[] = [
    'project-memory/T-WALK-impact.json',
    'reviews/T-WALK-code-accepted-claims-<hash>.json',
    'reviews/T-WALK-code-artifact-<hash>.md',
    'reviews/T-WALK-code-evidence-manifest.json',
    'reviews/T-WALK-code-findings-disposition-<hash>.json',
    'reviews/T-WALK-code-findings-disposition.json',
    'reviews/T-WALK-code-findings-validation-<hash>.json',
    'reviews/T-WALK-code-findings-validation.json',
    'reviews/T-WALK-code-output-template.md',
    'reviews/T-WALK-code-prompt-template.md',
    'reviews/T-WALK-code-receipt-<hash>.json',
    'reviews/T-WALK-code-receipt.json',
    'reviews/T-WALK-code-remediation-baseline-<hash>.json',
    'reviews/T-WALK-code-remediation-baseline.json',
    'reviews/T-WALK-code-review-context.json',
    'reviews/T-WALK-code-review-context.md',
    'reviews/T-WALK-code-review-output.md',
    'reviews/T-WALK-code-role-prompt.md',
    'reviews/T-WALK-code.md',
    'reviews/T-WALK-compile-gate.json',
    'reviews/T-WALK-doc-impact.json',
    'reviews/T-WALK-final-closeout.json',
    'reviews/T-WALK-final-closeout.md',
    'reviews/T-WALK-final-user-report.md',
    'reviews/T-WALK-full-suite-validation.json',
    'reviews/T-WALK-handshake.json',
    'reviews/T-WALK-optional-skill-selection.json',
    'reviews/T-WALK-preflight-snapshot.json',
    'reviews/T-WALK-preflight.json',
    'reviews/T-WALK-quality-checklist.json',
    'reviews/T-WALK-review-gate.json',
    'reviews/T-WALK-rule-pack.json',
    'reviews/T-WALK-scoped-diff-summary.json',
    'reviews/T-WALK-shell-smoke.json',
    'reviews/T-WALK-task-mode.json',
    'reviews/T-WALK-test-artifact-<hash>.md',
    'reviews/T-WALK-test-evidence-manifest.json',
    'reviews/T-WALK-test-findings-disposition-<hash>.json',
    'reviews/T-WALK-test-findings-disposition.json',
    'reviews/T-WALK-test-findings-validation-<hash>.json',
    'reviews/T-WALK-test-findings-validation.json',
    'reviews/T-WALK-test-output-template.md',
    'reviews/T-WALK-test-prompt-template.md',
    'reviews/T-WALK-test-receipt-<hash>.json',
    'reviews/T-WALK-test-receipt.json',
    'reviews/T-WALK-test-remediation-baseline-<hash>.json',
    'reviews/T-WALK-test-remediation-baseline.json',
    'reviews/T-WALK-test-review-context.json',
    'reviews/T-WALK-test-review-context.md',
    'reviews/T-WALK-test-review-output.md',
    'reviews/T-WALK-test-role-prompt.md',
    'reviews/T-WALK-test.md',
    'task-events/T-WALK.cadence-head.json',
    'task-events/T-WALK.jsonl',
    'task-ledger/T-WALK.json',
    'tmp/T-WALK-quality-checklist-answers.json',
    'tmp/T-WALK-quality-checklist-answers.json.binding.json',
    'tmp/T-WALK-quality-checklist-questions.md'
];
