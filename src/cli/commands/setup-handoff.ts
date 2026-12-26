import * as path from 'node:path';
import { quoteCommandValue } from '../../core/command-quoting';
import {
    buildActiveProfileGuidance,
    buildFullSuiteDisabledGuidance,
    buildNextStepNavigatorGuidance,
    RECOMMENDED_UI_ACTIONS_COMMAND,
    buildTaskStartNavigatorPrompt
} from '../../core/onboarding-contract';
import { getNodeBundleCliCommand } from '../../materialization/command-constants';
import { readActiveProfileHint } from '../../validators/task-command';
import { buildAgentReportBlock, getAgentReportMessages } from './cli-format-output';
import { cyan, dim, getAgentInitPromptPath, green, type StatusSnapshot, yellow } from './cli-helpers';

export function printSetupHandoff(snapshot: StatusSnapshot): void {
    console.log(buildSetupHandoffText(snapshot));
}

function formatSetupHandoffHeading(title: string): string {
    return cyan(title);
}

function formatSetupHandoffLabel(label: string): string {
    return dim(label);
}

export function buildSetupHandoffText(snapshot: StatusSnapshot): string {
    const initPromptPath = getAgentInitPromptPath(snapshot.bundlePath);
    const activeProfileHint = readActiveProfileHint(snapshot.bundlePath);
    const reportMessages = getAgentReportMessages();
    const activeProfileSummary = activeProfileHint.activeProfile || null;
    const reviewModeSummary = reportMessages.summaries.mandatoryOrchestratorGates;
    const optionalSkillsSummary = reportMessages.summaries.askDuringAgentInit;
    const deployedCliCommand = getNodeBundleCliCommand();
    const activeProfileLine = buildActiveProfileGuidance(activeProfileHint.activeProfile, deployedCliCommand);
    const firstTaskPrompt = buildTaskStartNavigatorPrompt();
    const lines = [
        buildAgentReportBlock({
            context: 'setup_handoff',
            assistantLanguage: snapshot.assistantLanguage,
            assistantLanguageConfirmed: snapshot.assistantLanguageConfirmed,
            profileSummary: activeProfileSummary,
            reviewModeSummary,
            optionalSkillsSummary,
            mandatoryFullSuiteEnabled: snapshot.mandatoryFullSuiteEnabled,
            nextCommand: `Give your agent "${initPromptPath}"`,
            nextTaskPrompt: firstTaskPrompt,
            latestUpdateNotice: snapshot.latestUpdateNotice
        }),
        ''
    ];
    lines.push('');
    lines.push(formatSetupHandoffHeading('Agent Initialization'));
    lines.push(`  ${green('Primary setup is complete.')}`);
    lines.push(`  ${yellow('Next stage: launch your agent and give it the init prompt.')}`);
    if (snapshot.activeAgentFiles) {
        lines.push(`  ${formatSetupHandoffLabel('Active agent files:')} ${snapshot.activeAgentFiles}`);
    }
    lines.push(`  ${formatSetupHandoffLabel('Give your agent:')} "${initPromptPath}"`);
    lines.push(`  ${formatSetupHandoffLabel('Agent-init checks:')} validate language; update live project rules; ask about specialist skills; run the code-level agent-init gate.`);
    lines.push('');
    lines.push(formatSetupHandoffHeading('First Task Command'));
    lines.push(`  ${yellow('After agent-init passes, pick a task row from TASK.md and tell the agent:')}`);
    lines.push(`  ${firstTaskPrompt}`);
    lines.push(`  ${buildNextStepNavigatorGuidance(deployedCliCommand)}`);
    lines.push('');
    lines.push(formatSetupHandoffHeading('Active Profile'));
    lines.push(`  ${activeProfileLine}`);
    if (snapshot.mandatoryFullSuiteEnabled === false) {
        lines.push(`  ${buildFullSuiteDisabledGuidance(deployedCliCommand)}`);
    }
    lines.push('');
    lines.push(formatSetupHandoffHeading('Workspace UI'));
    lines.push(`  ${formatSetupHandoffLabel('RecommendedUiCommand:')} ${RECOMMENDED_UI_ACTIONS_COMMAND}`);
    lines.push('  After agent-init passes, run this to inspect workspace state and guarded allow-listed settings; mutating actions still require explicit confirmation.');
    lines.push(`RecommendedNextCommand: Give your agent "${initPromptPath}" and complete the agent-init flow, then run ${deployedCliCommand} agent-init --target-root ${quoteCommandValue(path.dirname(snapshot.bundlePath))}`);
    return lines.join('\n');
}
