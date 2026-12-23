import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bindContainedDestination, removeBoundContainedPath } from '../../core/contained-filesystem';
import { isCanonicalTaskId, parseStructuredTaskArtifactTaskId } from '../../core/task-ids';
import { hasConsistentReviewArtifactTaskId, readTaskIdFromJsonReviewArtifact } from '../../lifecycle/cleanup/cleanup-review-artifact-ownership';

const UUID = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const PROOF = new RegExp('^task-test-proof-(?:(.+)-)?(' + UUID + ')$', 'u');
const ANCHOR = new RegExp('^report-start-' + UUID + '\\.json$', 'u');

// Early versions gave the directory only a UUID. Only the exact retained observation
// (including its digest) can associate one of those anchors with this task.
function legacyAnchors(root: string, reviews: string, taskId: string): Map<string, string> {
    const anchors = new Map<string, string>();
    const file = path.join(reviews, taskId + '-full-suite-validation.json');
    if (bindContainedDestination(root, file).missingAt || !hasConsistentReviewArtifactTaskId(file, taskId)) return anchors;
    const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (artifact.cycle_binding?.task_id !== taskId) return anchors;
    const reports = artifact.task_test_execution_proof;
    if (Array.isArray(reports)) for (const report of reports) {
        const identity = report?.start?.anchor?.identity;
        if (typeof identity?.path === 'string') anchors.set(path.resolve(root, identity.path), identity.sha256);
    }
    return anchors;
}

function removeScratch(root: string, directory: string, accepts: (name: string) => boolean): void {
    const binding = bindContainedDestination(root, directory);
    const names = fs.readdirSync(directory);
    const files = names.map(name => bindContainedDestination(root, path.join(directory, name)));
    if (!files.every((file, i) => {
        const stat = fs.lstatSync(file.path);
        return stat.isFile() && stat.nlink === 1 && accepts(names[i]);
    })) return;
    for (const file of files) removeBoundContainedPath(file);
    removeBoundContainedPath(binding);
}

export function removeGateIntermediates(root: string, bundleRoot: string, taskId: string): void {
    if (!isCanonicalTaskId(taskId)) return;
    const reviews = path.join(bundleRoot, 'runtime', 'reviews');
    const outputs = path.join(bundleRoot, 'runtime', 'validation-output');
    // Review launch consumes the sidecars. Post-closeout audit uses the report and receipt.
    if (!bindContainedDestination(root, reviews).missingAt) {
        for (const entry of fs.readdirSync(reviews, { withFileTypes: true })) {
            if (!entry.isDirectory() || !entry.name.startsWith(taskId + '-') || !entry.name.endsWith('-evidence-manifest-values')) continue;
            const manifest = path.join(reviews, entry.name.slice(0, -'-values'.length) + '.json');
            if (parseStructuredTaskArtifactTaskId(path.basename(manifest)) !== taskId
                || bindContainedDestination(root, manifest).missingAt
                || readTaskIdFromJsonReviewArtifact(manifest) !== taskId) continue;
            removeScratch(root, path.join(reviews, entry.name), name => /^[a-f0-9]{64}\.txt$/u.test(name));
        }
    }
    if (bindContainedDestination(root, outputs).missingAt) return;
    let legacy: Map<string, string> | undefined;
    let legacyDirectories: Set<string> | undefined;
    for (const entry of fs.readdirSync(outputs, { withFileTypes: true })) {
        const match = PROOF.exec(entry.name);
        if (!entry.isDirectory() || !match || (match[1] && match[1] !== taskId)) continue;
        const directory = path.join(outputs, entry.name);
        if (!match[1]) {
            if (!legacyDirectories) {
                legacy = legacyAnchors(root, reviews, taskId);
                legacyDirectories = new Set(Array.from(legacy.keys(), file => path.dirname(file)));
            }
            if (!legacyDirectories.has(directory)) continue;
        }
        removeScratch(root, directory, name => {
            if (!ANCHOR.test(name)) return false;
            if (match[1]) return true;
            const file = path.join(directory, name);
            const digest = legacy?.get(file);
            return !!digest && createHash('sha256').update(fs.readFileSync(file)).digest('hex') === digest;
        });
    }
}
