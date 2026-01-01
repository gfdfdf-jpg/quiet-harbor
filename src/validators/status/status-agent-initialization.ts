import * as fs from 'node:fs';
import * as path from 'node:path';
import { UNCONFIGURED_COMPILE_GATE_COMMAND, resolveAgentInitStateRelativePathForTarget } from '../../core/constants';
import { pathExists } from '../../core/filesystem';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { getActiveAgentEntrypointFiles } from '../../materialization/common';
import { doesAgentInitStateMatchAnswers, readAgentInitStateSafe } from '../../runtime/agent-init-state';
import {
    getBundlePath,
    getCanonicalEntrypoint,
    getCommandsRulePath,
    getMissingProjectCommands,
    readUtf8IfExists
} from '../workspace-layout';
import { readCompileGateCommandStatus } from './status-bundle-config';
import { readLiveVersionState, resolveInitAnswersState, resolveSourceOfTruth } from './status-init-answers';
import { formatPendingCheckpointDetail } from './status-rendering';
import type {
    AgentInitializationPendingCheckpoint,
    AgentInitializationPendingReason,
    AgentInitStateResult,
    InitAnswers,
    InitAnswersState,
    LiveVersionState
} from './status-types';

export interface AgentInitializationReadinessSnapshot {
    bundlePath: string;
    primaryInitializationComplete: boolean;
    agentInitializationPendingReason: AgentInitializationPendingReason;
    agentInitializationPendingReasons: AgentInitializationPendingCheckpoint[];
    missingProjectCommands: string[];
}

export interface InitializationState {
    bundlePath: string;
    bundlePresent: boolean;
    taskPath: string;
    livePresent: boolean;
    taskPresent: boolean;
    usagePresent: boolean;
    commandsRulePath: string;
    missingProjectCommands: string[];
    agentInitStateResult: AgentInitStateResult;
    initAnswersState: InitAnswersState;
    liveVersionState: LiveVersionState;
    sourceOfTruth: string | null;
    canonicalEntrypoint: string | null;
    primaryInitializationComplete: boolean;
}

/** Valid init answers make the live version file unnecessary unless the caller reports on that file itself. */
export function readInitializationState(
    resolvedTargetRoot: string,
    initAnswersPath: string | undefined,
    alwaysReadLiveVersion: boolean
): InitializationState {
    const bundlePath = getBundlePath(resolvedTargetRoot);
    const bundlePresent = pathExists(bundlePath) && fs.lstatSync(bundlePath).isDirectory();
    const livePath = path.join(bundlePath, 'live');
    const taskPath = path.join(resolvedTargetRoot, TASK_QUEUE_FILENAME);
    const usagePath = path.join(livePath, 'USAGE.md');
    const commandsRulePath = getCommandsRulePath(bundlePath);
    const commandsContent = readUtf8IfExists(commandsRulePath);
    const compileGateStatus = readCompileGateCommandStatus(bundlePath);
    const missingProjectCommands = getMissingProjectCommands(commandsContent || '');
    if (bundlePresent && !compileGateStatus.configured) {
        missingProjectCommands.push('compile_gate.command');
    }

    const agentInitStateResult: AgentInitStateResult = bundlePresent
        ? readAgentInitStateSafe(
            resolvedTargetRoot,
            resolveAgentInitStateRelativePathForTarget(resolvedTargetRoot)
        )
        : {
            statePath: path.join(bundlePath, 'runtime', 'agent-init-state.json'),
            state: null,
            error: null
        };
    const initAnswersState = resolveInitAnswersState(resolvedTargetRoot, initAnswersPath);
    const liveVersionState = alwaysReadLiveVersion || !initAnswersState.answers
        ? readLiveVersionState(livePath)
        : { payload: null, error: null };
    const sourceOfTruth = resolveSourceOfTruth(initAnswersState.answers, liveVersionState.payload);
    const canonicalEntrypoint = sourceOfTruth ? getCanonicalEntrypoint(sourceOfTruth) : null;
    const livePresent = pathExists(livePath) && fs.lstatSync(livePath).isDirectory();
    const taskPresent = pathExists(taskPath) && fs.lstatSync(taskPath).isFile();
    const usagePresent = pathExists(usagePath) && fs.lstatSync(usagePath).isFile();

    return {
        bundlePath,
        bundlePresent,
        taskPath,
        livePresent,
        taskPresent,
        usagePresent,
        commandsRulePath,
        missingProjectCommands,
        agentInitStateResult,
        initAnswersState,
        liveVersionState,
        sourceOfTruth,
        canonicalEntrypoint,
        primaryInitializationComplete: bundlePresent
            && initAnswersState.present
            && !initAnswersState.error
            && livePresent
            && taskPresent
            && usagePresent
    };
}

function resolveCurrentActiveAgentFiles(
    answers: InitAnswers | null,
    canonicalEntrypoint: string | null,
    sourceOfTruth: string | null
): string[] {
    if (answers?.ActiveAgentFiles) {
        return Array.isArray(answers.ActiveAgentFiles)
            ? answers.ActiveAgentFiles.slice()
            : String(answers.ActiveAgentFiles)
                .split(/[;,]/g)
                .map((item) => item.trim())
                .filter(Boolean);
    }
    // Same default as install: Claude activates CLAUDE.md together with the AGENTS.md it imports.
    return canonicalEntrypoint && sourceOfTruth ? getActiveAgentEntrypointFiles(null, sourceOfTruth) : [];
}

function resolveAgentInitializationPendingReasons(
    primaryInitializationComplete: boolean,
    agentInitStateResult: AgentInitStateResult,
    answers: InitAnswers | null,
    sourceOfTruth: string | null,
    currentActiveAgentFiles: string[],
    missingProjectCommands: string[]
): AgentInitializationPendingCheckpoint[] {
    if (!primaryInitializationComplete) {
        return [];
    }
    if (agentInitStateResult.error) {
        return ['AGENT_STATE_INVALID'];
    }
    if (!agentInitStateResult.state) {
        return ['AGENT_HANDOFF_REQUIRED'];
    }
    if (!doesAgentInitStateMatchAnswers(agentInitStateResult.state, {
        AssistantLanguage: answers && answers.AssistantLanguage,
        SourceOfTruth: sourceOfTruth,
        ActiveAgentFiles: currentActiveAgentFiles
    })) {
        return ['AGENT_STATE_STALE'];
    }
    const pendingReasons: AgentInitializationPendingCheckpoint[] = [];
    if (
        !agentInitStateResult.state.ProjectMemoryInitialized
        || !agentInitStateResult.state.ProjectMemoryValidated
    ) {
        pendingReasons.push('PROJECT_MEMORY_PENDING');
    }
    if (!agentInitStateResult.state.AssistantLanguageConfirmed) {
        pendingReasons.push('LANGUAGE_CONFIRMATION_PENDING');
    }
    if (!agentInitStateResult.state.ActiveAgentFilesConfirmed) {
        pendingReasons.push('ACTIVE_AGENT_FILES_PENDING');
    }
    if (!agentInitStateResult.state.ProjectRulesUpdated) {
        pendingReasons.push('PROJECT_RULES_PENDING');
    }
    if (!agentInitStateResult.state.SkillsPromptCompleted) {
        pendingReasons.push('SKILLS_PROMPT_PENDING');
    }
    if (!agentInitStateResult.state.OrdinaryDocPathsConfirmed) {
        pendingReasons.push('ORDINARY_DOC_PATHS_PENDING');
    }
    if (missingProjectCommands.length > 0) {
        pendingReasons.push('PROJECT_COMMANDS_PENDING');
    }
    if (!agentInitStateResult.state.VerificationPassed || !agentInitStateResult.state.ManifestValidationPassed) {
        pendingReasons.push('VALIDATION_PENDING');
    }
    return pendingReasons;
}

export function resolveAgentInitializationProgress(state: InitializationState): {
    activeAgentFiles: string[];
    pendingReasons: AgentInitializationPendingCheckpoint[];
} {
    const { sourceOfTruth, initAnswersState: { answers } } = state;
    const activeAgentFiles = resolveCurrentActiveAgentFiles(answers, state.canonicalEntrypoint, sourceOfTruth);
    return {
        activeAgentFiles,
        pendingReasons: resolveAgentInitializationPendingReasons(
            state.primaryInitializationComplete,
            state.agentInitStateResult,
            answers,
            sourceOfTruth,
            activeAgentFiles,
            state.missingProjectCommands
        )
    };
}

export function getAgentInitializationReadinessSnapshot(
    targetRoot: string,
    initAnswersPath?: string
): AgentInitializationReadinessSnapshot {
    const state = readInitializationState(path.resolve(targetRoot), initAnswersPath, false);
    const { pendingReasons } = resolveAgentInitializationProgress(state);

    return {
        bundlePath: state.bundlePath,
        primaryInitializationComplete: state.primaryInitializationComplete,
        agentInitializationPendingReason: pendingReasons[0] || null,
        agentInitializationPendingReasons: pendingReasons,
        missingProjectCommands: state.missingProjectCommands
    };
}

/** Source-only gate invocations have no installed workspace to initialize. */
export function readTaskEntryInitializationRefusal(repoRoot: string): string | null {
    const bundle = getBundlePath(repoRoot);
    if (!pathExists(path.join(bundle, 'live', 'USAGE.md'))
        && !pathExists(path.join(bundle, 'AGENT_INIT_PROMPT.md'))
        && !pathExists(path.join(bundle, 'runtime', 'agent-init-state.json'))
        && !pathExists(path.join(bundle, 'bin', 'garda.js'))) return null;
    const readiness = getAgentInitializationReadinessSnapshot(repoRoot);
    if (!readiness.primaryInitializationComplete) {
        return 'Primary initialization incomplete. Run Garda setup before starting a new task. If you used a custom answers path, reuse it with setup --init-answers-path and --preserve-agent-state to populate the default runtime answers.';
    }
    // Compile gate accepts a task-local declaration while the shared command is explicitly unconfigured.
    const missingProjectCommands = readCompileGateCommandStatus(bundle).command === UNCONFIGURED_COMPILE_GATE_COMMAND
        ? readiness.missingProjectCommands.filter(command => command !== 'compile_gate.command')
        : readiness.missingProjectCommands;
    const pendingReasons = readiness.agentInitializationPendingReasons.filter(reason => (
        reason !== 'PROJECT_COMMANDS_PENDING' || missingProjectCommands.length > 0
    ));
    if (!pendingReasons.length) return null;
    if (readiness.agentInitializationPendingReason === 'PROJECT_MEMORY_PENDING'
        || readiness.agentInitializationPendingReason === 'AGENT_HANDOFF_REQUIRED') {
        return 'Agent initialization incomplete. Follow ' + path.basename(bundle) + '/AGENT_INIT_PROMPT.md. '
            + 'Inspect the repository and refresh project memory first. Validate memory before proposing settings or investigating the queued task.';
    }
    const pending = pendingReasons.map(reason => formatPendingCheckpointDetail(reason, { missingProjectCommands }));
    return 'Agent initialization incomplete. Follow ' + path.basename(bundle) + '/AGENT_INIT_PROMPT.md and finish agent-init. '
        + pending.join(' ');
}
