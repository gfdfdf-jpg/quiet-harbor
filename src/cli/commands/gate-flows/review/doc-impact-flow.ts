import * as fs from 'node:fs';
import * as path from 'node:path';

import { appendMandatoryTaskEvent } from '../../../../gate-runtime/task-events';
import { assessDocImpact } from '../../../../gates/doc-impact/doc-impact';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import {
    normalizeOptionalPath,
    removeArtifactIfExists,
    resolveDefaultMetricsPath,
    resolveDefaultReviewsPath,
    resolvePathForWrite,
    writeJsonArtifact
} from '../../../gate-cli/gates-artifacts';
import {
    expandValueList,
    parseBooleanOption
} from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import {
    appendMetricsIfEnabled,
    getErrorMessage,
    resolveOrchestratorRoot
} from '../compile/gate-flow-helpers';

export interface DocImpactGateCommandOptions {
    repoRoot?: string;
    preflightPath?: string;
    docsUpdated?: unknown;
    taskId?: unknown;
    decision?: string;
    behaviorChanged?: unknown;
    changelogUpdated?: unknown;
    internalChangelogUpdated?: unknown;
    projectMemoryUpdated?: unknown;
    projectMemoryUpdateNotNeeded?: unknown;
    sensitiveScopeReviewed?: unknown;
    sensitiveReviewed?: unknown;
    rationale?: unknown;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

/** Why the preflight cannot be read as a JSON object, or null when it can. Assessment itself judges its content. */
function readUnreadableDocImpactPreflight(preflightPath: string): string | null {
    let text: string;
    try { text = fs.readFileSync(preflightPath, 'utf8'); } catch { return 'missing or unreadable'; }
    try {
        const parsed: unknown = JSON.parse(text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? null : 'not a JSON object (corrupt)';
    } catch {
        return 'corrupt (invalid JSON)';
    }
}

export function runDocImpactGateCommand(options: DocImpactGateCommandOptions): { outputLines: string[]; exitCode: number } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const resolvedPreflightPath = requireResolvedPath(
        gateHelpers.resolvePathInsideRepo(String(options.preflightPath || '').trim(), repoRoot),
        'PreflightPath'
    );
    const unreadablePreflight = readUnreadableDocImpactPreflight(resolvedPreflightPath);
    if (unreadablePreflight) {
        // Lost or corrupt preflight evidence is never rebuilt here; next-step names its one recovery.
        const taskText = String(options.taskId || '').trim();
        return {
            exitCode: EXIT_GATE_FAILURE,
            outputLines: [
                'DOC_IMPACT_GATE_REFUSED',
                ...(taskText ? [`TaskId: ${taskText}`] : []),
                `PreflightPath: ${gateHelpers.normalizePath(resolvedPreflightPath)}`,
                `Reason: Preflight artifact is ${unreadablePreflight}. Nothing was recorded and the preflight was not rebuilt.`,
                `Recovery: run next-step${taskText ? ` for task '${taskText}'` : ''} and follow the recovery it names for this preflight.`
            ]
        };
    }
    const docsUpdated = expandValueList(options.docsUpdated, { splitDelimiters: false });
    const docImpactOptions = {
        preflightPath: resolvedPreflightPath,
        taskId: String(options.taskId || ''),
        decision: options.decision || 'NO_DOC_UPDATES',
        behaviorChanged: parseBooleanOption(options.behaviorChanged, false),
        changelogUpdated: parseBooleanOption(options.changelogUpdated, false),
        internalChangelogUpdated: parseBooleanOption(options.internalChangelogUpdated, false),
        projectMemoryUpdated: parseBooleanOption(options.projectMemoryUpdated, false),
        projectMemoryUpdateNotNeeded: parseBooleanOption(options.projectMemoryUpdateNotNeeded, false),
        sensitiveReviewed: parseBooleanOption(options.sensitiveScopeReviewed != null ? options.sensitiveScopeReviewed : options.sensitiveReviewed, false),
        docsUpdated,
        rationale: String(options.rationale || ''),
        repoRoot
    };
    const artifact = assessDocImpact(docImpactOptions);

    const resolvedTaskId = artifact.task_id || null;
    const artifactPath = options.artifactPath
        ? requireResolvedPath(resolvePathForWrite(options.artifactPath, repoRoot), 'ArtifactPath')
        : (resolvedTaskId ? resolveDefaultReviewsPath(repoRoot, `${resolvedTaskId}-doc-impact.json`) : null);
    if (artifactPath) {
        writeJsonArtifact(artifactPath, artifact);
    }

    const metricsPath = options.metricsPath
        ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    appendMetricsIfEnabled(repoRoot, metricsPath, {
        timestamp_utc: new Date().toISOString(),
        event_type: 'doc_impact_gate_check',
        status: artifact.status,
        task_id: resolvedTaskId,
        artifact_path: normalizeOptionalPath(artifactPath),
        artifact
    }, parseBooleanOption(options.emitMetrics, true));

    if (resolvedTaskId) {
        try {
            appendMandatoryTaskEvent(
                orchestratorRoot,
                resolvedTaskId,
                artifact.violations.length > 0 ? 'DOC_IMPACT_ASSESSMENT_FAILED' : 'DOC_IMPACT_ASSESSED',
                artifact.outcome,
                artifact.violations.length > 0 ? 'Doc impact gate failed.' : 'Doc impact gate passed.',
                artifact
            );
        } catch (error: unknown) {
            removeArtifactIfExists(artifactPath);
            throw new Error(
                `doc-impact-gate failed because mandatory lifecycle event '${artifact.violations.length > 0 ? 'DOC_IMPACT_ASSESSMENT_FAILED' : 'DOC_IMPACT_ASSESSED'}' could not be appended. ${getErrorMessage(error)}`
            );
        }
    }

    if (artifact.violations.length > 0) {
        return {
            outputLines: [
                'DOC_IMPACT_GATE_FAILED',
                'Violations:',
                ...artifact.violations.map(function (item: string) { return `- ${item}`; })
            ],
            exitCode: EXIT_GATE_FAILURE
        };
    }

    const outputLines = ['DOC_IMPACT_GATE_PASSED'];
    if (artifactPath) {
        outputLines.push(`DocImpactArtifactPath: ${gateHelpers.normalizePath(artifactPath)}`);
    }
    return { outputLines, exitCode: 0 };
}
