import { splitCommandLine } from '../../cli/gate-cli/gates-subprocess';
import { isPlainRecord } from '../../core/records';
import { getChangedTestPathsTargetedByCommandTokens, isFocusedIntermediateCommand } from '../shared/focused-intermediate-command-grammar';
import { normalizePath } from '../shared/helpers';
import type { TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';

export const INTERMEDIATE_COMMAND_SOURCES = new Set(['node-test', 'targeted-test', 'typecheck', 'validation']);

export interface FocusedTestScope {
    changedTestPaths: ReadonlySet<string>;
    requiredTestPath: string;
}

export function isPassedIntermediateCommandEvent(event: TaskAuditEvent): boolean {
    const details = isPlainRecord(event.details) ? event.details : {};
    const commandSource = String(details.command_source || '').trim();
    if (!INTERMEDIATE_COMMAND_SOURCES.has(commandSource)) {
        return false;
    }
    const outcome = String(event.outcome || '').trim().toUpperCase();
    const exitCode = details.exit_code;
    return typeof exitCode === 'number'
        && Number.isInteger(exitCode)
        && exitCode === 0
        && (outcome === 'PASS' || outcome === 'PASSED');
}

export function isFocusedReviewTestPath(filePath: string): boolean {
    const normalizedPath = normalizePath(filePath).replace(/^\.\/?/u, '');
    return /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)/iu.test(normalizedPath)
        || /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(normalizedPath);
}

export function focusedTestPathsFromCommand(command: string, candidates: readonly string[] = []): string[] {
    return [...new Set(
        [...getChangedTestPathsTargetedByCommandTokens(splitCommandLine(command), candidates), ...splitCommandLine(command)
            .map((token) => normalizePath(token).replace(/^\.\/?/u, ''))
            .filter(isFocusedReviewTestPath)]
    )].sort();
}

export function focusedPathsMatchScope(focusedTestPaths: readonly string[], scope: FocusedTestScope): boolean {
    return scope.requiredTestPath
        ? focusedTestPaths.includes(scope.requiredTestPath)
        : focusedTestPaths.some((filePath) => scope.changedTestPaths.has(filePath));
}

export function isCheapEligibleFocusedEvent(event: TaskAuditEvent, scope: FocusedTestScope): boolean {
    const details = isPlainRecord(event.details) ? event.details : {};
    const commandSource = String(details.command_source || '').trim();
    const command = String(details.command || '').trim();
    if (
        !isPassedIntermediateCommandEvent(event)
        || !command
        || !isFocusedIntermediateCommand(commandSource, splitCommandLine(command))
    ) {
        return false;
    }
    const focusedTestPaths = focusedTestPathsFromCommand(command, [...scope.changedTestPaths]);
    return focusedTestPaths.length > 0 && focusedPathsMatchScope(focusedTestPaths, scope);
}

export function parseUtcTimestamp(value: unknown): number | null {
    const parsed = Date.parse(String(value || '').trim());
    return Number.isFinite(parsed) ? parsed : null;
}

export function readTaskSequence(event: TaskAuditEvent): number | null {
    const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
    const sequence = integrity.task_sequence;
    return typeof sequence === 'number' && Number.isInteger(sequence) && sequence >= 0
        ? sequence
        : null;
}

/**
 * The process result a rejected candidate recorded, kept apart from its evidence binding:
 * a recorded PASS without usable evidence stays unconfirmed and never counts as accepted evidence.
 */
export function recordedRunLabel(event: TaskAuditEvent): string {
    const details = isPlainRecord(event.details) ? event.details : {};
    const outcome = String(event.outcome || '').trim().toUpperCase() || 'missing';
    const exitCode = typeof details.exit_code === 'number' ? String(details.exit_code) : 'missing';
    return `recorded run outcome=${outcome}, exit_code=${exitCode}; result not confirmed`;
}
