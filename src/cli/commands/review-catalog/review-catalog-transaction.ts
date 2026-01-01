import * as path from 'node:path';

import { writeFileAtomically } from '../../../core/filesystem';
import { validateFreshOperatorConfirmation } from '../../../core/operator-confirmation';
import { resolveActiveTaskIds } from '../../../core/task-queue/active-task-state';
import { writeProtectedControlPlaneManifest } from '../../../gates/protected-control-plane/protected-control-plane';
import { prepareSkillRiskPublication, signSkillRiskConfirmation } from '../../../runtime/skill-content-risk-acceptance';
import { ensureRealDirectoryInsideBundle, normalizeOutputPath } from './review-catalog-bundle-files';
import {
    buildConfirmationPayload,
    consumeConfirmationReceipt,
    resolveConfirmationDirectory,
    writeExclusiveReceipt
} from './review-catalog-confirmation-receipt';
import {
    assertManagedChanges,
    assertManagedConfigDirectoryCurrent,
    restoreChanges,
    writeAndVerifyChange
} from './review-catalog-managed-files';
import { assertReviewCatalogSkillRiskPlan } from './review-catalog-plan';
import { sha256Text } from './review-catalog-state';
import {
    appendAuditRecord,
    beginReviewCatalogTransaction,
    buildAuditRecord,
    type ReviewCatalogTransaction
} from './review-catalog-transaction-audit';
import {
    acquireReviewCatalogTransactionLock,
    releaseReviewCatalogTransactionLock
} from './review-catalog-transaction-lock';
import type { ReviewCatalogManagementPlan, ReviewCatalogTransactionResult } from './review-catalog-types';

export { sameManagedReviewCatalogFileIdentity } from './review-catalog-bundle-files';
export type { ReviewCatalogManagementPlan } from './review-catalog-types';

type SkillRiskPublication = ReturnType<typeof prepareSkillRiskPublication>;

export interface CommitReviewCatalogManagementPlanOptions {
    repoRoot: string;
    bundleRoot: string;
    plan: ReviewCatalogManagementPlan;
    expectedStateSha256: string;
    expectedPlanSha256: string;
    confirmationReceiptSha256: string;
    readCurrentStateSha256: () => string;
    writeFile?: (filePath: string, content: string) => void;
}

export interface IssueReviewCatalogConfirmationOptions {
    repoRoot: string;
    bundleRoot: string;
    plan: ReviewCatalogManagementPlan;
    expectedStateSha256: string;
    expectedPlanSha256: string;
    operatorConfirmedAtUtc: string;
    readCurrentStateSha256: () => string;
}

export interface ReviewCatalogConfirmationResult {
    status: 'CONFIRMED';
    confirmation_receipt_sha256: string;
    confirmation_receipt_path: string;
    confirmed_at_utc: string;
}

function normalizeSha256(value: string, label: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/u.test(normalized)) {
        throw new Error(`${label} must be a SHA-256 hex string from review-catalog preview.`);
    }
    return normalized;
}

function requirePreviewStateSha256(options: Pick<
    CommitReviewCatalogManagementPlanOptions,
    'plan' | 'expectedStateSha256' | 'expectedPlanSha256'
>): string {
    const expectedStateSha256 = normalizeSha256(options.expectedStateSha256, '--expected-state-sha256');
    const expectedPlanSha256 = normalizeSha256(options.expectedPlanSha256, '--expected-plan-sha256');
    if (expectedStateSha256 !== options.plan.before_state_sha256) {
        throw new Error('Expected state SHA-256 does not match the review-catalog preview baseline.');
    }
    if (expectedPlanSha256 !== options.plan.plan_sha256) {
        throw new Error('Expected plan SHA-256 does not match the review-catalog preview plan.');
    }
    return expectedStateSha256;
}

function runWithTransactionLock<T>(
    bundleRoot: string,
    combinedFailureMessage: string,
    operation: () => T
): T {
    const runtimeDir = path.join(bundleRoot, 'runtime');
    ensureRealDirectoryInsideBundle(bundleRoot, runtimeDir, 'Review catalog runtime directory');
    const lock = acquireReviewCatalogTransactionLock(bundleRoot,
        path.join(runtimeDir, 'review-catalog-management.lock'));
    let outcome: { value: T } | null = null;
    let primaryError: unknown;
    let lockReleaseError: unknown;
    let hasPrimaryError = false;
    let hasLockReleaseError = false;
    try {
        outcome = { value: operation() };
    } catch (error: unknown) {
        primaryError = error;
        hasPrimaryError = true;
    } finally {
        try {
            releaseReviewCatalogTransactionLock(lock);
        } catch (error: unknown) {
            lockReleaseError = error;
            hasLockReleaseError = true;
        }
    }
    if (hasPrimaryError && hasLockReleaseError) {
        const releaseDiagnostic = lockReleaseError instanceof Error ? ` ${lockReleaseError.message}` : '';
        throw new AggregateError([primaryError, lockReleaseError], combinedFailureMessage + releaseDiagnostic);
    }
    if (hasPrimaryError) {
        throw primaryError;
    }
    if (hasLockReleaseError) {
        throw lockReleaseError;
    }
    if (outcome === null) {
        throw new Error('Review catalog transaction completed without a result.');
    }
    return outcome.value;
}

function requireOperatorOnlyContext(repoRoot: string, bundleRoot: string, actionLabel: string): void {
    const activeTaskIds = [...resolveActiveTaskIds(repoRoot, bundleRoot)].sort((left, right) => left.localeCompare(right));
    if (activeTaskIds.length > 0) {
        throw new Error(
            `${actionLabel} rejects self-confirmation while agent task state is active `
            + `(${activeTaskIds.join(', ')}). Complete or stop the task, then obtain fresh operator approval.`
        );
    }
}

export function issueReviewCatalogConfirmationReceipt(
    options: IssueReviewCatalogConfirmationOptions
): ReviewCatalogConfirmationResult {
    const expectedStateSha256 = requirePreviewStateSha256(options);
    validateFreshOperatorConfirmation({
        actionLabel: 'review-catalog confirmation',
        confirmed: true,
        confirmedAtUtc: options.operatorConfirmedAtUtc,
        requireConfirmedAtUtc: true,
        instruction: 'Obtain explicit operator confirmation after inspecting the preview.'
    });
    requireOperatorOnlyContext(options.repoRoot, options.bundleRoot, 'Review catalog confirmation');
    const issueConfirmationReceipt = (): ReviewCatalogConfirmationResult => {
        requireOperatorOnlyContext(options.repoRoot, options.bundleRoot, 'Review catalog confirmation');
        if (options.readCurrentStateSha256() !== expectedStateSha256) {
            throw new Error('Managed review configuration changed after preview; stale preview cannot be confirmed.');
        }
        assertReviewCatalogSkillRiskPlan(options, options.plan);
        const payload = signSkillRiskConfirmation(options,
            buildConfirmationPayload(options.plan, options.operatorConfirmedAtUtc));
        const receiptSha256 = sha256Text(JSON.stringify(payload));
        const confirmationRoot = resolveConfirmationDirectory(options.bundleRoot);
        const receiptPath = path.join(confirmationRoot, `${receiptSha256}.json`);
        writeExclusiveReceipt(
            receiptPath,
            `${JSON.stringify({ ...payload, receipt_sha256: receiptSha256 }, null, 2)}\n`
        );
        return {
            status: 'CONFIRMED',
            confirmation_receipt_sha256: receiptSha256,
            confirmation_receipt_path: normalizeOutputPath(receiptPath),
            confirmed_at_utc: options.operatorConfirmedAtUtc
        };
    };
    return runWithTransactionLock(
        options.bundleRoot,
        'Review catalog confirmation failed and its lock could not be released safely.',
        issueConfirmationReceipt
    );
}

function authorizePlanCommit(
    options: CommitReviewCatalogManagementPlanOptions,
    expectedStateSha256: string
): void {
    assertManagedConfigDirectoryCurrent(options.bundleRoot);
    const currentStateSha256 = options.readCurrentStateSha256();
    assertManagedConfigDirectoryCurrent(options.bundleRoot);
    if (currentStateSha256 !== expectedStateSha256) {
        throw new Error('Managed review configuration changed after preview; stale preview cannot be applied.');
    }
    requireOperatorOnlyContext(options.repoRoot, options.bundleRoot, 'Review catalog apply');
    assertReviewCatalogSkillRiskPlan(options, options.plan);
    consumeConfirmationReceipt(
        options.repoRoot,
        options.bundleRoot,
        options.plan,
        normalizeSha256(options.confirmationReceiptSha256, '--confirmation-receipt-sha256')
    );
}

function applyManagedChanges(options: CommitReviewCatalogManagementPlanOptions): string {
    const writer = options.writeFile ?? ((filePath: string, content: string) => {
        writeFileAtomically(filePath, content, { encoding: 'utf8' });
    });
    for (const change of options.plan.changes) {
        writeAndVerifyChange(options.bundleRoot, change, writer);
    }
    const afterStateSha256 = options.readCurrentStateSha256();
    if (afterStateSha256 !== options.plan.after_state_sha256) {
        throw new Error('Managed review configuration drifted during atomic publish.');
    }
    return writeProtectedControlPlaneManifest(options.repoRoot);
}

function prepareCommittedPublication(
    options: CommitReviewCatalogManagementPlanOptions,
    transaction: ReviewCatalogTransaction
): SkillRiskPublication {
    assertReviewCatalogSkillRiskPlan(options, options.plan);
    return prepareSkillRiskPublication(options, options.plan.skill_content_bindings ?? [], {
        ...buildAuditRecord(transaction, 'COMMITTED', options.plan),
        confirmation_receipt_sha256: options.confirmationReceiptSha256
    });
}

function buildTransactionResult(
    status: ReviewCatalogTransactionResult['status'],
    transaction: ReviewCatalogTransaction,
    protectedManifestPath: string
): ReviewCatalogTransactionResult {
    return {
        status,
        audit_path: normalizeOutputPath(transaction.auditPath),
        backup_path: transaction.backupPath ? normalizeOutputPath(transaction.backupPath) : null,
        protected_manifest_path: normalizeOutputPath(protectedManifestPath)
    };
}

function commitManagedChanges(
    options: CommitReviewCatalogManagementPlanOptions,
    transaction: ReviewCatalogTransaction
): ReviewCatalogTransactionResult {
    let riskPublication: SkillRiskPublication | undefined;
    try {
        const protectedManifestPath = applyManagedChanges(options);
        riskPublication = prepareCommittedPublication(options, transaction);
        appendAuditRecord(options.bundleRoot, transaction.auditPath, riskPublication.record);
        riskPublication.publish();
        return buildTransactionResult('APPLIED', transaction, protectedManifestPath);
    } catch (error: unknown) {
        try {
            try { riskPublication?.rollback(); }
            finally { restoreChanges(options.bundleRoot, options.plan.changes); }
            writeProtectedControlPlaneManifest(options.repoRoot);
            appendAuditRecord(options.bundleRoot, transaction.auditPath,
                buildAuditRecord(transaction, 'ROLLED_BACK', options.plan, error));
        } catch (rollbackError: unknown) {
            throw new AggregateError(
                [error, rollbackError],
                'Review catalog transaction failed and rollback could not be completed safely.'
            );
        }
        throw new Error(
            `Review catalog transaction failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

function commitUnchangedPlan(
    options: CommitReviewCatalogManagementPlanOptions,
    transaction: ReviewCatalogTransaction
): ReviewCatalogTransactionResult {
    let riskPublication: SkillRiskPublication | undefined;
    let protectedManifestPath: string;
    try {
        protectedManifestPath = writeProtectedControlPlaneManifest(options.repoRoot);
        riskPublication = prepareCommittedPublication(options, transaction);
        appendAuditRecord(options.bundleRoot, transaction.auditPath, riskPublication.record);
        riskPublication.publish();
    } catch (error) {
        try { riskPublication?.rollback(); }
        finally { appendAuditRecord(options.bundleRoot, transaction.auditPath,
            buildAuditRecord(transaction, 'ROLLED_BACK', options.plan, error)); }
        throw error;
    }
    return buildTransactionResult('NO_CHANGE', transaction, protectedManifestPath);
}

export function commitReviewCatalogManagementPlan(
    options: CommitReviewCatalogManagementPlanOptions
): ReviewCatalogTransactionResult {
    const expectedStateSha256 = requirePreviewStateSha256(options);
    assertManagedChanges(options.bundleRoot, options.plan.changes);
    return runWithTransactionLock(
        options.bundleRoot,
        'Review catalog transaction failed and its lock could not be released safely.',
        () => {
            authorizePlanCommit(options, expectedStateSha256);
            const transaction = beginReviewCatalogTransaction(options.repoRoot, options.bundleRoot, options.plan);
            return options.plan.changed
                ? commitManagedChanges(options, transaction)
                : commitUnchangedPlan(options, transaction);
        }
    );
}
