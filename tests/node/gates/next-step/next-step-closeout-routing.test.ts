import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as audit from '../../../../src/gates/task-audit/task-audit-summary';
import { resolveNextStep } from '../../../../src/gates/next-step';
import { initGitRepo } from '../git-fixtures';
import {
    ALL_REVIEW_FLAGS, TASK_ID, makeTempRepo, materializeFinalCloseout, seedCompletionPass, seedDocImpactPass,
    seedGitAutoCompilePass, seedReviewGatePass, seedStartedTask, writeGitAutoPreflight
} from './next-step-completion-fixtures';

import {
    resolveCoverageAuditRepair,
    resolveCompletedCloseoutRouteFromState,
    resolvePostReviewCloseoutRouteFromState
} from '../../../../src/gates/next-step/next-step-closeout-routing';

describe('next-step closeout routing helpers', () => {
    it('routes a completed task to audit-only repair until post-DONE drift takes precedence', t => {
        const repoRoot = makeTempRepo();
        initGitRepo(repoRoot);
        const source = path.join(repoRoot, 'src/app.ts');
        fs.appendFileSync(source, 'export const completed = true;\n');
        seedStartedTask(repoRoot, TASK_ID);
        writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedDocImpactPass(repoRoot, TASK_ID);
        seedCompletionPass(repoRoot, TASK_ID);
        materializeFinalCloseout(repoRoot, TASK_ID);
        const navigate = () => resolveNextStep({ repoRoot, taskId: TASK_ID });
        assert.equal(navigate().status, 'DONE');
        const inspect = audit.buildNavigationTaskAuditSummary;
        t.mock.method(audit, 'buildNavigationTaskAuditSummary', (options: Parameters<typeof inspect>[0]) => ({
            ...inspect(options), status: 'INCOMPLETE',
            blockers: [{ gate: 'review-coverage', reason: 'Missing code:FILE-003' }]
        }));
        const route = navigate();
        assert.equal(route.status, 'BLOCKED', route.reason);
        assert.equal(route.next_gate, 'task-audit-summary', route.reason);
        assert.equal(route.route_decision, 'operator');
        assert.equal(route.commands.length, 1);
        assert.match(route.commands[0].command, /gate task-audit-summary --task-id "T-NEXT-1"/u);
        fs.appendFileSync(source, 'export const drift = true;\n');
        assert.equal(navigate().next_gate, 'post-done-drift');
    });

    it('offers only a non-destructive audit retry for an isolated coverage block', () => {
        const command = 'node bin/garda.js gate task-audit-summary --task-id "T-534" --repo-root "."';
        const coverage = { gate: 'review-coverage', reason: 'Missing code:FILE-002' };
        const route = resolveCoverageAuditRepair([coverage], command);
        assert.equal(route?.status, 'BLOCKED');
        assert.equal(route?.decision, 'operator');
        assert.deepEqual(route?.commands.map(entry => entry.command), [command]);
        assert.match(route!.reason, /code:FILE-002.*Preserve.*original snapshots/u);
        assert.equal(resolveCoverageAuditRepair([], command), null);
        const integrity = { gate: 'review-integrity', reason: 'Lost binding' };
        assert.equal(resolveCoverageAuditRepair([coverage, integrity], command), null);
        assert.equal(resolveCoverageAuditRepair([integrity], command), null);
    });
    it('routes to project-memory before doc-impact when doc-impact will claim project-memory-updated evidence', () => {
        const route = resolvePostReviewCloseoutRouteFromState({
            requiredReviewsGatePassed: true,
            zeroDiffNoReviewCloseout: false,
            requiredReviewsCommand: 'garda gate required-reviews-check',
            docImpactGatePassed: false,
            docImpactRequiresProjectMemoryBeforeAssessment: true,
            docImpactCompatibilityHint: 'No compatibility issue.',
            docImpactCommand: 'garda gate doc-impact-gate --project-memory-updated true',
            fullSuiteEnabled: false,
            fullSuiteGatePassed: false,
            fullSuiteNotRequiredForDocsOnly: false,
            fullSuitePlacement: 'before_completion',
            fullSuiteConfigPath: 'workflow-config.json',
            fullSuiteCommandText: 'npm test',
            fullSuiteTimeoutForecastLine: null,
            fullSuiteCommand: 'garda gate full-suite-validation',
            projectMemoryRequired: true,
            projectMemoryEvidenceCurrent: false,
            projectMemoryVisibleSummaryLine: 'project memory required',
            projectMemoryAffectedMemoryFiles: ['live/docs/project-memory/module-map.md'],
            projectMemoryViolations: ['missing current evidence'],
            projectMemoryCommand: 'garda gate project-memory-impact',
            completionGatePassed: false,
            completionCommand: 'garda gate completion-gate'
        });

        assert.equal(route.status, 'BLOCKED');
        assert.equal(route.nextGate, 'project-memory-impact');
        assert.equal(route.commands[0].command, 'garda gate project-memory-impact');
        assert.match(route.reason, /missing current evidence/);
    });

    it('routes pending full-suite before project-memory when doc-impact claims project-memory evidence', () => {
        const route = resolvePostReviewCloseoutRouteFromState({
            requiredReviewsGatePassed: true,
            zeroDiffNoReviewCloseout: false,
            requiredReviewsCommand: 'garda gate required-reviews-check',
            docImpactGatePassed: false,
            docImpactRequiresProjectMemoryBeforeAssessment: true,
            docImpactCompatibilityHint: 'No compatibility issue.',
            docImpactCommand: 'garda gate doc-impact-gate --project-memory-updated true',
            fullSuiteEnabled: true,
            fullSuiteGatePassed: false,
            fullSuiteNotRequiredForDocsOnly: false,
            fullSuitePlacement: 'before_completion',
            fullSuiteConfigPath: 'workflow-config.json',
            fullSuiteCommandText: 'npm test',
            fullSuiteTimeoutForecastLine: null,
            fullSuiteCommand: 'garda gate full-suite-validation',
            projectMemoryRequired: true,
            projectMemoryEvidenceCurrent: false,
            projectMemoryVisibleSummaryLine: 'project memory required',
            projectMemoryAffectedMemoryFiles: ['live/docs/project-memory/module-map.md'],
            projectMemoryViolations: ['missing current evidence'],
            projectMemoryCommand: 'garda gate project-memory-impact',
            completionGatePassed: false,
            completionCommand: 'garda gate completion-gate'
        });

        assert.equal(route.status, 'BLOCKED');
        assert.equal(route.nextGate, 'full-suite-validation');
        assert.equal(route.commands[0].command, 'garda gate full-suite-validation');
    });

    it('requires full-suite validation after a materialized timeout repair instead of treating its handoff as PASS', () => {
        const route = resolvePostReviewCloseoutRouteFromState({
            requiredReviewsGatePassed: true,
            zeroDiffNoReviewCloseout: false,
            requiredReviewsCommand: 'garda gate required-reviews-check',
            docImpactGatePassed: false,
            docImpactCompatibilityHint: 'No compatibility issue.',
            docImpactCommand: 'garda gate doc-impact-gate --decision "NO_DOC_UPDATES"',
            fullSuiteEnabled: true,
            fullSuiteGatePassed: false,
            fullSuiteTimeoutBlockerResolvedByRepairTask: true,
            fullSuiteNotRequiredForDocsOnly: false,
            fullSuitePlacement: 'after_compile_before_reviews',
            fullSuiteConfigPath: 'workflow-config.json',
            fullSuiteCommandText: 'npm test',
            fullSuiteTimeoutForecastLine: null,
            fullSuiteCommand: 'garda gate full-suite-validation',
            projectMemoryRequired: false,
            projectMemoryEvidenceCurrent: false,
            projectMemoryVisibleSummaryLine: 'project memory disabled',
            projectMemoryAffectedMemoryFiles: [],
            projectMemoryViolations: [],
            projectMemoryCommand: 'garda gate project-memory-impact',
            completionGatePassed: false,
            completionCommand: 'garda gate completion-gate'
        });

        assert.equal(route.status, 'BLOCKED');
        assert.equal(route.nextGate, 'full-suite-validation');
        assert.equal(route.commands[0].command, 'garda gate full-suite-validation');
    });

    it('routes stale project-memory evidence before doc-impact when doc-impact claims project-memory evidence', () => {
        const route = resolvePostReviewCloseoutRouteFromState({
            requiredReviewsGatePassed: true,
            zeroDiffNoReviewCloseout: false,
            requiredReviewsCommand: 'garda gate required-reviews-check',
            docImpactGatePassed: false,
            docImpactRequiresProjectMemoryBeforeAssessment: true,
            docImpactCompatibilityHint: 'No compatibility issue.',
            docImpactCommand: 'garda gate doc-impact-gate --project-memory-update-not-needed true',
            fullSuiteEnabled: true,
            fullSuiteGatePassed: true,
            fullSuiteNotRequiredForDocsOnly: false,
            fullSuitePlacement: 'before_completion',
            fullSuiteConfigPath: 'workflow-config.json',
            fullSuiteCommandText: 'npm test',
            fullSuiteTimeoutForecastLine: null,
            fullSuiteCommand: 'garda gate full-suite-validation',
            projectMemoryRequired: true,
            projectMemoryEvidenceCurrent: false,
            projectMemoryVisibleSummaryLine: 'project memory required; evidence=STALE',
            projectMemoryAffectedMemoryFiles: ['live/docs/project-memory/commands.md'],
            projectMemoryViolations: ['evidence_status=STALE'],
            projectMemoryCommand: 'garda gate project-memory-impact',
            completionGatePassed: false,
            completionCommand: 'garda gate completion-gate'
        });

        assert.equal(route.status, 'BLOCKED');
        assert.equal(route.nextGate, 'project-memory-impact');
        assert.equal(route.commands[0].command, 'garda gate project-memory-impact');
        assert.match(route.reason, /evidence=STALE/);
        assert.match(route.reason, /evidence_status=STALE/);
    });

    it('routes doc-impact before project-memory when doc-impact does not claim project-memory evidence', () => {
        const route = resolvePostReviewCloseoutRouteFromState({
            requiredReviewsGatePassed: true,
            zeroDiffNoReviewCloseout: false,
            requiredReviewsCommand: 'garda gate required-reviews-check',
            docImpactGatePassed: false,
            docImpactCompatibilityHint: 'No compatibility issue.',
            docImpactCommand: 'garda gate doc-impact-gate --decision "NO_DOC_UPDATES"',
            fullSuiteEnabled: false,
            fullSuiteGatePassed: false,
            fullSuiteNotRequiredForDocsOnly: false,
            fullSuitePlacement: 'before_completion',
            fullSuiteConfigPath: 'workflow-config.json',
            fullSuiteCommandText: 'npm test',
            fullSuiteTimeoutForecastLine: null,
            fullSuiteCommand: 'garda gate full-suite-validation',
            projectMemoryRequired: true,
            projectMemoryEvidenceCurrent: false,
            projectMemoryVisibleSummaryLine: 'project memory required',
            projectMemoryAffectedMemoryFiles: ['live/docs/project-memory/module-map.md'],
            projectMemoryViolations: ['missing current evidence'],
            projectMemoryCommand: 'garda gate project-memory-impact',
            completionGatePassed: false,
            completionCommand: 'garda gate completion-gate'
        });

        assert.equal(route.status, 'BLOCKED');
        assert.equal(route.nextGate, 'doc-impact-gate');
        assert.equal(route.commands[0].command, 'garda gate doc-impact-gate --decision "NO_DOC_UPDATES"');
    });

    it('builds project-memory closeout routing from flat post-review state', () => {
        const route = resolvePostReviewCloseoutRouteFromState({
            requiredReviewsGatePassed: true,
            zeroDiffNoReviewCloseout: false,
            requiredReviewsCommand: 'garda gate required-reviews-check',
            docImpactGatePassed: true,
            docImpactCompatibilityHint: 'No compatibility issue.',
            docImpactCommand: 'garda gate doc-impact-gate',
            fullSuiteEnabled: false,
            fullSuiteGatePassed: false,
            fullSuiteNotRequiredForDocsOnly: false,
            fullSuitePlacement: 'before_completion',
            fullSuiteConfigPath: 'workflow-config.json',
            fullSuiteCommandText: 'npm test',
            fullSuiteTimeoutForecastLine: null,
            fullSuiteCommand: 'garda gate full-suite-validation',
            projectMemoryRequired: true,
            projectMemoryEvidenceCurrent: false,
            projectMemoryVisibleSummaryLine: 'project memory required',
            projectMemoryAffectedMemoryFiles: ['live/docs/project-memory/module-map.md'],
            projectMemoryViolations: ['missing current evidence'],
            projectMemoryCommand: 'garda gate project-memory-impact',
            completionGatePassed: false,
            completionCommand: 'garda gate completion-gate'
        });

        assert.equal(route.status, 'BLOCKED');
        assert.equal(route.nextGate, 'project-memory-impact');
        assert.equal(route.commands[0].label, 'Run project memory impact gate');
        assert.equal(route.commands[0].command, 'garda gate project-memory-impact');
        assert.match(route.reason, /live\/docs\/project-memory\/module-map\.md/);
        assert.match(route.reason, /missing current evidence/);
    });

    it('builds completed closeout routing with final audit command label', () => {
        const route = resolveCompletedCloseoutRouteFromState({
            postDoneDriftBlocked: false,
            postDoneDriftReason: 'No materialized final closeout artifact exists yet.',
            finalReportContractReady: true,
            finalReportContractBlocker: '',
            finalReport: null,
            taskAuditCommand: 'garda gate task-audit-summary'
        });

        assert.equal(route.status, 'READY');
        assert.equal(route.nextGate, 'task-audit-summary');
        assert.equal(route.commands[0].label, 'Build final audit summary');
        assert.equal(route.commands[0].command, 'garda gate task-audit-summary');
        assert.equal(route.finalReport, null);
    });

    it('names a fresh ordered-review recovery when completed closeout loses authenticated evidence', () => {
        const route = resolveCompletedCloseoutRouteFromState({
            postDoneDriftBlocked: false, postDoneDriftReason: '', finalReportContractReady: false,
            finalReportContractBlocker: 'Review integrity blocked final closeout: receipt is missing.',
            finalReport: null, taskAuditCommand: 'garda gate task-audit-summary'
        });
        assert.equal(route.status, 'BLOCKED');
        assert.equal(route.nextGate, 'task-audit-summary');
        assert.equal(route.commands.length, 0);
        assert.equal(route.finalReport, null);
        assert.match(route.reason, /receipt is missing/u);
        assert.match(route.reason, /reset the task \(garda gate task-reset\), then enter it again for fresh ordered reviews/u);
        assert.match(route.reason, /Do not deliver a task-complete final report or reconstruct lost review bindings/u);
    });

    it('returns materialized final report unchanged when completed closeout is done', () => {
        const finalReport = {
            required_order: ['summary', 'final report'],
            final_user_report_path: 'runtime/reviews/T-1-final-user-report.md'
        };

        const route = resolveCompletedCloseoutRouteFromState({
            postDoneDriftBlocked: false,
            postDoneDriftReason: 'No drift.',
            finalReportContractReady: true,
            finalReportContractBlocker: '',
            finalReport,
            taskAuditCommand: 'garda gate task-audit-summary'
        });

        assert.equal(route.status, 'DONE');
        assert.equal(route.nextGate, null);
        assert.equal(route.commands.length, 0);
        assert.equal(route.finalReport, finalReport);
    });
});
