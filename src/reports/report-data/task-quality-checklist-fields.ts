import * as fs from 'node:fs';
import { isPlainRecord } from '../../core/records';
import { QUALITY_CHECKLIST_STATUSES, type QualityChecklistStatus } from '../../gates/quality-checklist';

export function safeReadJsonRecord(filePath: string): Record<string, unknown> | null {
    try {
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return isPlainRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function toStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.map((entry) => String(entry || '').trim()).filter(Boolean);
}

export function toLimitedStringArray(value: unknown, limit: number): string[] {
    return toStringArray(value).slice(0, limit);
}

export function toFiniteNumber(value: unknown): number | null {
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeQualityChecklistStatus(value: unknown): string | null {
    const normalized = String(value || '').trim().toUpperCase().replace(/[\s-]+/gu, '_');
    return normalized || null;
}

export function normalizeKnownQualityChecklistStatus(value: unknown): QualityChecklistStatus | null {
    const normalized = normalizeQualityChecklistStatus(value);
    return normalized && QUALITY_CHECKLIST_STATUSES.includes(normalized as QualityChecklistStatus)
        ? normalized as QualityChecklistStatus
        : null;
}
