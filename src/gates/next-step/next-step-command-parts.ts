import * as path from 'node:path';

import {
    normalizePath,
    resolvePathInsideRepo
} from '../shared/helpers';
import {
    buildBundleRelativePath as buildCoreBundleRelativePath,
    resolveBundleNameForTarget
} from '../../core/constants';
import { quoteCommandValue as quoteShellCommandValue } from '../../core/command-quoting';
import type { NextStepCommand } from './';
import type {
    NextStepProjectMemorySummary
} from './next-step-doc-closeout-readiness';
import {
    canRenderProjectMemoryCommand,
    PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE
} from '../project-memory-impact/project-memory-impact-next-step';

export function formatInlineText(value: string): string {
    return value.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim();
}

export function buildCommand(label: string, command: string): NextStepCommand {
    return { label, command };
}

export function formatExecutionProviderHint(): string {
    return 'Pass your own execution provider at entry and replace the --provider placeholder with your own client name';
}

export function buildNavigatorCommand(cliPrefix: string, taskId: string): string {
    return `${cliPrefix} next-step "${taskId}" --repo-root "."`;
}

export function buildProjectMemoryImpactCommand(
    cliPrefix: string,
    taskId: string,
    preflightCommandPath: string,
    projectMemory: NextStepProjectMemorySummary
): string {
    if (!canRenderProjectMemoryCommand(cliPrefix, [
        taskId, preflightCommandPath, projectMemory.mode, ...projectMemory.affected_memory_files,
        ...projectMemory.command_updated_memory_files, ...projectMemory.command_skipped_memory_files
    ])) return '';
    const parts = [
        `${cliPrefix} gate project-memory-impact`,
        `--task-id ${quoteCommandValue(taskId)}`,
        `--mode ${quoteCommandValue(projectMemory.mode)}`,
        `--preflight-path ${quoteCommandValue(preflightCommandPath)}`
    ];
    if (
        projectMemory.update_needed === true
        && (projectMemory.mode === 'update' || projectMemory.mode === 'strict')
        && projectMemory.affected_memory_files.length > 0
        && !projectMemory.command_update_inference_error
    ) {
        parts.push('--confirm-updated');
        const updatedMemoryFiles = projectMemory.command_updated_memory_files;
        const updatedMemoryFileSet = new Set(updatedMemoryFiles);
        const skippedMemoryFiles = projectMemory.command_skipped_memory_files.length > 0
            ? projectMemory.command_skipped_memory_files
            : projectMemory.affected_memory_files.filter((candidate) => !updatedMemoryFileSet.has(candidate));
        for (const file of updatedMemoryFiles) {
            parts.push(`--updated-memory-file ${quoteCommandValue(file)}`);
        }
        for (const file of skippedMemoryFiles) {
            parts.push(`--skipped-memory-file ${quoteCommandValue(file)}`);
        }
        if (skippedMemoryFiles.length > 0) {
            parts.push(`--skip-unchanged-candidates-rationale ${quoteCommandValue(PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE)}`);
        }
    }
    parts.push('--repo-root "."');
    return parts.join(' ');
}

export function quoteCommandValue(value: string): string {
    return quoteShellCommandValue(value);
}

/** Navigation has already validated both roots. Keep the preview on those paths without probing the disk again. */
export function taskResetRootArguments({ repoRoot, eventsRoot, reviewsRoot }: {
    repoRoot: string; eventsRoot: string; reviewsRoot: string;
}): string {
    const display = (root: string) => quoteCommandValue(normalizePath(path.relative(repoRoot, root)) || '.');
    return `--events-root ${display(eventsRoot)} --reviews-root ${display(reviewsRoot)} --repo-root "."`;
}

export function buildGatePathCommandParts(paths: Partial<Record<
    'preflight_path' | 'output_path' | 'task_mode_path' | 'rule_pack_path' | 'artifact_path', string | null
>>): string[] {
    return Object.entries(paths).flatMap(([name, value]) =>
        value ? [`--${name.replace(/_/gu, '-')} ${quoteCommandValue(value)}`] : []);
}

export function buildBundleRelativePath(repoRoot: string, relativePath: string): string {
    return normalizePath(buildCoreBundleRelativePath(relativePath, resolveBundleNameForTarget(repoRoot)));
}

export function toRepoDisplayPath(repoRoot: string, filePath: string): string {
    const resolved = resolvePathInsideRepo(filePath, repoRoot, { allowMissing: true });
    if (!resolved) {
        return normalizePath(filePath);
    }
    return normalizePath(path.relative(repoRoot, resolved));
}

export function formatNextStepInlineValue(value: string): string {
    return JSON.stringify(value);
}

export function formatNextStepInlineList(values: string[]): string {
    return values.length > 0
        ? values.map((value) => formatNextStepInlineValue(value)).join(',')
        : 'none';
}
