import type { ReportSystemStateHealth, ReportSystemStateSignal } from './types';

export function booleanValue(value: unknown): boolean {
    return value === true || String(value).trim().toLowerCase() === 'true';
}

export function normalizeStatusToken(value: string | null): string {
    return String(value || '').trim().toUpperCase();
}

export function signal(
    id: string,
    label: string,
    status: ReportSystemStateHealth,
    summary: string,
    remediation: string | null,
    value: unknown,
    sourcePath: string | null
): ReportSystemStateSignal {
    return {
        id,
        label,
        status,
        summary,
        remediation,
        value,
        source_path: sourcePath
    };
}
