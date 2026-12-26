import * as path from 'node:path';
import * as fs from 'node:fs';
import { ensureDirectory } from '../../core/filesystem';
import { writeJsonFile } from '../../core/json';
import { getSkillsHeadlinesConfigPath } from '../skill-headlines';
import {
    type OptionalSkillSelectionArtifactData,
    type WriteOptionalSkillSelectionOptions,
    toPortableBundlePath,
    computeFileSha256,
    computeOptionalSkillTaskTextSha256,
    computeOptionalSkillSelectionFingerprint,
    normalizeOptionalSkillPathEvidenceSource,
    normalizeOptionalSkillSelectionPhase,
    uniqueSorted
} from './types';
import { readOptionalSkillSelectionPolicyConfig } from './config';
import { materializeCurrentHeadlinesSurface } from './headlines-cache';
import { buildOptionalSkillSelectionArtifact } from './artifact-builder';
import { getOptionalSkillSelectionArtifactViolations } from './artifact-validation';
import { getOptionalSkillSelectionArtifactPath } from './artifact-reader';

export { getOptionalSkillSelectionArtifactPath, readOptionalSkillSelectionArtifact } from './artifact-reader';

export function writeOptionalSkillSelectionArtifact(
    bundleRoot: string,
    taskId: string,
    options: WriteOptionalSkillSelectionOptions = {}
): OptionalSkillSelectionArtifactData {
    const builtArtifact = options.preparedArtifact || buildOptionalSkillSelectionArtifact(bundleRoot, taskId, options);
    const resolvedPreflightPath = options.preflightPath ? String(options.preflightPath).replace(/\\/g, '/') : null;
    const resolvedPreflightSha256 = typeof options.preflightSha256 === 'string'
        ? options.preflightSha256.trim() || null
        : computeFileSha256(options.preflightPath || null);
    const currentHeadlines = builtArtifact.payload.policy_mode === 'off'
        ? null
        : materializeCurrentHeadlinesSurface(
            bundleRoot,
            builtArtifact.loadedHeadlinesCache || options.loadedHeadlinesCache || null
        );
    const resolvedHeadlinesCache = currentHeadlines
        ? {
            headlinesPath: currentHeadlines.headlinesPath,
            headlinesSha256: currentHeadlines.headlinesSha256,
            materializationNeeded: false,
            skills: Array.isArray(currentHeadlines.payload.skills) ? currentHeadlines.payload.skills : [],
            optional_packs: Array.isArray(currentHeadlines.payload.optional_packs) ? currentHeadlines.payload.optional_packs : [],
            payload: currentHeadlines.payload
        }
        : null;
    const resolvedHeadlinesPath = currentHeadlines?.headlinesPath || getSkillsHeadlinesConfigPath(bundleRoot);
    const resolvedHeadlinesSha256 = currentHeadlines?.headlinesSha256 || computeFileSha256(resolvedHeadlinesPath);
    const payload = {
        ...builtArtifact.payload,
        task_id: taskId,
        timestamp_utc: new Date().toISOString(),
        task_text_present: typeof options.taskText === 'string'
            ? options.taskText.trim().length > 0
            : builtArtifact.payload.task_text_present,
        task_text_sha256: typeof options.taskText === 'string'
            ? computeOptionalSkillTaskTextSha256(options.taskText)
            : builtArtifact.payload.task_text_sha256,
        changed_paths: Array.isArray(options.changedPaths)
            ? uniqueSorted(options.changedPaths.map((entry) => String(entry || '').replace(/\\/g, '/').trim()).filter(Boolean))
            : builtArtifact.payload.changed_paths,
        selection_phase: normalizeOptionalSkillSelectionPhase(
            options.selectionPhase,
            builtArtifact.payload.selection_phase || 'pre_implementation'
        ),
        path_evidence_source: normalizeOptionalSkillPathEvidenceSource(
            options.pathEvidenceSource,
            builtArtifact.payload.path_evidence_source || 'none'
        ),
        preflight_path: resolvedPreflightPath,
        preflight_sha256: resolvedPreflightSha256,
        headlines_path: toPortableBundlePath(bundleRoot, resolvedHeadlinesPath),
        headlines_sha256: resolvedHeadlinesSha256
    };
    const artifact: OptionalSkillSelectionArtifactData = {
        artifactPath: getOptionalSkillSelectionArtifactPath(bundleRoot, taskId),
        payload: {
            ...payload,
            selection_fingerprint_sha256: computeOptionalSkillSelectionFingerprint(payload)
        },
        loadedHeadlinesCache: resolvedHeadlinesCache
    };
    ensureDirectory(path.dirname(artifact.artifactPath));
    writeJsonFile(artifact.artifactPath, artifact.payload);
    const violations = getOptionalSkillSelectionArtifactViolations(bundleRoot, artifact, {
        requireMaterializedArtifact: true,
        expectedPreflightPath: options.preflightPath || null,
        expectedPreflightSha256: options.preflightSha256 || null,
        expectedPolicyMode: readOptionalSkillSelectionPolicyConfig(bundleRoot).mode,
        loadedHeadlinesCache: artifact.loadedHeadlinesCache || null
    });
    if (violations.length > 0) {
        fs.rmSync(artifact.artifactPath, { force: true });
        throw new Error(violations.join(' '));
    }
    return artifact;
}
