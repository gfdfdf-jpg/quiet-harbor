import { normalizePath } from '../../core/orchestrator-paths';

export const REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE = 'review_findings_follow_up_tasks';
export const REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION = 1;

export function getReviewFindingsFollowUpTasksArtifactPath(dispositionArtifactPath: string): string {
    const normalized = String(dispositionArtifactPath || '').trim();
    if (/-findings-disposition\.json$/u.test(normalized)) {
        return normalized.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
    }
    return normalized.replace(/\.json$/u, '-follow-ups.json');
}

export function extractParentFollowUpArtifactPaths(notes: string, childTaskId: string): string[] {
    const artifactPaths = new Set<string>();
    const matcher = /Review follow-up tasks materialized:\s*([^;\r\n]+);\s*artifact\s+`([^`\r\n]+)`\./giu;
    for (const match of String(notes || '').matchAll(matcher)) {
        const childIds = [...match[1].matchAll(/`([^`\r\n]+)`/gu)].map((item) => item[1].trim());
        if (childIds.includes(childTaskId)) {
            artifactPaths.add(normalizePath(match[2]));
        }
    }
    return [...artifactPaths].sort();
}
