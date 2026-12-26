import * as path from 'node:path';
import { quoteCommandValue } from '../../core/command-quoting';
import { readValidationFile, validationDigest } from '../../core/project-validation-identity';
import { buildTaskValidationPlan } from '../../core/task-validation-plan';
import { isIntermediateSelection, assertCurrentIntermediateSelection } from '../../core/intermediate-selected-cases';
import { hasJUnitCase, taskCaseReports } from '../full-suite/task-test-case-reports';
import type { QualityValidationObligation } from '../quality-checklist/quality-checklist-validation-phases';
import { readNativeCaseObligations, retainedNativeCaseOutput } from '../review/native-case-semantics';
import type { ReviewCoverageContract } from '../review/review-coverage-ledger';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';

/** Only the terminal validator emits this sole refusal after complete structural and binding validation. */
export function unresolvedTerminalCases(violations: readonly string[], contract?: ReviewCoverageContract): QualityValidationObligation[] {
    const cases: QualityValidationObligation[] = [];
    for (const violation of violations) {
        const id = /^VALIDATION-([A-F0-9]{64}): selected case remains UNRESOLVED; source coverage is not result closure\.$/u.exec(violation)?.[1];
        if (!id) return [];
        const binding = contract?.obligations?.find(item => item.validation_binding?.id === id.toLowerCase())?.validation_binding;
        if (!binding?.case_execution || binding.recipe_id !== 'native-task-command' || binding.execution !== 'OBSERVED'
            || binding.case_execution.expected_failure || binding.attempt_id !== binding.case_execution.record_sha256) return [];
        cases.push(binding);
    }
    return cases;
}

interface RecoveryInput {
    repoRoot: string; taskId: string; cliPrefix: string; preflightPath: string; preflightSha256: string;
    preflightCommandPath: string; rejected: readonly QualityValidationObligation[];
}

function readCaseGroup(input: RecoveryInput, binding: QualityValidationObligation) {
    const execution = binding.case_execution!;
    const relative = path.relative(input.repoRoot, path.resolve(input.repoRoot, execution.record_path)).replace(/\\/gu, '/');
    const file = readValidationFile(input.repoRoot, relative);
    if (file.identity.sha256 !== execution.record_sha256) throw new Error('Changed native execution record.');
    const record = JSON.parse(file.bytes.toString('utf8'));
    const selection = record.selected_case_binding?.before;
    if (record.task_id !== input.taskId) throw new Error('Foreign native execution.');
    if (record.command_source !== 'targeted-test' || !isIntermediateSelection(selection)) return null;
    const claim = selection.cases.find(item => item.source === binding.source_identity.path && item.case_id === binding.target_id);
    if (!claim) throw new Error('Missing selected case.');
    assertCurrentIntermediateSelection(input.repoRoot, record.selected_case_binding, [claim.source]);
    let plan: ReturnType<typeof buildTaskValidationPlan>;
    try {
        plan = buildTaskValidationPlan(record.command, [binding.source_identity],
            { targets: [{ path: claim.source, selector: claim.selector }] });
    } catch { return null; } // A symbolic native selection may have no task-plan mapping.
    if (plan.descriptor.invocations.length !== 1) return null;
    const [reports] = taskCaseReports(plan, input.taskId);
    if (!reports?.report_files.length) return null;
    const command = reports.proposed.map(arg => !arg || /[\s"'|&;<>]/u.test(arg) ? JSON.stringify(arg) : arg).join(' ');
    return { command, selected_cases: [claim], report_files: reports.report_files };
}

// This only identifies a candidate for independent review. An echoed filter or a sibling report is insufficient.
function mentionsCase(reports: readonly string[] | undefined, paths: readonly string[], target: string): boolean {
    for (const report of reports ?? []) {
        if (!paths.some(file => report.startsWith(`[report ${JSON.stringify(file)}; encoding=utf8]\n`))) continue;
        if (hasJUnitCase(report.slice(report.indexOf('\n') + 1), target)) return true;
    }
    return false;
}

/** A new observation can open a fresh review. Only the reviewer can resolve an assertion. */
export function resolveCaseEvidenceRecovery(input: RecoveryInput): NextStepDecisionRoutePayload | 'refreshed' | null {
    if (!input.rejected.length) return null;
    const descriptions = input.rejected.map(binding => `${binding.source_identity.path}#${binding.target_id} `
        + `(attempt ${path.win32.basename(binding.case_execution!.record_path)}, sha256=${binding.attempt_id})`).join(', ');
    try {
        const unavailable = new Set<number>();
        const current = readNativeCaseObligations({ ...input,
            onUnavailable: index => {
                // A failed capture can supply no current proof. Keep only the prior selection as manual guidance.
                unavailable.add(index);
                return input.rejected[index];
            },
            scopeContentSha256: input.rejected[0].case_execution!.scope_content_sha256,
            sources: input.rejected.map(binding => ({ source_identity: binding.source_identity,
                case_id: binding.target_id, selector: binding.selector, syntax_status: 'UNRESOLVED' as const })) });
        const groups = new Map<string, NonNullable<ReturnType<typeof readCaseGroup>>>();
        const manual: string[] = [];
        let repeated = false;
        for (const [index, original] of input.rejected.entries()) {
            const latest = current[index];
            const execution = latest.case_execution!;
            const output = retainedNativeCaseOutput(input.repoRoot, execution);
            const newer = execution.event_task_sequence > original.case_execution!.event_task_sequence;
            let group: ReturnType<typeof readCaseGroup>;
            try { group = readCaseGroup(input, original); }
            catch (error) {
                // A lost record of the reviewed attempt is replaced by the run that followed it.
                if (!newer) throw error;
                group = readCaseGroup(input, latest);
            }
            if (!group) {
                const declared = execution.report_evidence?.declarations.map(file => file.path) ?? [];
                // A reviewer can correct interpretation of an existing named test result. A quiet
                // runner or a report for another case still needs explicit capture guidance.
                const printed = !declared.length && output.text.split(/\r?\n/u).some(line => {
                    const text = line.trim();
                    // Strip at most one Node spec duration. TAP titles and untimed results stay exact.
                    const title = text.startsWith('✔ ') ? text.slice(2).replace(/ \(\d+(?:\.\d+)?ms\)$/u, '')
                        : /^ok \d+ - (.+)$/u.exec(text)?.[1];
                    return title === original.target_id;
                });
                if (!unavailable.has(index) && (printed || mentionsCase(output.reports, declared, original.target_id))) continue;
                manual.push(original.target_id);
                continue;
            }
            const same = validationDigest(original.case_execution) === validationDigest(execution);
            const named = !unavailable.has(index) && mentionsCase(output.reports, group.report_files.map(file => file.path), original.target_id);
            if (named && (same || newer)) continue;
            repeated ||= unavailable.has(index) || !same || !!execution.report_evidence;
            const prior = groups.get(group.command);
            if (!prior) groups.set(group.command, group);
            else {
                prior.selected_cases.push(...group.selected_cases);
                for (const file of group.report_files)
                    if (!prior.report_files.some(entry => entry.path === file.path)) prior.report_files.push(file);
            }
        }
        const manualGuidance = manual.length ? 'No automatic report mapping for ' + manual.join(', ')
            + '. Supply a focused selection with its report path and check the retained output before review. ' : '';
        if (!groups.size && manual.length) {
            return { status: 'BLOCKED', nextGate: 'run-intermediate-command', title: 'Collect the remaining case results.',
                reason: descriptions + '. ' + manualGuidance, commands: [] };
        }
        if (!groups.size) return current.some((item, index) =>
            item.case_execution!.event_task_sequence > input.rejected[index].case_execution!.event_task_sequence) ? 'refreshed' : null;
        const serialized = [...groups.values()].map(item => JSON.stringify(item));
        const command = input.cliPrefix + ' gate run-intermediate-command --task-id ' + quoteCommandValue(input.taskId)
            + ' --preflight-path ' + quoteCommandValue(input.preflightCommandPath)
            + serialized.map(item => ' --group ' + quoteCommandValue(item)).join('') + ' --repo-root "."';
        const action = { label: 'Capture the missing selected case results', command };
        return { status: 'BLOCKED', nextGate: 'run-intermediate-command', title: 'Collect missing case evidence before fresh review.',
            reason: `Missing retained result for ${descriptions}. A report correction cannot supply missing execution evidence. `
                + (repeated ? 'The retained output still lacks the case. Check the filter, report path and skipped tests before retrying. ' : '')
                + manualGuidance + 'Refresh the checklist and rebuild the affected context for independent review after capture.',
            commands: [repeated ? attachNextStepCommandExecution(action, 'agent') : attachNextStepCommandExecution(action, 'mechanical', {
                operation_id: 'run-intermediate-command', arguments: { task_id: input.taskId, groups: serialized,
                    recipe_id: null, command: null, command_source: null, preflight_path: input.preflightCommandPath,
                    selected_cases: [], report_files: [] }
            })] };
    } catch (error) {
        return { status: 'BLOCKED', nextGate: 'run-intermediate-command', title: 'Restore current selected test output.',
            reason: `Cannot reuse the output for ${descriptions}. ${String(error)} Check the report path and rerun the affected focused selection.`,
            commands: [] };
    }
}
