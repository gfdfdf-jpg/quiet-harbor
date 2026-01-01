import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { forEachJsonlLine, inspectTaskEventFile } from '../../gate-runtime/task-events';
import { readTaskTimelineValidationQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { QUALITY_CHECKLIST_ID } from '../quality-checklist';
import { isPathRealpathInsideRoot, normalizePath } from '../shared/helpers';
import {
    parseObservedQualityArtifactJson, readQualityArtifactLstat, readQualityArtifactStat, readReviewValidationBytes
} from './review-validation-invocation';

export interface QualityChecklistArtifactBinding {
    recordedArtifactSha256: string | null;
    bindingEventSha256: string | null;
    violations: string[];
}

function normalizeSha256(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[a-f0-9]{64}$/u.test(normalized) ? normalized : null;
}

export function readQualityChecklistArtifactBinding(options: {
    artifactPath: string;
    taskId: string;
    preflightSha256: string | null;
}): QualityChecklistArtifactBinding {
    const taskEventsPath = path.resolve(
        path.dirname(options.artifactPath),
        '..',
        'task-events',
        `${options.taskId}.jsonl`
    );
    const inspection = inspectTaskEventFile(taskEventsPath, options.taskId);
    if (inspection.status !== 'PASS' && inspection.status !== 'PASS_WITH_LEGACY_PREFIX') {
        return {
            recordedArtifactSha256: null,
            bindingEventSha256: null,
            violations: [`Quality-checklist task timeline integrity is not current: ${inspection.status}.`]
        };
    }

    let latestEvent: Record<string, unknown> | null = null;
    try {
        const projection = readTaskTimelineValidationQuery(taskEventsPath, options.taskId);
        if (projection && !projection.query.qualityNormalizationFailed) {
            latestEvent = projection.query.latestQuality?.event as Record<string, unknown> | undefined ?? null;
        } else {
        countNextStepWork('quality_timeline_parse');
        forEachJsonlLine(taskEventsPath, (rawLine: string) => {
            countNextStepWork('visit:quality_timeline_event');
            const event = JSON.parse(rawLine) as Record<string, unknown>;
            if (String(event.event_type || '').trim().toUpperCase() === 'QUALITY_CHECKLIST_RECORDED') {
                latestEvent = event;
            }
        });
        }
    } catch (error: unknown) {
        return {
            recordedArtifactSha256: null,
            bindingEventSha256: null,
            violations: [
                `Quality-checklist task timeline is unreadable: ${error instanceof Error ? error.message : String(error)}`
            ]
        };
    }
    if (!latestEvent) {
        return {
            recordedArtifactSha256: null,
            bindingEventSha256: null,
            violations: ['Quality-checklist artifact has no gate-recorded task timeline binding.']
        };
    }

    const event = latestEvent as Record<string, unknown>;
    const details = isPlainRecord(event.details) ? event.details : {};
    const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
    const recordedArtifactSha256 = normalizeSha256(details.artifact_hash);
    const bindingEventSha256 = normalizeSha256(integrity.event_sha256);
    const violations: string[] = [];
    if (normalizePath(details.artifact_path) !== normalizePath(options.artifactPath)) {
        violations.push('Latest quality-checklist timeline binding points to a different artifact path.');
    }
    if (details.checklist_id !== QUALITY_CHECKLIST_ID) {
        violations.push('Latest quality-checklist timeline binding belongs to a foreign checklist.');
    }
    if (normalizeSha256(details.preflight_sha256) !== normalizeSha256(options.preflightSha256)) {
        violations.push('Latest quality-checklist timeline binding is stale for the current preflight hash.');
    }
    if (!recordedArtifactSha256) {
        violations.push('Latest quality-checklist timeline binding has no valid artifact hash.');
    }
    if (!bindingEventSha256) {
        violations.push('Latest quality-checklist timeline binding has no valid integrity event hash.');
    }
    return {
        recordedArtifactSha256,
        bindingEventSha256,
        violations
    };
}

export type QualityChecklistArtifactRead =
    | { status: 'missing' }
    | { status: 'invalid'; artifactSha256: string | null; violation: string }
    | { status: 'read'; artifactSha256: string; artifact: Record<string, unknown> };

/** The hash covers exactly the bytes that are parsed. */
export function readQualityChecklistArtifact(artifactPath: string, options: { repoRoot: string }): QualityChecklistArtifactRead {
    const invalid = (violation: string, artifactSha256: string | null = null): QualityChecklistArtifactRead =>
        ({ status: 'invalid', artifactSha256, violation });
    try {
        readQualityArtifactLstat(artifactPath);
    } catch (error: unknown) {
        return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? { status: 'missing' }
            : invalid(`Quality-checklist artifact path is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isPathRealpathInsideRoot(artifactPath, options.repoRoot)) {
        return invalid('Quality-checklist artifact escapes the repository through a symlink or junction.');
    }
    let artifactIsFile = false;
    try {
        artifactIsFile = readQualityArtifactStat(artifactPath).isFile();
    } catch (error: unknown) {
        return invalid(`Quality-checklist artifact metadata is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!artifactIsFile) {
        return invalid('Quality-checklist artifact must be a regular file.');
    }
    let artifactBytes: Buffer;
    try {
        artifactBytes = readReviewValidationBytes(artifactPath);
    } catch (error: unknown) {
        return invalid(`Quality-checklist artifact is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const artifactSha256 = createHash('sha256').update(artifactBytes).digest('hex');
    try {
        const parsed = parseObservedQualityArtifactJson(artifactPath, artifactBytes, artifactSha256);
        return isPlainRecord(parsed)
            ? { status: 'read', artifactSha256, artifact: parsed }
            : invalid('Quality-checklist artifact must be a JSON object.', artifactSha256);
    } catch (error: unknown) {
        return invalid(`Quality-checklist artifact is unreadable: ${error instanceof Error ? error.message : String(error)}`,
            artifactSha256);
    }
}
