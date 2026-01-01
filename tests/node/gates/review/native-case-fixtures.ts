import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runClassifyChangeCommand, runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { readValidationFile, validationDigest } from '../../../../src/core/project-validation-identity';
import { readNativeCaseObligations } from '../../../../src/gates/review/native-case-semantics';
import { createTempRepo, initializeGitRepo, loadTaskEntryRulePack, runEnterTaskMode,
    runHandshakeForTask, runShellSmokeForTask, seedInitAnswers, seedTaskQueue } from '../../cli/commands/gates/preflight/gates-preflight-fixtures';

export const TASK = 'T-NATIVE-CASE', SOURCE = 'custom/Кейс.case', CASE = 'Оплата::rejectsEmptyPayment';
export const XML = `<результат случай="${CASE}">успех</результат>`;
export const SECOND_SOURCE = 'custom/Другой.case', SECOND_CASE = 'Возврат::rejectsInvalidRefund';
export const SECOND_XML = `<результат случай="${SECOND_CASE}">успех</результат>`;

export function prepareFixture(missingCase = false, withSecondCase = false, symbolic = false, concurrent = false) {
    const repoRoot = createTempRepo();
    const config = path.join(repoRoot, 'garda-agent-orchestrator/live/config');
    fs.mkdirSync(config, { recursive: true });
    fs.copyFileSync(path.resolve('template/config/profiles.json'), path.join(config, 'profiles.json'));
    seedTaskQueue(repoRoot, TASK); seedInitAnswers(repoRoot); initializeGitRepo(repoRoot);
    const entry = runEnterTaskMode({ repoRoot, taskId: TASK, entryMode: 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: 2, taskSummary: 'Native case source and report', provider: 'Codex' });
    assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
    loadTaskEntryRulePack(repoRoot, TASK); runHandshakeForTask(repoRoot, TASK); runShellSmokeForTask(repoRoot, TASK);
    fs.mkdirSync(path.join(repoRoot, 'custom'));
    fs.writeFileSync(path.join(repoRoot, SOURCE), [
        "const assert = require('node:assert/strict');",
        ...(concurrent ? [
            "const fs = require('node:fs');",
            "const hold = process.argv.find(value => value === '--hold-a' || value === '--hold-b');",
            "if (hold) {",
            "  const root = 'garda-agent-orchestrator/runtime/tmp/case-overlap/';",
            "  fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(root + hold + '.ready', 'ready');",
            "  const deadline = Date.now() + 30000;",
            "  while (!fs.existsSync(root + hold + '.release')) {",
            "    if (Date.now() > deadline) throw new Error('release timed out');",
            "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
            "  }",
            "}",
            "const report = process.argv.find(value => value.startsWith('--report='));",
            `if (report && !process.argv.includes('--skip-report')) { fs.writeFileSync(report.slice(9), ${JSON.stringify(XML)}`
                + " + (process.argv.includes('--large-report') ? ' '.repeat(9 * 1024 * 1024) : ''));",
            "  if (process.argv.includes('--delete-report')) fs.unlinkSync(report.slice(9)); }"
        ] : []),
        "function pay(value) { if (!value) throw new Error('empty payment'); return value; }",
        "function rejectsEmptyPayment() { assert.throws(() => pay(''), /empty payment/); }",
        // The source declares a case label even when the retained output only reports readiness.
        ...(missingCase ? [`// case ${CASE}`, "console.log('runner ready');"] : [
            `assert.equal(process.argv.at(-1), ${JSON.stringify(CASE)});`,
            'rejectsEmptyPayment();', `console.log(process.argv.includes('--file-only') ? 'runner ready' : ${JSON.stringify(XML)});`
        ]), ''
    ].join('\n'));
    if (withSecondCase) fs.writeFileSync(path.join(repoRoot, SECOND_SOURCE), [
        "const assert = require('node:assert/strict');",
        `assert.equal(process.argv.at(-1), ${JSON.stringify(SECOND_CASE)});`,
        "assert.throws(() => { throw new Error('invalid refund'); }, /invalid refund/);",
        `console.log(${JSON.stringify(SECOND_XML)});`, ''
    ].join('\n'));
    const helper = 'custom/Runner.unfamiliar';
    if (symbolic) fs.writeFileSync(path.join(repoRoot, helper), [
        "const assert = require('node:assert/strict');",
        `assert.equal(process.argv[2], ${JSON.stringify(`--история=${CASE}`)});`,
        `process.argv.push(${JSON.stringify(CASE)});`, "require('./Кейс.case');", ''
    ].join('\n'));
    const preflightPath = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews',
        symbolic ? 'native-preflight.json' : `${TASK}-preflight.json`);
    const classified = runClassifyChangeCommand({ repoRoot, taskId: TASK, taskIntent: 'Native case source and report',
        changedFiles: [SOURCE, ...(withSecondCase ? [SECOND_SOURCE] : []), ...(symbolic ? [helper] : [])], outputPath: preflightPath });
    assert.ok(fs.existsSync(preflightPath), classified.outputText);
    const preflightFile = fs.readFileSync(preflightPath);
    const preflight = JSON.parse(preflightFile.toString('utf8'));
    const command = symbolic ? `node ${helper} --история=${CASE}` : `node ${SOURCE} --select ${CASE}`;
    const selectedCases = symbolic ? [{ source: SOURCE, case_id: CASE, selector: CASE }] : undefined;
    return { repoRoot, preflightPath, preflight, preflightFile, command, selectedCases };
}

export async function fixture(missingCase = false, withSecondCase = false, symbolic = false, concurrent = false) {
    const { repoRoot, preflightPath, preflight, preflightFile, command, selectedCases } =
        prepareFixture(missingCase, withSecondCase, symbolic, concurrent);
    const result = await runIntermediateCommandCommand({ repoRoot, taskId: TASK, commandSource: 'targeted-test',
        command, selectedCases, preflightPath });
    assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
    const sources = [{ source_identity: readValidationFile(repoRoot, SOURCE).identity,
        case_id: CASE, selector: CASE, syntax_status: 'UNRESOLVED' as const }];
    const obligations = readNativeCaseObligations({ repoRoot, taskId: TASK, preflightPath,
        preflightSha256: validationDigest(preflightFile), scopeContentSha256: preflight.metrics.scope_content_sha256, sources });
    return { repoRoot, obligations, preflightPath, preflight, preflightSha256: validationDigest(preflightFile), sources,
        command, selectedCases };
}
