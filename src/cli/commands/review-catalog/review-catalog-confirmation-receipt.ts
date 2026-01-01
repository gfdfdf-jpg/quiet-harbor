import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { validateFreshOperatorConfirmation } from '../../../core/operator-confirmation';
import { assertSkillRiskConfirmation } from '../../../runtime/skill-content-risk-acceptance';
import { readBoundedSkillInput } from '../../../runtime/skill-content-inputs';
import { assertOpenedFileUnchanged, ensureRealDirectoryInsideBundle } from './review-catalog-bundle-files';
import { sha256Text } from './review-catalog-state';
import type { ReviewCatalogManagementPlan } from './review-catalog-types';

const MAX_CONFIRMATION_RECEIPT_BYTES = 64 * 1024;

interface ReviewCatalogConfirmationPayload {
    schema_version: 2;
    event_source: 'review-catalog-management-confirmation';
    operator_context: 'no_active_agent_tasks';
    confirmation_id: string;
    issued_at_utc: string;
    operator_confirmed_at_utc: string;
    operation: string;
    review_id: string | null;
    before_state_sha256: string;
    plan_sha256: string;
}

export function resolveConfirmationDirectory(bundleRoot: string, consumed = false): string {
    const confirmationRoot = path.join(bundleRoot, 'runtime', 'review-catalog-confirmations');
    ensureRealDirectoryInsideBundle(bundleRoot, confirmationRoot, 'Review catalog confirmation directory');
    if (!consumed) return confirmationRoot;
    const consumedRoot = path.join(confirmationRoot, 'consumed');
    ensureRealDirectoryInsideBundle(bundleRoot, consumedRoot, 'Review catalog consumed-confirmation directory');
    return consumedRoot;
}

export function writeExclusiveReceipt(receiptPath: string, content: string): void {
    const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(
        receiptPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag,
        0o600
    );
    try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
        assertOpenedFileUnchanged(fd, receiptPath,
            'Review catalog confirmation receipt identity changed while writing.');
    } finally {
        fs.closeSync(fd);
    }
}

export function buildConfirmationPayload(
    plan: ReviewCatalogManagementPlan,
    operatorConfirmedAtUtc: string
): ReviewCatalogConfirmationPayload {
    return {
        schema_version: 2,
        event_source: 'review-catalog-management-confirmation',
        operator_context: 'no_active_agent_tasks',
        confirmation_id: randomUUID(),
        issued_at_utc: new Date().toISOString(),
        operator_confirmed_at_utc: operatorConfirmedAtUtc,
        operation: plan.operation,
        review_id: plan.review_id ?? null,
        before_state_sha256: plan.before_state_sha256,
        plan_sha256: plan.plan_sha256
    };
}

export function consumeConfirmationReceipt(
    repoRoot: string,
    bundleRoot: string,
    plan: ReviewCatalogManagementPlan,
    receiptSha256: string
): void {
    const confirmationRoot = resolveConfirmationDirectory(bundleRoot);
    const receiptPath = path.join(confirmationRoot, `${receiptSha256}.json`);
    if (!fs.existsSync(receiptPath)) {
        throw new Error('Review catalog confirmation receipt is missing or was already consumed.');
    }
    const identity = fs.lstatSync(receiptPath);
    if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) {
        throw new Error('Review catalog confirmation receipt must be a unique regular file.');
    }
    let parsed: Record<string, unknown>;
    const receiptInput = readBoundedSkillInput(receiptPath, bundleRoot,
        MAX_CONFIRMATION_RECEIPT_BYTES, 'Review catalog confirmation');
    try {
        parsed = JSON.parse(receiptInput.bytes.toString('utf8')) as Record<string, unknown>;
    } catch {
        throw new Error('Review catalog confirmation receipt is not valid JSON.');
    }
    const embeddedReceiptSha256 = String(parsed.receipt_sha256 || '').trim().toLowerCase();
    const { receipt_sha256: _receiptSha256, ...payload } = parsed;
    if (
        embeddedReceiptSha256 !== receiptSha256
        || sha256Text(JSON.stringify(payload)) !== receiptSha256
    ) {
        throw new Error('Review catalog confirmation receipt integrity check failed.');
    }
    assertSkillRiskConfirmation({ repoRoot, bundleRoot }, payload);
    if (
        parsed.schema_version !== 2
        || parsed.event_source !== 'review-catalog-management-confirmation'
        || parsed.operator_context !== 'no_active_agent_tasks'
        || typeof parsed.confirmation_id !== 'string'
        || typeof parsed.issued_at_utc !== 'string'
        || typeof parsed.operator_confirmed_at_utc !== 'string'
    ) {
        throw new Error('Review catalog confirmation receipt has an invalid contract.');
    }
    validateFreshOperatorConfirmation({
        actionLabel: 'review-catalog apply receipt',
        confirmed: true,
        confirmedAtUtc: parsed.operator_confirmed_at_utc,
        requireConfirmedAtUtc: true,
        instruction: 'Obtain a new operator confirmation receipt for the current preview.'
    });
    if (
        parsed.operation !== plan.operation
        || String(parsed.review_id ?? '') !== String(plan.review_id ?? '')
        || parsed.before_state_sha256 !== plan.before_state_sha256
        || parsed.plan_sha256 !== plan.plan_sha256
    ) {
        throw new Error('Review catalog confirmation receipt does not match the current preview plan.');
    }
    const consumedRoot = resolveConfirmationDirectory(bundleRoot, true);
    const consumedPath = path.join(consumedRoot, `${receiptSha256}.json`);
    if (fs.existsSync(consumedPath)) {
        throw new Error('Review catalog confirmation receipt was already consumed.');
    }
    fs.renameSync(receiptPath, consumedPath);
}
