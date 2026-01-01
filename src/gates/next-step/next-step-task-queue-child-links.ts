import {
    buildExactTaskIdReferencePattern,
    isCanonicalTaskId,
    isTaskIdReferenceBoundary,
    TASK_ID_ALLOWED_PATTERN
} from '../../core/task-ids';

interface ChildTaskIdMention {
    taskId: string;
    index: number;
}

interface NumericTaskIdRangeEndpoint {
    taskId: string;
    prefix: string;
    rawNumber: string;
    value: bigint;
}

// Match only the list heading. A verb in the introduction can qualify a
// colonless heading, but must never consume a preceding list or part of an ID.
const TASK_QUEUE_CHILD_LINK_MARKER_PATTERN =
    /(?<![\w-])(?:(?:child(?:ren)?|leaf)\s+tasks?(?![\w-])(?:\s*:)?|children\s*:|review\s+follow-up\s+tasks?\s+materialized\s*:|child\s+range(?![\w-]))/igu;
/** Only at the start of a Notes clause: the same words inside a sentence are prose. */
const TASK_QUEUE_DEPENDENCY_MARKER_PATTERN = /(?:^|[.;\n])\s*depends\s+on\s*:/giu;
const TASK_QUEUE_CHILD_LINK_INTRO_PATTERN =
    /(?<![\w-])(?:split\s+into|continue\s+via|execute|created?|linked)(?![\w-])/igu;
const TASK_QUEUE_REVIEW_FOLLOW_UP_LINK_MARKER_PATTERN = /\breview\s+follow-up\s+tasks?\s+materialized\s*:/iu;
const TASK_QUEUE_TASK_ID_PATTERN = TASK_ID_ALLOWED_PATTERN;
const TASK_QUEUE_TASK_ID_REFERENCE_PATTERN = /(^|[^A-Za-z0-9-])([Tt]-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)(?=$|[^A-Za-z0-9-])/gu;

function recordFirstTaskMention(taskMentions: ChildTaskIdMention[], taskId: string, index: number): void {
    const previous = taskMentions.find(mention => mention.taskId === taskId);
    if (previous) previous.index = Math.min(previous.index, index);
    else taskMentions.push({ taskId, index });
}

function isExplicitChildListMentionPosition(text: string, index: number): boolean {
    const listPrefix = text.slice(0, index);
    const firstTaskId = new RegExp(
        TASK_QUEUE_TASK_ID_REFERENCE_PATTERN.source,
        TASK_QUEUE_TASK_ID_REFERENCE_PATTERN.flags
    ).exec(listPrefix);
    const firstTaskIdIndex = firstTaskId
        ? firstTaskId.index + firstTaskId[1].length
        : listPrefix.length;
    if (!/^[\s,:()[\]`*_\-–—]*$/u.test(listPrefix.slice(0, firstTaskIdIndex))) {
        return false;
    }
    return /^[\s,:()[\]`*_\-–—]*(?:(?:and|or|through|to)[\s,:()[\]`*_\-–—]*)*$/iu.test(
        listPrefix.replace(TASK_QUEUE_TASK_ID_REFERENCE_PATTERN, '$1 ')
    );
}

export function parseNumericTaskIdRangeEndpoint(taskId: string): NumericTaskIdRangeEndpoint | null {
    if (!TASK_QUEUE_TASK_ID_PATTERN.test(taskId)) {
        return null;
    }
    const match = /^(.*?)(\d+)$/u.exec(taskId);
    if (!match) {
        return null;
    }
    const prefix = match[1];
    const rawNumber = match[2];
    const value = BigInt(rawNumber);
    if (!prefix) {
        return null;
    }
    return {
        taskId,
        prefix,
        rawNumber,
        value
    };
}

function recordNumericRangeMentions(taskMentions: ChildTaskIdMention[], text: string): void {
    const rangePattern =
        /(^|[^A-Za-z0-9._-])([A-Za-z0-9._-]*\d)(?=$|[^A-Za-z0-9._-])[\s`*_]*(?:through|to|-|–|—)[\s`*_]*([A-Za-z0-9._-]*\d)(?=$|[^A-Za-z0-9._-])/gu;
    let rangeMatch: RegExpExecArray | null;
    while ((rangeMatch = rangePattern.exec(text)) !== null) {
        const leadingBoundary = rangeMatch[1] || '';
        if (!isExplicitChildListMentionPosition(text, rangeMatch.index + leadingBoundary.length)) {
            continue;
        }
        const startEndpoint = parseNumericTaskIdRangeEndpoint(rangeMatch[2] || '');
        const endEndpoint = parseNumericTaskIdRangeEndpoint(rangeMatch[3] || '');
        if (!startEndpoint || !endEndpoint || startEndpoint.prefix !== endEndpoint.prefix) {
            continue;
        }
        const start = startEndpoint.value;
        const end = endEndpoint.value;
        const distance = start <= end ? end - start : start - end;
        if (distance > 100n) {
            continue;
        }
        const step = start <= end ? 1n : -1n;
        const width = startEndpoint.rawNumber.length === endEndpoint.rawNumber.length
            ? startEndpoint.rawNumber.length
            : 0;
        // The entire range occupies one source position. Stable sorting preserves
        // expansion order without moving long ranges past later literal IDs.
        const rangeStart = rangeMatch.index + leadingBoundary.length;
        for (let value = start; step > 0n ? value <= end : value >= end; value += step) {
            const valueText = width > 0 ? value.toString().padStart(width, '0') : value.toString();
            recordFirstTaskMention(
                taskMentions,
                `${startEndpoint.prefix}${valueText}`,
                rangeStart
            );
        }
    }
}

function extractChildTaskMentions(notes: string | null, knownTaskIds: Iterable<string>): ChildTaskIdMention[] {
    const text = String(notes || '');
    const taskMentions: ChildTaskIdMention[] = [];
    recordNumericRangeMentions(taskMentions, text);

    const backtickedTaskIdPattern = /`([^`]+)`/gu;
    let backtickedTaskIdMatch: RegExpExecArray | null;
    while ((backtickedTaskIdMatch = backtickedTaskIdPattern.exec(text)) !== null) {
        const taskId = String(backtickedTaskIdMatch[1] || '').trim();
        if (isCanonicalTaskId(taskId)
            && isExplicitChildListMentionPosition(text, backtickedTaskIdMatch.index)) {
            recordFirstTaskMention(taskMentions, taskId, backtickedTaskIdMatch.index + 1);
        }
    }

    const conventionalTaskIdPattern = /(^|[^A-Za-z0-9._-])([Tt]-\d+)(?=$|[^A-Za-z0-9._-])/gu;
    let conventionalTaskIdMatch: RegExpExecArray | null;
    while ((conventionalTaskIdMatch = conventionalTaskIdPattern.exec(text)) !== null) {
        const taskId = conventionalTaskIdMatch[2];
        const mentionIndex = conventionalTaskIdMatch.index + conventionalTaskIdMatch[1].length;
        if (isExplicitChildListMentionPosition(text, mentionIndex)) {
            recordFirstTaskMention(taskMentions, taskId, mentionIndex);
        }
    }

    const referencedTaskIdPattern = new RegExp(
        TASK_QUEUE_TASK_ID_REFERENCE_PATTERN.source,
        TASK_QUEUE_TASK_ID_REFERENCE_PATTERN.flags
    );
    let referencedTaskIdMatch: RegExpExecArray | null;
    while ((referencedTaskIdMatch = referencedTaskIdPattern.exec(text)) !== null) {
        const taskId = referencedTaskIdMatch[2];
        const mentionIndex = referencedTaskIdMatch.index + referencedTaskIdMatch[1].length;
        if (!isCanonicalTaskId(taskId) || /^[Tt]-\d+$/u.test(taskId)) {
            continue;
        }
        if (!isExplicitChildListMentionPosition(text, mentionIndex)) {
            continue;
        }
        recordFirstTaskMention(taskMentions, taskId, mentionIndex);
    }

    for (const taskId of knownTaskIds) {
        const taskIdPattern = buildExactTaskIdReferencePattern(taskId);
        const taskIdMatch = taskIdPattern.exec(text);
        if (taskIdMatch) {
            const mentionIndex = taskIdMatch.index + taskIdMatch[1].length;
            if (!isExplicitChildListMentionPosition(text, mentionIndex)) {
                continue;
            }
            recordFirstTaskMention(taskMentions, taskId, taskIdMatch.index + taskIdMatch[1].length);
        }
    }
    return taskMentions
        .sort((left, right) => left.index - right.index);
}

function isTaskIdCharacter(value: string): boolean {
    return !isTaskIdReferenceBoundary(value);
}

function isExplicitChildContinuationBoundary(text: string, index: number): boolean {
    return isTaskIdReferenceBoundary(text[index - 1]) && /^then\s+continue(?![\w-])/iu.test(text.slice(index));
}

function findExplicitChildSegmentEnd(text: string, startIndex: number): number {
    for (let index = startIndex; index < text.length; index += 1) {
        if (isExplicitChildContinuationBoundary(text, index)) {
            return index;
        }
        const current = text[index];
        if (current === ';' || current === '\n' || current === '|') {
            return index;
        }
        if (current === '.') {
            const previous = text[index - 1] || '';
            const next = text[index + 1] || '';
            if (!(isTaskIdCharacter(previous) && isTaskIdCharacter(next))) {
                return index;
            }
        }
    }
    return text.length;
}

function isParentDerivedReviewFollowUpTaskId(parentTaskId: string | null, childTaskId: string): boolean {
    if (!parentTaskId) {
        return false;
    }
    const prefix = `${parentTaskId}-F`;
    return childTaskId.toLowerCase().startsWith(prefix.toLowerCase())
        && /^[1-9]\d*$/u.test(childTaskId.slice(prefix.length));
}

export function extractExplicitLinkedChildTaskIds(
    notes: string | null,
    knownTaskIds: Iterable<string>,
    parentTaskId: string | null = null
): string[] {
    return extractLinkedChildTaskIds(notes, knownTaskIds, parentTaskId, true);
}

/** The tasks a `Depends on: T-1, T-2;` list in Notes names, in their order. */
export function extractTaskDependencyIds(notes: string | null, knownTaskIds: Iterable<string>): string[] {
    const text = String(notes || '');
    const markers = [...text.matchAll(TASK_QUEUE_DEPENDENCY_MARKER_PATTERN)];
    if (!markers.length) return [];
    const known = [...knownTaskIds];
    const dependencies = new Set<string>();
    for (const marker of markers) {
        const start = marker.index + marker[0].length;
        const segment = text.slice(start, findExplicitChildSegmentEnd(text, start));
        for (const mention of extractChildTaskMentions(segment, known)) dependencies.add(mention.taskId);
    }
    return [...dependencies];
}

export function extractLinkedChildTaskIds(
    notes: string | null,
    knownTaskIds: Iterable<string>,
    parentTaskId: string | null,
    includeReviewFollowUps: boolean
): string[] {
    const text = String(notes || '');
    const childTaskIds: ChildTaskIdMention[] = [];
    const markers = [...text.matchAll(TASK_QUEUE_CHILD_LINK_MARKER_PATTERN)];
    if (!markers.length) return [];
    const knownTaskIdList = [...knownTaskIds];
    for (const [index, markerMatch] of markers.entries()) {
        if (!markerMatch[0].endsWith(':') && !/^child\s+range$/iu.test(markerMatch[0])) {
            // A legacy introduction qualifies only the next heading in its own clause.
            const previous = markers[index - 1];
            const prefix = text.slice(previous ? previous.index + previous[0].length : 0, markerMatch.index);
            // A new "continue via" can introduce a list after "then" ends an earlier clause.
            const intro = [...prefix.matchAll(TASK_QUEUE_CHILD_LINK_INTRO_PATTERN)].at(-1);
            if (!intro || findExplicitChildSegmentEnd(prefix, intro.index) < prefix.length) continue;
        }
        const requiresParentDerivedFollowUp = TASK_QUEUE_REVIEW_FOLLOW_UP_LINK_MARKER_PATTERN.test(markerMatch[0]);
        if (requiresParentDerivedFollowUp && !includeReviewFollowUps) continue;
        // Adjacent lists can share a sentence. Each ID belongs to its own marker.
        const start = markerMatch.index + markerMatch[0].length;
        const end = Math.min(findExplicitChildSegmentEnd(text, start), markers[index + 1]?.index ?? text.length);
        const segment = text.slice(start, end);
        for (const childMention of extractChildTaskMentions(segment, knownTaskIdList)) {
            if (requiresParentDerivedFollowUp
                && !isParentDerivedReviewFollowUpTaskId(parentTaskId, childMention.taskId)) {
                continue;
            }
            recordFirstTaskMention(childTaskIds, childMention.taskId, start + childMention.index);
        }
    }
    return childTaskIds
        .sort((left, right) => left.index - right.index)
        .map((mention) => mention.taskId);
}
