import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendMandatoryTaskEvent } from '../../../../gate-runtime/task-events';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import { getBundleCliCommand, getSourceCliCommand, resolveBundleNameForTarget } from '../../../../core/constants';
import { PROJECT_MEMORY_MAP_WRITE_CONTRACT } from '../../../../core/project-memory';
import {
    canRenderProjectMemoryCommand,
    PROJECT_MEMORY_MANUAL_COMMAND_GUIDANCE,
    PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE,
    PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE
} from '../../../../gates/project-memory-impact/project-memory-impact-next-step';
import {
    PROJECT_MEMORY_IMPACT_ASSESSED_EVENT,
    PROJECT_MEMORY_IMPACT_BLOCKED_EVENT,
    assessProjectMemoryImpact
} from '../../../../gates/project-memory-impact/project-memory-impact';
import type { ProjectMemoryMaintenanceMode } from '../../../../core/workflow-config';
import { isOrchestratorSourceCheckout, normalizePath } from '../../../../gates/shared/helpers';
import { writeJsonArtifact } from '../../../gate-cli/gates-artifacts';
import { expandValueList, parseBooleanOption } from '../../../gate-cli/gates-parser';
import { getErrorMessage, resolveOrchestratorRoot } from '../compile/gate-flow-helpers';

export interface ProjectMemoryImpactCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    preflightPath?: string;
    changedFiles?: unknown;
    confirmUpdated?: unknown;
    updatedMemoryFiles?: unknown;
    skippedMemoryFiles?: unknown;
    skipUnchangedCandidatesRationale?: string;
    mode?: string;
    artifactPath?: string;
    updateArtifactPath?: string;
}

function quoteCliValue(value: string): string {
    return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatInlineDiagnostic(value: string): string {
    return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
}

function toRepoDisplayPath(repoRoot: string, filePath: string): string {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const resolvedPath = path.resolve(filePath);
    const relative = path.relative(resolvedRepoRoot, resolvedPath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        return normalizePath(relative);
    }
    return normalizePath(resolvedPath);
}

function buildProjectMemoryRemediationCommand(
    repoRoot: string,
    artifact: ReturnType<typeof assessProjectMemoryImpact>['artifact']
): string | null {
    if (artifact.status !== 'BLOCKED' || artifact.affected_memory_files.length === 0) {
        return null;
    }
    const cliPrefix = isOrchestratorSourceCheckout(repoRoot)
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleNameForTarget(repoRoot));
    if (artifact.mode !== 'update' && artifact.mode !== 'strict') return null;
    const inputs: Array<[string, string]> = [['--task-id', artifact.task_id], ['--mode', artifact.mode]];
    if (artifact.changed_files_source === 'preflight' && artifact.preflight_path) {
        inputs.push(['--preflight-path', toRepoDisplayPath(repoRoot, artifact.preflight_path)]);
    } else if (artifact.changed_files.length > 0) {
        for (const changedFile of artifact.changed_files) inputs.push(['--changed-file', changedFile]);
    } else if (artifact.preflight_path) {
        inputs.push(['--preflight-path', toRepoDisplayPath(repoRoot, artifact.preflight_path)]);
    }
    if (!canRenderProjectMemoryCommand(cliPrefix, [...inputs.map(([, value]) => value), ...artifact.affected_memory_files])) return null;
    const parts = [`${cliPrefix} gate project-memory-impact`,
        ...inputs.map(([flag, value]) => `${flag} ${quoteCliValue(value)}`)];
    // A blocked receipt is diagnostic, not a trusted source of command arguments.
    parts.push('--confirm-updated');
    for (const file of artifact.affected_memory_files) {
        parts.push(`--skipped-memory-file ${quoteCliValue(file)}`);
    }
    parts.push(`--skip-unchanged-candidates-rationale ${quoteCliValue(PROJECT_MEMORY_SKIP_RATIONALE_TEMPLATE)}`);
    parts.push('--repo-root "."');
    return parts.join(' ');
}

function formatProjectMemoryImpactOutput(input: {
    repoRoot: string;
    artifact: ReturnType<typeof assessProjectMemoryImpact>['artifact'];
    artifactPath: string;
    updateArtifactPath: string;
}): string[] {
    const artifact = input.artifact;
    const lines = [
        'GARDA_PROJECT_MEMORY_IMPACT',
        `Task: ${artifact.task_id}`,
        `Mode: ${artifact.mode}`,
        `Status: ${artifact.status}`,
        `UpdateNeeded: ${artifact.update_needed}`,
        `WritesAllowed: ${artifact.writes_allowed} (gate only: never edits project-memory files; not an agent permission verdict)`,
        `Artifact: ${normalizePath(input.artifactPath)}`
    ];

    if (artifact.affected_memory_files.length > 0) {
        lines.push('AffectedMemoryFiles:');
        for (const file of artifact.affected_memory_files) {
            lines.push(`  - ${file}`);
        }
        lines.push(`MemoryWriteContract: ${PROJECT_MEMORY_MAP_WRITE_CONTRACT}`);
        lines.push(`MemoryWriteAuthority: ${PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE}`);
    }
    if (artifact.reasons.length > 0) {
        lines.push('Reasons:');
        for (const reason of artifact.reasons) {
            lines.push(`  - ${formatInlineDiagnostic(reason.changed_file)}: ${formatInlineDiagnostic(reason.reason)}`);
        }
    }
    if (artifact.update_evidence.status !== 'NOT_REQUIRED') {
        lines.push(`UpdateEvidenceStatus: ${artifact.update_evidence.status}`);
        lines.push(`UpdateEvidence: ${normalizePath(input.updateArtifactPath)}`);
        const skippedCandidates = artifact.update_evidence.skipped_memory_files
            .filter(file => artifact.affected_memory_files.includes(file));
        if (skippedCandidates.length > 0) {
            lines.push('SkippedCandidateMemoryFiles:');
            for (const file of skippedCandidates) {
                lines.push(`  - ${formatInlineDiagnostic(file)}`);
            }
        }
    }
    if (artifact.violations.length > 0) {
        lines.push('Violations:');
        for (const violation of artifact.violations) {
            lines.push(`- ${formatInlineDiagnostic(violation)}`);
        }
    }
    const remediationCommand = buildProjectMemoryRemediationCommand(input.repoRoot, artifact);
    if (remediationCommand) {
        lines.push('RemediationTemplate: verify every candidate before use. List actual edits with --updated-memory-file; keep only verified skips and replace the placeholder with concrete reasons.');
        lines.push(`RemediationCommand: ${remediationCommand}`);
    } else if (artifact.status === 'BLOCKED' && (artifact.mode === 'update' || artifact.mode === 'strict')
        && artifact.affected_memory_files.length > 0) {
        lines.push(`RemediationTemplate: ${PROJECT_MEMORY_MANUAL_COMMAND_GUIDANCE}`);
    }
    lines.push(`Next: ${artifact.next_step}`);
    return lines;
}

export function runProjectMemoryImpactCommand(
    options: ProjectMemoryImpactCommandOptions
): { outputLines: string[]; exitCode: number } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const taskId = String(options.taskId || '').trim();
    const modeOverride = options.mode
        ? String(options.mode) as ProjectMemoryMaintenanceMode
        : null;
    const changedFiles = options.changedFiles === undefined
        ? undefined
        : expandValueList(options.changedFiles, { splitDelimiters: false });
    const result = assessProjectMemoryImpact({
        repoRoot,
        taskId,
        preflightPath: options.preflightPath,
        changedFiles,
        confirmUpdated: parseBooleanOption(options.confirmUpdated, false),
        updatedMemoryFiles: expandValueList(options.updatedMemoryFiles, { splitDelimiters: false }),
        skippedMemoryFiles: expandValueList(options.skippedMemoryFiles, { splitDelimiters: false }),
        skipUnchangedCandidatesRationale: options.skipUnchangedCandidatesRationale || null,
        modeOverride,
        artifactPath: options.artifactPath || null,
        updateArtifactPath: options.updateArtifactPath || null
    });

    fs.mkdirSync(path.dirname(result.artifactPath), { recursive: true });
    writeJsonArtifact(result.artifactPath, result.artifact);
    if (result.updateEvidenceToWrite) {
        fs.mkdirSync(path.dirname(result.updateArtifactPath), { recursive: true });
        writeJsonArtifact(result.updateArtifactPath, result.updateEvidenceToWrite);
    }

    try {
        appendMandatoryTaskEvent(
            resolveOrchestratorRoot(repoRoot),
            result.artifact.task_id,
            result.artifact.status === 'BLOCKED' ? PROJECT_MEMORY_IMPACT_BLOCKED_EVENT : PROJECT_MEMORY_IMPACT_ASSESSED_EVENT,
            result.artifact.outcome,
            result.artifact.status === 'BLOCKED'
                ? 'Project memory impact gate blocked completion.'
                : 'Project memory impact gate assessed memory impact.',
            result.artifact
        );
    } catch (error: unknown) {
        throw new Error(`project-memory-impact failed because lifecycle event could not be appended. ${getErrorMessage(error)}`);
    }

    return {
        outputLines: formatProjectMemoryImpactOutput({
            repoRoot,
            artifact: result.artifact,
            artifactPath: result.artifactPath,
            updateArtifactPath: result.updateArtifactPath
        }),
        exitCode: result.artifact.status === 'BLOCKED' ? EXIT_GATE_FAILURE : 0
    };
}
