import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { revertedSupportingDocs } from '../scope/docs-only-delta-readiness';
import { fileSha256, normalizePath, parseBool, toStringArray } from '../shared/helpers';
import {
    INTERNAL_CHANGELOG_PATH,
    describeInternalCloseoutEvidencePath,
    getInternalCloseoutEvidenceKind,
    normalizeDocImpactInputPath,
    readInternalCloseoutEvidence
} from './doc-impact-internal-evidence';

export { getInternalCloseoutEvidenceKind, normalizeDocImpactInputPath } from './doc-impact-internal-evidence';

/** Valid decision values for the doc-impact gate. */
export const VALID_DOC_IMPACT_DECISIONS: readonly string[] = Object.freeze([
    'DOCS_UPDATED',
    'NO_DOC_UPDATES'
]);

function normalizeDecisionShape(value: string): string {
    return value.replace(/[^A-Z0-9]+/g, '');
}

function suggestDocImpactDecision(decision: string): string | null {
    const shape = normalizeDecisionShape(decision);
    if (/^(DOCS?|DOCUMENTS?|DOCUMENTATION)UPDATE(?:D|S)?(?:COMPLETE)?$/.test(shape)) return 'DOCS_UPDATED';
    if (/^NO(DOCS?|DOCUMENTS?|DOCUMENTATION)UPDATE(?:D|S)?(?:COMPLETE)?$/.test(shape)) return 'NO_DOC_UPDATES';
    return null;
}

function buildUnknownDecisionViolation(decision: string): string {
    const validValues = VALID_DOC_IMPACT_DECISIONS.join(', ');
    const suggestedDecision = suggestDocImpactDecision(decision);
    if (suggestedDecision === 'DOCS_UPDATED') {
        return (
            `Unknown decision '${decision}'. Valid values: ${validValues}. ` +
            'Did you mean --decision "DOCS_UPDATED"? Pair it with --docs-updated <path> ' +
            'for each user-facing doc and set --changelog-updated true when the changelog changed.'
        );
    }
    if (suggestedDecision === 'NO_DOC_UPDATES') {
        return (
            `Unknown decision '${decision}'. Valid values: ${validValues}. ` +
            'Did you mean --decision "NO_DOC_UPDATES"? Use it only when no user-facing docs changed ' +
            'with --behavior-changed false --changelog-updated false, or provide internal closeout evidence ' +
            'for internal-only behavior changes.'
        );
    }
    return (
        `Unknown decision '${decision}'. Valid values: ${validValues}. ` +
        'Use --decision "DOCS_UPDATED" with --docs-updated <path> for user-facing documentation changes, ' +
        'or --decision "NO_DOC_UPDATES" only when no user-facing docs changed.'
    );
}

export function validatePreflightForDocImpact(preflightPath: string, explicitTaskId: string) {
    let preflight;
    try {
        preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
    } catch {
        throw new Error(`Preflight artifact is not valid JSON: ${preflightPath}`);
    }

    const errors: string[] = [];
    let resolvedTaskId: string | null = null;
    if (explicitTaskId && explicitTaskId.trim()) {
        try {
            resolvedTaskId = assertValidTaskId(explicitTaskId);
        } catch (exc: unknown) {
            const message = exc instanceof Error ? exc.message : String(exc);
            errors.push(String(message));
        }
    }

    let preflightTaskId: string | null = String(preflight.task_id || '').trim();
    if (preflightTaskId) {
        try {
            preflightTaskId = assertValidTaskId(preflightTaskId);
        } catch (exc: unknown) {
            const message = exc instanceof Error ? exc.message : String(exc);
            errors.push(`preflight.task_id: ${message}`);
            preflightTaskId = null;
        }
    } else {
        preflightTaskId = null;
    }

    if (resolvedTaskId && preflightTaskId && resolvedTaskId !== preflightTaskId) {
        errors.push(`TaskId '${resolvedTaskId}' does not match preflight.task_id '${preflightTaskId}'.`);
    }
    if (!resolvedTaskId && preflightTaskId) resolvedTaskId = preflightTaskId;
    if (!resolvedTaskId) {
        errors.push('TaskId is required and must be provided either via --task-id or preflight.task_id.');
    }

    return {
        preflight,
        resolved_task_id: resolvedTaskId,
        preflight_path: path.resolve(preflightPath),
        preflight_hash: fileSha256(path.resolve(preflightPath)),
        errors
    };
}

export interface AssessDocImpactOptions {
    preflightPath: string;
    taskId?: string;
    decision?: string;
    behaviorChanged?: unknown;
    changelogUpdated?: unknown;
    internalChangelogUpdated?: unknown;
    projectMemoryUpdated?: unknown;
    projectMemoryUpdateNotNeeded?: unknown;
    sensitiveReviewed?: unknown;
    docsUpdated?: unknown;
    rationale?: string;
    repoRoot?: string;
}

/** The operator's normalized answers. */
interface DocImpactClaims {
    decision: string;
    behaviorChanged: boolean;
    changelogUpdated: boolean;
    internalChangelogUpdated: boolean;
    projectMemoryUpdated: boolean;
    projectMemoryUpdateNotNeeded: boolean;
    sensitiveReviewed: boolean;
    docsUpdated: string[];
    rationale: string;
}

function normalizeDocImpactClaims(options: AssessDocImpactOptions): DocImpactClaims {
    return {
        decision: (options.decision || 'NO_DOC_UPDATES').trim().toUpperCase(),
        behaviorChanged: parseBool(options.behaviorChanged),
        changelogUpdated: parseBool(options.changelogUpdated),
        internalChangelogUpdated: parseBool(options.internalChangelogUpdated),
        projectMemoryUpdated: parseBool(options.projectMemoryUpdated),
        projectMemoryUpdateNotNeeded: parseBool(options.projectMemoryUpdateNotNeeded),
        sensitiveReviewed: parseBool(options.sensitiveReviewed),
        docsUpdated: [...new Set(toStringArray(options.docsUpdated, { trimValues: true }).filter(Boolean))].sort(),
        rationale: (options.rationale || '').trim()
    };
}

function collectDecisionViolations(decision: string, rationale: string): string[] {
    const violations: string[] = [];
    // Reject unknown decision values (fail-closed).
    if (!VALID_DOC_IMPACT_DECISIONS.includes(decision)) {
        violations.push(buildUnknownDecisionViolation(decision));
    }
    if (!rationale || rationale.length < 12) {
        violations.push('Rationale is required (>= 12 chars).');
    }
    return violations;
}

function collectInternalEvidenceViolations(
    claims: DocImpactClaims, internalChangelogFound: boolean, taskId: string
): string[] {
    const violations: string[] = [];
    if (claims.projectMemoryUpdated && claims.projectMemoryUpdateNotNeeded) {
        violations.push('ProjectMemoryUpdated=true is incompatible with ProjectMemoryUpdateNotNeeded=true.');
    }
    if (claims.internalChangelogUpdated && !internalChangelogFound) {
        violations.push(
            `InternalChangelogUpdated=true requires task-scoped durable evidence in ${INTERNAL_CHANGELOG_PATH} containing task id '${taskId}'.`
        );
    }
    return violations;
}

function collectDocsUpdatedViolations(
    decision: string, docsUpdated: readonly string[], repoRoot: string | undefined
): string[] {
    const violations: string[] = [];
    if (decision === 'DOCS_UPDATED' && !docsUpdated.length) {
        violations.push('Decision DOCS_UPDATED requires non-empty docs_updated list.');
    }
    const internalCloseoutDocsUpdated = docsUpdated.filter((entry) => (
        getInternalCloseoutEvidenceKind(entry, repoRoot) !== null
    ));
    if (internalCloseoutDocsUpdated.length > 0) {
        violations.push(
            'docs_updated is reserved for user-facing documentation. Internal closeout evidence must use explicit fields: ' +
            internalCloseoutDocsUpdated.map((entry) => describeInternalCloseoutEvidencePath(entry, repoRoot)).join(', ') + '.'
        );
    }
    return violations;
}

function collectBehaviorViolations(claims: DocImpactClaims, internalChangelogFound: boolean): string[] {
    const { decision, behaviorChanged, changelogUpdated } = claims;
    const violations: string[] = [];
    // Internal closeout evidence documents behavior only for a known decision.
    const documentedInternally = VALID_DOC_IMPACT_DECISIONS.includes(decision)
        && (internalChangelogFound || claims.projectMemoryUpdated || claims.projectMemoryUpdateNotNeeded);
    if (behaviorChanged && decision !== 'DOCS_UPDATED' && !documentedInternally) {
        violations.push('BehaviorChanged=true requires Decision=DOCS_UPDATED or internal closeout evidence.');
    }
    if (behaviorChanged && !changelogUpdated && !documentedInternally) {
        violations.push('BehaviorChanged=true requires ChangelogUpdated=true or internal closeout evidence.');
    }

    // NO_DOC_UPDATES contract: docs_updated, changelog_updated, and
    // behavior_changed must all be unset / false unless behavior is documented
    // through explicit internal closeout evidence.
    if (decision === 'NO_DOC_UPDATES') {
        if (claims.docsUpdated.length > 0) {
            violations.push('Decision NO_DOC_UPDATES is incompatible with a non-empty docs_updated list.');
        }
        if (changelogUpdated) {
            violations.push('Decision NO_DOC_UPDATES is incompatible with ChangelogUpdated=true.');
        }
        if (behaviorChanged && !documentedInternally) {
            violations.push('Decision NO_DOC_UPDATES is incompatible with BehaviorChanged=true.');
        }
    }
    return violations;
}

function collectSensitiveScopeViolations(claims: DocImpactClaims, sensitiveTriggers: readonly string[]): string[] {
    if (sensitiveTriggers.length === 0 || claims.decision !== 'NO_DOC_UPDATES' || claims.sensitiveReviewed) {
        return [];
    }
    return [
        `Sensitive scope triggers detected (${sensitiveTriggers.join(', ')}): NO_DOC_UPDATES requires ` +
        '--sensitive-scope-reviewed true with rationale explaining why no documentation updates are needed.'
    ];
}

/**
 * Run doc-impact gate assessment.
 * Produces the canonical doc-impact gate output shape.
 */
export function assessDocImpact(options: AssessDocImpactOptions) {
    const { repoRoot } = options;
    const taskId = options.taskId || '';
    const claims = normalizeDocImpactClaims(options);
    const validated = validatePreflightForDocImpact(options.preflightPath, taskId);
    const resolvedTaskId = validated.resolved_task_id;
    const reverted = repoRoot ? revertedSupportingDocs(repoRoot, validated.preflight) : [];
    if (reverted.length) {
        claims.docsUpdated = claims.docsUpdated.filter(file => !reverted.includes(normalizeDocImpactInputPath(file, repoRoot)));
    }
    const internalEvidence = readInternalCloseoutEvidence(repoRoot, resolvedTaskId || '', claims);
    const internalChangelogFound = internalEvidence.internal_changelog_path !== null;

    const triggers = (validated.preflight || {}).triggers || {};
    const sensitiveTriggersFired = ['api', 'security', 'infra', 'dependency', 'db'].filter((name) => triggers[name]);

    const errors = [
        ...validated.errors,
        ...collectDecisionViolations(claims.decision, claims.rationale),
        ...collectInternalEvidenceViolations(claims, internalChangelogFound, resolvedTaskId || taskId),
        ...collectDocsUpdatedViolations(claims.decision, claims.docsUpdated, repoRoot),
        ...collectBehaviorViolations(claims, internalChangelogFound),
        ...collectSensitiveScopeViolations(claims, sensitiveTriggersFired)
    ];
    const status = errors.length > 0 ? 'FAILED' : 'PASSED';
    const outcome = errors.length > 0 ? 'FAIL' : 'PASS';

    return {
        timestamp_utc: new Date().toISOString(),
        event_source: 'doc-impact-gate',
        task_id: resolvedTaskId,
        status,
        outcome,
        preflight_path: normalizePath(validated.preflight_path),
        preflight_hash_sha256: validated.preflight_hash,
        decision: claims.decision,
        behavior_changed: claims.behaviorChanged,
        changelog_updated: claims.changelogUpdated,
        internal_changelog_updated: claims.internalChangelogUpdated,
        project_memory_updated: claims.projectMemoryUpdated,
        project_memory_update_not_needed: claims.projectMemoryUpdateNotNeeded,
        internal_closeout_evidence: {
            internal_changelog_updated: claims.internalChangelogUpdated,
            project_memory_updated: claims.projectMemoryUpdated,
            project_memory_update_not_needed: claims.projectMemoryUpdateNotNeeded,
            ...internalEvidence
        },
        sensitive_triggers_detected: sensitiveTriggersFired,
        sensitive_scope_reviewed: claims.sensitiveReviewed,
        docs_updated: claims.docsUpdated,
        ...(reverted.length ? { reverted_supporting_docs: reverted } : {}),
        rationale: claims.rationale,
        violations: errors
    };
}
