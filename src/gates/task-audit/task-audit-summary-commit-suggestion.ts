import { countNextStepWork, countNextStepArrayCopy } from '../../core/next-step-measurement';
import { getNodeGateCommandPrefix } from '../../materialization/command-constants';
import { toPosix } from '../shared/helpers';
import { quoteCommandValue } from '../../core/command-quoting';
import type { TaskQueueMetadata } from './task-audit-summary-collectors';

/** Only the author of the change can name it: the task title often describes something else. */
const COMMIT_SUBJECT_PLACEHOLDER = '<describe the actual change in plain words, without task numbers>';

function normalizeCommitToken(value: string): string {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function inferCommitScope(changedFiles: string[], taskMetadata: TaskQueueMetadata | null): string {
    const scopeMatchers: Array<{ scope: string; patterns: RegExp[] }> = [
        {
            scope: 'orchestration',
            patterns: [
                /^src\/gates\//,
                /^src\/cli\/commands\/gate-/,
                /^template\/docs\/agent-rules\//,
                /^tests\/node\/gates\/task-audit-summary\.test\.ts$/,
                /^tests\/node\/validators\/verify\.test\.ts$/
            ]
        },
        { scope: 'runtime', patterns: [/^src\/gate-runtime\//] },
        { scope: 'validators', patterns: [/^src\/validators\//] },
        { scope: 'materialization', patterns: [/^src\/materialization\//] },
        { scope: 'setup', patterns: [/^src\/cli\/commands\/setup\.ts$/, /^src\/lifecycle\/setup/i] },
        { scope: 'update', patterns: [/^src\/lifecycle\/update\.ts$/, /^src\/lifecycle\/check-update/i] }
    ];
    const scopeScores = new Map<string, number>();
    const normalizedChangedFiles = [...new Set(changedFiles.map((changedFile) => toPosix(String(changedFile || ''))))]
        .sort((left, right) => left.localeCompare(right));
    for (const normalizedPath of normalizedChangedFiles) {
        for (const matcher of scopeMatchers) {
            if (matcher.patterns.some((pattern) => pattern.test(normalizedPath))) {
                scopeScores.set(matcher.scope, (scopeScores.get(matcher.scope) || 0) + 1);
            }
        }
    }

    let bestScope: string | null = null;
    let bestScore = -1;
    for (const [scope, score] of countNextStepArrayCopy('visit:task-audit-summary-commit-suggestion:copy:85', [...scopeScores.entries()]).sort((left, right) => (countNextStepWork('visit:task-audit-summary-commit-suggestion:event:85'), left[0].localeCompare(right[0])))) {
        countNextStepWork('visit:task-audit-summary-commit-suggestion:event:85');
        if (score > bestScore || (score === bestScore && bestScope != null && scope.localeCompare(bestScope) < 0)) {
            bestScope = scope;
            bestScore = score;
        }
    }
    if (bestScope) {
        return bestScope;
    }

    const rawArea = String(taskMetadata?.area || '').trim();
    const [areaPrefix = ''] = rawArea.split('/');
    const normalizedAreaPrefix = normalizeCommitToken(areaPrefix);
    if (normalizedAreaPrefix && !['ux', 'reliability', 'performance', 'security', 'docs', 'feature', 'feat'].includes(normalizedAreaPrefix)) {
        return normalizedAreaPrefix;
    }

    return 'orchestration';
}

/**
 * The staging step a worktree-scope commit needs: exactly the task's own committable files. The commit gate
 * accepts only staged files inside the authenticated task scope, so nothing else is named here.
 */
export function buildCommitStagingCommand(files: readonly string[]): string | null {
    const unique = [...new Set(files.map((file) => toPosix(String(file || '').trim())).filter(Boolean))]
        .sort((left, right) => left.localeCompare(right));
    const paths = unique.map(file => quoteCommandValue(/[*?\[]|^:/u.test(file) ? ':(literal)' + file : file));
    return paths.length ? `git add -- ${paths.join(' ')}` : null;
}

export function buildCommitCommandSuggestion(
    changedFiles: string[],
    taskMetadata: TaskQueueMetadata | null,
    commitGuardEnabled: boolean,
    localCommit?: { taskId: string; requireOperatorConfirmation?: boolean },
    gatePrefix: string = getNodeGateCommandPrefix()
): { template: string; suggestion: string } {
    const nativePrefix = localCommit
        ? `${gatePrefix} human-commit --task-id "${localCommit.taskId}"`
        : `${gatePrefix} human-commit --operator-confirmed yes`;
    const permissionPrefix = localCommit?.requireOperatorConfirmation
        ? nativePrefix + ' --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of the answer>"'
        : nativePrefix;
    const template = localCommit || commitGuardEnabled
        ? `${permissionPrefix} --message "<type>(<scope>): <summary>"`
        : 'git commit -m "<type>(<scope>): <summary>"';
    const message = `<type>(${inferCommitScope(changedFiles, taskMetadata)}): ${COMMIT_SUBJECT_PLACEHOLDER}`;
    return {
        template,
        suggestion: localCommit || commitGuardEnabled
            ? `${permissionPrefix} --message "${message}"`
            : `git commit -m "${message}"`
    };
}
