import { isDeepStrictEqual } from 'node:util';
import { isPlainRecord } from '../../core/records';
import { runGit, runGitBinary } from '../../core/git-helpers';
import type { ValidationReportCapture } from '../../core/validation-report-contract';
import { readRetainedValidationReports } from '../../core/validation-report-evidence';
import { readParentAuditProofBytes } from '../task-audit/task-audit-summary-decomposed-parent-proofs';
import { parentArtifactPath, parentDigest, parentRecordDigest, readParentRecord } from './parent-audit-auth';
import { readParentCompletionContract } from './parent-audit-contract';
import type * as ParentGraph from './parent-audit-graph';
import type { ParentAuditFinding, ParentAuditOutput, ParentAuditResult, ParentCompletionContract, ParentRecord, ParentReviewInput } from './parent-audit-types';

// Parent inspection reaches these checks recursively. Record publication and command execution
// belong to the inputs and validation modules, which depend on this one and never the reverse.
export const DIFF_OPTIONS = { timeoutMs: 10000, maxBuffer: 8 * 1024 * 1024 };

/** The graph also reads parent state. Accept its readers here to keep evidence checks out of that import cycle. */
type ParentGraphReads = Pick<typeof ParentGraph,
    'assertParentWipPreserved' | 'captureParentSource' | 'parentChildSourceIdentity' | 'readAcceptedParentChildren'>;

export interface ParentValidation extends ParentRecord {
    command: string;
    status: 'RUNNING' | 'PASSED' | 'FAILED';
    attempt_id: string;
    contract_sha256: string;
    source_commit: string;
    source_tree: string;
    child_sources: ReturnType<ParentGraphReads['parentChildSourceIdentity']>;
    output_path: string | null;
    output_sha256: string | null;
    report_capture?: ValidationReportCapture | null;
    report_directory?: string;
    report_start_sha256?: string | null;
    report_violations?: string[];
}

export function parentValidationKind(command: string): string {
    return 'validation-' + parentDigest(command).slice(0, 24);
}

export function readParentValidations(graph: ParentGraphReads, root: string, contract: ParentCompletionContract,
    acceptedSiblingWorktreePaths?: ReadonlySet<string>): Array<ParentValidation | null> {
    if (!contract.original_commands.length) return [];
    const source = graph.captureParentSource(root, acceptedSiblingWorktreePaths);
    const children = graph.parentChildSourceIdentity(graph.readAcceptedParentChildren(root, contract, acceptedSiblingWorktreePaths));
    return contract.original_commands.map(command => {
        const proof = readParentRecord<ParentValidation>(root, contract.task_id, parentValidationKind(command));
        if (!proof || proof.status === 'RUNNING' || proof.command !== command || proof.contract_sha256 !== parentRecordDigest(contract)
            || proof.source_commit !== source.commitSha || proof.source_tree !== source.treeSha || !isDeepStrictEqual(proof.child_sources, children)) return null;
        if (!proof.output_path || !proof.output_sha256 || !/^[a-f0-9-]{36}$/u.test(proof.attempt_id)
            || proof.output_path !== parentArtifactPath(root, contract.task_id, proof.kind + '-output-' + proof.attempt_id).replace(/\.json$/u, '.log')
            || parentDigest(readParentAuditProofBytes(root, proof.output_path, proof.output_sha256)) !== proof.output_sha256) {
            throw new Error('Parent validation output is missing or changed.');
        }
        if (contract.original_reports[command]?.length) {
            const reports = readRetainedValidationReports({ repoRoot: root, capture: proof.report_capture,
                declarations: contract.original_reports[command], evidenceDirectory: proof.report_directory ?? '',
                expectedStartSha256: proof.report_start_sha256 ?? null, executionViolations: proof.report_violations ?? [] });
            if (reports.violations.length && proof.status === 'PASSED') throw new Error('Failed parent reports cannot become accepted evidence.');
        }
        return proof;
    });
}

export interface ParentReviewerStart extends ParentRecord {
    kind: 'review-start';
    attempt_id: string;
    input_sha256: string;
    reviewer_identity: string;
    controller_tool: string;
    status: 'STARTED' | 'FAILED';
}

export function readCombinedDiff(root: string, base: string, head: string): Buffer {
    return runGitBinary(root, ['--no-replace-objects', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', base, head, '--'], DIFF_OPTIONS);
}

export class ParentReviewSourceChanged extends Error {}

export function assertParentReviewInputCurrent(graph: ParentGraphReads, root: string, input: ParentReviewInput, allowDescendant = false): void {
    const contract = readParentCompletionContract(root, input.task_id);
    if (!contract || parentRecordDigest(contract) !== input.contract_sha256
        || !isDeepStrictEqual(graph.parentChildSourceIdentity(graph.readAcceptedParentChildren(root, contract)), input.child_sources)) {
        throw new Error('Aggregate review contract or child SOURCE evidence changed.');
    }
    if (!allowDescendant) {
        const source = graph.captureParentSource(root);
        if (source.commitSha !== input.source_commit || source.treeSha !== input.source_tree) throw new ParentReviewSourceChanged('Aggregate review source changed.');
    } else {
        runGit(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', input.source_commit, 'HEAD'], DIFF_OPTIONS);
    }
    if (!/^[a-f0-9-]{36}$/u.test(input.attempt_id)
        || input.diff_path !== parentArtifactPath(root, input.task_id, 'review-diff-' + input.attempt_id).replace(/\.json$/u, '.diff')
        || input.output_path !== parentArtifactPath(root, input.task_id, 'review-output-' + input.attempt_id)
        || parentDigest(readCombinedDiff(root, input.base_commit, input.source_commit)) !== input.diff_sha256
        || parentDigest(readParentAuditProofBytes(root, input.diff_path, input.diff_sha256)) !== input.diff_sha256) throw new Error('Aggregate diff or output ownership changed.');
    graph.assertParentWipPreserved(root, contract);
    for (const proof of input.validation_evidence) {
        if (!proof.output_path || !proof.output_sha256) throw new Error('Aggregate validation output binding is missing.');
        readParentAuditProofBytes(root, proof.output_path, proof.output_sha256);
    }
    if (!allowDescendant) {
        const current = readParentValidations(graph, root, contract).map(proof => proof && ({ command: proof.command, status: proof.status,
            output_path: proof.output_path, output_sha256: proof.output_sha256 }));
        if (!isDeepStrictEqual(current, input.validation_evidence)) throw new Error('Original parent validation was superseded during aggregate review.');
    }
}

function text(value: unknown, name: string, maximum = 8192): string {
    if (typeof value !== 'string' || !value.trim() || value.length > maximum) throw new Error('Invalid aggregate review ' + name);
    return value;
}

function texts(value: unknown, name: string): string[] {
    if (!Array.isArray(value) || !value.length || value.length > 256) throw new Error('Invalid aggregate review ' + name);
    return value.map(item => text(item, name));
}

export function parseParentAuditOutput(raw: unknown, input: ParentReviewInput): ParentAuditOutput {
    if (!isPlainRecord(raw) || raw.schema_version !== 1 || raw.task_id !== input.task_id
        || raw.attempt_id !== input.attempt_id || raw.input_sha256 !== parentRecordDigest(input)
        || !Array.isArray(raw.findings) || raw.findings.length > 256 || !Array.isArray(raw.requirements)
        || raw.requirements.length !== input.obligations.length
        || Object.keys(raw).some(key => !['schema_version', 'task_id', 'attempt_id', 'input_sha256', 'requirements', 'findings'].includes(key))) {
        throw new Error('Aggregate review output must bind the current task, input, attempt and complete obligations.');
    }
    const obligations = new Map(input.obligations.map(item => [item.id, item]));
    const findings: ParentAuditFinding[] = raw.findings.map(item => {
        if (!isPlainRecord(item) || !/^F-[0-9]{3,}$/u.test(String(item.id))
            || !['critical', 'high', 'medium', 'low'].includes(String(item.severity))) throw new Error('Invalid aggregate finding identity or severity.');
        const requirementIds = texts(item.requirement_ids, 'finding requirements');
        if (requirementIds.some(id => !obligations.has(id))) throw new Error('Finding refers to a foreign obligation.');
        return { id: String(item.id), severity: item.severity as ParentAuditFinding['severity'],
            title: text(item.title, 'finding title', 256), description: text(item.description, 'finding description'),
            remediation: text(item.remediation, 'finding remediation'), requirement_ids: requirementIds, evidence: texts(item.evidence, 'finding evidence') };
    });
    const byFinding = new Map(findings.map(finding => [finding.id, finding]));
    if (byFinding.size !== findings.length) throw new Error('Aggregate finding IDs must be unique.');
    const requirements: ParentAuditOutput['requirements'] = raw.requirements.map(item => {
        if (!isPlainRecord(item) || !obligations.has(String(item.id)) || !['satisfied', 'finding'].includes(String(item.result))
            || !Array.isArray(item.finding_ids) || item.finding_ids.some(id => typeof id !== 'string')) throw new Error('Invalid aggregate coverage row.');
        const id = String(item.id), ids = item.finding_ids as string[];
        if ((item.result === 'satisfied' && (ids.length || obligations.get(id)!.required_finding))
            || (item.result === 'finding' && (!ids.length || ids.some(finding => !byFinding.get(finding)?.requirement_ids.includes(id))))) {
            throw new Error('Aggregate coverage must link concrete findings and preserve failed native checks.');
        }
        return { id, result: item.result as 'satisfied' | 'finding', evidence: texts(item.evidence, 'coverage evidence'), finding_ids: ids };
    });
    if (new Set(requirements.map(row => row.id)).size !== obligations.size
        || findings.some(finding => finding.requirement_ids.some(id => !requirements.find(row => row.id === id)?.finding_ids.includes(finding.id)))) {
        throw new Error('Aggregate coverage contains missing, duplicate or unlinked findings.');
    }
    return { schema_version: 1, task_id: input.task_id, attempt_id: input.attempt_id,
        input_sha256: parentRecordDigest(input), requirements, findings };
}

export interface ParentReviewObservation extends ParentRecord {
    kind: 'review-observation';
    input_sha256: string;
    attempt_id: string;
    reviewer_identity: string;
    start_sha256: string;
    output_sha256: string;
    findings: ParentAuditFinding[];
}

export function readParentReviewObservation(graph: ParentGraphReads, root: string, taskId: string, allowDescendant = false): ParentReviewObservation | null {
    const observation = readParentRecord<ParentReviewObservation>(root, taskId, 'review-observation');
    if (!observation) return null;
    const input = readParentRecord<ParentReviewInput>(root, taskId, 'review-input');
    const started = readParentRecord<ParentReviewerStart>(root, taskId, 'review-start');
    if (!input || !started || started.status !== 'STARTED' || observation.input_sha256 !== parentRecordDigest(input)
        || observation.attempt_id !== input.attempt_id || observation.start_sha256 !== parentRecordDigest(started)
        || observation.reviewer_identity !== started.reviewer_identity) throw new Error('Aggregate observation lost its actual delegated reviewer binding.');
    assertParentReviewInputCurrent(graph, root, input, allowDescendant);
    const bytes = readParentAuditProofBytes(root, input.output_path, observation.output_sha256);
    const output = parseParentAuditOutput(JSON.parse(bytes.toString('utf8')), input);
    if (!isDeepStrictEqual(output.findings, observation.findings)) throw new Error('Aggregate findings differ from the accepted reviewer output.');
    return observation;
}

export function readAcceptedParentAuditResult(graph: ParentGraphReads, root: string, contract: ParentCompletionContract): ParentAuditResult | null {
    const result = readParentRecord<ParentAuditResult>(root, contract.task_id, 'result');
    if (!result) return null;
    const observation = readParentReviewObservation(graph, root, contract.task_id, true);
    const input = readParentRecord<ParentReviewInput>(root, contract.task_id, 'review-input');
    if (!observation || !input || result.contract_sha256 !== parentRecordDigest(contract) || result.input_sha256 !== observation.input_sha256
        || result.attempt_id !== observation.attempt_id || result.reviewer_identity !== observation.reviewer_identity
        || result.output_sha256 !== observation.output_sha256 || result.source_commit !== input.source_commit
        || !isDeepStrictEqual(result.findings, observation.findings)
        || (result.findings.length === 0 ? result.follow_up_task_id !== null : typeof result.follow_up_task_id !== 'string')) {
        throw new Error('Aggregate result does not match its authenticated one-shot observation.');
    }
    return result;
}

export function readParentOutput(root: string, input: ParentReviewInput) {
    const bytes = readParentAuditProofBytes(root, input.output_path);
    const output = parseParentAuditOutput(JSON.parse(bytes.toString('utf8')), input);
    const references = [...new Set([...output.requirements.flatMap(row => row.evidence), ...output.findings.flatMap(row => row.evidence)])];
    if (references.length > 256) throw new Error('Aggregate review evidence exceeds its bounded reference budget.');
    const lineCounts = new Map<string, number>();
    for (const reference of references) {
        const match = /^(.*):([1-9][0-9]*)$/u.exec(reference);
        if (!match) throw new Error('Aggregate evidence must name a source or bound validation path and line.');
        const file = match[1], line = Number(match[2]);
        let count = lineCounts.get(file);
        if (count === undefined) {
            const validation = input.validation_evidence.find(proof => proof.output_path === file);
            let content: Buffer;
            if (validation?.output_sha256) content = readParentAuditProofBytes(root, file, validation.output_sha256);
            else {
                if (/^[\\/]|^[a-z]:|\\|\0/iu.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) {
                    throw new Error('Aggregate evidence source path is outside canonical repository source.');
                }
                content = runGitBinary(root, ['--no-replace-objects', 'cat-file', 'blob', `${input.source_commit}:${file}`],
                    { timeoutMs: 10000, maxBuffer: 8 * 1024 * 1024 });
            }
            count = content.toString('utf8').split('\n').length;
            lineCounts.set(file, count);
        }
        if (!Number.isSafeInteger(line) || line > count) throw new Error('Aggregate evidence source line does not exist.');
    }
    return { output, sha256: parentDigest(bytes) };
}
