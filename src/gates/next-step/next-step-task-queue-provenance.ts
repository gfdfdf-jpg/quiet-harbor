import { isCanonicalTaskId } from '../../core/task-ids';
import { parseNumericTaskIdRangeEndpoint } from './next-step-task-queue-child-links';

export const DECOMPOSED_TASK_PROVENANCE_SOURCES = [
    'orchestrator',
    'manual-agent',
    'manual-operator'
] as const;

export type DecomposedTaskProvenanceSource = typeof DECOMPOSED_TASK_PROVENANCE_SOURCES[number];

export interface DecomposedTaskProvenance {
    source: DecomposedTaskProvenanceSource | 'unrecorded';
    evidence: 'structured-note' | 'legacy-manual-note' | 'none';
}

const TASK_QUEUE_DECOMPOSITION_SOURCE_CLAIM_PATTERN = /\bdecomposition\s+source\s*:/iu;
const TASK_QUEUE_DECOMPOSITION_SOURCE_PATTERN =
    /\bdecomposition\s+source\s*:\s*(orchestrator|manual-agent|manual-operator)(?:\s*\(([^)\r\n]*)\))?(?=\s*(?:[;|]|\.(?=\s|$)|$))/iu;
const TASK_QUEUE_LEGACY_MANUAL_DECOMPOSITION_PATTERN =
    /\bmanual\s+(operator|agent)(?:-requested)?\s+decomposition\b/iu;

function isValidDecompositionRecordedOn(value: string): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
    if (!match) {
        return false;
    }
    const date = new Date(Date.UTC(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3])
    ));
    return date.getUTCFullYear() === Number(match[1])
        && date.getUTCMonth() === Number(match[2]) - 1
        && date.getUTCDate() === Number(match[3]);
}

export function readDecomposedTaskProvenance(notes: string | null): DecomposedTaskProvenance {
    const text = String(notes || '');
    const structuredMatch = TASK_QUEUE_DECOMPOSITION_SOURCE_PATTERN.exec(text);
    const recordedOn = structuredMatch?.[2];
    if (structuredMatch) {
        if (recordedOn !== undefined && !isValidDecompositionRecordedOn(recordedOn)) {
            return {
                source: 'unrecorded',
                evidence: 'none'
            };
        }
        return {
            source: structuredMatch[1].toLowerCase() as DecomposedTaskProvenanceSource,
            evidence: 'structured-note'
        };
    }
    const legacyManualMatch = TASK_QUEUE_LEGACY_MANUAL_DECOMPOSITION_PATTERN.exec(text);
    if (legacyManualMatch) {
        return {
            source: legacyManualMatch[1].toLowerCase() === 'operator'
                ? 'manual-operator'
                : 'manual-agent',
            evidence: 'legacy-manual-note'
        };
    }
    return {
        source: 'unrecorded',
        evidence: 'none'
    };
}

export function hasValidDecompositionChildSetForProvenance(notes: string | null, childTaskIds: readonly string[]): boolean {
    const text = String(notes || '');
    if (!TASK_QUEUE_DECOMPOSITION_SOURCE_CLAIM_PATTERN.test(text)) {
        return true;
    }
    return readDecomposedTaskProvenance(text).evidence === 'structured-note'
        && childTaskIds.length >= 2;
}

export function describeDecomposedTaskProvenance(notes: string | null): string {
    const provenance = readDecomposedTaskProvenance(notes);
    if (provenance.source === 'manual-operator') {
        return 'TASK.md Notes record manual operator decomposition provenance; gate-owned decomposition artifacts are not required for this parent.';
    }
    if (provenance.source === 'manual-agent') {
        return 'TASK.md Notes record manual agent decomposition provenance; gate-owned decomposition artifacts are not required for this parent.';
    }
    if (provenance.source === 'orchestrator') {
        return 'TASK.md Notes record orchestrator-owned decomposition provenance.';
    }
    return 'TASK.md Notes do not record decomposition provenance; only explicit child links may be used and unrelated task IDs must not be inferred.';
}

export function formatDecomposedTaskProvenanceNote(options: {
    source: DecomposedTaskProvenanceSource;
    childTaskIds: readonly string[];
    recordedOn?: string | null;
}): string {
    if (!DECOMPOSED_TASK_PROVENANCE_SOURCES.includes(options.source)) {
        throw new Error(`Unsupported decomposition provenance source '${String(options.source)}'.`);
    }
    const normalizedChildTaskIds = options.childTaskIds.map((taskId) => String(taskId).trim());
    const invalidChildIndex = normalizedChildTaskIds.findIndex((taskId) => !isCanonicalTaskId(taskId));
    if (invalidChildIndex >= 0) {
        throw new Error(
            `Decomposition child task id at index ${invalidChildIndex} is not canonical: `
            + `'${normalizedChildTaskIds[invalidChildIndex]}'.`
        );
    }
    const childTaskIds = [...new Set(normalizedChildTaskIds)];
    if (childTaskIds.length < 2) {
        throw new Error('At least two distinct canonical child task ids are required for decomposition provenance.');
    }
    const endpoints = childTaskIds.map(parseNumericTaskIdRangeEndpoint);
    const firstEndpoint = endpoints[0];
    const allUnpadded = endpoints.every((endpoint) => Boolean(
        endpoint && endpoint.rawNumber === endpoint.value.toString()
    ));
    const fixedWidth = firstEndpoint?.rawNumber.length || 0;
    const allFixedWidth = fixedWidth > 0 && endpoints.every((endpoint) => Boolean(
        endpoint
        && endpoint.rawNumber.length === fixedWidth
        && endpoint.rawNumber === endpoint.value.toString().padStart(fixedWidth, '0')
    ));
    const isContiguousNumericRange = childTaskIds.length > 1
        && childTaskIds.length <= 101
        && Boolean(firstEndpoint)
        && (allUnpadded || allFixedWidth)
        && endpoints.every((endpoint, index) => Boolean(
            endpoint
            && endpoint.prefix === firstEndpoint!.prefix
            && endpoint.value === firstEndpoint!.value + BigInt(index)
        ));
    const recordedOn = String(options.recordedOn || '').trim();
    if (recordedOn && !isValidDecompositionRecordedOn(recordedOn)) {
        throw new Error(
            `Decomposition recordedOn must use a valid YYYY-MM-DD date: '${recordedOn}'.`
        );
    }
    const sourceClause = `Decomposition source: ${options.source}${recordedOn ? ` (${recordedOn})` : ''}`;
    const childClause = isContiguousNumericRange
        ? `child range \`${childTaskIds[0]}\` through \`${childTaskIds[childTaskIds.length - 1]}\``
        : `child tasks: ${childTaskIds.map((taskId) => `\`${taskId}\``).join(', ')}`;
    return `${sourceClause}; ${childClause}; execute sequentially.`;
}
