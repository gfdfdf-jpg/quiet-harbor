import { countNextStepWork } from '../../core/next-step-measurement';

// Keys are private immutable payload buffers. A new snapshot always captures a new
// buffer; identity/path/generation checks still run before these derived reads.
const parsedReviewArtifactPayloads = new WeakMap<Buffer, { valid: boolean; value: unknown }>();

function freezeReviewArtifactJson(value: unknown): unknown {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
        return value;
    }
    countNextStepWork('visit:artifact_json_frozen_object');
    for (const nested of Object.values(value)) {
        freezeReviewArtifactJson(nested);
    }
    return Object.freeze(value);
}

const frozenReviewArtifactProjections = new WeakSet<object>();

/** Branded only after the complete private JSON projection is frozen. */
export function isFrozenReviewArtifactProjection(value: object): boolean {
    return frozenReviewArtifactProjections.has(value);
}

// JSON payloads contain only primitives, arrays and ordinary own data properties.
// Iteration preserves fresh identities without structuredClone's lower depth limit.
export function cloneFrozenReviewArtifactJson(value: unknown): unknown {
    if (value === null || typeof value !== 'object') return value;
    const root: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
    const pending = [{ source: value, target: root }];
    while (pending.length) {
        const { source, target } = pending.pop()!;
        countNextStepWork('visit:artifact_json_cloned_object');
        for (const [key, nested] of Object.entries(source)) {
            const child: unknown = nested !== null && typeof nested === 'object'
                ? (Array.isArray(nested) ? [] : {}) : nested;
            // Define own keys, including __proto__, with JSON.parse semantics.
            Object.defineProperty(target, key, { value: child, enumerable: true, writable: true, configurable: true });
            if (nested !== null && typeof nested === 'object') {
                pending.push({ source: nested, target: child as Record<string, unknown> | unknown[] });
            }
        }
        Object.freeze(target);
    }
    frozenReviewArtifactProjections.add(root);
    return root;
}

export function parseFrozenReviewArtifactJson(content: Buffer, filePath: string): { valid: boolean; value: unknown } {
    let parsed = parsedReviewArtifactPayloads.get(content);
    if (!parsed) {
        countNextStepWork('artifact_json_parse:' + filePath);
        try {
            parsed = { valid: true, value: freezeReviewArtifactJson(JSON.parse(content.toString('utf8')) as unknown) };
            if (parsed.value !== null && typeof parsed.value === 'object') frozenReviewArtifactProjections.add(parsed.value);
        } catch {
            parsed = { valid: false, value: null };
        }
        parsedReviewArtifactPayloads.set(content, parsed);
    }
    return parsed;
}
