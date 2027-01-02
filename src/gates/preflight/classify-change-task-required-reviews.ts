import {
    REVIEW_CAPABILITY_KEYS,
    getDefaultReviewCapabilities,
    type ReviewCapabilities,
    type ReviewCapabilityKey
} from '../../core/review-capabilities';

export type TaskRequiredReviewDeclarationSource = 'task_queue_notes' | 'task_plan' | 'task_queue_notes_and_task_plan';

export interface TaskRequiredReviewDeclaration {
    source: TaskRequiredReviewDeclarationSource;
    declared_reviews: ReviewCapabilityKey[];
    applied_reviews: ReviewCapabilityKey[];
    skipped_empty_scope_reviews?: ReviewCapabilityKey[];
}

export interface ResolveTaskRequiredReviewDeclarationOptions {
    taskId: string;
    notes: string | null | undefined;
    reviewCapabilities: Partial<ReviewCapabilities>;
}

const LANE_SEPARATOR = '(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)';
const LANE_NAME = `(?:${REVIEW_CAPABILITY_KEYS.join('|')})`;
/** A whole sentence such as "API review required." or "Security and db reviews are required." */
const LANES_REQUIRED_SENTENCE = `${LANE_NAME}(?:${LANE_SEPARATOR}${LANE_NAME})*\\s+reviews?\\s+(?:(?:is|are)\\s+)?required(?=\\s*(?:[.;!\\r\\n]|$))`;
const REQUIRED_REVIEWS_SENTENCE_START = new RegExp(
    '(^|[.!?]\\s+|;\\s*|\\r?\\n[ \\t]*)'
    + `(required\\s+reviews\\b|required\\s+review(?=\\s*:)|reviews(?=\\s*:)|${LANES_REQUIRED_SENTENCE})`, 'gi');
const REQUIRED_REVIEWS_DECLARATION = /^(?:required\s+reviews?|reviews)\s*:\s*([^.!?;\r\n]*)(?:[.!?;\r\n]|$)/i;
// Remove explanations only after a lane, before looking for sentence boundaries inside them.
const LANE_REASON = new RegExp('([:,]\\s*' + LANE_NAME + ')\\s+\\([^()\\r\\n]*\\)(?=\\s*(?:[,.!?;\\r\\n]|$))', 'gi');
const REVIEW_LANE_TOKEN = /^[a-z][a-z0-9_-]*$/i;
// In a per-finding row the generated prefix quotes the parent's evidence and proposed remedy.
const PARENT_FINDING_PREFIX = /^Child of `[^`]+`\. Follow-up from accepted `[^`]+` .*? Remediation: .*? validation_sha256=[a-f0-9]{64};/u;

/** Only automatic selection is restricted. A follow-up owns its Notes and approved plan. */
export function isAutomaticFollowUpLane(lane: string): lane is 'code' | 'test' {
    return lane === 'code' || lane === 'test';
}

export function restrictAutomaticFollowUpReviews(requiredReviews: Record<string, boolean>): void {
    for (const lane of Object.keys(requiredReviews)) {
        if (!isAutomaticFollowUpLane(lane)) requiredReviews[lane] = false;
    }
}

export class TaskRequiredReviewUnavailableError extends Error {
    constructor(taskId: string, lane: string) {
        super(`Task '${taskId}' required-review declaration cannot be honored: review lane '${lane}' `
            + `is unavailable because review-capabilities.${lane} is not enabled. `
            + 'Do not remove or narrow task review requirements to bypass this refusal. '
            + 'Resolve the capability conflict with the operator before continuing.');
        this.name = 'TaskRequiredReviewUnavailableError';
    }
}

export class TaskRequiredReviewSelectionError extends Error {
    constructor(taskId: string, lanes: readonly string[]) {
        super(`Task '${taskId}' preflight omits currently declared required reviews: ${lanes.join(', ')}. `
            + 'Refresh the preflight and affected review cycle through native recovery while preserving all task requirements. '
            + 'Do not edit preflight or receipt evidence to claim these reviews passed.');
        this.name = 'TaskRequiredReviewSelectionError';
    }
}

/**
 * A classified baseline-only preflight with no changed file has nothing a reviewer can read.
 * Declared lanes govern reviewable diffs; this empty scope closes only through audited no-op evidence.
 */
export function isZeroDiffNoReviewablePreflight(preflight: unknown): boolean {
    if (!preflight || typeof preflight !== 'object' || Array.isArray(preflight)) return false;
    const record = preflight as Readonly<Record<string, unknown>>;
    const guardrails = record.profile_guardrails as Readonly<Record<string, unknown>> | null | undefined;
    const zeroDiff = record.zero_diff_guard as Readonly<Record<string, unknown>> | null | undefined;
    return guardrails?.zero_diff_no_reviewable_scope === true
        && zeroDiff?.zero_diff_detected === true
        && zeroDiff.status === 'BASELINE_ONLY'
        && zeroDiff.completion_requires_audited_no_op === true
        && Array.isArray(record.changed_files) && record.changed_files.length === 0;
}

/** Pure comparison: existing preflights must not silently omit task-owned lanes added or previously unrecognized. */
export function assertTaskRequiredReviewSelection(taskId: string, notes: string | null | undefined,
    requiredReviews: unknown, preflight?: unknown): void {
    if (isZeroDiffNoReviewablePreflight(preflight)) return;
    const declaration = resolveTaskRequiredReviewDeclaration({
        taskId, notes, reviewCapabilities: getDefaultReviewCapabilities()
    });
    const selected = requiredReviews && typeof requiredReviews === 'object' && !Array.isArray(requiredReviews)
        ? requiredReviews as Readonly<Record<string, unknown>> : {};
    const recorded = (preflight as { task_required_review_declaration?: Partial<TaskRequiredReviewDeclaration> }
        | null | undefined)?.task_required_review_declaration;
    const missing = (declaration?.applied_reviews || []).filter(lane => selected[lane] !== true && !(
        selected[lane] === false
        && Array.isArray(recorded?.declared_reviews) && recorded.declared_reviews.includes(lane)
        && Array.isArray(recorded.applied_reviews) && !recorded.applied_reviews.includes(lane)
        && Array.isArray(recorded.skipped_empty_scope_reviews) && recorded.skipped_empty_scope_reviews.includes(lane)
    ));
    if (missing.length) throw new TaskRequiredReviewSelectionError(taskId, missing);
}

function formatAllowedReviewLanes(): string {
    return REVIEW_CAPABILITY_KEYS.join(', ');
}

function invalidDeclaration(taskId: string, reason: string): Error {
    return new Error(
        `Task '${taskId}' has invalid TASK.md required-review declaration: ${reason} `
        + `Allowed lanes: ${formatAllowedReviewLanes()}.`
    );
}

export function resolveTaskRequiredReviewDeclaration(
    options: ResolveTaskRequiredReviewDeclarationOptions
): TaskRequiredReviewDeclaration | null {
    const notes = String(options.notes || '').trim().replace(PARENT_FINDING_PREFIX, '').trimStart().replace(LANE_REASON, '$1');
    if (!notes) {
        return null;
    }

    const sentenceStarts = [...notes.matchAll(REQUIRED_REVIEWS_SENTENCE_START)];
    if (sentenceStarts.length === 0) {
        return null;
    }
    const combinedReviews = new Set<string>();
    for (const sentenceStart of sentenceStarts) {
        const lanesRequired = /^(\S.*?)\s+reviews?\s+(?:(?:is|are)\s+)?required$/isu.exec(sentenceStart[2]);
        if (lanesRequired) {
            lanesRequired[1].split(new RegExp(LANE_SEPARATOR, 'i')).forEach(lane => combinedReviews.add(lane.toLowerCase()));
            continue;
        }
        const boundary = sentenceStart[1] || '';
        const markerOffset = (sentenceStart.index || 0) + boundary.length;
        const declarationMatch = REQUIRED_REVIEWS_DECLARATION.exec(notes.slice(markerOffset));
        if (!declarationMatch) {
            throw invalidDeclaration(
                options.taskId,
                'expected the exact form "Required reviews: lane, lane.".'
            );
        }

        const rawLaneList = declarationMatch[1].trim();
        if (!rawLaneList) {
            throw invalidDeclaration(options.taskId, 'the lane list is empty.');
        }

        const rawLanes = rawLaneList.split(',').map((lane) => lane.trim());
        if (rawLanes.some((lane) => !lane || !REVIEW_LANE_TOKEN.test(lane))) {
            throw invalidDeclaration(options.taskId, 'lanes must be non-empty comma-separated identifiers.');
        }

        const declaredReviews = rawLanes.map((lane) => lane.toLowerCase());
        const duplicateLane = declaredReviews.find((lane, index) => declaredReviews.indexOf(lane) !== index);
        if (duplicateLane) {
            throw invalidDeclaration(options.taskId, `lane '${duplicateLane}' is declared more than once.`);
        }
        for (const lane of declaredReviews) combinedReviews.add(lane);
    }

    return buildDeclaration(options.taskId, [...combinedReviews],
        options.reviewCapabilities, 'task_queue_notes',
        (reason) => invalidDeclaration(options.taskId, reason));
}

function buildDeclaration(
    taskId: string,
    declaredReviews: readonly string[],
    reviewCapabilities: Partial<ReviewCapabilities>,
    source: TaskRequiredReviewDeclarationSource,
    invalid: (reason: string) => Error
): TaskRequiredReviewDeclaration {
    const unknownLane = declaredReviews.find((lane) => !REVIEW_CAPABILITY_KEYS.includes(lane as ReviewCapabilityKey));
    if (unknownLane) {
        throw invalid(`unknown lane '${unknownLane}'.`);
    }

    const typedReviews = declaredReviews as ReviewCapabilityKey[];
    const unavailableLane = typedReviews.find((lane) => reviewCapabilities[lane] !== true);
    if (unavailableLane) {
        throw new TaskRequiredReviewUnavailableError(taskId, unavailableLane);
    }

    return {
        source,
        declared_reviews: [...typedReviews],
        applied_reviews: [...typedReviews]
    };
}

/** Lanes declared in the task's approved, authenticated JSON plan (`required_reviews`). */
export function resolveTaskPlanRequiredReviewDeclaration(options: {
    taskId: string;
    requiredReviews: readonly string[] | null | undefined;
    reviewCapabilities: Partial<ReviewCapabilities>;
}): TaskRequiredReviewDeclaration | null {
    if (!options.requiredReviews || options.requiredReviews.length === 0) {
        return null;
    }
    return buildDeclaration(options.taskId, options.requiredReviews,
        options.reviewCapabilities, 'task_plan',
        (reason) => new Error(`Task '${options.taskId}' has invalid task-plan required_reviews: ${reason} `
            + `Allowed lanes: ${formatAllowedReviewLanes()}.`));
}

/** Union of the lanes declared in the Notes and plan. */
export function mergeTaskRequiredReviewDeclarations(
    notesDeclaration: TaskRequiredReviewDeclaration | null,
    planDeclaration: TaskRequiredReviewDeclaration | null
): TaskRequiredReviewDeclaration | null {
    if (!notesDeclaration || !planDeclaration) {
        return notesDeclaration || planDeclaration;
    }
    const lanes = [...new Set([...notesDeclaration.declared_reviews, ...planDeclaration.declared_reviews])];
    const applied = new Set([...notesDeclaration.applied_reviews, ...planDeclaration.applied_reviews]);
    return {
        source: 'task_queue_notes_and_task_plan',
        declared_reviews: lanes,
        applied_reviews: lanes.filter((lane) => applied.has(lane))
    };
}

export function applyTaskRequiredReviewDeclaration(
    requiredReviews: Record<string, boolean>,
    declaration: TaskRequiredReviewDeclaration,
    hasReviewScope: (lane: ReviewCapabilityKey) => boolean
): void {
    const appliedReviews: ReviewCapabilityKey[] = [];
    const skippedReviews: ReviewCapabilityKey[] = [];
    for (const lane of declaration.declared_reviews) {
        // A declaration only raises a lane; an empty scope never lowers a lane required elsewhere.
        if (hasReviewScope(lane)) requiredReviews[lane] = true;
        (requiredReviews[lane] === true ? appliedReviews : skippedReviews).push(lane);
    }
    declaration.applied_reviews = appliedReviews;
    if (skippedReviews.length > 0) declaration.skipped_empty_scope_reviews = skippedReviews;
    else delete declaration.skipped_empty_scope_reviews;
}
