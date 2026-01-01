import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { normalizePath } from '../shared/helpers';

export function normalizeText(value: unknown): string {
    return String(value || '').trim();
}

export function readJsonFile(filePath: string, label: string): { value: Record<string, unknown> | null; violations: string[] } {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        return {
            value: null,
            violations: [`${label} is missing: ${normalizePath(filePath)}.`]
        };
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
        if (!isPlainRecord(parsed)) {
            return {
                value: null,
                violations: [`${label} must contain a JSON object: ${normalizePath(filePath)}.`]
            };
        }
        return { value: parsed, violations: [] };
    } catch {
        return {
            value: null,
            violations: [`${label} is not valid JSON: ${normalizePath(filePath)}.`]
        };
    }
}

export function resolveInputPathInsideRepo(repoRoot: string, inputPath: string, label: string): string {
    const rawPath = String(inputPath || '').trim();
    if (!rawPath) {
        throw new Error(`${label} must not be empty.`);
    }
    const resolved = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(repoRoot, rawPath);
    const root = path.resolve(repoRoot);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
        throw new Error(`${label} escapes repo root: ${inputPath}`);
    }
    return resolved;
}
