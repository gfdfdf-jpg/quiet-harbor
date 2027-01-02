import { taskValidationGateName } from '../../core/task-validation-names';
import { EXIT_GATE_FAILURE } from '../exit-codes';
import { findInvalidDefaultPreflight, InvalidPreflightError, MissingPreflightError } from './gate-reset-preflight';

import { getTaskIdSyntaxMistake, hasStandaloneGateHelpFlag } from './gate-command-arguments';
import { CommandInputError, describeUnknownCommand } from './cli-parsing';
import { createHash } from 'node:crypto';

const IMPLICIT_REVIEW_PREFLIGHT_GATES = new Set([
    'record-review-routing', 'prepare-reviewer-launch', 'record-review-invocation',
    'record-reviewer-delegation-started', 'record-reviewer-launch-failed', 'complete-reviewer-launch'
]);

const GATES_WITH_NAVIGATOR_HINT = new Set([
    'enter-task-mode', 'load-rule-pack', 'handshake-diagnostics', 'shell-smoke-preflight', 'classify-change',
    'bind-rule-pack-to-preflight', 'record-strict-decomposition-decision', 'quality-checklist', 'compile-gate',
    'task-test-validation', 'restart-coherent-cycle', 'restart-review-cycle', 'doc-impact-gate', 'project-memory-impact'
]);

async function printNavigatorHint(gateName: string, argv: string[]): Promise<void> {
    const taskId = lastOptionValue(argv, '--task-id');
    if (!taskId || !GATES_WITH_NAVIGATOR_HINT.has(gateName) || process.exitCode
        || ['--as-json', '--json', '--artifact-path', '--output-path', '--task-mode-path', '--preflight-output-path',
            '--dry-run'].some(flag => argv.some(arg => arg === flag || arg.startsWith(flag + '=')))) return;
    // The next explicit navigator call owns the decision, including any edits made after this gate.
    const { buildGateCommandBase } = await import('./gate-flows/task-mode/task-mode-command-format');
    const command = buildGateCommandBase(lastOptionValue(argv, '--repo-root') || '.', taskId, 'next-step');
    process.stdout.write(`Next action: ${command.join(' ')}\n`);
}

function lastOptionValue(argv: string[], name: string): string {
    let value = '';
    for (let index = 0; index < argv.length; index += 1) {
        if (argv[index] === name) value = argv[++index] || '';
        else if (argv[index].startsWith(`${name}=`)) value = argv[index].slice(name.length + 1);
    }
    return value;
}

export async function handleGate(commandArgv: string[]): Promise<void> {
    if (commandArgv[0] === 'help') {
        const requestedGateName = String(commandArgv[1] || '').trim();
        const { buildGateCommandOverviewText, buildGateHelpText } = await import('./gate-command-help');
        console.log(requestedGateName ? buildGateHelpText(requestedGateName) : buildGateCommandOverviewText());
        return;
    }

    if (commandArgv.length === 0 || commandArgv[0] === '-h' || commandArgv[0] === '--help') {
        const { buildGateCommandOverviewText } = await import('./gate-command-help');
        console.log(buildGateCommandOverviewText());
        return;
    }

    const gateName = taskValidationGateName(commandArgv[0]);
    // Retry is a bounded diagnostic for a corrected invocation, never an authorization or replay.
    const retry = commandArgv[1]?.startsWith('--gate-retry=') ? commandArgv[1] : '';
    const gateArgv = commandArgv.slice(retry ? 2 : 1);
    const retryFlag = (attempt: number) => {
        const scope = [gateName, lastOptionValue(gateArgv, '--task-id'), lastOptionValue(gateArgv, '--review-type'),
            lastOptionValue(gateArgv, '--repo-root') || '.', gateArgv.includes('--check-only')];
        const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 16);
        return `--gate-retry=${attempt}:${key}`;
    };
    const attempt = !retry ? 0 : retry === retryFlag(1) ? 1 : retry === retryFlag(2) ? 2 : -1;
    if (attempt < 0) throw new Error('Invalid retry for this gate or task. Inspect next-step.');
    // `gate <name> help` names the gate's help like `task help`; `help` is never a task ID or other lone value.
    if (hasStandaloneGateHelpFlag(gateArgv) || (gateArgv.length === 1 && gateArgv[0].trim().toLowerCase() === 'help')) {
        const { buildGateHelpText } = await import('./gate-command-help');
        console.log(buildGateHelpText(gateName));
        return;
    }
    const mistake = gateName === 'task-reset' ? null : getTaskIdSyntaxMistake(gateArgv);
    if (mistake && (gateName !== 'next-step' || mistake.kind !== 'positional')) {
        const { buildTaskIdSyntaxRemediationMessage } = await import('./gate-command-help');
        const message = buildTaskIdSyntaxRemediationMessage(gateName, gateArgv);
        if (message) throw new Error(message);
    }

    try {
        // These review launch gates resolve the canonical preflight internally.
        // Inspect it before the handler can materialize or record any evidence.
        if (IMPLICIT_REVIEW_PREFLIGHT_GATES.has(gateName)) {
            const invalid = findInvalidDefaultPreflight(
                lastOptionValue(gateArgv, '--repo-root') || '.', lastOptionValue(gateArgv, '--task-id')
            );
            if (invalid) throw invalid;
        }
        await dispatchGate(gateName, gateArgv);
        await printNavigatorHint(gateName, gateArgv);
    } catch (error: unknown) {
        if (error instanceof CommandInputError && gateName === 'next-step') {
            error.message += '\nUsage: next-step "<task-id>" [--as-json] [--verbose] [--repo-root "."]';
        } else if (error instanceof CommandInputError) {
            error.message += attempt < 2
                ? `\nInspect next-step. If still current, correct the input and retry only this gate (retry ${attempt + 1}/2). Insert ${retryFlag(attempt + 1)} immediately after ${gateName}. Do not restart the cycle.`
                : '\nRetry limit reached (2/2). Inspect next-step and resolve the cause.';
        }
        if (!(error instanceof MissingPreflightError) && !(error instanceof InvalidPreflightError)) throw error;
        const preflightError = error;
        const marker = `${gateName.toUpperCase().replace(/-/gu, '_')}_REFUSED`;
        const { buildGateCommandBase } = await import('./gate-flows/task-mode/task-mode-command-format');
        const command = buildGateCommandBase(preflightError.repoRoot, preflightError.taskId || '<task-id>', 'next-step').join(' ');
        process.stdout.write([
            marker,
            ...(preflightError.taskId ? [`TaskId: ${preflightError.taskId}`] : []),
            `PreflightPath: ${preflightError.preflightPath.replace(/\\/gu, '/')}`,
            preflightError instanceof InvalidPreflightError
                ? `Reason: This preflight is ${preflightError.reason}. Nothing was changed.`
                : preflightError.removedByReset
                ? `Reason: Task '${preflightError.taskId}' was reset and this preflight no longer exists (missing). Nothing was changed.`
                : 'Reason: This preflight is missing or not found. Nothing was changed.',
            `Recovery: Run next-step and follow the gate it names: ${command}`
        ].join('\n') + '\n');
        process.exitCode = EXIT_GATE_FAILURE;
    }
}

type GateHandler = (gateArgv: string[]) => Promise<void>;

// Each handler module is loaded only for a gate it owns.
async function findTaskGateHandler(gateName: string): Promise<GateHandler | null> {
    const load = () => import('./gate-task-handlers');
    switch (gateName) {
        case 'enter-task-mode': return (await load()).handleEnterTaskMode;
        case 'recover-task-mode-protected-manifest': return (await load()).handleRecoverTaskModeProtectedManifest;
        case 'restart-coherent-cycle': return (await load()).handleRestartCoherentCycle;
        case 'restart-review-cycle': return (await load()).handleRestartReviewCycle;
        case 'load-rule-pack': return (await load()).handleLoadRulePack;
        case 'bind-rule-pack-to-preflight': return (await load()).handleBindRulePackToPreflight;
        case 'record-no-op': return (await load()).handleRecordNoOp;
        case 'record-review-cycle-continuation': return (await load()).handleRecordReviewCycleContinuation;
        case 'record-review-cycle-split-decision': return (await load()).handleRecordReviewCycleSplitDecision;
        case 'record-strict-decomposition-decision': return (await load()).handleRecordStrictDecompositionDecision;
        case 'materialize-decomposition-children': return (await load()).handleMaterializeDecompositionChildren;
        case 'list-split-required-wip': return (await load()).handleListSplitRequiredWip;
        case 'restore-split-required-wip': return (await load()).handleRestoreSplitRequiredWip;
        case 'retire-split-required-wip': return (await load()).handleRetireSplitRequiredWip;
        case 'handshake-diagnostics': return (await load()).handleHandshakeDiagnostics;
        case 'shell-smoke-preflight': return (await load()).handleShellSmokePreflight;
        case 'command-timeout-diagnostics': return (await load()).handleCommandTimeoutDiagnostics;
        case 'quality-checklist': return (await load()).handleQualityChecklist;
        case 'run-intermediate-command': return (await load()).handleRunIntermediateCommand;
        case 'project-memory-impact': return (await load()).handleProjectMemoryImpact;
        case 'task-events-summary': return (await load()).handleTaskEventsSummary;
        case 'task-audit-summary': return (await load()).handleTaskAuditSummary;
        case 'log-task-event': return (await load()).handleLogTaskEvent;
        case 'full-suite-validation': return (await load()).handleFullSuiteValidation;
        case 'full-suite-run-marker-recovery': return (await load()).handleFullSuiteRunMarkerRecovery;
        case 'materialize-full-suite-repair-task': return (await load()).handleMaterializeFullSuiteRepairTask;
        case 'restore-full-suite-repair-wip': return (await load()).handleRestoreFullSuiteRepairWip;
        case 'completion-gate': return (await load()).handleCompletionGate;
        case 'human-commit': return (await load()).handleHumanCommit;
        case 'task-reset': return (await load()).handleTaskReset;
        default: return null;
    }
}

async function findReviewGateHandler(gateName: string): Promise<GateHandler | null> {
    const load = () => import('./gate-review-handlers');
    switch (gateName) {
        case 'required-reviews-check': return (await load()).handleRequiredReviewsCheck;
        case 'doc-impact-gate': return (await load()).handleDocImpactGate;
        case 'record-review-result': return (await load()).handleRecordReviewResult;
        case 'record-review-output-correction-transport': return (await load()).handleRecordReviewOutputCorrectionTransport;
        case 'record-review-output-correction-response': return (await load()).handleRecordReviewOutputCorrectionResponse;
        case 'record-review-routing': return (await load()).handleRecordReviewRouting;
        case 'prepare-reviewer-launch': return (await load()).handlePrepareReviewerLaunch;
        case 'record-reviewer-delegation-started': return (await load()).handleRecordReviewerDelegationStarted;
        case 'record-reviewer-launch-failed': return (await load()).handleRecordReviewerLaunchFailed;
        case 'complete-reviewer-launch': return (await load()).handleCompleteReviewerLaunch;
        case 'record-review-invocation': return (await load()).handleRecordReviewInvocation;
        case 'record-review-receipt': return (await load()).handleRecordReviewReceipt;
        case 'materialize-review-follow-up-tasks': return (await load()).handleMaterializeReviewFollowUpTasks;
        default: return null;
    }
}

async function dispatchGate(gateName: string, gateArgv: string[]): Promise<void> {
    if (gateName === 'record-review-result' && gateArgv.some(arg => arg === '--submit-attempt' || arg.startsWith('--submit-attempt='))) {
        return (await import('./task-composite/reviewer-submission')).submitReviewerReport(gateArgv);
    }
    const handler = await findTaskGateHandler(gateName) ?? await findReviewGateHandler(gateName);
    if (handler) return handler(gateArgv);
    switch (gateName) {
        case 'parent-audit':
            return (await import('./gate-parent-audit-handlers')).handleParentAudit(gateArgv);
        case 'validate-manifest':
            return (await import('./gate-validate-handlers')).handleValidateManifest(gateArgv);
        case 'validate-config':
            return (await import('./gate-validate-handlers')).handleValidateConfig(gateArgv);
        case 'classify-change':
            return (await import('./gate-build-handlers')).handleClassifyChange(gateArgv);
        case 'compile-gate':
            return (await import('./gate-build-handlers')).handleCompileGate(gateArgv);
        case 'build-scoped-diff':
            return (await import('./gate-build-handlers')).handleBuildScopedDiff(gateArgv);
        case 'build-review-context':
            return (await import('./gate-build-handlers')).handleBuildReviewContext(gateArgv);
        case 'activate-optional-skill':
            return (await import('./gate-build-handlers')).handleActivateOptionalSkill(gateArgv);
        case 'decline-optional-skill':
            return (await import('./gate-build-handlers')).handleDeclineOptionalSkill(gateArgv);
        case 'next-step':
            return (await import('./gate-next-step-handler')).handleNextStep(gateArgv);
        case 'validate-isolation':
            return (await import('./gate-isolation-handlers')).handleValidateIsolation(gateArgv);
        case 'prepare-isolation':
            return (await import('./gate-isolation-handlers')).handlePrepareIsolation(gateArgv);
        default: {
            const { getAllShimmedGateNames } = await import('../../compat/shim-registry');
            throw new Error(describeUnknownCommand(gateName, getAllShimmedGateNames(), 'garda gate', 'Unknown gate'));
        }
    }
}
