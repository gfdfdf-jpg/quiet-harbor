import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { asObjectRecord } from './skill-manifest';
import { computeSha256FromText } from './skill-headlines-hashing';
import type { SkillsHeadlinesSourceFileSnapshot } from './skill-headlines-types';

export function getLiveSkillsRoot(bundleRoot: string): string {
    return path.join(bundleRoot, 'live', 'skills');
}

export function getTemplateSkillPacksRoot(bundleRoot: string): string {
    return path.join(bundleRoot, 'template', 'skill-packs');
}

export function getSkillPacksConfigPath(bundleRoot: string): string {
    return path.join(bundleRoot, 'live', 'config', 'skill-packs.json');
}

export function getSkillsHeadlinesConfigPath(bundleRoot: string): string {
    return path.join(bundleRoot, 'live', 'config', 'skills-headlines.json');
}

export function sortDirectoryEntries(entries: fs.Dirent[]): fs.Dirent[] {
    return [...entries].sort((left, right) => left.name.localeCompare(right.name));
}

export function readJsonSourceFileSnapshot(bundleRoot: string, filePath: string): SkillsHeadlinesSourceFileSnapshot {
    const text = fs.readFileSync(filePath, 'utf8');
    return {
        filePath,
        relativePath: path.relative(path.resolve(bundleRoot), filePath).replace(/\\/g, '/'),
        stats: fs.statSync(filePath),
        text,
        parsed: asObjectRecord(JSON.parse(text))
    };
}

export function computeSourceStateSha256FromSnapshots(snapshots: readonly SkillsHeadlinesSourceFileSnapshot[]): string {
    const hash = createHash('sha256');
    for (const snapshot of snapshots) {
        hash.update(snapshot.relativePath, 'utf8');
        hash.update('\0', 'utf8');
        hash.update(snapshot.text, 'utf8');
        hash.update('\0', 'utf8');
    }
    return hash.digest('hex');
}

export function computeSourceStateHintSha256FromSnapshots(snapshots: readonly SkillsHeadlinesSourceFileSnapshot[]): string {
    const hash = createHash('sha256');
    for (const snapshot of snapshots) {
        hash.update(snapshot.relativePath, 'utf8');
        hash.update('\0', 'utf8');
        hash.update(computeSha256FromText(snapshot.text), 'utf8');
        hash.update('\0', 'utf8');
    }
    return hash.digest('hex');
}
