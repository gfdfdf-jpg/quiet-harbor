import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPlainRecord } from '../../../../core/records';
import { buildRawOutputRetentionEvidence } from '../../../../gate-runtime/output-log-retention';
import type { readTaskTimelineJsonlEntries } from '../../../../gate-runtime/task-events';
import type { FullSuiteValidationResult } from '../../../../gates/full-suite/full-suite-validation';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { TaskTestEvidenceTarget } from './full-suite-validation-flow-types';

export function shouldOmitSuccessfulFullSuiteOutput(
    result: Pick<FullSuiteValidationResult, 'status' | 'warnings'>
): boolean {
    return result.status === 'PASSED' && result.warnings.length === 0;
}

export function normalizeSuccessfulFullSuiteOutputRetention(
    repoRoot: string,
    artifactOutputPath: string,
    result: FullSuiteValidationResult
): FullSuiteValidationResult {
    if (!shouldOmitSuccessfulFullSuiteOutput(result)) {
        return result;
    }

    let rawOutputText = '';
    const resolvedOutputArtifactPath = gateHelpers.resolvePathInsideRepo(
        result.output_artifact_path || artifactOutputPath,
        repoRoot,
        { allowMissing: true }
    );
    if (resolvedOutputArtifactPath && fs.existsSync(resolvedOutputArtifactPath) && fs.statSync(resolvedOutputArtifactPath).isFile()) {
        rawOutputText = fs.readFileSync(resolvedOutputArtifactPath, 'utf8');
        fs.rmSync(resolvedOutputArtifactPath, { force: true });
    }

    return {
        ...result,
        output_artifact_path: null,
        output_retention: result.output_retention || buildRawOutputRetentionEvidence(rawOutputText, false)
    };
}

/** A retained failure still owns its raw bytes. Neither execution nor PASS cleanup may overwrite them. */
export function resolveOutputArtifactPath(
    { repoRoot, reviewsRoot, taskId }: TaskTestEvidenceTarget,
    timelineEntries: ReturnType<typeof readTaskTimelineJsonlEntries>
): string {
    const defaultOutputPath = path.join(reviewsRoot, `${taskId}-full-suite-output.log`);
    const retainedFailureOutput = timelineEntries.some(entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED'
        && entry.record.outcome === 'FAIL' && entry.record.actor === 'gate' && isPlainRecord(entry.record.details)
        && typeof entry.record.details.output_artifact_path === 'string'
        && path.resolve(repoRoot, entry.record.details.output_artifact_path) === defaultOutputPath);
    return retainedFailureOutput
        ? path.join(reviewsRoot, `${taskId}-full-suite-output-${randomUUID()}.log`) : defaultOutputPath;
}
