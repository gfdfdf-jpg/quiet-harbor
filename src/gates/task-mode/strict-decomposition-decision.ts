import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readInvocationFileBytes } from '../../core/invocation-file-observation';

import { assertValidTaskId } from '../../gate-runtime/task-events';
import {
    isPathRealpathInsideRoot,
    joinOrchestratorPath,
    normalizePath,
    resolvePathInsideRepo,
    stringSha256,
    toStringArray
} from '../shared/helpers';
import { validateStrictDecompositionWorkPackageFindingSources } from './strict-decomposition-work-package-contract';
import {
    resolveEffectiveStrictDecompositionFileCap,
    type StrictDecompositionRecheckBaseline
} from './strict-decomposition-plan-conformance';
import { buildStrictDecompositionDecisionArtifact, normalizeShortKebab } from './strict-decomposition-decision-artifact';

export {
    STRICT_DECOMPOSITION_REVIEW_TYPES,
    type StrictDecompositionReviewType,
    type StrictDecompositionWorkPackageContract
} from './strict-decomposition-work-package-contract';
export {
    buildStrictDecompositionDecisionArtifact,
    normalizeEstimatedChangedFiles,
    normalizeStrictDecompositionDecision,
    STRICT_DECOMPOSITION_DECISIONS,
    type BuildStrictDecompositionDecisionArtifactOptions,
    type StrictDecompositionDecision,
    type StrictDecompositionDecisionArtifact,
    type StrictDecompositionProposedChild
} from './strict-decomposition-decision-artifact';

export interface StrictDecompositionDecisionEvidenceResult {
    task_id: string | null;
    evidence_path: string | null;
    evidence_hash: string | null;
    evidence_status: string;
    evidence_outcome: string | null;
    evidence_task_id: string | null;
    evidence_source: string | null;
    decision: string | null;
    task_profile: string | null;
    task_summary_sha256: string | null;
    expected_review_types: string[];
    proposed_child_task_ids: string[];
    child_task_profile: string | null;
    work_package_task_ids: string[];
    work_package_root_cause_areas: string[];
    finding_obligation_ids: string[];
    work_package_contract_sha256: string | null;
    reason: string | null;
    estimated_changed_files: number | null;
    plan_file_cap: number | null;
    recheck_baseline: StrictDecompositionRecheckBaseline | null;
}

export function resolveStrictDecompositionDecisionArtifactPath(
    repoRoot: string,
    taskId: string,
    artifactPath = ''
): string {
    const explicitPath = String(artifactPath || '').trim();
    if (explicitPath) {
        const resolvedPath = resolvePathInsideRepo(explicitPath, repoRoot, {
            allowMissing: true,
            enforceInside: true
        });
        if (!resolvedPath) {
            throw new Error('StrictDecompositionDecisionArtifactPath must not be empty.');
        }
        if (!isPathRealpathInsideRoot(resolvedPath, repoRoot, { allowMissing: true })) {
            throw new Error(`StrictDecompositionDecisionArtifactPath must stay inside repo root after realpath resolution: ${normalizePath(resolvedPath)}`);
        }
        return resolvedPath;
    }
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-strict-decomposition-decision.json`));
}

function buildUnknownEvidence(taskId: string | null): StrictDecompositionDecisionEvidenceResult {
    return {
        task_id: taskId,
        evidence_path: null,
        evidence_hash: null,
        evidence_status: 'UNKNOWN',
        evidence_outcome: null,
        evidence_task_id: null,
        evidence_source: null,
        decision: null,
        task_profile: null,
        task_summary_sha256: null,
        expected_review_types: [],
        proposed_child_task_ids: [],
        child_task_profile: null,
        work_package_task_ids: [],
        work_package_root_cause_areas: [],
        finding_obligation_ids: [],
        work_package_contract_sha256: null,
        reason: null,
        estimated_changed_files: null,
        plan_file_cap: null,
        recheck_baseline: null
    };
}

/** The trimmed, non-empty text of one field across a recorded list; anything but objects is skipped. */
function readEntryTexts(entries: unknown, field: string): string[] {
    if (!Array.isArray(entries)) return [];
    return entries
        .map((entry) => (entry && typeof entry === 'object' ? String((entry as Record<string, unknown>)[field] || '').trim() : ''))
        .filter(Boolean);
}

/** Copies what the artifact claims; nothing here is validated yet. */
function projectRecordedDecision(result: StrictDecompositionDecisionEvidenceResult, artifactObject: Record<string, unknown>): void {
    result.evidence_status = String(artifactObject.status || '').trim().toUpperCase();
    result.evidence_outcome = String(artifactObject.outcome || '').trim().toUpperCase();
    result.evidence_task_id = String(artifactObject.task_id || '').trim() || null;
    result.evidence_source = String(artifactObject.event_source || '').trim() || null;
    result.decision = String(artifactObject.decision || '').trim() || null;
    result.task_profile = String(artifactObject.task_profile || '').trim() || null;
    result.task_summary_sha256 = String(artifactObject.task_summary_sha256 || '').trim().toLowerCase() || null;
    result.expected_review_types = toStringArray(artifactObject.expected_review_types, { trimValues: true });
    result.proposed_child_task_ids = readEntryTexts(artifactObject.proposed_children, 'task_id');
    const rawWorkPackageContract = artifactObject.work_package_contract;
    if (rawWorkPackageContract && typeof rawWorkPackageContract === 'object' && !Array.isArray(rawWorkPackageContract)) {
        const contractRecord = rawWorkPackageContract as Record<string, unknown>;
        result.work_package_task_ids = readEntryTexts(contractRecord.work_packages, 'task_id');
        result.work_package_root_cause_areas = readEntryTexts(contractRecord.work_packages, 'root_cause_area');
        result.finding_obligation_ids = readEntryTexts(contractRecord.finding_obligations, 'obligation_id');
    }
    result.work_package_contract_sha256 = String(artifactObject.work_package_contract_sha256 || '').trim().toLowerCase() || null;
    result.reason = String(artifactObject.reason || '').trim() || null;
}

/** The refusal for an artifact that does not record a passed decision of this task, or null. */
function assessRecordedOutcome(
    result: StrictDecompositionDecisionEvidenceResult,
    taskId: string,
    proposedChildren: unknown
): string | null {
    if (result.evidence_task_id !== taskId) return 'EVIDENCE_TASK_MISMATCH';
    if ((result.evidence_source || '').toLowerCase() !== 'strict-decomposition-decision') return 'EVIDENCE_SOURCE_INVALID';
    if (result.evidence_status !== 'PASSED' || result.evidence_outcome !== 'PASS') return 'EVIDENCE_NOT_PASS';
    if (Array.isArray(proposedChildren) && proposedChildren.some((child) => !child || typeof child !== 'object')) {
        return 'EVIDENCE_INVALID: Proposed child entries must be objects.';
    }
    return null;
}

/**
 * Rebuilds the decision from its recorded inputs, fills the derived fields of the result and returns the digest of the
 * recorded summary. Throws when the artifact does not match its rebuilt form.
 */
function verifyRebuiltDecision(
    repoRoot: string,
    taskId: string,
    artifactObject: Record<string, unknown>,
    result: StrictDecompositionDecisionEvidenceResult
): string {
    const rebuiltArtifact = buildStrictDecompositionDecisionArtifact({
        taskId,
        decision: artifactObject.decision,
        taskProfile: artifactObject.task_profile,
        taskSummary: artifactObject.task_summary,
        reason: artifactObject.reason,
        scopeRisk: artifactObject.scope_risk,
        expectedReviewTypes: (artifactObject.expected_review_types_declared_none === true)
            ? ['none']
            : artifactObject.expected_review_types,
        atomicityConstraints: artifactObject.atomicity_constraints,
        proposedChildTaskIds: result.proposed_child_task_ids,
        workPackageContract: artifactObject.work_package_contract,
        parentCompletionPolicy: artifactObject.parent_completion_policy,
        estimatedChangedFiles: artifactObject.estimated_changed_files,
        planDispositions: artifactObject.plan_dispositions,
        planCapRevision: artifactObject.plan_cap_revision,
        taskPlan: artifactObject.task_plan,
        recheckBaseline: artifactObject.recheck_baseline
    });
    result.estimated_changed_files = rebuiltArtifact.estimated_changed_files ?? null;
    result.plan_file_cap = resolveEffectiveStrictDecompositionFileCap(rebuiltArtifact.task_plan ?? null,
        rebuiltArtifact.plan_cap_revision?.justification ?? null);
    result.recheck_baseline = rebuiltArtifact.recheck_baseline ?? null;
    if (result.work_package_contract_sha256 !== rebuiltArtifact.work_package_contract_sha256) {
        throw new Error('WorkPackageContract sha256 is missing or mismatched.');
    }
    const childProfile = rebuiltArtifact.proposed_children[0]?.profile || 'strict';
    if (Array.isArray(artifactObject.proposed_children)) {
        for (const child of artifactObject.proposed_children) {
            const declaredProfile = (child as Record<string, unknown>).profile;
            if (typeof declaredProfile !== 'string' || declaredProfile.trim().toLowerCase() !== childProfile) {
                throw new Error(`Proposed child profile must be ${childProfile}.`);
            }
        }
    }
    result.child_task_profile = rebuiltArtifact.proposed_children.length > 0 ? childProfile : null;
    if (rebuiltArtifact.work_package_contract) {
        const sourceViolations = validateStrictDecompositionWorkPackageFindingSources(
            repoRoot,
            taskId,
            rebuiltArtifact.work_package_contract
        );
        if (sourceViolations.length > 0) {
            throw new Error(sourceViolations.join(' '));
        }
    }
    return rebuiltArtifact.task_summary_sha256;
}

/** A split always binds its recorded summary; an expected summary must match in every decision. */
function assessTaskSummary(
    result: StrictDecompositionDecisionEvidenceResult,
    recordedSummarySha: string,
    expectedTaskSummary: string,
    expectedSplitSummary: string
): string | null {
    const isSplit = result.decision === 'split-required';
    const expectedSummaryText = String((isSplit ? expectedSplitSummary : expectedTaskSummary) || '').trim();
    if (!expectedSummaryText && !isSplit) return null;
    if (!result.task_summary_sha256) return 'EVIDENCE_TASK_SUMMARY_HASH_MISSING';
    return (isSplit && result.task_summary_sha256 !== recordedSummarySha)
        || (expectedSummaryText && result.task_summary_sha256 !== stringSha256(expectedSummaryText))
        ? 'EVIDENCE_TASK_SUMMARY_MISMATCH' : null;
}

export function getStrictDecompositionDecisionEvidence(
    repoRoot: string,
    taskId: string | null,
    artifactPath = '',
    expectedTaskSummary = '',
    expectedTaskProfile = '',
    expectedSplitSummary = expectedTaskSummary,
    capturedArtifactBytes?: Buffer
): StrictDecompositionDecisionEvidenceResult {
    const result = buildUnknownEvidence(taskId);
    if (!taskId) {
        result.evidence_status = 'TASK_ID_MISSING';
        return result;
    }

    const resolvedTaskId = assertValidTaskId(taskId);
    result.task_id = resolvedTaskId;
    const resolvedPath = resolveStrictDecompositionDecisionArtifactPath(repoRoot, resolvedTaskId, artifactPath);
    result.evidence_path = normalizePath(resolvedPath);
    if (!capturedArtifactBytes && (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile())) {
        result.evidence_status = 'EVIDENCE_FILE_MISSING';
        return result;
    }

    let artifactObject: Record<string, unknown>;
    try {
        const bytes = capturedArtifactBytes ?? readInvocationFileBytes(resolvedPath);
        artifactObject = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
        result.evidence_hash = createHash('sha256').update(bytes).digest('hex');
    } catch {
        result.evidence_status = 'EVIDENCE_INVALID_JSON';
        return result;
    }

    projectRecordedDecision(result, artifactObject);
    const outcomeRefusal = assessRecordedOutcome(result, resolvedTaskId, artifactObject.proposed_children);
    if (outcomeRefusal) {
        result.evidence_status = outcomeRefusal;
        return result;
    }

    let recordedSummarySha: string;
    try {
        recordedSummarySha = verifyRebuiltDecision(repoRoot, resolvedTaskId, artifactObject, result);
    } catch (error) {
        result.evidence_status = error instanceof Error
            ? `EVIDENCE_INVALID: ${error.message}`
            : 'EVIDENCE_INVALID';
        return result;
    }

    const summaryRefusal = assessTaskSummary(result, recordedSummarySha, expectedTaskSummary, expectedSplitSummary);
    if (summaryRefusal) {
        result.evidence_status = summaryRefusal;
        return result;
    }

    const expectedProfile = normalizeShortKebab(expectedTaskProfile);
    if (expectedProfile && normalizeShortKebab(result.task_profile) !== expectedProfile) {
        result.evidence_status = 'EVIDENCE_TASK_PROFILE_MISMATCH';
        return result;
    }

    result.evidence_status = 'PASS';
    return result;
}
