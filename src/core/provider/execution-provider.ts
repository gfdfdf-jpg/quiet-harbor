import { redactSecretText } from '../redaction';

/** Longest execution provider name an agent may record. */
export const EXECUTION_PROVIDER_NAME_MAX_LENGTH = 64;
const EXECUTION_PROVIDER_PATTERN = /^[A-Za-z][A-Za-z0-9._-]*$/u;

// Keep the declaration as given. Names must round-trip through artifact redaction.
export function normalizeExecutionProviderId(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const name = value.trim();
    return name.length <= EXECUTION_PROVIDER_NAME_MAX_LENGTH && EXECUTION_PROVIDER_PATTERN.test(name)
        && redactSecretText(name) === name
        ? name
        : null;
}
