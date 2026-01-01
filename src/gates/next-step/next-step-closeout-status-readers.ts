import { type readGroupedCloseoutReport, readCommittedGroupedCloseoutReport } from '../task-audit/grouped-closeout-report';
import { readNavigationAuditCycle } from '../task-audit/task-audit-summary-navigation';
import { readMaterializedTerminalProjection } from '../task-audit/task-audit-materialized-terminal';
import { readInvocationTextFile } from '../../core/invocation-file-observation';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import {
    getCycleBindingSnapshotFromPayload
} from '../task-events-summary/task-events-summary';
import { formatFinalCloseoutMarkdown } from '../task-audit/task-audit-summary-renderers';
import { formatFinalUserReport } from '../task-audit/task-audit-summary-final-report';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary-types';
import {
    safeReadJson
} from '../task-audit/task-audit-summary-collectors';
import { getCurrentNoOpEventSha256, getNoOpEvidence } from '../task-mode/no-op';
import { isFullSuiteNotRequiredForZeroDiffNoReviewableScope } from '../full-suite/full-suite-validation-results';
import { joinOrchestratorPath } from '../shared/helpers';
import {
    toRepoDisplayPath
} from './next-step-command-formatters';
import { isPlainRecord } from '../../core/records';

export interface NextStepFinalReportSummary {
    closeout_json_path: string;
    closeout_markdown_path: string;
    final_user_report_path: string;
    final_user_report_body: string;
    final_user_report_sha256: string;
    required_order: string[];
    commit_command_suggestion: string;
    commit_question: string;
    /** Present only when the project allows local commits, so the commit needs no question and no approval. */
    local_commit_enabled?: true;
}

function fileExists(filePath: string): boolean {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

function sha256Text(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeSha256(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

function isFinalReportCommitCommandSuggestion(value: string): boolean {
    const text = String(value || '').trim();
    return /^git commit -m /u.test(text)
        || /\bgarda(?:\.js)?\s+gate\s+human-commit\b/u.test(text)
        || /\bhuman-commit\s+--operator-confirmed\s+yes\b/u.test(text);
}

export function buildFinalReportOrder(summary: TaskAuditSummaryResult): string[] {
    const contractOrder = summary.final_report_contract.required_order.length > 0
        ? summary.final_report_contract.required_order
        : [
            'verbatim Garda final user report',
            'short agent-authored summary of what changed'
        ];
    const reportOrder = contractOrder
        .map((entry) => entry === 'implementation summary' ? 'short agent-authored summary of what changed' : entry)
        .filter((entry) => !isFinalReportCommitCommandSuggestion(entry))
        .filter((entry) => entry !== 'No commit confirmation required.')
        .filter((entry) => entry !== 'Do you want me to commit now? (yes/no)' || entry === summary.final_report_contract.commit_question)
        .filter((entry) => String(entry || '').trim().length > 0);
    if (
        isFinalReportCommitCommandSuggestion(summary.final_report_contract.commit_command_suggestion || '')
    ) {
        const question = summary.final_report_contract.commit_question;
        const questionIndex = question ? reportOrder.indexOf(question) : -1;
        if (questionIndex >= 0) reportOrder.splice(questionIndex, 0, summary.final_report_contract.commit_command_suggestion);
        else reportOrder.push(summary.final_report_contract.commit_command_suggestion);
        if (question && questionIndex < 0) reportOrder.push(question);
    }
    return reportOrder;
}

function finalCloseoutMatchesCurrentCycle(
    expected: TaskAuditSummaryResult['final_closeout']['cycle_binding'] | null | undefined,
    actualPayload: Record<string, unknown>,
    repoRoot: string,
    reviewsRoot: string,
    taskId: string,
    eventsRoot: string
): boolean {
    const expectedBinding = expected || null;
    const actualBinding = getCycleBindingSnapshotFromPayload(actualPayload, repoRoot);
    if (expectedBinding?.no_op_sha256 || (actualBinding && !actualBinding.compile_gate_timestamp)) {
        const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
        const preflight = safeReadJson(preflightPath);
        const noOpEvidence = getNoOpEvidence(
            repoRoot,
            taskId,
            path.join(reviewsRoot, `${taskId}-no-op.json`),
            preflightPath
        );
        const currentNoOpEventSha256 = getCurrentNoOpEventSha256(repoRoot, taskId, noOpEvidence, eventsRoot);
        const actualNoOpSha256 = isPlainRecord(actualPayload.cycle_binding)
            ? normalizeSha256(actualPayload.cycle_binding.no_op_sha256)
            : null;
        const actualNoOpEventSha256 = isPlainRecord(actualPayload.cycle_binding)
            ? normalizeSha256(actualPayload.cycle_binding.no_op_event_sha256)
            : null;
        return !!preflight
            && isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight)
            && Array.isArray(preflight.changed_files)
            && preflight.changed_files.length === 0
            && noOpEvidence.evidence_status === 'PASS'
            && expectedBinding?.compile_gate_timestamp == null
            && actualBinding?.compile_gate_timestamp == null
            && !!expectedBinding?.no_op_sha256
            && expectedBinding.no_op_sha256 === actualNoOpSha256
            && actualNoOpSha256 === noOpEvidence.evidence_hash
            && !!currentNoOpEventSha256
            && expectedBinding.no_op_event_sha256 === actualNoOpEventSha256
            && actualNoOpEventSha256 === currentNoOpEventSha256
            && expectedBinding.preflight_path === actualBinding?.preflight_path
            && expectedBinding.preflight_sha256 === actualBinding?.preflight_sha256
            && expectedBinding.preflight_sha256 === noOpEvidence.preflight_sha256;
    }
    if (!expectedBinding?.compile_gate_timestamp || !actualBinding?.compile_gate_timestamp) {
        return false;
    }
    if (actualBinding.compile_gate_timestamp !== expectedBinding.compile_gate_timestamp) {
        return false;
    }
    if (expectedBinding.preflight_sha256 && actualBinding.preflight_sha256 !== expectedBinding.preflight_sha256) {
        return false;
    }
    return !(expectedBinding.preflight_path && actualBinding.preflight_path !== expectedBinding.preflight_path);
}

function finalCloseoutMatchesMaterializedLedger(
    reviewsRoot: string,
    taskId: string,
    closeout: Record<string, unknown>,
    closeoutJsonPath: string,
    closeoutMarkdownPath: string,
    groupedBinding?: ReturnType<typeof readGroupedCloseoutReport>['binding']
): boolean {
    const ledgerPath = path.join(path.dirname(reviewsRoot), 'task-ledger', `${taskId}.json`);
    const ledger = safeReadJson(ledgerPath);
    if (!isPlainRecord(ledger) || String(ledger.task_id || '').trim() !== taskId) {
        return false;
    }
    const lifecycle = isPlainRecord(ledger.lifecycle) ? ledger.lifecycle : null;
    const verification = isPlainRecord(ledger.verification) ? ledger.verification : null;
    const artifactRefs = isPlainRecord(ledger.artifact_refs) ? ledger.artifact_refs : null;
    const jsonRef = isPlainRecord(artifactRefs?.final_closeout_json) ? artifactRefs.final_closeout_json : null;
    const markdownRef = isPlainRecord(artifactRefs?.final_closeout_markdown) ? artifactRefs.final_closeout_markdown : null;
    const expectedJsonSha256 = typeof jsonRef?.sha256 === 'string' ? jsonRef.sha256.trim().toLowerCase() : '';
    const expectedMarkdownSha256 = typeof markdownRef?.sha256 === 'string' ? markdownRef.sha256.trim().toLowerCase() : '';
    if (
        String(ledger.audit_status || '').trim().toUpperCase() !== 'PASS'
        || String(verification?.status || '').trim().toUpperCase() !== 'VERIFIED'
        || !/^[0-9a-f]{64}$/u.test(expectedJsonSha256)
        || !/^[0-9a-f]{64}$/u.test(expectedMarkdownSha256)
        || (groupedBinding && (ledger.schema_version !== 1 || ledger.event_source !== 'task-history-ledger'
            || lifecycle?.queue_status !== 'DONE' || expectedJsonSha256 !== groupedBinding.closeout_sha256
            || expectedMarkdownSha256 !== groupedBinding.markdown_sha256))
    ) {
        return false;
    }
    const actualJson = readInvocationTextFile(closeoutJsonPath);
    const actualMarkdown = readInvocationTextFile(closeoutMarkdownPath);
    if (
        sha256Text(actualJson) !== expectedJsonSha256
        || sha256Text(actualMarkdown) !== expectedMarkdownSha256
        || actualJson !== `${JSON.stringify(closeout, null, 2)}\n`
    ) {
        return false;
    }
    const implementationSummary = isPlainRecord(closeout.implementation_summary) ? closeout.implementation_summary : null;
    const ledgerScope = isPlainRecord(ledger.scope) ? ledger.scope : null;
    const cycleBinding = isPlainRecord(closeout.cycle_binding) ? closeout.cycle_binding : null;
    const timing = isPlainRecord(ledger.timing) ? ledger.timing : null;
    return !!implementationSummary
        && !!ledgerScope
        && ledgerScope.changed_files_sha256 === implementationSummary.changed_files_sha256
        && ledgerScope.scope_content_sha256 === implementationSummary.scope_content_sha256
        && ledgerScope.scope_sha256 === implementationSummary.scope_sha256
        && timing?.compile_gate_timestamp === cycleBinding?.compile_gate_timestamp;
}

export function readReadyFinalReportSummary(
    repoRoot: string,
    reviewsRoot: string,
    taskId: string,
    summary: TaskAuditSummaryResult,
    eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')),
    groupedCompletionEventSha256?: string
): NextStepFinalReportSummary | null {
    const closeoutJsonPath = path.join(reviewsRoot, `${taskId}-final-closeout.json`);
    const closeoutMarkdownPath = path.join(reviewsRoot, `${taskId}-final-closeout.md`);
    const finalUserReportPath = path.join(reviewsRoot, `${taskId}-final-user-report.md`);
    if (!fileExists(closeoutJsonPath) || !fileExists(closeoutMarkdownPath) || !fileExists(finalUserReportPath)) {
        return null;
    }

    let groupedBinding: ReturnType<typeof readGroupedCloseoutReport>['binding'] | undefined;
    if (groupedCompletionEventSha256) {
        try {
            groupedBinding = readCommittedGroupedCloseoutReport(
                reviewsRoot, path.join(eventsRoot, taskId + '.jsonl'), taskId, groupedCompletionEventSha256).binding;
        } catch {
            return null;
        }
    }
    const materialized = groupedBinding ? null : readMaterializedTerminalProjection(repoRoot, closeoutJsonPath, taskId);
    const expectedCycle = readNavigationAuditCycle(summary);
    if (materialized && finalCloseoutMatchesCurrentCycle(expectedCycle,
        { cycle_binding: materialized.projection.cycle_binding }, repoRoot, reviewsRoot, taskId, eventsRoot)) {
        return {
            closeout_json_path: toRepoDisplayPath(repoRoot, closeoutJsonPath),
            closeout_markdown_path: toRepoDisplayPath(repoRoot, closeoutMarkdownPath),
            final_user_report_path: toRepoDisplayPath(repoRoot, finalUserReportPath),
            final_user_report_body: materialized.reportBody,
            final_user_report_sha256: materialized.projection.artifacts.report_sha256,
            required_order: buildFinalReportOrder(summary),
            commit_command_suggestion: summary.final_report_contract.commit_command_suggestion,
            commit_question: summary.final_report_contract.commit_question,
            ...(summary.final_report_contract.local_commit_enabled ? { local_commit_enabled: true } : {})
        };
    }

    const closeout = safeReadJson(closeoutJsonPath);
    if (!isPlainRecord(closeout)) {
        return null;
    }
    if (String(closeout.task_id || '').trim() !== taskId) {
        return null;
    }
    if (String(closeout.status || '').trim().toUpperCase() !== 'READY') {
        return null;
    }
    if (!finalCloseoutMatchesCurrentCycle(expectedCycle, closeout, repoRoot, reviewsRoot, taskId, eventsRoot)) {
        return null;
    }
    // Old materialized closeouts remain on their existing authenticated ledger path.
    // This path parses/checks stored report bytes but never rebuilds review history.
    const materializedLedgerMatch = finalCloseoutMatchesMaterializedLedger(
        reviewsRoot, taskId, closeout, closeoutJsonPath, closeoutMarkdownPath, groupedBinding);
    if (groupedBinding && !materializedLedgerMatch) return null;
    let canonicalCloseout: TaskAuditSummaryResult['final_closeout'];
    if (materializedLedgerMatch) {
        canonicalCloseout = closeout as unknown as TaskAuditSummaryResult['final_closeout'];
    } else {
        // Preserve exact-summary alternative for materialized records without a valid ledger.
        // By contract it needs the full current comparison; no part of it is waived here.
        const generatedUtc = typeof closeout.generated_utc === 'string' ? closeout.generated_utc : '';
        const expectedCloseout = { ...summary.final_closeout, generated_utc: generatedUtc, artifact_state: 'MATERIALIZED' as const };
        const expectedAttestation = expectedCloseout.review_integrity_attestation;
        if (!generatedUtc || !expectedAttestation || expectedAttestation.completion_allowed !== true
            || readInvocationTextFile(closeoutJsonPath) !== `${JSON.stringify(expectedCloseout, null, 2)}\n`) return null;
        canonicalCloseout = expectedCloseout;
    }
    const expectedMarkdown = `${formatFinalCloseoutMarkdown(canonicalCloseout)}\n`;
    if (readInvocationTextFile(closeoutMarkdownPath) !== expectedMarkdown) {
        return null;
    }
    const expectedFinalUserReport = `${formatFinalUserReport(canonicalCloseout)}\n`;
    const actualFinalUserReport = readInvocationTextFile(finalUserReportPath);
    const finalUserReportSha256 = sha256Text(actualFinalUserReport);
    if (actualFinalUserReport !== expectedFinalUserReport
        || (groupedBinding && groupedBinding.user_report_sha256 !== finalUserReportSha256)) {
        return null;
    }

    return {
        closeout_json_path: toRepoDisplayPath(repoRoot, closeoutJsonPath),
        closeout_markdown_path: toRepoDisplayPath(repoRoot, closeoutMarkdownPath),
        final_user_report_path: toRepoDisplayPath(repoRoot, finalUserReportPath),
        final_user_report_body: actualFinalUserReport,
        final_user_report_sha256: finalUserReportSha256,
        required_order: buildFinalReportOrder(summary),
        commit_command_suggestion: summary.final_report_contract.commit_command_suggestion,
        commit_question: summary.final_report_contract.commit_question,
        ...(summary.final_report_contract.local_commit_enabled ? { local_commit_enabled: true } : {})
    };
}
