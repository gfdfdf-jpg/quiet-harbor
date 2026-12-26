import type { SqliteCatalogUnavailableReason } from './sqlite-catalog-contracts';

export class CatalogOpenError extends Error {
    readonly reason: SqliteCatalogUnavailableReason;

    constructor(reason: SqliteCatalogUnavailableReason, message: string) {
        super(message);
        this.name = 'CatalogOpenError';
        this.reason = reason;
    }
}

export function errorMessage(error: unknown, fallback = 'unknown SQLite catalog error'): string {
    return error instanceof Error && error.message ? error.message : String(error || fallback);
}

export function contentionReason(error: unknown): 'busy' | 'locked' | null {
    const message = errorMessage(error).toLowerCase();
    if (message.includes('sqlite_locked') || message.includes('database is locked')) return 'locked';
    if (message.includes('sqlite_busy') || message.includes('database is busy')) return 'busy';
    return null;
}
