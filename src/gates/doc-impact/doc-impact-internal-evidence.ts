import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildBundleRelativePath } from '../../core/constants';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { buildExactTaskIdReferencePattern } from '../../core/task-ids';
import { fileSha256, normalizePath } from '../shared/helpers';

export const INTERNAL_CHANGELOG_PATH = buildBundleRelativePath('live/docs/changes/CHANGELOG.md');
const PROJECT_MEMORY_ROOT = buildBundleRelativePath('live/docs/project-memory');

export function normalizeDocImpactInputPath(input: string, repoRoot?: string): string {
    const inputPath = normalizePath(input);
    if (!inputPath) return '';
    const normalized = path.posix.normalize(inputPath);
    if (!repoRoot) {
        return normalized;
    }
    const relative = path.relative(path.resolve(repoRoot), path.resolve(repoRoot, normalized));
    if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        return normalizePath(relative);
    }
    return normalized;
}

export function getInternalCloseoutEvidenceKind(
    input: string,
    repoRoot?: string
): 'task-queue' | 'internal-changelog' | 'project-memory' | null {
    const normalized = normalizeDocImpactInputPath(input, repoRoot).toLowerCase();
    if (normalized === TASK_QUEUE_FILENAME.toLowerCase()) return 'task-queue';
    if (normalized === INTERNAL_CHANGELOG_PATH.toLowerCase()) return 'internal-changelog';
    if (normalized.startsWith(`${PROJECT_MEMORY_ROOT.toLowerCase()}/`)) return 'project-memory';
    return null;
}

export function describeInternalCloseoutEvidencePath(input: string, repoRoot?: string): string {
    const normalized = normalizeDocImpactInputPath(input, repoRoot);
    const kind = getInternalCloseoutEvidenceKind(input, repoRoot);
    if (kind === 'task-queue') {
        return `${normalized} (task queue closeout evidence)`;
    }
    if (kind === 'internal-changelog') {
        return `${normalized} (use --internal-changelog-updated true)`;
    }
    if (kind === 'project-memory') {
        return `${normalized} (use --project-memory-updated true)`;
    }
    return normalized;
}

interface FileEvidence {
    path: string;
    sha256: string | null;
}

function readTaskScopedFileEvidence(filePath: string, taskId: string): FileEvidence | null {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return null;
    }
    const content = fs.readFileSync(filePath, 'utf8');
    if (!content.trim() || (taskId && !buildExactTaskIdReferencePattern(taskId).test(content))) {
        return null;
    }
    return {
        path: normalizePath(filePath),
        sha256: fileSha256(filePath)
    };
}

function collectTaskScopedProjectMemoryEvidence(
    directoryPath: string,
    taskId: string,
    maxFiles = 25
): FileEvidence[] {
    if (!fs.existsSync(directoryPath) || !fs.statSync(directoryPath).isDirectory()) {
        return [];
    }
    const evidence: FileEvidence[] = [];
    const visit = (currentPath: string): void => {
        if (evidence.length >= maxFiles) return;
        const entries = fs.readdirSync(currentPath, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (evidence.length >= maxFiles) return;
            const childPath = path.join(currentPath, entry.name);
            if (entry.isDirectory()) {
                visit(childPath);
                continue;
            }
            if (!entry.isFile()) continue;
            const fileEvidence = readTaskScopedFileEvidence(childPath, taskId);
            if (fileEvidence) evidence.push(fileEvidence);
        }
    };
    visit(directoryPath);
    return evidence;
}

/** Reads the internal records that the operator claims to have updated for this task. */
export function readInternalCloseoutEvidence(
    repoRoot: string | undefined, taskId: string, claims: { internalChangelogUpdated: boolean; projectMemoryUpdated: boolean }
) {
    const normalizedRepoRoot = repoRoot ? path.resolve(repoRoot) : '';
    const changelog = claims.internalChangelogUpdated && normalizedRepoRoot
        ? readTaskScopedFileEvidence(path.join(normalizedRepoRoot, INTERNAL_CHANGELOG_PATH), taskId)
        : null;
    const projectMemory = claims.projectMemoryUpdated && normalizedRepoRoot
        ? collectTaskScopedProjectMemoryEvidence(path.join(normalizedRepoRoot, PROJECT_MEMORY_ROOT), taskId)
        : [];
    return {
        internal_changelog_path: changelog ? normalizeDocImpactInputPath(changelog.path, repoRoot) : null,
        internal_changelog_sha256: changelog?.sha256 || null,
        project_memory_files: projectMemory.map((entry) => ({
            path: normalizeDocImpactInputPath(entry.path, repoRoot),
            sha256: entry.sha256
        }))
    };
}
