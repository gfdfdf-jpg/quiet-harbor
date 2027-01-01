import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathExists, readTextFile } from '../../core/filesystem';
import { readLatestScopeBudgetStatus } from '../../core/scope-budget-status';
import { collectTimelineSummaryForStatus } from '../../gate-runtime/timeline-summary';
import { evaluateProtectedControlPlaneManifest } from '../../gates/shared/helpers';
import { buildToxinStatusSummary, collectToxinSnapshot } from '../../runtime/toxin-metrics';
import { scanProviderCompliance } from '../provider-compliance';
import type { StatusSnapshot, TimelineSummary } from './status-types';

export function readProviderComplianceResult(
    targetRoot: string,
    bundlePresent: boolean,
    currentActiveAgentFiles: string[],
    activeTaskId?: string
): StatusSnapshot['providerComplianceResult'] {
    if (!bundlePresent || currentActiveAgentFiles.length === 0) {
        return null;
    }

    try {
        return scanProviderCompliance(targetRoot, currentActiveAgentFiles, activeTaskId
            ? { handshakeArtifactTaskId: activeTaskId }
            : undefined);
    } catch {
        return null;
    }
}

export function readProtectedManifestEvidence(
    targetRoot: string,
    bundlePresent: boolean
): StatusSnapshot['protectedManifestEvidence'] {
    if (!bundlePresent) {
        return null;
    }

    try {
        return evaluateProtectedControlPlaneManifest(targetRoot, null, true);
    } catch {
        return null;
    }
}

export function readTimelineSummary(
    bundlePath: string,
    bundlePresent: boolean,
    taskStatuses: ReadonlyMap<string, string>,
    taskId?: string
): TimelineSummary {
    if (!bundlePresent) {
        return {
            taskCount: 0,
            healthy: 0,
            warnings: [],
            warningDetails: []
        };
    }
    return collectTimelineSummaryForStatus(bundlePath, {
        taskStatuses,
        taskIds: taskId === undefined ? undefined : new Set([taskId])
    });
}

export function readToxinMetricsSummary(
    targetRoot: string,
    bundlePath: string,
    bundlePresent: boolean,
    readOnly: boolean
): StatusSnapshot['toxinMetricsSummary'] {
    if (!bundlePresent) {
        return null;
    }

    try {
        const toxinSnapshot = collectToxinSnapshot(targetRoot, { bundleRoot: bundlePath, readOnly });
        return buildToxinStatusSummary(toxinSnapshot);
    } catch {
        return null;
    }
}

export function readScopeBudgetGuardStatus(
    targetRoot: string,
    bundlePath: string,
    bundlePresent: boolean,
    taskStatuses: Map<string, string>
): StatusSnapshot['scopeBudgetGuardStatus'] {
    if (!bundlePresent) {
        return null;
    }
    try {
        return readLatestScopeBudgetStatus({
            targetRoot,
            bundleRoot: bundlePath,
            preflightPath: resolveScopeBudgetPreflightPath(bundlePath, taskStatuses)
        });
    } catch {
        return null;
    }
}

function resolveScopeBudgetPreflightPath(bundlePath: string, taskStatuses: Map<string, string>): string | null {
    for (const status of ['IN_PROGRESS', 'IN_REVIEW', 'TODO']) {
        for (const [taskId, taskStatus] of taskStatuses.entries()) {
            if (taskStatus === status) {
                return path.join(bundlePath, 'runtime', 'reviews', `${taskId}-preflight.json`);
            }
        }
    }
    return null;
}

export function readLatestUpdateNotice(bundlePath: string): string | null {
    const reportsDir = path.join(bundlePath, 'runtime', 'update-reports');
    if (!pathExists(reportsDir) || !fs.statSync(reportsDir).isDirectory()) {
        return null;
    }

    const latestReport = fs.readdirSync(reportsDir)
        .filter((entry) => entry.toLowerCase().endsWith('.md'))
        .map((entry) => {
            const reportPath = path.join(reportsDir, entry);
            return {
                path: reportPath,
                mtimeMs: fs.statSync(reportPath).mtimeMs
            };
        })
        .sort((left, right) => right.mtimeMs - left.mtimeMs)[0];

    if (!latestReport) {
        return null;
    }

    try {
        const lines = readTextFile(latestReport.path).split(/\r?\n/);
        const updatedVersionLine = lines.find((line) => line.startsWith('UpdatedVersion: '));
        if (updatedVersionLine) {
            return updatedVersionLine.replace(/^UpdatedVersion:\s*/, '').trim();
        }
    } catch {
        return null;
    }

    return null;
}
