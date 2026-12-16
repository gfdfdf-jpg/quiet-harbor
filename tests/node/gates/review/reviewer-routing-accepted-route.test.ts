import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { resolveRuntimeReviewerIdentity } from '../../../../src/gates/review/reviewer-routing';

function createRepoRoot(sourceOfTruth: string): string {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-reviewer-routing-accepted-route-'));
    const runtimeRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime');
    fs.mkdirSync(runtimeRoot, { recursive: true });
    fs.writeFileSync(path.join(runtimeRoot, 'init-answers.json'), JSON.stringify({ SourceOfTruth: sourceOfTruth }), 'utf8');
    return repoRoot;
}

test('a route naming another provider does not replace the stated --provider or its route hint', () => {
    const repoRoot = createRepoRoot('Claude');
    try {
        for (const routedTo of ['QWEN.md', '.windsurf/agents/orchestrator.md']) {
            const identity = resolveRuntimeReviewerIdentity({
                repoRoot,
                executionProvider: 'Claude',
                routedTo,
                allowLegacyFallback: false
            });
            assert.equal(identity.identity_status, 'contradictory', routedTo);
            assert.equal(identity.execution_provider, 'Claude', routedTo);
            assert.equal(identity.provider_bridge, null, routedTo);
            assert.equal(identity.reviewer_subagent_launch_route, 'CLAUDE.md', routedTo);
            assert.match(String(identity.reviewer_subagent_launch_remediation), /through 'CLAUDE\.md'/u, routedTo);
            assert.ok(!String(identity.reviewer_subagent_launch_remediation).includes(routedTo), routedTo);
        }
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

test('a persisted blocked task-mode route is echoed only when the provider still accepts it', () => {
    const repoRoot = createRepoRoot('Codex');
    const evidence = (route: string) => ({
        evidence_status: 'PASS',
        provider: 'Codex',
        canonical_source_of_truth: 'Codex',
        execution_provider_source: 'explicit_provider',
        runtime_identity_status: 'resolved',
        routed_to: null,
        reviewer_subagent_launch_status: 'blocked',
        reviewer_subagent_launch_route: route,
        reviewer_subagent_launch_reason: 'Persisted block.',
        reviewer_subagent_launch_remediation: `Re-enter task mode through '${route}'.`
    }) as unknown as Parameters<typeof resolveRuntimeReviewerIdentity>[0]['taskModeEvidence'];
    try {
        const retired = resolveRuntimeReviewerIdentity({
            repoRoot, taskId: 'T-ROUTE-1', taskModeEvidence: evidence('.github/agents/orchestrator.md'), allowLegacyFallback: false
        });
        assert.equal(retired.reviewer_subagent_launch_status, 'blocked');
        assert.equal(retired.reviewer_subagent_launch_route, 'AGENTS.md');
        assert.ok(!String(retired.reviewer_subagent_launch_remediation).includes('.github/agents/orchestrator.md'));

        const otherProvider = resolveRuntimeReviewerIdentity({
            repoRoot, taskId: 'T-ROUTE-1', taskModeEvidence: evidence('CLAUDE.md'), allowLegacyFallback: false
        });
        assert.equal(otherProvider.reviewer_subagent_launch_route, 'AGENTS.md');
        assert.ok(!String(otherProvider.reviewer_subagent_launch_remediation).includes('CLAUDE.md'));

        const accepted = resolveRuntimeReviewerIdentity({
            repoRoot, taskId: 'T-ROUTE-1', taskModeEvidence: evidence('AGENTS.md'), allowLegacyFallback: false
        });
        assert.equal(accepted.reviewer_subagent_launch_route, 'AGENTS.md');
        assert.equal(accepted.reviewer_subagent_launch_remediation, "Re-enter task mode through 'AGENTS.md'.");
        assert.equal(accepted.reviewer_subagent_launch_reason, 'Persisted block.');
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

test('a persisted blocked bridge route deleted after entry is not echoed', () => {
    const repoRoot = createRepoRoot('Windsurf');
    const bridge = '.windsurf/agents/orchestrator.md';
    const taskModeEvidence = {
        evidence_status: 'PASS',
        provider: 'Windsurf',
        canonical_source_of_truth: 'Windsurf',
        execution_provider_source: 'explicit_provider',
        runtime_identity_status: 'resolved',
        routed_to: null,
        reviewer_subagent_launch_status: 'blocked',
        reviewer_subagent_launch_route: bridge,
        reviewer_subagent_launch_reason: 'Persisted block.',
        reviewer_subagent_launch_remediation: `Re-enter task mode through '${bridge}'.`
    } as unknown as Parameters<typeof resolveRuntimeReviewerIdentity>[0]['taskModeEvidence'];
    const resolve = () => resolveRuntimeReviewerIdentity({ repoRoot, taskId: 'T-ROUTE-2', taskModeEvidence, allowLegacyFallback: false });
    try {
        const deleted = resolve();
        assert.equal(deleted.reviewer_subagent_launch_status, 'blocked');
        assert.notEqual(deleted.reviewer_subagent_launch_route, bridge);
        assert.ok(!String(deleted.reviewer_subagent_launch_remediation).includes(bridge));

        fs.mkdirSync(path.join(repoRoot, '.windsurf', 'agents'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, ...bridge.split('/')), '# bridge\n', 'utf8');
        const present = resolve();
        assert.equal(present.reviewer_subagent_launch_route, bridge);
        assert.equal(present.reviewer_subagent_launch_remediation, `Re-enter task mode through '${bridge}'.`);
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});
