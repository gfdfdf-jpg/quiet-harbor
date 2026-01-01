import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import type { ReviewFollowUpMaterializationMode } from '../../policy/profile-resolver';
import { parseReviewEvidenceLocation } from '../review/review-coverage-contract';
import { resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence } from '../review/review-finding-disposition';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import type { ReviewFindingsValidationArtifact } from '../review/review-findings-validation-artifact';
import { readReviewArtifactJsonRecord, resolveRetainedGroupedObligations } from '../review/review-follow-up-history';
import {
    normalizeSha256,
    publishedFollowUpArtifactMatchesCurrentTaskQueue,
    type TaskQueueFollowUpFingerprintIndex
} from '../review/review-follow-up-queue';
import { isPathRealpathInsideRoot, normalizePath } from '../shared/helpers';
import { resolveAuthenticatedReviewFollowUpSources } from './next-step-review-follow-up-sources';
import type { CurrentReviewFollowUpMaterializationBinding } from './next-step-review-materialization-binding';
import { resolveAuthenticatedReviewReceiptSnapshot } from './next-step-review-receipt-snapshot';

const REVIEW_FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

function evidenceLocationToScopeFile(repoRoot: string, location: unknown): string | null {
    const normalizedLocation = normalizePath(String(location || '').trim());
    const candidate = /:\d+:\d+$/u.test(normalizedLocation)
        ? normalizedLocation.replace(/:\d+:\d+$/u, '')
        : parseReviewEvidenceLocation(normalizedLocation)?.filePath ?? normalizedLocation;
    if (!candidate) {
        return null;
    }
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedPath = path.isAbsolute(candidate)
        ? path.resolve(candidate)
        : path.resolve(resolvedRoot, candidate);
    const relativePath = normalizePath(path.relative(resolvedRoot, resolvedPath));
    if (
        !relativePath
        || relativePath === '.'
        || path.isAbsolute(relativePath)
        || relativePath.split('/').includes('..')
        || !isPathRealpathInsideRoot(resolvedPath, resolvedRoot, { allowMissing: true })
    ) {
        return null;
    }
    return relativePath;
}

function collectValidatedFollowUpEvidenceLocations(
    validationArtifact: ReviewFindingsValidationArtifact,
    followUpItems: readonly Record<string, unknown>[]
): { locations: string[]; missingItemKeys: string[] } {
    const inventory = validationArtifact.validation_result.normalized_inventory;
    const evidenceByItem = new Map<string, readonly string[]>();
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        for (const finding of inventory.findings_by_severity[severity]) {
            evidenceByItem.set(`finding\u0000${finding.id}`, finding.evidence_locations);
        }
    }
    for (const residualRisk of inventory.residual_risks) {
        evidenceByItem.set(`residual_risk\u0000${residualRisk.id}`, residualRisk.evidence_locations);
    }
    const locations: string[] = [];
    const missingItemKeys: string[] = [];
    for (const item of followUpItems) {
        const kind = String(item.source_item_kind || '').trim();
        const id = String(item.source_item_id || '').trim();
        const key = `${kind}\u0000${id}`;
        const itemLocations = evidenceByItem.get(key);
        if (!itemLocations) {
            missingItemKeys.push(`${kind}:${id}`);
            continue;
        }
        locations.push(...itemLocations);
    }
    return {
        locations: [...new Set(locations)].sort(),
        missingItemKeys
    };
}

function artifactMatchesCurrentBinding(
    followUpArtifact: Record<string, unknown>,
    materializationMode: ReviewFollowUpMaterializationMode,
    binding: CurrentReviewFollowUpMaterializationBinding
): boolean {
    const policy = isPlainRecord(followUpArtifact.materialization_policy) ? followUpArtifact.materialization_policy : null;
    return policy?.mode === materializationMode
        && policy.mode === binding.mode
        && normalizeSha256(policy.snapshot_hash) === binding.snapshotHash
        && normalizeSha256(policy.cycle_id) === binding.cycleId
        && normalizeSha256(policy.group_fingerprint) === binding.groupFingerprint;
}

interface FollowUpArtifactScopeOptions {
    repoRoot: string;
    taskQueueEntries: ReadonlyMap<string, TaskQueueEntry>;
    taskQueueIndex: TaskQueueFollowUpFingerprintIndex;
    parentTaskId: string;
    childTaskId: string;
    reviewType: string;
    followUpArtifactPath: string;
    expectedFollowUpCount: number;
    materializationMode: ReviewFollowUpMaterializationMode;
    currentMaterializationBinding: CurrentReviewFollowUpMaterializationBinding & { authenticatedPreflight: Record<string, unknown> };
}

interface FollowUpArtifactScope {
    files: string[];
    diagnostics: string[];
    items?: Record<string, unknown>[];
}

/** The files one authenticated follow-up artifact assigns to the child task. */
export function resolveAuthenticatedReviewFollowUpArtifactScope(options: FollowUpArtifactScopeOptions): FollowUpArtifactScope {
    const { repoRoot, parentTaskId, reviewType, followUpArtifactPath, materializationMode, currentMaterializationBinding } = options;
    const label = `${materializationMode === 'grouped_by_parent' ? 'Grouped' : 'Per-finding'} ${reviewType} follow-up`;
    const rejected = (diagnostics: string[]) => ({ files: [], diagnostics });
    const followUpArtifact = readReviewArtifactJsonRecord(followUpArtifactPath);
    if (!followUpArtifact) {
        return rejected([`${label} provenance is incomplete or unreadable.`]);
    }
    if (!artifactMatchesCurrentBinding(followUpArtifact, materializationMode, currentMaterializationBinding)) {
        return rejected([`${label} materialization policy does not match the current parent snapshot and cycle.`]);
    }
    const { evidence: receiptEvidence, diagnostics: receiptDiagnostics } = resolveAuthenticatedReviewReceiptSnapshot({
        repoRoot, taskId: parentTaskId, reviewType, followUpArtifact, currentMaterializationBinding
    });
    if (!receiptEvidence) {
        return rejected(receiptDiagnostics);
    }
    const sources = resolveAuthenticatedReviewFollowUpSources({
        repoRoot, parentTaskId, reviewType, followUpArtifact, followUpArtifactPath, receiptEvidence,
        currentMaterializationBinding
    });
    if (!sources.validationArtifact || !sources.dispositionArtifact || !sources.dispositionArtifactSha256) {
        return rejected(sources.diagnostics);
    }
    const sourceValidation = followUpArtifact.source_validation as Record<string, unknown>;
    const dispositionEvidence = validateReviewFindingsDispositionEvidence({
        repoRoot, receipt: receiptEvidence.receipt,
        receiptPath: receiptEvidence.canonicalReceiptPath,
        reviewArtifactPath: receiptEvidence.reviewArtifactPath,
        expectedTaskId: parentTaskId, expectedReviewType: reviewType,
        validationArtifact: sources.validationArtifact,
        validationArtifactPath: String(sourceValidation.artifact_path),
        validationArtifactSha256: String(sourceValidation.artifact_sha256),
        policyResolution: resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receiptEvidence.receipt),
        expectedReceiptPath: receiptEvidence.canonicalReceiptPath,
        expectedReceiptSha256: receiptEvidence.receiptSha256,
        preferSnapshot: true,
        authenticatedPreflight: currentMaterializationBinding.authenticatedPreflight,
        taskQueueRows: countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:1249', [...options.taskQueueEntries.values()]).map((row) => (countNextStepWork('visit:next-step-review-artifact-readers:event:1249'), ({ taskId: row.taskId, notes: row.notes })))
    });
    if (!dispositionEvidence.valid || !dispositionEvidence.follow_up_artifact_path
        || path.resolve(dispositionEvidence.follow_up_artifact_path) !== path.resolve(followUpArtifactPath)) {
        return rejected(dispositionEvidence.violations);
    }
    if (!publishedFollowUpArtifactMatchesCurrentTaskQueue({
        artifact: followUpArtifact,
        dispositionArtifact: sources.dispositionArtifact as unknown as Record<string, unknown>,
        dispositionArtifactSha256: sources.dispositionArtifactSha256,
        repoRoot,
        taskId: parentTaskId,
        reviewType,
        expectedFollowUpCount: options.expectedFollowUpCount,
        materializationMode,
        followUpArtifactPath,
        expectedGroupedChildTaskId: materializationMode === 'grouped_by_parent' ? options.childTaskId : undefined,
        taskQueueFollowUpFingerprintIndex: options.taskQueueIndex
    })) {
        return rejected([`${label} artifact does not match its current TASK.md binding.`]);
    }
    return collectChildScopeFiles(options, followUpArtifact, sources.validationArtifact, label);
}

function collectChildScopeFiles(
    options: FollowUpArtifactScopeOptions,
    followUpArtifact: Record<string, unknown>,
    validationArtifact: ReviewFindingsValidationArtifact,
    label: string
): FollowUpArtifactScope {
    const followUpItems = Array.isArray(followUpArtifact.items)
        ? followUpArtifact.items.filter((item): item is Record<string, unknown> => (
            isPlainRecord(item)
            && item.action === 'create_follow_up'
            && item.task_id === options.childTaskId
        ))
        : [];
    if (followUpItems.length === 0) {
        return { files: [], diagnostics: [`${label} artifact does not bind the current child task.`] };
    }
    const retained = resolveRetainedGroupedObligations({
        ...options, taskId: options.parentTaskId, artifact: followUpArtifact
    });
    if (!retained) return { files: [], diagnostics: ['Retained grouped review evidence is invalid.'] };
    const currentItems = followUpItems.filter(item => !retained.obligations.has(String(item.fingerprint)));
    const evidence = collectValidatedFollowUpEvidenceLocations(validationArtifact, currentItems);
    for (const item of retained.obligations.values()) evidence.locations.push(...item.evidence_locations);
    if (evidence.missingItemKeys.length > 0) {
        return {
            files: [],
            diagnostics: [
                `${label} items are absent from authenticated validation inventory: ${evidence.missingItemKeys.join(', ')}`
            ]
        };
    }
    const diagnostics: string[] = [];
    const files: string[] = [];
    for (const location of evidence.locations) {
        const scopeFile = evidenceLocationToScopeFile(options.repoRoot, location);
        if (!scopeFile) {
            diagnostics.push(`${label} evidence location is unsafe: ${location}`);
        } else {
            files.push(scopeFile);
        }
    }
    return { files: [...new Set(files)].sort(), diagnostics, items: followUpItems };
}
