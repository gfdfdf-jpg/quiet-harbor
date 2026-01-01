import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import { readJsonFile } from '../../core/json';
import type { OptionalSkillSelectionArtifact, OptionalSkillSelectionArtifactData } from './types';

export function getOptionalSkillSelectionArtifactPath(bundleRoot: string, taskId: string): string {
    return path.join(bundleRoot, 'runtime', 'reviews', `${taskId}-optional-skill-selection.json`);
}

export function readOptionalSkillSelectionArtifact(
    bundleRoot: string,
    taskId: string
): OptionalSkillSelectionArtifactData | null {
    const artifactPath = getOptionalSkillSelectionArtifactPath(bundleRoot, taskId);
    if (!pathExists(artifactPath)) {
        return null;
    }
    try {
        return {
            artifactPath,
            payload: readJsonFile(artifactPath) as OptionalSkillSelectionArtifact
        };
    } catch {
        return null;
    }
}
