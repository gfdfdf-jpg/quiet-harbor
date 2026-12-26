import * as path from 'node:path';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { getReviewCoverageContractViolations } from '../review/review-coverage-ledger';
import { buildDeclaredReviewCoverageContract } from '../review-context/review-context-coverage';
import { readReviewContextChangedFiles } from '../review-context/review-context-diff';
import { resolvePersistedRemediationReviewExecutionAuthority } from '../review-remediation/review-remediation-execution-authority';
import { getReviewRemediationReviewContractViolations, type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractValidationAuthority } from '../review-remediation/review-remediation-review-contract';
import * as gateHelpers from '../shared/helpers';

export function getReusedReviewCoverageContractViolations(options: {
    reviewType: string;
    preflight: Record<string, unknown>;
    repoRoot: string;
    coverageContract: unknown;
    preflightPath?: string;
    reviewContext?: Record<string, unknown>;
    reviewContextPath?: string;
    receiptPath?: string;
    preflightSha256?: string | null;
    reviewExecutionValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
}): string[] {
    try {
        // Handoff payloads are not inputs to the declared coverage graph; validate them independently below.
        const authoritativeCoverage = buildDeclaredReviewCoverageContract({ reviewType: options.reviewType,
            preflight: options.preflight, repoRoot: options.repoRoot, preflightPath: options.preflightPath });
        let changedFiles = authoritativeCoverage.changedFiles;
        const execution = options.reviewContext?.review_execution as ReviewRemediationReviewContract | undefined;
        if (execution?.mode === 'DELTA') {
            const currentHash = options.preflightPath ? gateHelpers.fileSha256(options.preflightPath) : null;
            if (!options.preflightPath || !options.reviewContextPath || !options.receiptPath || !currentHash
                || currentHash !== options.preflightSha256)
                return ['Reused DELTA coverage requires current native preflight and context bindings.'];
            const authority = options.reviewExecutionValidationAuthority ?? resolvePersistedRemediationReviewExecutionAuthority({
                reviewsRoot: path.dirname(options.preflightPath), taskId: String(options.preflight.task_id || ''),
                reviewType: options.reviewType, preflightPath: options.preflightPath, preflightSha256: currentHash,
                fullReviewScope: readReviewContextChangedFiles(options.preflight.changed_files), reviewExecution: execution,
                reviewContextPath: options.reviewContextPath, receiptPath: options.receiptPath,
                acceptPreservedPendingReuse: true, acceptPreservedOriginReuse: true
            });
            if (!authority || authority.taskId !== String(options.preflight.task_id || '') || authority.reviewType !== options.reviewType)
                return ['Reused DELTA coverage lacks authenticated execution authority.'];
            const violations = getReviewRemediationReviewContractViolations(execution, authority);
            const preservation = authority.preserved_current_scope;
            if (preservation ? preservation.current_preflight_sha256 !== currentHash
                || sha256RedactedJsonPayload(options.reviewContext?.review_execution_preserved_by ?? null) !== sha256RedactedJsonPayload(preservation)
                : execution.preflight_sha256 !== currentHash || options.reviewContext?.review_execution_preserved_by !== undefined)
                violations.push('Reused DELTA coverage has no authenticated current preservation binding.');
            if (violations.length) return violations.map(violation => 'Reused DELTA coverage rejected: ' + violation);
            // Only the authenticated execution narrows FILE/boundary obligations. Current acceptance criteria,
            // categories and validation obligations remain mandatory, exactly as in native context construction.
            changedFiles = [...(execution.delta?.required_delta_targets ?? [])];
            const currentTaskScope = new Set(readReviewContextChangedFiles(options.preflight.changed_files));
            if (changedFiles.some(file => !currentTaskScope.has(file)))
                return ['Reused DELTA coverage contains a target outside the current authenticated task scope.'];
        }
        return getReviewCoverageContractViolations(options.coverageContract, {
            reviewType: options.reviewType, changedFiles,
            acceptanceCriteria: authoritativeCoverage.acceptanceCriteria, categoryIds: authoritativeCoverage.categoryIds, validationObligations: authoritativeCoverage.validationObligations
        });
    } catch (error) {
        return [`Declared reused review coverage rejected: ${error instanceof Error ? error.message : String(error)}`];
    }
}
