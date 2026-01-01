import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_GENERAL_FAILURE } from '../../../exit-codes';
import { appendTaskEvent, assertValidTaskId } from '../../../../gate-runtime/task-events';
import { assertGenericTaskEventAdmission } from '../../../../gate-runtime/timeline/task-event-generic-admission';
import { auditCommandCompactness, type CommandCompactnessAudit } from '../../../../gates/task-events-summary/task-events-summary';
import {
    buildOrchestratorDefectCaptureSummary,
    ORCHESTRATOR_DEFECT_ACKNOWLEDGED_EVENT
} from '../../../../gates/task-audit/task-audit-summary-orchestrator-defects';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    cleanupTerminalCompileLogs,
    cleanupTerminalReviewTempOutputs,
    resolvePathForWrite,
    type TerminalLogCleanupResult
} from '../../../gate-cli/gates-artifacts';
import { toCommandPolicyAuditSummary } from '../../../gate-cli/gates-formatter';
import { parseJsonOption } from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import { isPlainObject, resolveOrchestratorRoot } from '../compile/gate-flow-helpers';

export interface LogTaskEventCommandOptions {
    repoRoot?: string;
    eventsRoot?: string;
    taskId?: unknown;
    eventType?: unknown;
    outcome?: unknown;
    actor?: unknown;
    message?: unknown;
    detailsJson?: unknown;
}

interface CommandAuditPayload {
    command_text: string;
    mode: string;
    justification: string;
}

interface LogTaskEventCommandResult {
    status: string;
    task_id: string;
    event_type: string;
    outcome: string;
    actor: string;
    task_event_log_path: string;
    all_tasks_log_path: string;
    integrity?: NonNullable<ReturnType<typeof appendTaskEvent>>['integrity'];
    warnings?: string[];
    command_policy_audit?: CommandCompactnessAudit;
    terminal_log_cleanup?: TerminalLogCleanupResult;
    terminal_review_temp_cleanup?: TerminalLogCleanupResult;
}

function toDetailsMap(detailsObject: unknown): Record<string, unknown> {
    if (detailsObject == null) {
        return {};
    }
    if (isPlainObject(detailsObject)) {
        return { ...detailsObject };
    }
    return {
        input_details: detailsObject
    };
}

function getCommandAuditPayload(detailsObject: unknown): CommandAuditPayload | null {
    if (!isPlainObject(detailsObject)) {
        return null;
    }

    let commandText = '';
    for (const candidateKey of ['command', 'command_text', 'shell_command']) {
        const value = detailsObject[candidateKey];
        if (typeof value === 'string' && value.trim()) {
            commandText = value.trim();
            break;
        }
    }
    if (!commandText) {
        return null;
    }

    return {
        command_text: commandText,
        mode: String(detailsObject.command_mode || detailsObject.mode || 'scan'),
        justification: String(detailsObject.command_justification || detailsObject.justification || '')
    };
}

function assertDefectAcknowledgementComplete(repoRoot: string, taskId: string, details: unknown): void {
    const capture = buildOrchestratorDefectCaptureSummary({
        repoRoot,
        taskId,
        events: [{ task_id: taskId, event_type: ORCHESTRATOR_DEFECT_ACKNOWLEDGED_EVENT, details }]
    });
    if (capture.status !== 'CAPTURED') {
        throw new Error(`${ORCHESTRATOR_DEFECT_ACKNOWLEDGED_EVENT} admission rejected: `
            + (capture.violations.join('; ') || capture.visible_summary_line));
    }
}

export function runLogTaskEventCommand(options: LogTaskEventCommandOptions): { outputText: string; exitCode: number } {
    assertGenericTaskEventAdmission(options.eventType);
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const eventsRoot = options.eventsRoot
        ? requireResolvedPath(resolvePathForWrite(options.eventsRoot, repoRoot), 'EventsRoot')
        : gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const eventType = String(options.eventType || '').trim();
    const outcome = String(options.outcome || 'INFO').trim().toUpperCase();
    const actor = String(options.actor || 'orchestrator').trim() || 'orchestrator';
    const message = String(options.message || '');
    const details = parseJsonOption(options.detailsJson || '', 'DetailsJson');

    if (!['INFO', 'PASS', 'FAIL', 'BLOCKED'].includes(outcome)) {
        throw new Error(`Outcome must be one of INFO, PASS, FAIL, BLOCKED. Got '${outcome}'.`);
    }
    if (eventType.toUpperCase() === ORCHESTRATOR_DEFECT_ACKNOWLEDGED_EVENT) assertDefectAcknowledgementComplete(repoRoot, taskId, details);

    fs.mkdirSync(eventsRoot, { recursive: true });

    let eventDetails: unknown = details;
    let terminalLogCleanup: TerminalLogCleanupResult | null = null;
    let terminalReviewTempCleanup: TerminalLogCleanupResult | null = null;
    if (eventType === 'TASK_DONE' || eventType === 'TASK_BLOCKED') {
        terminalLogCleanup = cleanupTerminalCompileLogs(repoRoot, taskId);
        terminalReviewTempCleanup = cleanupTerminalReviewTempOutputs(repoRoot, taskId);
        const detailsMap = toDetailsMap(eventDetails);
        detailsMap.terminal_log_cleanup = terminalLogCleanup;
        detailsMap.terminal_review_temp_cleanup = terminalReviewTempCleanup;
        eventDetails = detailsMap;
    }

    let commandCompactnessAudit: CommandCompactnessAudit | null = null;
    const auditPayload = getCommandAuditPayload(eventDetails);
    if (auditPayload) {
        commandCompactnessAudit = auditCommandCompactness(auditPayload.command_text, {
            mode: auditPayload.mode,
            justification: auditPayload.justification
        });
        const detailsMap = toDetailsMap(eventDetails);
        detailsMap.command_policy_audit = commandCompactnessAudit;
        eventDetails = detailsMap;
    }

    const appendResult = appendTaskEvent(
        orchestratorRoot,
        taskId,
        eventType,
        outcome,
        message,
        eventDetails,
        {
            actor,
            passThru: true,
            eventsRoot
        }
    );
    const result: LogTaskEventCommandResult = {
        status: 'TASK_EVENT_LOGGED',
        task_id: taskId,
        event_type: eventType,
        outcome,
        actor,
        task_event_log_path: gateHelpers.normalizePath(path.join(eventsRoot, `${taskId}.jsonl`)),
        all_tasks_log_path: gateHelpers.normalizePath(path.join(eventsRoot, 'all-tasks.jsonl'))
    };

    if (appendResult && isPlainObject(appendResult.integrity)) {
        result.integrity = appendResult.integrity;
    }
    if (appendResult && Array.isArray(appendResult.warnings) && appendResult.warnings.length > 0) {
        result.warnings = [...appendResult.warnings];
    }
    if (commandCompactnessAudit) {
        result.command_policy_audit = commandCompactnessAudit;
        const auditSummary = toCommandPolicyAuditSummary(commandCompactnessAudit);
        if (auditSummary.warning_count > 0) {
            result.warnings = [...(result.warnings || []), ...auditSummary.warnings];
        }
    }
    if (terminalLogCleanup && terminalReviewTempCleanup) {
        result.terminal_log_cleanup = terminalLogCleanup;
        result.terminal_review_temp_cleanup = terminalReviewTempCleanup;
    }

    const cleanupFailed = !!terminalLogCleanup?.errors.length || !!terminalReviewTempCleanup?.errors.length;
    if (cleanupFailed) {
        result.status = 'TASK_EVENT_LOGGED_CLEANUP_FAILED';
    }

    return {
        outputText: `${JSON.stringify(result, null, 2)}\n`,
        exitCode: cleanupFailed ? EXIT_GENERAL_FAILURE : 0
    };
}
