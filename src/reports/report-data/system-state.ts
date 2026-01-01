import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { evaluateProtectedControlPlaneManifest } from '../../gates/protected-control-plane/protected-control-plane';
import { assessProtectedManifest } from '../../validators/protected-manifest-assessment';
import { detectUiSwitchModeState } from '../ui/actions/action-common';
import { buildRuntimeSignals } from './system-state-runtime';
import { booleanValue, normalizeStatusToken, signal } from './system-state-signal';
import {
    buildQualityBaselineSignal,
    buildScopeBudgetSignal,
    buildWorkflowSignal
} from './system-state-workflow';
import type {
    ReportInitSettingsTab,
    ReportProjectMemoryTab,
    ReportSystemState,
    ReportSystemStateConfigFile,
    ReportSystemStateHealth,
    ReportSystemStateSignal,
    ReportTaskListRow,
    ReportWorkflowConfigTab
} from './types';

function valueRowValue(rows: Array<{ id: string; value: unknown }>, id: string): unknown {
    return rows.find((row) => row.id === id)?.value;
}

function worstStatus(signals: ReportSystemStateSignal[]): ReportSystemStateHealth {
    if (signals.some((entry) => entry.status === 'error')) {
        return 'error';
    }
    if (signals.some((entry) => entry.status === 'attention')) {
        return 'attention';
    }
    if (signals.every((entry) => entry.status === 'unknown')) {
        return 'unknown';
    }
    return 'ok';
}

function isPrimaryHealthSignal(entry: ReportSystemStateSignal): boolean {
    return entry.id !== 'ui-actions' && !entry.id.startsWith('config-file-');
}

function buildConfigFiles(
    initTab: ReportInitSettingsTab,
    workflowTab: ReportWorkflowConfigTab
): ReportSystemStateConfigFile[] {
    const entries: ReportSystemStateConfigFile[] = [
        {
            id: 'init-answers',
            label: 'Init answers',
            path: initTab.init_answers_path,
            status: initTab.init_answers_status,
            role: 'secondary'
        },
        {
            id: 'agent-init-state',
            label: 'Agent-init state',
            path: initTab.agent_init_state_path,
            status: initTab.agent_init_state_status,
            role: 'secondary'
        },
        {
            id: 'ordinary-doc-paths',
            label: 'Ordinary docs config',
            path: initTab.ordinary_docs.config_path,
            status: initTab.ordinary_docs.status,
            role: 'secondary'
        },
        {
            id: 'workflow-config',
            label: 'Workflow config',
            path: workflowTab.config_path,
            status: workflowTab.status,
            role: 'secondary'
        }
    ];
    return entries.filter((entry) => Boolean(entry.path));
}

function buildGardaSignal(repoRoot: string): ReportSystemStateSignal {
    const state = detectUiSwitchModeState(repoRoot);
    if (state === 'on') {
        return signal('garda-switch', 'Garda enabled', 'ok', 'Managed Garda instruction surfaces are active.', null, state, 'AGENTS.md');
    }
    if (state === 'off') {
        return signal('garda-switch', 'Garda disabled', 'attention', 'Managed Garda instruction surfaces are switched off.', 'Use the Garda switch action after confirming the workspace should be controlled by Garda.', state, null);
    }
    return signal('garda-switch', 'Garda state unknown', 'unknown', 'The report could not determine whether root Garda instruction surfaces are active.', 'Run status or doctor diagnostics from the local UI.', state, null);
}

function buildUiActionsSignal(): ReportSystemStateSignal {
    return signal(
        'ui-actions',
        'UI actions mode',
        'unknown',
        'Action mode is provided by the local UI session payload; static reports remain read-only.',
        'Start `garda ui --actions` when you want guarded allowlisted actions from the browser.',
        null,
        null
    );
}

function buildTaskQueueSignal(rows: ReportTaskListRow[]): ReportSystemState['task_queue'] {
    const counts = {
        total: rows.length,
        active: rows.filter((row) => ['IN_PROGRESS', 'IN_REVIEW'].includes(normalizeStatusToken(row.status_token))).length,
        todo: rows.filter((row) => normalizeStatusToken(row.status_token) === 'TODO').length,
        blocked: rows.filter((row) => normalizeStatusToken(row.status_token) === 'BLOCKED').length,
        done: rows.filter((row) => normalizeStatusToken(row.status_token) === 'DONE').length,
        decomposed: rows.filter((row) => normalizeStatusToken(row.status_token) === 'DECOMPOSED').length
    };
    const nextTask = rows.find((row) => ['IN_PROGRESS', 'IN_REVIEW', 'TODO'].includes(normalizeStatusToken(row.status_token)));
    const status: ReportSystemStateHealth = counts.blocked > 0
        ? 'attention'
        : rows.length === 0
            ? 'unknown'
            : 'ok';
    return {
        ...signal(
            'task-queue',
            'Task queue readiness',
            status,
            counts.blocked > 0
                ? `${counts.blocked} task(s) are blocked; inspect the queue before starting more work.`
                : nextTask
                    ? `Next executable task is ${nextTask.task_id}.`
                    : 'No executable TODO or active task is visible in the queue.',
            counts.blocked > 0 ? 'Open the blocked task detail and run why-blocked or next-step diagnostics.' : null,
            counts,
            TASK_QUEUE_FILENAME
        ),
        counts,
        next_task_id: nextTask?.task_id ?? null
    };
}

function buildProjectMemorySignal(tab: ReportProjectMemoryTab): ReportSystemStateSignal {
    const initialized = booleanValue(valueRowValue(tab.status, 'memory-initialized'));
    const validated = booleanValue(valueRowValue(tab.status, 'memory-validated'));
    const missingFiles = tab.files.filter((file) => !file.exists);
    const status: ReportSystemStateHealth = missingFiles.length > 0
        ? 'error'
        : initialized && validated
            ? 'ok'
            : 'attention';
    return signal(
        'project-memory',
        'Project memory',
        status,
        missingFiles.length > 0
            ? `${missingFiles.length} project-memory file(s) are missing.`
            : initialized && validated
                ? 'Project memory is initialized and validated.'
                : 'Project memory is not fully initialized or validated.',
        missingFiles.length > 0
            ? 'Restore the missing memory files or rerun agent-init/project-memory bootstrap.'
            : initialized && validated
                ? null
                : 'Run agent-init to refresh project-memory checkpoints.',
        {
            initialized,
            validated,
            missing_files: missingFiles.map((file) => file.path)
        },
        tab.memory_directory_path
    );
}

function buildProtectedManifestSignal(repoRoot: string): ReportSystemState['protected_manifest'] {
    const evidence = evaluateProtectedControlPlaneManifest(repoRoot, null, true);
    const assessment = assessProtectedManifest({
        evidence,
        parityResult: { isSourceCheckout: evidence.manifest?.is_source_checkout === true },
        allowSourceCheckoutInfo: true
    });
    const status: ReportSystemStateHealth = assessment?.severity === 'fail'
        ? 'error'
        : assessment?.severity === 'warn'
            ? 'attention'
            : 'ok';
    return {
        ...signal(
            'protected-manifest',
            'Protected manifest',
            status,
            evidence.status === 'DRIFT'
                ? `Protected manifest drift detected for ${evidence.changed_files.length} file(s).`
                : `Protected manifest status is ${evidence.status}.`,
            assessment?.requires_refresh
                ? 'If the drift is operator-approved, run `garda repair protected-manifest --target-root "." --confirm` or use the guarded UI repair action.'
                : null,
            evidence.status,
            evidence.manifest_path
        ),
        assessment_code: assessment?.code ?? null,
        changed_files: evidence.changed_files
    };
}

export function buildSystemStateReport(options: {
    repoRoot: string;
    generatedAtUtc: string;
    tasks: ReportTaskListRow[];
    scanTimelines?: boolean;
    workflowTab: ReportWorkflowConfigTab;
    initTab: ReportInitSettingsTab;
    projectMemoryTab: ReportProjectMemoryTab;
}): ReportSystemState {
    const garda = buildGardaSignal(options.repoRoot);
    const uiActions = buildUiActionsSignal();
    const taskQueue = buildTaskQueueSignal(options.tasks);
    const workflow = buildWorkflowSignal(options.repoRoot, options.workflowTab);
    const scopeBudget = buildScopeBudgetSignal(options.repoRoot, options.workflowTab, taskQueue.next_task_id);
    const qualityBaseline = buildQualityBaselineSignal(options.workflowTab);
    const projectMemory = buildProjectMemorySignal(options.projectMemoryTab);
    const protectedManifest = buildProtectedManifestSignal(options.repoRoot);
    const runtime = buildRuntimeSignals(options.repoRoot, options.tasks, options.scanTimelines !== false);
    const configurationFiles = buildConfigFiles(options.initTab, options.workflowTab);
    const configSignals = configurationFiles
        .filter((entry) => entry.status !== 'present')
        .map((entry) => signal(
            `config-file-${entry.id}`,
            entry.label,
            entry.status === 'invalid' ? 'error' : 'attention',
            `${entry.path} is ${entry.status}.`,
            'Open the owning tab or run doctor to inspect the file.',
            entry.status,
            entry.path
        ));
    const signals = [
        garda,
        uiActions,
        taskQueue,
        workflow,
        scopeBudget,
        qualityBaseline,
        projectMemory,
        protectedManifest,
        ...runtime.artifact_signals,
        ...configSignals
    ];
    const overallStatus = worstStatus(signals.filter(isPrimaryHealthSignal));
    return {
        overall: {
            status: overallStatus,
            label: overallStatus === 'ok'
                ? 'OK'
                : overallStatus === 'error'
                    ? 'Error'
                    : overallStatus === 'attention'
                        ? 'Needs attention'
                        : 'Unknown',
            summary: overallStatus === 'ok'
                ? 'Core System State signals look healthy.'
                : 'One or more System State signals need attention.',
            generated_at_utc: options.generatedAtUtc
        },
        garda,
        ui_actions: uiActions,
        task_queue: taskQueue,
        workflow,
        scope_budget: scopeBudget,
        quality_baseline: qualityBaseline,
        project_memory: projectMemory,
        protected_manifest: protectedManifest,
        runtime,
        configuration_files: configurationFiles,
        signals
    };
}
